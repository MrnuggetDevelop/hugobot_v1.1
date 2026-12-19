import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import yauzl from 'yauzl';
import { db, dataDir, pluginsDir, pluginStagingDir, getSettings, writeAudit } from '../database/store.js';
import { sanitizeLogMessage } from '../logging/safe-log.js';
import { networkManager } from '../network/manager.js';

const workerPath = fileURLToPath(new URL('./worker.js', import.meta.url));
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 60 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 1500;
const CAPABILITIES = new Set([
  'accounts.read', 'bots.control', 'logs.read', 'settings.read', 'notifications.send', 'network.manage'
]);
const MANIFEST_ASSET = 'hugo-plugin.json';
const ARCHIVE_ASSET = 'hugo-plugin.zip';
const SIGNATURE_ASSET = 'hugo-plugin.sig';

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function githubRepoSlug(input) {
  const slug = String(input || '').trim().replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/$/, '');
  if (!/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(slug)) throw new Error('GitHub-Quelle muss owner/repo oder eine github.com/owner/repo-Adresse sein.');
  return slug;
}

function pluginRow(row) {
  if (!row) return null;
  return {
    id: row.id, repo: row.repo, name: row.name, description: row.description,
    category: row.category, version: row.version, apiVersion: row.api_version,
    enabled: Boolean(row.enabled), autoUpdate: Boolean(row.auto_update),
    fingerprint: row.key_fingerprint,
    capabilities: JSON.parse(row.capabilities || '[]'),
    dependencies: JSON.parse(row.dependencies || '{}'),
    updateAvailable: row.update_available,
    status: row.error ? 'error' : row.enabled ? 'enabled' : 'disabled',
    error: row.error, installedAt: row.installed_at, updatedAt: row.updated_at
  };
}

function safePluginId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(id)) throw new Error('Ungültige Plugin-ID im Manifest.');
  return id;
}

function validateManifest(manifest, repo) {
  if (!manifest || typeof manifest !== 'object') throw new Error('Plugin-Manifest fehlt oder ist ungültig.');
  manifest.id = safePluginId(manifest.id);
  if (typeof manifest.name !== 'string' || manifest.name.length < 1 || manifest.name.length > 80) throw new Error('Manifestname ist ungültig.');
  if (!['NETWORK', 'COMMUNITY', 'MANAGEMENT'].includes(manifest.category)) throw new Error('Unbekannte Plugin-Kategorie.');
  if (!semver.valid(manifest.version)) throw new Error('Plugin-Version muss SemVer entsprechen.');
  if (manifest.apiVersion !== 1) throw new Error('Diese Plugin-API-Version wird nicht unterstützt.');
  if (typeof manifest.entry !== 'string' || manifest.entry.includes('..') || path.isAbsolute(manifest.entry) || manifest.entry.includes('\\')) throw new Error('Ungültiger Plugin-Einstiegspunkt.');
  if (!manifest.entry.endsWith('.js') && !manifest.entry.endsWith('.mjs')) throw new Error('Plugin-Einstiegspunkt muss JavaScript sein.');
  if (!Array.isArray(manifest.capabilities) || manifest.capabilities.some((capability) => !CAPABILITIES.has(capability))) {
    throw new Error('Manifest fordert unbekannte oder nicht unterstützte Berechtigungen an.');
  }
  if (new Set(manifest.capabilities).size !== manifest.capabilities.length) throw new Error('Berechtigungen dürfen nicht doppelt vorkommen.');
  if (typeof manifest.signingPublicKey !== 'string' || manifest.signingPublicKey.length > 4000) throw new Error('Signierschlüssel fehlt.');
  if (manifest.dependencies !== undefined && (!manifest.dependencies || typeof manifest.dependencies !== 'object' || Array.isArray(manifest.dependencies))) throw new Error('Abhängigkeiten müssen als ID-zu-SemVer-Objekt angegeben werden.');
  for (const [id, range] of Object.entries(manifest.dependencies || {})) {
    safePluginId(id);
    if (!semver.validRange(range)) throw new Error(`Ungültige Abhängigkeit: ${id}.`);
  }
  return manifest;
}

async function githubJson(url) {
  const response = await fetch(url, {
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'HugoSMP-Bot-Launcher' },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    if (response.status === 404) throw new Error('GitHub-Repository oder Release nicht gefunden.');
    if (response.status === 403 || response.status === 429) throw new Error('GitHub-API-Limit erreicht. Versuche es später erneut.');
    throw new Error(`GitHub-API antwortete mit HTTP ${response.status}.`);
  }
  return response.json();
}

async function githubAsset(url, limit = MAX_ASSET_BYTES) {
  const response = await fetch(url, { headers: { 'User-Agent': 'HugoSMP-Bot-Launcher' }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`GitHub-Release-Datei konnte nicht geladen werden (HTTP ${response.status}).`);
  const length = Number(response.headers.get('content-length') || 0);
  if (length > limit) throw new Error('Plugin-Datei überschreitet das Größenlimit.');
  if (!response.body) throw new Error('GitHub-Release-Datei enthält keine Daten.');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error('Plugin-Datei überschreitet das Größenlimit.');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

function findAssets(release) {
  const map = new Map((release.assets || []).map((asset) => [asset.name, asset]));
  const manifest = map.get(MANIFEST_ASSET);
  const archive = map.get(ARCHIVE_ASSET);
  const signature = map.get(SIGNATURE_ASSET);
  if (!manifest || !archive || !signature) throw new Error('Release benötigt hugo-plugin.json, hugo-plugin.zip und hugo-plugin.sig.');
  if (archive.size > MAX_ASSET_BYTES) throw new Error('Plugin-Release überschreitet das Größenlimit.');
  return { manifest, archive, signature };
}

function verifySignature(manifest, archive, signatureText) {
  let publicKey;
  try { publicKey = crypto.createPublicKey(manifest.signingPublicKey); } catch { throw new Error('Plugin-Publisher-Schlüssel ist ungültig.'); }
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('Plugins müssen mit einem Ed25519-Schlüssel signiert sein.');
  const digest = crypto.createHash('sha256').update(archive).digest('hex');
  const signature = Buffer.from(String(signatureText).trim(), 'base64');
  const signed = Buffer.from(`${canonicalJson(manifest)}\n${digest}`, 'utf8');
  if (!crypto.verify(null, signed, publicKey, signature)) throw new Error('Plugin-Signatur ist ungültig.');
  const exported = publicKey.export({ format: 'der', type: 'spki' });
  const fingerprint = crypto.createHash('sha256').update(exported).digest('hex').match(/.{1,4}/g).join(':');
  return { fingerprint, digest };
}

function safeEntryPath(root, name) {
  if (typeof name !== 'string' || !name || name.includes('\0') || name.includes('\\') || name.includes(':') || path.posix.isAbsolute(name)) {
    throw new Error('Plugin-Archiv enthält einen unzulässigen Dateipfad.');
  }
  const normalized = path.posix.normalize(name);
  if (normalized === '..' || normalized.startsWith('../')) throw new Error('Plugin-Archiv versucht das Plugin-Verzeichnis zu verlassen.');
  const target = path.resolve(root, ...normalized.split('/'));
  if (!target.startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error('Plugin-Archiv enthält einen unzulässigen Dateipfad.');
  return target;
}

async function extractZip(buffer, destination) {
  const zip = await new Promise((resolve, reject) => yauzl.fromBuffer(buffer, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true }, (error, archive) => error ? reject(error) : resolve(archive)));
  let totalSize = 0;
  let fileCount = 0;
  await new Promise((resolve, reject) => {
    let finished = false;
    const fail = (error) => { if (!finished) { finished = true; zip.close(); reject(error); } };
    zip.on('error', fail);
    zip.on('end', () => { if (!finished) { finished = true; resolve(); } });
    zip.on('entry', (entry) => {
      try {
        const target = safeEntryPath(destination, entry.fileName.replace(/\/$/, ''));
        if (++fileCount > MAX_ARCHIVE_FILES) throw new Error('Plugin-Archiv enthält zu viele Dateien.');
        const mode = (entry.externalFileAttributes >>> 16) & 0xFFFF;
        if ((mode & 0xF000) === 0xA000) throw new Error('Symlinks sind in Plugin-Archiven nicht erlaubt.');
        totalSize += entry.uncompressedSize;
        if (totalSize > MAX_UNPACKED_BYTES) throw new Error('Entpacktes Plugin überschreitet das Größenlimit.');
        if (entry.fileName.endsWith('/')) {
          fsp.mkdir(target, { recursive: true, mode: 0o700 }).then(() => zip.readEntry(), fail);
          return;
        }
        fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }).then(() => {
          zip.openReadStream(entry, (error, stream) => {
            if (error) return fail(error);
            const output = fs.createWriteStream(target, { flags: 'wx', mode: 0o600 });
            stream.on('error', fail);
            output.on('error', fail);
            output.on('finish', () => zip.readEntry());
            stream.pipe(output);
          });
        }, fail);
      } catch (error) { fail(error); }
    });
    zip.readEntry();
  });
}

export class PluginManager extends EventEmitter {
  constructor({ botManager, broadcast = () => {} }) {
    super();
    this.botManager = botManager;
    this.broadcast = broadcast;
    this.workers = new Map();
    this.locks = new Set();
    this.healthTimer = null;
    this.updateTimer = null;
  }

  log(id, level, message) {
    const safe = sanitizeLogMessage(message);
    db.prepare('INSERT INTO plugin_logs(plugin_id,created_at,level,message) VALUES(?,?,?,?)')
      .run(id, new Date().toISOString(), level, safe);
    this.broadcast({ type: 'plugin-log', pluginId: id, level, message: safe });
  }

  list() {
    return db.prepare('SELECT * FROM installed_plugins ORDER BY category, name').all().map(pluginRow);
  }

  logs(id, limit = 100) {
    return db.prepare('SELECT id, created_at AS createdAt, level, message FROM plugin_logs WHERE plugin_id = ? ORDER BY id DESC LIMIT ?')
      .all(id, Math.min(300, Math.max(1, limit))).reverse();
  }

  async marketplace(query = '') {
    const q = String(query || '').trim().slice(0, 60);
    const suffix = q ? `+${encodeURIComponent(q)}` : '';
    const result = await githubJson(`https://api.github.com/search/repositories?q=topic%3Ahugosmp-plugin${suffix}&per_page=20&sort=stars`);
    return (result.items || []).map((repo) => ({
      repo: repo.full_name,
      description: String(repo.description || '').slice(0, 280),
      stars: repo.stargazers_count,
      url: repo.html_url,
      updatedAt: repo.updated_at
    }));
  }

  async inspect(repoInput) {
    const repo = githubRepoSlug(repoInput);
    const release = await githubJson(`https://api.github.com/repos/${repo}/releases/latest`);
    const assets = findAssets(release);
    const manifestBytes = await githubAsset(assets.manifest.browser_download_url, 128 * 1024);
    let manifest;
    try { manifest = JSON.parse(manifestBytes.toString('utf8')); } catch { throw new Error('Plugin-Manifest ist kein gültiges JSON.'); }
    validateManifest(manifest, repo);
    if (release.tag_name && semver.valid(release.tag_name.replace(/^v/, '')) && semver.clean(release.tag_name) !== manifest.version) {
      throw new Error('Release-Tag und Plugin-Version stimmen nicht überein.');
    }
    const key = crypto.createPublicKey(manifest.signingPublicKey);
    const fingerprint = crypto.createHash('sha256').update(key.export({ format: 'der', type: 'spki' })).digest('hex').match(/.{1,4}/g).join(':');
    const current = db.prepare('SELECT version, key_fingerprint, capabilities FROM installed_plugins WHERE id = ?').get(manifest.id);
    return {
      repo, id: manifest.id, name: manifest.name, description: String(manifest.description || '').slice(0, 280),
      category: manifest.category, version: manifest.version, apiVersion: manifest.apiVersion,
      capabilities: manifest.capabilities, dependencies: manifest.dependencies || {}, fingerprint,
      signed: true, releaseUrl: release.html_url,
      installed: Boolean(current), installedVersion: current?.version || null,
      publisherChanged: Boolean(current && current.key_fingerprint !== fingerprint),
      updateAvailable: Boolean(current && semver.gt(manifest.version, current.version))
    };
  }

  async verifiedRelease(repoInput, expectedKey = null) {
    const repo = githubRepoSlug(repoInput);
    const release = await githubJson(`https://api.github.com/repos/${repo}/releases/latest`);
    const assets = findAssets(release);
    const [manifestBytes, archive, signatureBytes] = await Promise.all([
      githubAsset(assets.manifest.browser_download_url, 128 * 1024),
      githubAsset(assets.archive.browser_download_url),
      githubAsset(assets.signature.browser_download_url, 4096)
    ]);
    let manifest;
    try { manifest = JSON.parse(manifestBytes.toString('utf8')); } catch { throw new Error('Plugin-Manifest ist kein gültiges JSON.'); }
    validateManifest(manifest, repo);
    if (release.tag_name && semver.valid(release.tag_name.replace(/^v/, '')) && semver.clean(release.tag_name) !== manifest.version) {
      throw new Error('Release-Tag und Plugin-Version stimmen nicht überein.');
    }
    const verification = verifySignature(manifest, archive, signatureBytes.toString('utf8'));
    if (assets.archive.digest?.startsWith('sha256:') && assets.archive.digest.slice(7) !== verification.digest) throw new Error('GitHub-Archive-Digest stimmt nicht mit dem Release überein.');
    if (expectedKey && expectedKey !== verification.fingerprint) throw new Error('Publisher-Schlüssel hat sich geändert. Updates wurden gestoppt.');
    const staging = path.join(pluginStagingDir, `${manifest.id}-${crypto.randomUUID()}`);
    await fsp.mkdir(staging, { recursive: true, mode: 0o700 });
    try {
      await extractZip(archive, staging);
      const embedded = JSON.parse(await fsp.readFile(path.join(staging, MANIFEST_ASSET), 'utf8'));
      if (canonicalJson(embedded) !== canonicalJson(manifest)) throw new Error('Manifest im signierten Archiv stimmt nicht mit dem Release-Manifest überein.');
      const entry = safeEntryPath(staging, manifest.entry);
      if (!fs.statSync(entry).isFile()) throw new Error('Plugin-Einstiegspunkt fehlt im signierten Archiv.');
      return { repo, manifest, archive, signature: signatureBytes.toString('utf8'), fingerprint: verification.fingerprint, staging, release };
    } catch (error) {
      await fsp.rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  checkDependencies(manifest, updatingId = null) {
    for (const [id, range] of Object.entries(manifest.dependencies || {})) {
      const dependency = db.prepare('SELECT version, enabled FROM installed_plugins WHERE id = ?').get(id);
      if (!dependency || id === updatingId && !dependency.enabled) throw new Error(`Fehlende Plugin-Abhängigkeit: ${id} (${range}).`);
      if (!semver.satisfies(dependency.version, range)) throw new Error(`Plugin ${id} benötigt ${range}, installiert ist ${dependency.version}.`);
      if (!dependency.enabled) throw new Error(`Plugin-Abhängigkeit ${id} ist deaktiviert.`);
    }
  }

  async install(repoInput, { approvedCapabilities = [], autoUpdate = false } = {}) {
    const repo = githubRepoSlug(repoInput);
    const existing = db.prepare('SELECT * FROM installed_plugins WHERE repo = ?').get(repo);
    const wasEnabled = Boolean(existing?.enabled);
    const expectedKey = existing?.key_fingerprint || null;
    const verified = await this.verifiedRelease(repo, expectedKey);
    const { manifest } = verified;
    const approvalSet = [...new Set(approvedCapabilities)].sort();
    const requested = [...manifest.capabilities].sort();
    if (canonicalJson(approvalSet) !== canonicalJson(requested)) {
      await fsp.rm(verified.staging, { recursive: true, force: true });
      throw new Error('Die Installation benötigt eine explizite Freigabe aller angeforderten Plugin-Berechtigungen.');
    }
    try {
      if (existing && existing.id !== manifest.id) throw new Error('Ein Repository darf nur eine Plugin-ID verwalten.');
      if ((manifest.dependencies || {})[manifest.id]) throw new Error('Ein Plugin darf sich nicht selbst als Abhängigkeit aufführen.');
      this.checkDependencies(manifest, existing?.id || null);
    } catch (error) {
      await fsp.rm(verified.staging, { recursive: true, force: true });
      throw error;
    }
    if (existing && this.workers.has(existing.id)) await this.setEnabled(existing.id, false);
    const target = path.join(pluginsDir, manifest.id);
    const backup = `${target}.old-${crypto.randomUUID()}`;
    let movedOld = false;
    try {
      if (fs.existsSync(target)) { await fsp.rename(target, backup); movedOld = true; }
      await fsp.rename(verified.staging, target);
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO installed_plugins(id,repo,name,description,category,version,api_version,directory,
        enabled,auto_update,publisher_key,key_fingerprint,capabilities,dependencies,manifest_json,update_available,error,installed_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,NULL,NULL,?,?)
        ON CONFLICT(id) DO UPDATE SET repo=excluded.repo,name=excluded.name,description=excluded.description,
        category=excluded.category,version=excluded.version,api_version=excluded.api_version,directory=excluded.directory,
        enabled=0,auto_update=excluded.auto_update,publisher_key=excluded.publisher_key,key_fingerprint=excluded.key_fingerprint,
        capabilities=excluded.capabilities,dependencies=excluded.dependencies,manifest_json=excluded.manifest_json,
        update_available=NULL,error=NULL,updated_at=excluded.updated_at`)
        .run(manifest.id, repo, manifest.name, String(manifest.description || '').slice(0, 280), manifest.category,
          manifest.version, manifest.apiVersion, target, autoUpdate ? 1 : 0, manifest.signingPublicKey, verified.fingerprint,
          JSON.stringify(requested), JSON.stringify(manifest.dependencies || {}), JSON.stringify(manifest), now, now);
      if (movedOld) await fsp.rm(backup, { recursive: true, force: true });
      this.log(manifest.id, 'success', `Plugin ${manifest.name} v${manifest.version} wurde signaturgeprüft installiert${wasEnabled ? ' und wieder aktiviert' : ' und bleibt bis zur Aktivierung aus'}.`);
      this.broadcast({ type: 'plugins-refresh' });
      if (wasEnabled) await this.setEnabled(manifest.id, true);
      return this.get(manifest.id);
    } catch (error) {
      if (fs.existsSync(target)) await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
      if (movedOld && fs.existsSync(backup)) await fsp.rename(backup, target).catch(() => {});
      await fsp.rm(verified.staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  get(id) {
    return pluginRow(db.prepare('SELECT * FROM installed_plugins WHERE id = ?').get(id));
  }

  async setEnabled(id, enabled) {
    const row = db.prepare('SELECT * FROM installed_plugins WHERE id = ?').get(id);
    if (!row) throw new Error('Plugin nicht gefunden.');
    if (!enabled) {
      const child = this.workers.get(id);
      if (child) await this.stopWorker(id, child);
      db.prepare('UPDATE installed_plugins SET enabled=0,error=NULL,updated_at=? WHERE id=?').run(new Date().toISOString(), id);
      this.broadcast({ type: 'plugins-refresh' });
      return this.get(id);
    }
    const manifest = JSON.parse(row.manifest_json);
    this.checkDependencies(manifest, id);
    if (this.workers.has(id)) return this.get(id);
    const directory = row.directory;
    const entry = safeEntryPath(directory, manifest.entry);
    const worker = fork(workerPath, [directory, manifest.entry], {
      cwd: directory,
      env: { PATH: process.env.PATH || '', SYSTEMROOT: process.env.SYSTEMROOT || '', WINDIR: process.env.WINDIR || '', LANG: process.env.LANG || 'C.UTF-8', NODE_ENV: 'production' },
      execArgv: ['--permission', `--allow-fs-read=${directory}`],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true
    });
    const active = { child: worker, id, pending: new Map(), expectedStop: false };
    this.workers.set(id, active);
    worker.on('message', (message) => this.onWorkerMessage(id, message));
    worker.on('error', (error) => this.fail(id, error?.message));
    worker.on('exit', (code) => this.onWorkerExit(id, active, code));
    db.prepare('UPDATE installed_plugins SET enabled=1,error=NULL,updated_at=? WHERE id=?').run(new Date().toISOString(), id);
    this.log(id, 'info', 'Plugin-Prozess wurde mit eingeschränkten Node-Berechtigungen gestartet.');
    this.broadcast({ type: 'plugins-refresh' });
    return this.get(id);
  }

  async stopWorker(id, active) {
    active.expectedStop = true;
    for (const waiter of active.pending.values()) clearTimeout(waiter.timer);
    active.pending.clear();
    if (active.child.exitCode !== null) return;
    try { active.child.send({ type: 'deactivate' }); } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => { if (active.child.exitCode === null) active.child.kill(); }, 4000);
      active.child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }

  async uninstall(id) {
    const row = db.prepare('SELECT * FROM installed_plugins WHERE id = ?').get(id);
    if (!row) throw new Error('Plugin nicht gefunden.');
    const dependents = db.prepare("SELECT id FROM installed_plugins WHERE enabled = 1 AND dependencies LIKE ?").all(`%\"${id}\"%`);
    if (dependents.length) throw new Error(`Plugin wird von ${dependents.map((item) => item.id).join(', ')} benötigt.`);
    if (this.workers.has(id)) await this.setEnabled(id, false);
    db.prepare('DELETE FROM installed_plugins WHERE id = ?').run(id);
    await fsp.rm(row.directory, { recursive: true, force: true });
    this.broadcast({ type: 'plugins-refresh' });
  }

  onWorkerMessage(id, message) {
    const active = this.workers.get(id);
    if (!active || !message || typeof message !== 'object') return;
    if (message.type === 'request') this.handleRequest(id, active, message).catch((error) => {
      try { active.child.send({ type: 'response', id: message.id, error: sanitizeLogMessage(error.message) }); } catch {}
      this.log(id, 'warn', `API-Aufruf abgelehnt: ${error.message}`);
    });
    else if (message.type === 'log') this.log(id, message.level === 'warn' ? 'warn' : 'info', message.message);
    else if (message.type === 'error') this.fail(id, message.message);
    else if (message.type === 'activated') this.log(id, 'success', 'Plugin wurde aktiviert.');
    else if (message.type === 'event') this.dispatchEvent(message.name, message.data);
  }

  async handleRequest(pluginId, active, message) {
    const plugin = db.prepare('SELECT capabilities,enabled FROM installed_plugins WHERE id=?').get(pluginId);
    if (!plugin || !plugin.enabled) throw new Error('Plugin ist deaktiviert.');
    const capabilities = new Set(JSON.parse(plugin.capabilities));
    const needs = {
      'accounts.list': 'accounts.read', 'bots.start': 'bots.control', 'bots.stop': 'bots.control',
      'logs.read': 'logs.read', 'settings.read': 'settings.read', 'notifications.send': 'notifications.send',
      'storage.get': 'network.manage', 'storage.set': 'network.manage', 'network.run': 'network.manage',
      'network.assignAccount': 'network.manage'
    };
    const capability = needs[message.method];
    if (!capability || !capabilities.has(capability)) throw new Error('Plugin besitzt diese Berechtigung nicht.');
    let result;
    if (message.method === 'accounts.list') result = this.botManager.getAccounts().map((account) => ({
      id: account.id, alias: account.alias, playerName: account.playerName, status: account.status, afk: account.afk
    }));
    else if (message.method === 'bots.start') result = await this.botManager.start(String(message.payload?.accountId || ''));
    else if (message.method === 'bots.stop') result = await this.botManager.stop(String(message.payload?.accountId || ''));
    else if (message.method === 'logs.read') result = this.botManager.getLogs(String(message.payload?.accountId || ''), Number(message.payload?.limit) || 100);
    else if (message.method === 'settings.read') result = getSettings();
    else if (message.method === 'notifications.send') {
      const text = sanitizeLogMessage(message.payload?.text || '').trim();
      if (!text) throw new Error('Benachrichtigung ist leer.');
      result = true;
      this.broadcast({ type: 'plugin-notification', pluginId, text });
    } else if (message.method === 'storage.get') {
      const key = String(message.payload?.key || '').slice(0, 100);
      const row = db.prepare('SELECT value_json FROM plugin_storage WHERE plugin_id=? AND storage_key=?').get(pluginId, key);
      result = row ? JSON.parse(row.value_json) : null;
    } else if (message.method === 'storage.set') {
      const key = String(message.payload?.key || '').slice(0, 100);
      const value = JSON.stringify(message.payload?.value);
      if (!/^[a-zA-Z0-9._-]{1,100}$/.test(key) || value.length > 200000) throw new Error('Plugin-Speicherwert ist ungültig oder zu groß.');
      db.prepare(`INSERT INTO plugin_storage(plugin_id,storage_key,value_json,updated_at) VALUES(?,?,?,?) ON CONFLICT(plugin_id,storage_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`).run(pluginId, key, value, new Date().toISOString());
      result = true;
    } else if (message.method === 'network.run') {
      if (pluginId !== 'network-manager') throw new Error('Systemprozesse sind ausschließlich dem Network Manager erlaubt.');
      const operation = String(message.payload?.operation || '');
      const profileId = String(message.payload?.profileId || '');
      if (!/^[0-9a-f-]{36}$/i.test(profileId)) throw new Error('VPN-Profil-ID ist ungültig.');
      result = await networkManager.run(operation, profileId);
    } else if (message.method === 'network.assignAccount') {
      if (pluginId !== 'network-manager') throw new Error('Account-Zuweisungen sind ausschließlich dem Network Manager erlaubt.');
      const accountId = String(message.payload?.accountId || '');
      const profileId = message.payload?.profileId == null ? null : String(message.payload.profileId);
      if (!/^[0-9a-f-]{36}$/i.test(accountId) || profileId !== null && !/^[0-9a-f-]{36}$/i.test(profileId)) throw new Error('Account- oder VPN-Profil-ID ist ungültig.');
      if (this.botManager.children.has(accountId)) throw new Error('Stoppe den Bot zuerst, bevor du seine VPN-Zuweisung änderst.');
      result = await networkManager.assignNetworkExit(accountId, profileId);
      writeAudit({ action: 'plugin.network_assign', resource: accountId, detail: { pluginId, networkExitProfileId: profileId } });
    }
    active.child.send({ type: 'response', id: message.id, result });
  }

  dispatchEvent(name, data) {
    if (!['bot:status', 'bot:log'].includes(name)) return;
    for (const [id, active] of this.workers) {
      const plugin = db.prepare('SELECT capabilities FROM installed_plugins WHERE id=?').get(id);
      if (!plugin) continue;
      const permissions = new Set(JSON.parse(plugin.capabilities));
      if (name === 'bot:log' && !permissions.has('logs.read')) continue;
      if (name === 'bot:status' && !permissions.has('accounts.read')) continue;
      try { active.child.send({ type: 'event', name, data }); } catch {}
    }
  }

  async startEnabled() {
    const rows = db.prepare('SELECT id FROM installed_plugins WHERE enabled=1 ORDER BY category,name').all();
    for (const row of rows) {
      try { await this.setEnabled(row.id, true); }
      catch (error) { this.fail(row.id, error.message); }
    }
    this.updateTimer = setInterval(() => this.checkAutomaticUpdates().catch(() => {}), 6 * 60 * 60 * 1000);
    this.updateTimer.unref?.();
    await this.checkAutomaticUpdates();
  }

  async checkAutomaticUpdates() {
    const rows = db.prepare('SELECT * FROM installed_plugins WHERE auto_update=1').all();
    for (const row of rows) {
      if (this.locks.has(row.id)) continue;
      this.locks.add(row.id);
      try {
        const inspected = await this.inspect(row.repo);
        if (inspected.publisherChanged) throw new Error('Publisher-Schlüssel hat sich geändert; automatische Updates blockiert.');
        if (!inspected.updateAvailable) continue;
        const previousCapabilities = JSON.parse(row.capabilities);
        if (canonicalJson([...inspected.capabilities].sort()) !== canonicalJson([...previousCapabilities].sort())) {
          db.prepare('UPDATE installed_plugins SET update_available=?,error=? WHERE id=?').run(inspected.version, 'Berechtigungsänderung erfordert eine Owner-Freigabe.', row.id);
          this.log(row.id, 'warn', 'Update fordert andere Berechtigungen an und wartet auf Owner-Freigabe.');
          continue;
        }
        await this.install(row.repo, { approvedCapabilities: previousCapabilities, autoUpdate: true });
        this.log(row.id, 'success', `Automatisch auf Version ${inspected.version} aktualisiert.`);
      } catch (error) {
        this.fail(row.id, error.message);
      } finally { this.locks.delete(row.id); }
    }
    const installed = db.prepare('SELECT id,repo,version,key_fingerprint FROM installed_plugins').all();
    for (const row of installed) {
      try {
        const inspected = await this.inspect(row.repo);
        if (inspected.publisherChanged) throw new Error('Publisher-Schlüssel hat sich geändert.');
        db.prepare('UPDATE installed_plugins SET update_available=? WHERE id=?').run(inspected.updateAvailable ? inspected.version : null, row.id);
      } catch (error) {
        this.log(row.id, 'warn', `Updateprüfung fehlgeschlagen: ${error.message}`);
      }
    }
    this.broadcast({ type: 'plugins-refresh' });
  }

  fail(id, reason) {
    const safe = sanitizeLogMessage(reason || 'Unbekannter Plugin-Fehler.');
    db.prepare('UPDATE installed_plugins SET error=?,enabled=0,updated_at=? WHERE id=?').run(safe, new Date().toISOString(), id);
    const active = this.workers.get(id);
    if (active) {
      active.expectedStop = true;
      this.workers.delete(id);
      try { active.child.kill(); } catch {}
    }
    this.log(id, 'error', safe);
    this.broadcast({ type: 'plugins-refresh' });
  }

  onWorkerExit(id, active, code) {
    if (this.workers.get(id) !== active) return;
    this.workers.delete(id);
    for (const waiter of active.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Plugin-Prozess wurde beendet.'));
    }
    if (!active.expectedStop && code !== 0) this.fail(id, `Plugin-Prozess wurde unerwartet beendet (Code ${code ?? 'unbekannt'}).`);
  }

  async shutdown() {
    if (this.updateTimer) clearInterval(this.updateTimer);
    const active = [...this.workers.entries()];
    await Promise.all(active.map(([id, worker]) => this.stopWorker(id, worker)));
  }
}
