import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { db, dataDir, getSettings } from '../database/store.js';
import { deleteAccountAuthCache } from '../auth/secure-cache.js';
import { createMinecraftJavaAuthflow, getMinecraftJavaProfile } from '../auth/minecraft-auth.js';
import { friendlyError, sanitizeLogMessage } from '../logging/safe-log.js';
import { networkManager } from '../network/manager.js';

const workerPath = fileURLToPath(new URL('./worker.js', import.meta.url));

export class BotManager extends EventEmitter {
  constructor() {
    super();
    this.children = new Map();
    this.runtime = new Map();
    this.pendingAuth = new Map();
    this.accountAuthRuns = new Set();
    this.retryCount = new Map();
    this.retryTimers = new Map();
    this.started = false;
    this.routeMonitor = null;
    this.routeCheckRunning = false;

    // Close AFK intervals that were interrupted by a system crash or power loss.
    const stale = db.prepare('SELECT id, afk_started_at FROM accounts WHERE afk_started_at IS NOT NULL').all();
    const reconcile = db.prepare('UPDATE accounts SET afk_total_ms = afk_total_ms + ?, afk_started_at = NULL WHERE id = ?');
    for (const account of stale) {
      const duration = Math.max(0, Date.now() - Date.parse(account.afk_started_at));
      reconcile.run(duration, account.id);
    }
  }

  async restore() {
    if (this.started) return;
    this.started = true;
    this.routeMonitor = setInterval(() => { void this.enforceAssignedRoutes(); }, 5000);
    this.routeMonitor.unref?.();
    const accounts = db.prepare('SELECT id FROM accounts WHERE desired_online = 1').all();
    for (const { id } of accounts) {
      try { await this.start(id, { restoring: true }); }
      catch (error) {
        db.prepare('UPDATE accounts SET desired_online = 0 WHERE id = ?').run(id);
        const message = sanitizeLogMessage(error.message);
        this.runtime.set(id, { status: 'error', connectedAt: null, afkStartedAt: null, error: message });
        this.writeLog(id, 'error', message);
        this.emit('change');
      }
    }
  }

  async enforceAssignedRoutes() {
    if (this.routeCheckRunning || process.platform !== 'win32') return;
    const assigned = db.prepare(`SELECT a.id,p.status,p.interface_alias AS interfaceAlias
      FROM accounts a LEFT JOIN network_profiles p ON p.id=a.network_exit_profile_id
      WHERE a.desired_online=1 AND a.network_exit_profile_id IS NOT NULL`).all();
    if (!assigned.length) return;
    this.routeCheckRunning = true;
    try {
      const activeAliases = new Set((await networkManager.interfaces()).map((adapter) => adapter.name));
      for (const account of assigned) {
        if (account.status === 'connected' && account.interfaceAlias && activeAliases.has(account.interfaceAlias)) continue;
        const message = 'VPN-Verbindung oder zugewiesener Netzwerkadapter ist ausgefallen. Bot wartet auf die VPN-Wiederverbindung.';
        const entry = this.children.get(account.id);
        if (entry) {
          entry.expectedStop = true;
          await this.terminate(entry, 'vpn-route-lost');
          this.runtime.set(account.id, { status: 'error', connectedAt: null, afkStartedAt: null, error: message });
          this.writeLog(account.id, 'warn', message);
          this.emit('change');
        }
        this.scheduleRetry(account.id);
      }
    } finally {
      this.routeCheckRunning = false;
    }
  }

  addAccount() {
    const id = randomUUID();
    db.prepare('INSERT INTO accounts(id, alias, created_at) VALUES(?, ?, ?)').run(id, 'Microsoft-Anmeldung', new Date().toISOString());
    this.runtime.set(id, { status: 'authenticating', connectedAt: null, afkStartedAt: null, stopRequested: false });
    this.writeLog(id, 'info', 'Microsoft-Gerätecode-Anmeldung gestartet.');
    this.accountAuthRuns.add(id);
    void this.authenticateMicrosoftAccount(id);
    this.emit('change');
    return this.getAccount(id);
  }

  async authenticateMicrosoftAccount(id) {
    try {
      const flow = createMinecraftJavaAuthflow(id, (data) => {
        const code = {
          verificationUri: typeof data.verification_uri === 'string' ? data.verification_uri : 'https://www.microsoft.com/link',
          userCode: String(data.user_code || '').slice(0, 16),
          expiresAt: Date.now() + (Number(data.expires_in) || 900) * 1000
        };
        if (!code.userCode) return;
        this.pendingAuth.set(id, code);
        this.emit('auth-code', { accountId: id, ...code });
      });
      const result = await flow.getMinecraftJavaToken({ fetchProfile: true, fetchEntitlements: true });
      const profile = getMinecraftJavaProfile(result);
      db.prepare('UPDATE accounts SET alias = ?, player_name = ?, player_uuid = ? WHERE id = ?')
        .run(profile.name, profile.name, profile.uuid, id);
      this.pendingAuth.delete(id);
      this.runtime.set(id, { ...(this.runtime.get(id) || {}), status: 'offline', error: null });
      this.writeLog(id, 'success', `Microsoft-Konto bestätigt · Minecraft-Profil ${profile.name} (${profile.uuid}).`);
      this.emit('change');
    } catch (error) {
      const message = friendlyError(error);
      this.pendingAuth.delete(id);
      this.runtime.set(id, { ...(this.runtime.get(id) || {}), status: 'error', error: message });
      this.writeLog(id, 'error', message);
      this.emit('change');
    } finally {
      this.accountAuthRuns.delete(id);
    }
  }

  async start(id, { restoring = false } = {}) {
    const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
    if (!account) throw new Error('Konto nicht gefunden.');
    if (this.accountAuthRuns.has(id)) throw new Error('Die Microsoft-Anmeldung für diesen Account läuft noch.');
    const networkExit = account.network_exit_profile_id ? await networkManager.networkExitConfig(account.network_exit_profile_id) : null;
    const existing = this.children.get(id);
    if (existing && existing.exitCode === null) return this.getAccount(id);
    this.clearRetry(id);
    db.prepare('UPDATE accounts SET desired_online = 1 WHERE id = ?').run(id);
    this.runtime.set(id, { status: 'authenticating', connectedAt: null, afkStartedAt: null, stopRequested: false });
    if (!restoring) this.writeLog(id, 'info', 'Bot wird gestartet. Microsoft-Anmeldung und Serververbindung beginnen.');
    const settings = getSettings();
    const child = fork(workerPath, [], {
      cwd: path.dirname(path.dirname(path.dirname(workerPath))),
      env: { ...process.env, APP_DATA_DIR: dataDir },
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true
    });
    const entry = { child, expectedStop: false, retryScheduled: false };
    this.children.set(id, entry);
    child.on('message', (message) => this.onWorkerMessage(id, message));
    child.on('error', () => {
      this.writeLog(id, 'error', 'Der Bot-Prozess konnte nicht gestartet werden.');
    });
    child.on('exit', (code, signal) => this.onWorkerExit(id, entry, code, signal));
    child.send({
      type: 'start', id, alias: account.alias,
      host: settings.serverHost, port: settings.serverPort, networkExit,
      version: settings.minecraftVersion
    });
    this.emit('change');
    return this.getAccount(id);
  }

  async stop(id) {
    const entry = this.children.get(id);
    if (!entry) {
      db.prepare('UPDATE accounts SET desired_online = 0 WHERE id = ?').run(id);
      this.runtime.delete(id);
      this.clearRetry(id);
      this.emit('change');
      return this.getAccount(id);
    }
    db.prepare('UPDATE accounts SET desired_online = 0 WHERE id = ?').run(id);
    this.clearRetry(id);
    entry.expectedStop = true;
    const current = this.runtime.get(id) || {};
    this.runtime.set(id, { ...current, status: 'stopping', stopRequested: true });
    this.emit('change');
    await this.terminate(entry, 'stop');
    return this.getAccount(id);
  }

  async reconnect(id) {
    const account = db.prepare('SELECT id FROM accounts WHERE id = ?').get(id);
    if (!account) throw new Error('Konto nicht gefunden.');
    const entry = this.children.get(id);
    if (entry) {
      entry.expectedStop = true;
      await this.terminate(entry, 'reconnect');
    }
    db.prepare('UPDATE accounts SET desired_online = 1 WHERE id = ?').run(id);
    return this.start(id);
  }

  async startAll() {
    const ids = db.prepare('SELECT id FROM accounts').all().map(({ id }) => id);
    return Promise.all(ids.map((id) => this.start(id)));
  }

  async stopAll() {
    const ids = db.prepare('SELECT id FROM accounts').all().map(({ id }) => id);
    return Promise.all(ids.map((id) => this.stop(id)));
  }

  async deleteAccount(id) {
    if (this.children.has(id)) throw new Error('Bot zuerst stoppen.');
    const remove = db.transaction(() => {
      deleteAccountAuthCache(id);
      db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
    });
    remove();
    this.runtime.delete(id);
    this.pendingAuth.delete(id);
    this.emit('change');
  }

  async terminate(entry, reason) {
    const child = entry.child;
    if (child.exitCode !== null) return;
    try { child.send({ type: 'stop', reason }); } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill();
      }, 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }

  onWorkerMessage(id, message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'log') {
      const log = this.writeLog(id, message.level || 'info', message.message);
      this.emit('log', { accountId: id, log });
    } else if (message.type === 'auth-code') {
      const safe = {
        verificationUri: typeof message.verificationUri === 'string' ? message.verificationUri : 'https://www.microsoft.com/link',
        userCode: String(message.userCode || '').slice(0, 16),
        expiresAt: Number.isFinite(message.expiresAt) ? message.expiresAt : Date.now() + 900000
      };
      this.pendingAuth.set(id, safe);
      this.writeLog(id, 'info', 'Microsoft-Anmeldung erforderlich. Öffne den Link und gib dort den angezeigten Code ein.');
      this.emit('auth-code', { accountId: id, ...safe });
    } else if (message.type === 'player') {
      const playerName = String(message.playerName || '').slice(0, 32);
      const playerUuid = typeof message.playerUuid === 'string' && /^[a-f0-9-]{32,36}$/i.test(message.playerUuid) ? message.playerUuid : null;
      db.prepare('UPDATE accounts SET alias = ?, player_name = ?, player_uuid = COALESCE(?, player_uuid) WHERE id = ?')
        .run(playerName, playerName, playerUuid, id);
      this.emit('change');
    } else if (message.type === 'resources') {
      const previous = this.runtime.get(id) || {};
      this.runtime.set(id, {
        ...previous,
        cpuPercent: Math.max(0, Math.min(100, Number(message.cpuPercent) || 0)),
        rssBytes: Math.max(0, Number(message.rssBytes) || 0),
        heapBytes: Math.max(0, Number(message.heapBytes) || 0)
      });
      this.emit('change');
    } else if (message.type === 'status') {
      const previous = this.runtime.get(id) || {};
      const status = ['authenticating', 'connecting', 'online', 'error', 'stopping', 'offline'].includes(message.status)
        ? message.status : 'offline';
      this.runtime.set(id, {
        ...previous,
        status,
        connectedAt: status === 'online' ? (previous.connectedAt || Date.now()) : previous.connectedAt,
        error: message.error ? sanitizeLogMessage(message.error) : null
      });
      if (status === 'online') this.pendingAuth.delete(id);
      this.emit('change');
    } else if (message.type === 'afk') {
      this.setAfk(id, Boolean(message.active), message.at);
    }
  }

  setAfk(id, active, at) {
    const runtime = this.runtime.get(id) || {};
    const currentStart = runtime.afkStartedAt;
    if (active && !currentStart) {
      const startedAt = Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : new Date().toISOString();
      db.prepare('UPDATE accounts SET afk_started_at = ? WHERE id = ?').run(startedAt, id);
      this.runtime.set(id, { ...runtime, afkStartedAt: Date.parse(startedAt) });
      this.writeLog(id, 'success', 'AFK-Status vom Server bestätigt.');
      this.emit('change');
    } else if (!active && currentStart) {
      db.prepare('UPDATE accounts SET afk_total_ms = afk_total_ms + ?, afk_started_at = NULL WHERE id = ?')
        .run(Math.max(0, Date.now() - currentStart), id);
      this.runtime.set(id, { ...runtime, afkStartedAt: null });
      this.emit('change');
    }
  }

  onWorkerExit(id, entry, code, signal) {
    if (this.children.get(id) !== entry) return;
    this.children.delete(id);
    this.pendingAuth.delete(id);
    const runtime = this.runtime.get(id) || {};
    if (runtime.afkStartedAt) this.setAfk(id, false);
    const wanted = Boolean(db.prepare('SELECT desired_online FROM accounts WHERE id = ?').get(id)?.desired_online);
    if (wanted && !entry.expectedStop) {
      this.runtime.set(id, { status: 'error', connectedAt: null, afkStartedAt: null, error: 'Bot-Prozess wurde beendet.' });
      this.writeLog(id, 'error', 'Bot-Prozess wurde unerwartet beendet. Neuer Versuch folgt mit Verzögerung.');
      this.scheduleRetry(id);
    } else {
      this.runtime.set(id, { status: 'offline', connectedAt: null, afkStartedAt: null });
      if (!entry.expectedStop && (code !== 0 || signal)) {
        this.writeLog(id, 'warn', 'Bot wurde getrennt.');
      }
    }
    this.emit('change');
  }

  scheduleRetry(id) {
    if (this.retryTimers.has(id)) return;
    const count = (this.retryCount.get(id) || 0) + 1;
    this.retryCount.set(id, count);
    const delay = Math.min(300000, 15000 * (2 ** Math.min(count - 1, 4)));
    const timer = setTimeout(() => {
      this.retryTimers.delete(id);
      const wanted = Boolean(db.prepare('SELECT desired_online FROM accounts WHERE id = ?').get(id)?.desired_online);
      if (wanted && !this.children.has(id)) {
        this.start(id, { restoring: true }).catch((error) => {
          const stillWanted = Boolean(db.prepare('SELECT desired_online FROM accounts WHERE id = ?').get(id)?.desired_online);
          if (!stillWanted) return;
          const message = sanitizeLogMessage(error.message || 'Netzwerkverbindung noch nicht verfügbar.');
          this.runtime.set(id, { status: 'error', connectedAt: null, afkStartedAt: null, error: message });
          this.writeLog(id, 'warn', `Wiederverbindung wartet auf das Netzwerkprofil. ${message}`);
          this.emit('change');
          this.scheduleRetry(id);
        });
      }
    }, delay);
    timer.unref?.();
    this.retryTimers.set(id, timer);
  }

  clearRetry(id) {
    const timer = this.retryTimers.get(id);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(id);
    this.retryCount.delete(id);
  }

  writeLog(accountId, level, message) {
    const cleaned = sanitizeLogMessage(message);
    const createdAt = new Date().toISOString();
    const result = db.prepare('INSERT INTO logs(account_id, created_at, level, message) VALUES(?, ?, ?, ?)')
      .run(accountId, createdAt, level, cleaned);
    db.prepare(`DELETE FROM logs WHERE account_id = ? AND id NOT IN
      (SELECT id FROM logs WHERE account_id = ? ORDER BY id DESC LIMIT 500)`).run(accountId, accountId);
    return { id: Number(result.lastInsertRowid), createdAt, level, message: cleaned };
  }

  getAccount(id) {
    const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
    return row ? this.toPublicAccount(row) : null;
  }

  getAccounts() {
    return db.prepare('SELECT * FROM accounts ORDER BY created_at ASC').all().map((row) => this.toPublicAccount(row));
  }

  toPublicAccount(row) {
    const runtime = this.runtime.get(row.id) || { status: 'offline', connectedAt: null, afkStartedAt: null };
    const status = runtime.status || 'offline';
    const afkStartedAt = runtime.afkStartedAt || (row.afk_started_at ? Date.parse(row.afk_started_at) : null);
    return {
      id: row.id,
      alias: row.alias,
      vpnProfileId: row.vpn_profile_id || null,
      vpnProfileName: row.vpn_profile_id ? (db.prepare('SELECT name FROM network_profiles WHERE id=?').get(row.vpn_profile_id)?.name || null) : null,
      networkExitProfileId: row.network_exit_profile_id || null,
      networkExitProfileName: row.network_exit_profile_id ? (db.prepare('SELECT name FROM network_profiles WHERE id=?').get(row.network_exit_profile_id)?.name || null) : null,
      playerName: row.player_name,
      playerUuid: row.player_uuid,
      status,
      desiredOnline: Boolean(row.desired_online),
      connectedAt: runtime.connectedAt || null,
      connectionDurationMs: runtime.connectedAt ? Math.max(0, Date.now() - runtime.connectedAt) : 0,
      afk: Boolean(afkStartedAt),
      afkDurationMs: Math.max(0, row.afk_total_ms + (afkStartedAt ? Date.now() - afkStartedAt : 0)),
      cpuPercent: runtime.cpuPercent || 0,
      rssBytes: runtime.rssBytes || 0,
      heapBytes: runtime.heapBytes || 0,
      pendingAuth: this.pendingAuth.get(row.id) || null,
      error: runtime.error || null,
      createdAt: row.created_at
    };
  }

  getLogs(id, limit = 100) {
    return db.prepare('SELECT id, created_at AS createdAt, level, message FROM logs WHERE account_id = ? ORDER BY id DESC LIMIT ?')
      .all(id, Math.min(500, Math.max(1, limit))).reverse();
  }

  async shutdown() {
    if (this.routeMonitor) clearInterval(this.routeMonitor);
    this.routeMonitor = null;
    for (const [id, entry] of this.children) {
      entry.expectedStop = true;
      try { entry.child.send({ type: 'stop', reason: 'backend-shutdown' }); } catch {}
    }
    await Promise.all([...this.children.values()].map((entry) => this.terminate(entry, 'backend-shutdown')));
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
  }
}
