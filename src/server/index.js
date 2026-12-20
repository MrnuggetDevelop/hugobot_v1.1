import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { z } from 'zod';
import semver from 'semver';
import { BotManager } from '../bot/manager.js';
import { db, getSettings, updateSettings, dataDir, writeAudit, listAudit, closeDatabase } from '../database/store.js';
import { sanitizeLogMessage } from '../logging/safe-log.js';
import { hashPassword, verifyPassword, randomToken, tokenHash, validUsername } from '../auth/identity.js';
import { assertTokenEncryptionAvailable } from '../auth/secure-cache.js';
import { canAccessAccount, getUser, getUserWithPassword, isManagementRole, publicUser } from '../auth/access-control.js';
import { PluginManager } from '../plugins/manager.js';
import { networkManager } from '../network/manager.js';

const app = express();
const manager = new BotManager();
let startupReady = false;
let startupError = null;
const sessions = new Map();
const loginAttempts = new Map();
const clients = new Set();
const port = Number(process.env.PORT || 3000);
const bindAddress = process.env.BIND_ADDRESS || '127.0.0.1';
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const distDir = path.join(rootDir, 'dist');
const appVersion = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;
const production = process.env.NODE_ENV === 'production' || fs.existsSync(distDir);
const publicOrigin = process.env.PUBLIC_ORIGIN || '';
const originUrl = publicOrigin ? new URL(publicOrigin) : null;
const isLoopbackAddress = (address) => ['127.0.0.1', '::1', 'localhost'].includes(String(address || '').replace(/^::ffff:/, '').toLowerCase());
const remoteMode = !isLoopbackAddress(bindAddress);

if (remoteMode && (process.env.ENABLE_REMOTE !== 'true' || !originUrl || originUrl.protocol !== 'https:' || !process.env.TLS_CERT_FILE || !process.env.TLS_KEY_FILE)) {
  throw new Error('Remote-Bindung ist gesperrt. Setze ENABLE_REMOTE=true, PUBLIC_ORIGIN=https://… und TLS_CERT_FILE/TLS_KEY_FILE.');
}
if (originUrl && originUrl.protocol !== 'https:') throw new Error('PUBLIC_ORIGIN muss HTTPS verwenden.');

const server = remoteMode
  ? https.createServer({ cert: fs.readFileSync(process.env.TLS_CERT_FILE), key: fs.readFileSync(process.env.TLS_KEY_FILE), minVersion: 'TLSv1.2' }, app)
  : http.createServer(app);
const wsServer = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const cookieSecure = remoteMode;

function normalizedRemoteAddress(request) {
  return String(request.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function requestIsLocal(request) {
  const remote = normalizedRemoteAddress(request);
  const host = String(request.headers.host || '').split(':')[0].replace(/^\[|\]$/g, '').toLowerCase();
  return isLoopbackAddress(remote) && isLoopbackAddress(host);
}

function originAllowed(request, requireOrigin = false) {
  const origin = request.headers.origin;
  if (remoteMode) {
    if (requireOrigin && !origin) return false;
    if (origin && origin !== publicOrigin) return false;
    return String(request.headers.host || '').toLowerCase() === originUrl.host.toLowerCase() && request.socket.encrypted === true;
  }
  if (!requestIsLocal(request)) return false;
  if (!origin) return !requireOrigin;
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && isLoopbackAddress(url.hostname) && [String(port), '5173', ''].includes(url.port);
  } catch { return false; }
}

app.disable('x-powered-by');
app.use((request, response, next) => {
  const requireOrigin = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
  if (!originAllowed(request, requireOrigin)) return response.status(403).json({ error: 'Ursprung oder Verbindung ist nicht zugelassen.' });
  next();
});
app.use(helmet({
  contentSecurityPolicy: production ? {
    directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'], connectSrc: ["'self'", ...(remoteMode ? [originUrl.origin.replace('https:', 'wss:')] : ['ws://127.0.0.1:*', 'ws://localhost:*'])],
      objectSrc: ["'none'"], baseUri: ["'self'"], frameAncestors: ["'none'"]
    }
  } : false,
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'no-referrer' }
}));
app.use(express.json({ limit: '32kb' }));

function cookieMap(request) {
  const cookies = {};
  for (const part of String(request.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    try { cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim()); } catch {}
  }
  return cookies;
}

function cookieHeader(name, value, maxAge) {
  return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${cookieSecure ? '; Secure' : ''}`;
}

function setCookies(response, deviceSecret, sessionToken = null) {
  const headers = [cookieHeader('hugo_device', deviceSecret, 31536000)];
  if (sessionToken) headers.push(cookieHeader('hugo_session', sessionToken, 43200));
  response.setHeader('Set-Cookie', headers);
}

function clearCookies(response) {
  response.setHeader('Set-Cookie', [cookieHeader('hugo_session', '', 0), cookieHeader('hugo_device', '', 0)]);
}

function sessionIdentity(request) {
  const cookies = cookieMap(request);
  if (!cookies.hugo_session) return null;
  const digest = tokenHash(cookies.hugo_session);
  let cached = sessions.get(digest);
  const now = Date.now();
  if (cached && cached.cacheUntil > now) return cached.identity;
  const row = db.prepare(`SELECT s.token_hash AS sessionHash,s.device_id AS deviceId,s.expires_at AS expiresAt,
    d.approved,d.revoked_at AS deviceRevoked,u.id,u.username,u.display_name AS displayName,u.role,u.disabled,u.created_at AS createdAt
    FROM sessions s JOIN devices d ON d.id=s.device_id JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.revoked_at IS NULL`).get(digest);
  if (!row || row.deviceRevoked || !row.approved || row.disabled || Date.parse(row.expiresAt) <= now) {
    sessions.delete(digest);
    return null;
  }
  const identity = { user: publicUser(row), deviceId: row.deviceId, sessionHash: row.sessionHash };
  if (!cached || now - cached.lastTouch > 2 * 60 * 1000) {
    const timestamp = new Date(now).toISOString();
    db.prepare('UPDATE sessions SET last_seen_at=?,expires_at=? WHERE token_hash=?').run(timestamp, new Date(now + 12 * 60 * 60 * 1000).toISOString(), digest);
    db.prepare('UPDATE devices SET last_seen_at=? WHERE id=?').run(timestamp, row.deviceId);
  }
  sessions.set(digest, { identity, cacheUntil: now + 30_000, lastTouch: now });
  return identity;
}

function pendingDevice(request) {
  const token = cookieMap(request).hugo_device;
  if (!token) return null;
  const hash = tokenHash(token);
  const row = db.prepare(`SELECT d.id,d.label,d.created_at AS createdAt,u.username FROM devices d
    JOIN users u ON u.id=d.user_id WHERE d.secret_hash=? AND d.approved=0 AND d.revoked_at IS NULL`).get(hash);
  return row || null;
}

function authConfigured() {
  return Boolean(db.prepare('SELECT 1 FROM users LIMIT 1').get());
}

function authStatus(request) {
  const identity = sessionIdentity(request);
  return {
    setupRequired: !authConfigured(),
    setupKeyRequired: remoteMode && !authConfigured(),
    remoteAccess: remoteMode,
    authenticated: Boolean(identity),
    user: identity?.user || null,
    devicePending: identity ? null : pendingDevice(request)
  };
}

function audit(request, action, resource = null, detail = {}) {
  const identity = request.identity || sessionIdentity(request);
  writeAudit({ userId: identity?.user.id || null, deviceId: identity?.deviceId || null, action, resource,
    detail, ipAddress: normalizedRemoteAddress(request) });
}

function startSession(response, user, request, device = null, firstOwnerEnrollment = false) {
  const cookies = cookieMap(request);
  let presented = cookies.hugo_device || randomToken();
  let secretHash = tokenHash(presented);
  const timestamp = new Date().toISOString();
  let record = device || db.prepare('SELECT * FROM devices WHERE secret_hash=? AND user_id=? AND revoked_at IS NULL').get(secretHash, user.id);
  if (!record) {
    if (db.prepare('SELECT 1 FROM devices WHERE secret_hash=?').get(secretHash)) {
      presented = randomToken();
      secretHash = tokenHash(presented);
    }
    const firstLocalLegacyDevice = user.role === 'owner' && (firstOwnerEnrollment || requestIsLocal(request)) && !db.prepare('SELECT 1 FROM devices WHERE user_id=? AND approved=1 AND revoked_at IS NULL').get(user.id);
    const id = crypto.randomUUID();
    db.prepare(`INSERT INTO devices(id,user_id,secret_hash,label,approved,approved_by,created_at,last_seen_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(id, user.id, secretHash, String(request.body?.deviceLabel || 'Browsergerät').slice(0, 80), firstLocalLegacyDevice ? 1 : 0, firstLocalLegacyDevice ? user.id : null, timestamp, timestamp);
    record = db.prepare('SELECT * FROM devices WHERE id=?').get(id);
  }
  if (!record.approved && user.role === 'owner' && requestIsLocal(request)) {
    db.prepare('UPDATE devices SET approved=1,approved_by=? WHERE id=?').run(user.id, record.id);
    record = db.prepare('SELECT * FROM devices WHERE id=?').get(record.id);
  }
  setCookies(response, presented);
  if (!record.approved) return { authenticated: false, deviceId: record.id, devicePending: { id: record.id, label: record.label } };
  const token = randomToken();
  const digest = tokenHash(token);
  db.prepare('INSERT INTO sessions(token_hash,user_id,device_id,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?)')
    .run(digest, user.id, record.id, timestamp, timestamp, new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString());
  response.setHeader('Set-Cookie', [cookieHeader('hugo_device', presented, 31536000), cookieHeader('hugo_session', token, 43200)]);
  sessions.delete(digest);
  return { authenticated: true, user: publicUser(user), deviceId: record.id };
}

function attemptAllowed(request) {
  const key = normalizedRemoteAddress(request);
  const recent = (loginAttempts.get(key) || []).filter((time) => Date.now() - time < 10 * 60 * 1000);
  loginAttempts.set(key, recent);
  return recent.length < 8;
}

function recordFailedAttempt(request) {
  const key = normalizedRemoteAddress(request);
  const recent = (loginAttempts.get(key) || []).filter((time) => Date.now() - time < 10 * 60 * 1000);
  recent.push(Date.now());
  loginAttempts.set(key, recent);
}

function requireAuth(request, response, next) {
  const identity = sessionIdentity(request);
  if (!identity) return response.status(authConfigured() ? 401 : 428).json({ error: authConfigured() ? 'Bitte melde dich erneut an.' : 'Bitte zuerst den Owner-Zugang einrichten.' });
  request.identity = identity;
  request.user = identity.user;
  next();
}

function requireManagement(request, response, next) {
  if (!isManagementRole(request.user)) return response.status(403).json({ error: 'Für diese Aktion ist eine Admin-Rolle erforderlich.' });
  next();
}

function requireOwner(request, response, next) {
  if (request.user?.role !== 'owner') return response.status(403).json({ error: 'Nur der Owner darf Plugins und privilegierte Einstellungen verwalten.' });
  next();
}

function accountAccess(action, idParameter = 'id') {
  return (request, response, next) => {
    const id = request.params[idParameter];
    if (!manager.getAccount(id)) return response.status(404).json({ error: 'Konto nicht gefunden.' });
    if (!canAccessAccount(request.user, id, action)) return response.status(403).json({ error: 'Für diesen Account fehlt die erforderliche Freigabe.' });
    next();
  };
}

function safeAccount(account, user) {
  if (isManagementRole(user)) return account;
  const { pendingAuth, ...publicAccount } = account;
  return publicAccount;
}

function calculateMetrics(accounts) {
  const cpus = os.cpus();
  const systemTotal = cpus.reduce((sum, cpu) => sum + Object.values(cpu.times).reduce((a, b) => a + b, 0), 0);
  const systemIdle = cpus.reduce((sum, cpu) => sum + cpu.times.idle, 0);
  if (!calculateMetrics.previous) calculateMetrics.previous = { systemTotal, systemIdle };
  const previous = calculateMetrics.previous;
  const totalDelta = systemTotal - previous.systemTotal;
  const idleDelta = systemIdle - previous.systemIdle;
  calculateMetrics.previous = { systemTotal, systemIdle };
  return {
    cpuPercent: totalDelta > 0 ? Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100)) : 0,
    ramPercent: (1 - os.freemem() / os.totalmem()) * 100,
    ramUsedBytes: os.totalmem() - os.freemem(), ramTotalBytes: os.totalmem(),
    processRssBytes: process.memoryUsage().rss, processHeapBytes: process.memoryUsage().heapUsed,
    accountCount: accounts.length,
    activeBots: accounts.filter((account) => ['authenticating', 'connecting', 'online'].includes(account.status)).length,
    offlineBots: accounts.filter((account) => ['offline', 'error'].includes(account.status)).length,
    afkTotalMs: accounts.reduce((sum, account) => sum + account.afkDurationMs, 0), updatedAt: Date.now()
  };
}

function publicAccounts(user) {
  return manager.getAccounts().filter((account) => canAccessAccount(user, account.id, 'read')).map((account) => ({
    ...safeAccount(account, user),
    permissions: {
      canRead: canAccessAccount(user, account.id, 'read'),
      canLogs: canAccessAccount(user, account.id, 'logs'),
      canStart: canAccessAccount(user, account.id, 'start'),
      canStop: canAccessAccount(user, account.id, 'stop'),
      canDelete: isManagementRole(user)
    }
  }));
}

function broadcast(payload, permission = 'read', accountId = null) {
  const data = JSON.stringify(payload);
  for (const entry of clients) {
    if (entry.socket.readyState !== WebSocket.OPEN) continue;
    if (!accountId || canAccessAccount(entry.user, accountId, permission)) entry.socket.send(data);
  }
}

const pluginManager = new PluginManager({ botManager: manager, broadcast: (payload) => broadcast(payload, 'read') });
manager.on('change', () => broadcast({ type: 'refresh' }));
manager.on('log', (payload) => {
  broadcast({ type: 'log', ...payload }, 'logs', payload.accountId);
  pluginManager.dispatchEvent('bot:log', payload);
});
manager.on('auth-code', (payload) => {
  for (const entry of clients) if (isManagementRole(entry.user) && entry.socket.readyState === WebSocket.OPEN) entry.socket.send(JSON.stringify({ type: 'auth-code', ...payload }));
});
manager.on('change', () => pluginManager.dispatchEvent('bot:status', manager.getAccounts().map(({ id, alias, playerName, status, afk }) => ({ id, alias, playerName, status, afk }))));

app.get('/api/health/ready', (request, response) => response.status(startupReady ? 200 : 503).json({
  ready: startupReady,
  service: 'HugoSMP Bot Launcher',
  ...(startupError ? { error: startupError } : {})
}));
app.get('/docs/plugin-api.md', (request, response) => response.sendFile(path.join(rootDir, 'docs', 'plugin-api.md')));
app.post('/api/launcher/shutdown', (request, response) => {
  const expected = process.env.HUGO_LAUNCHER_KEY || '';
  const provided = String(request.headers['x-hugo-launcher-key'] || '');
  const matches = expected && provided.length === expected.length && crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
  if (!matches || !isLoopbackAddress(normalizedRemoteAddress(request))) return response.status(403).json({ error: 'Launchersteuerung ist nicht freigegeben.' });
  response.json({ stopping: true });
  setTimeout(() => shutdown('launcher-stop'), 100).unref?.();
});
app.get('/api/auth/status', (request, response) => response.json(authStatus(request)));

app.post('/api/auth/setup', async (request, response, next) => {
  try {
    if (authConfigured()) return response.status(409).json({ error: 'Der Owner-Zugang ist bereits eingerichtet.' });
    const parsed = z.object({ username: z.string().default('owner'), displayName: z.string().trim().min(1).max(64).default('Owner'), password: z.string().min(12).max(128), setupKey: z.string().max(128).optional(), deviceLabel: z.string().max(80).optional() }).safeParse(request.body);
    if (!parsed.success || !validUsername(parsed.data?.username || 'owner')) return response.status(400).json({ error: 'Benutzername muss 3–32 Zeichen lang sein; der Zugangscode braucht mindestens 12 Zeichen.' });
    await assertTokenEncryptionAvailable();
    const credentials = hashPassword(parsed.data.password);
    const user = { id: crypto.randomUUID(), username: parsed.data.username, displayName: parsed.data.displayName, role: 'owner', disabled: 0, createdAt: new Date().toISOString() };
    const createOwner = db.transaction(() => {
      if (authConfigured()) return 'configured';
      if (remoteMode) {
        const stored = db.prepare("SELECT value FROM settings WHERE key='owner_setup_key_hash'").get()?.value || '';
        const submitted = parsed.data.setupKey ? tokenHash(parsed.data.setupKey) : '';
        const valid = stored.length === submitted.length && stored.length > 0 && crypto.timingSafeEqual(Buffer.from(stored), Buffer.from(submitted));
        if (!valid) return 'setup-key';
      }
      db.prepare(`INSERT INTO users(id,username,display_name,password_salt,password_hash,role,created_at)
        VALUES(?,?,?,?,?,'owner',?)`).run(user.id, user.username, user.displayName, credentials.salt, credentials.hash, user.createdAt);
      if (remoteMode) db.prepare("DELETE FROM settings WHERE key='owner_setup_key_hash'").run();
      return 'created';
    });
    const outcome = createOwner();
    if (outcome === 'configured') return response.status(409).json({ error: 'Der Owner-Zugang ist bereits eingerichtet.' });
    if (outcome === 'setup-key') return response.status(403).json({ error: 'Der einmalige Owner-Einrichtungsschlüssel ist falsch.' });
    const result = startSession(response, user, request, null, true);
    request.identity = { user: publicUser(user), deviceId: result.deviceId };
    audit(request, 'auth.owner_setup');
    try { fs.unlinkSync(path.join(dataDir, 'owner-setup.key')); } catch {}
    const { deviceId, ...publicResult } = result;
    response.status(201).json(publicResult);
  } catch (error) { next(error); }
});

app.post('/api/auth/login', async (request, response, next) => {
  try {
    if (!authConfigured()) return response.status(428).json({ error: 'Bitte zuerst den Owner-Zugang einrichten.' });
    if (!attemptAllowed(request)) return response.status(429).json({ error: 'Zu viele Versuche. Bitte warte zehn Minuten.' });
    const parsed = z.object({ username: z.string().min(1).max(32), password: z.string().min(1).max(128), deviceLabel: z.string().max(80).optional() }).safeParse(request.body);
    const record = parsed.success ? getUserWithPassword(parsed.data.username) : null;
    const verified = record && !record.disabled && verifyPassword(parsed.data.password, record.passwordSalt, record.passwordHash);
    if (!verified) {
      recordFailedAttempt(request);
      audit(request, 'auth.login_failed', null, { username: parsed.data?.username?.slice(0, 32) || '' });
      return response.status(401).json({ error: 'Benutzername oder Zugangscode ist falsch.' });
    }
    loginAttempts.delete(normalizedRemoteAddress(request));
    const result = startSession(response, record, request);
    request.identity = { user: publicUser(record), deviceId: result.deviceId };
    audit(request, result.authenticated ? 'auth.login' : 'auth.device_pending');
    const { deviceId, ...publicResult } = result;
    response.json(publicResult);
  } catch (error) { next(error); }
});

app.post('/api/auth/register', (request, response, next) => {
  try {
    const parsed = z.object({ invite: z.string().min(32).max(128), username: z.string(), displayName: z.string().trim().min(1).max(64), password: z.string().min(12).max(128), deviceLabel: z.string().max(80).optional() }).safeParse(request.body);
    if (!parsed.success || !validUsername(parsed.data?.username || '')) return response.status(400).json({ error: 'Bitte gültigen Benutzernamen und mindestens 12 Zeichen langen Zugangscode angeben.' });
    const invitation = db.prepare('SELECT * FROM invitations WHERE token_hash=? AND redeemed_at IS NULL AND expires_at>?').get(tokenHash(parsed.data.invite), new Date().toISOString());
    if (!invitation) return response.status(400).json({ error: 'Einladung ist ungültig oder abgelaufen.' });
    if (db.prepare('SELECT 1 FROM users WHERE username=? COLLATE NOCASE').get(parsed.data.username)) return response.status(409).json({ error: 'Dieser Benutzername ist bereits vergeben.' });
    const created = new Date().toISOString();
    const userId = crypto.randomUUID();
    const credentials = hashPassword(parsed.data.password);
    const transaction = db.transaction(() => {
      db.prepare(`INSERT INTO users(id,username,display_name,password_salt,password_hash,role,created_at,created_by)
        VALUES(?,?,?,?,?,?,?,?)`).run(userId, parsed.data.username, parsed.data.displayName, credentials.salt, credentials.hash, invitation.role, created, invitation.created_by);
      const scopes = JSON.parse(invitation.account_scope || '[]');
      const grant = db.prepare(`INSERT INTO account_permissions(user_id,account_id,can_read,can_logs,can_start,can_stop,granted_by,updated_at) VALUES(?,?,?,?,?,?,?,?)`);
      for (const accountId of scopes) grant.run(userId, accountId, 1, 1, invitation.role === 'operator' ? 1 : 0, invitation.role === 'operator' ? 1 : 0, invitation.created_by, created);
      db.prepare('UPDATE invitations SET redeemed_at=? WHERE token_hash=?').run(created, invitation.token_hash);
    });
    transaction();
    const user = getUser(userId);
    const result = startSession(response, user, request);
    request.identity = { user, deviceId: result.deviceId };
    audit(request, 'auth.register', userId, { role: user.role });
    const { deviceId, ...publicResult } = result;
    response.status(201).json(publicResult);
  } catch (error) { next(error); }
});

app.post('/api/auth/logout', (request, response) => {
  const identity = sessionIdentity(request);
  if (identity) {
    db.prepare('UPDATE sessions SET revoked_at=? WHERE token_hash=?').run(new Date().toISOString(), identity.sessionHash);
    sessions.delete(identity.sessionHash);
    audit({ ...request, identity }, 'auth.logout');
    for (const entry of clients) if (entry.identity.sessionHash === identity.sessionHash) entry.socket.close(1000, 'Logged out');
  }
  clearCookies(response);
  response.json({ authenticated: false });
});

const api = express.Router();
api.use(requireAuth);

api.get('/me', (request, response) => response.json({ user: request.user }));
api.get('/state', (request, response) => {
  const accounts = publicAccounts(request.user);
  response.json({ accounts, settings: getSettings(), metrics: calculateMetrics(accounts), deployment: { remoteAccess: remoteMode }, permissions: { management: isManagementRole(request.user), owner: request.user.role === 'owner' } });
});

api.patch('/settings', requireManagement, (request, response) => {
  const schema = z.object({ serverHost: z.string().trim().min(1).max(253).optional(), serverPort: z.number().int().min(1).max(65535).optional(), githubRepository: z.string().trim().max(180).optional() }).refine((value) => Object.keys(value).length > 0);
  const parsed = schema.safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ error: 'Bitte gültige Einstellungen angeben.' });
  let host;
  if (parsed.data.serverHost !== undefined) {
    host = parsed.data.serverHost.replace(/\.$/, '').toLowerCase();
    if (/[\s/@?#]/.test(host) || (!isIP(host) && !domainToASCII(host))) return response.status(400).json({ error: 'Die Serveradresse ist ungültig. Gib nur Hostname oder IP ein.' });
    if (!isIP(host) && !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domainToASCII(host))) return response.status(400).json({ error: 'Die Serveradresse ist ungültig. Gib nur Hostname oder IP ein.' });
  }
  const repository = parsed.data.githubRepository;
  if (repository !== undefined && repository && !/^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.?)$/.test(repository)) return response.status(400).json({ error: 'GitHub-Quelle muss owner/repo lauten.' });
  const settings = updateSettings({ serverHost: host, serverPort: parsed.data.serverPort, githubRepository: repository });
  audit(request, 'settings.update', 'settings', { serverHost: host, serverPort: parsed.data.serverPort, githubRepository: repository ? '[configured]' : undefined });
  response.json({ settings, note: 'Die Änderung gilt für neu gestartete Bots.' });
});

api.post('/accounts', requireManagement, (request, response) => {
  if (Object.keys(request.body || {}).length) return response.status(400).json({ error: 'Microsoft-Konten werden über die Microsoft-Anmeldung hinzugefügt.' });
  const account = manager.addAccount();
  audit(request, 'account.create', account.id);
  audit(request, 'account.microsoft_auth.start', account.id);
  response.status(202).json({ account, message: 'Microsoft-Gerätecode-Anmeldung gestartet.' });
});

api.post('/accounts/start-all', async (request, response, next) => {
  try {
    const accounts = manager.getAccounts().filter((account) => canAccessAccount(request.user, account.id, 'start'));
    if (!accounts.length) return response.status(403).json({ error: 'Kein Account ist zum Starten freigegeben.' });
    await Promise.all(accounts.map(({ id }) => manager.start(id)));
    audit(request, 'bot.start_all', null, { count: accounts.length });
    response.json({ accounts: publicAccounts(request.user) });
  } catch (error) { next(error); }
});

api.post('/accounts/stop-all', async (request, response, next) => {
  try {
    const accounts = manager.getAccounts().filter((account) => canAccessAccount(request.user, account.id, 'stop'));
    if (!accounts.length) return response.status(403).json({ error: 'Kein Account ist zum Stoppen freigegeben.' });
    await Promise.all(accounts.map(({ id }) => manager.stop(id)));
    audit(request, 'bot.stop_all', null, { count: accounts.length });
    response.json({ accounts: publicAccounts(request.user) });
  } catch (error) { next(error); }
});

api.patch('/accounts/:id/network', requireOwner, async (request, response, next) => {
  try {
    const parsed = z.object({ vpnProfileId: z.string().uuid().nullable() }).safeParse(request.body);
    if (!parsed.success) return response.status(400).json({ error: 'VPN-Zuweisung ist ungültig.' });
    const account = db.prepare('SELECT desired_online FROM accounts WHERE id=?').get(request.params.id);
    if (!account) return response.status(404).json({ error: 'Konto nicht gefunden.' });
    if (account.desired_online || manager.children.has(request.params.id)) return response.status(409).json({ error: 'Stoppe den Bot zuerst, bevor du seine VPN-Zuweisung änderst.' });
    await networkManager.assignAccount(request.params.id, parsed.data.vpnProfileId);
    audit(request, 'account.network_profile', request.params.id, { vpnProfileId: parsed.data.vpnProfileId });
    response.json({ account: safeAccount(manager.getAccount(request.params.id), request.user) });
  } catch (error) { next(error); }
});

api.patch('/accounts/:id/network-exit', requireOwner, async (request, response, next) => {
  try {
    const parsed = z.object({ networkExitProfileId: z.string().uuid().nullable() }).safeParse(request.body);
    if (!parsed.success) return response.status(400).json({ error: 'Network-Exit-Zuweisung ist ungültig.' });
    const account = db.prepare('SELECT desired_online FROM accounts WHERE id=?').get(request.params.id);
    if (!account) return response.status(404).json({ error: 'Konto nicht gefunden.' });
    if (account.desired_online || manager.children.has(request.params.id)) return response.status(409).json({ error: 'Stoppe den Bot zuerst, bevor du seinen Network Exit änderst.' });
    await networkManager.assignNetworkExit(request.params.id, parsed.data.networkExitProfileId);
    audit(request, 'account.network_exit', request.params.id, { networkExitProfileId: parsed.data.networkExitProfileId });
    response.json({ account: safeAccount(manager.getAccount(request.params.id), request.user) });
  } catch (error) { next(error); }
});

api.post('/accounts/:id/start', accountAccess('start'), async (request, response, next) => {
  try { const account = await manager.start(request.params.id); audit(request, 'bot.start', request.params.id); response.json({ account: safeAccount(account, request.user) }); } catch (error) { next(error); }
});
api.post('/accounts/:id/stop', accountAccess('stop'), async (request, response, next) => {
  try { const account = await manager.stop(request.params.id); audit(request, 'bot.stop', request.params.id); response.json({ account: safeAccount(account, request.user) }); } catch (error) { next(error); }
});
api.post('/accounts/:id/reconnect', accountAccess('start'), accountAccess('stop'), async (request, response, next) => {
  try { const account = await manager.reconnect(request.params.id); audit(request, 'bot.reconnect', request.params.id); response.json({ account: safeAccount(account, request.user) }); } catch (error) { next(error); }
});
api.get('/accounts/:id/logs', accountAccess('logs'), (request, response) => response.json({ logs: manager.getLogs(request.params.id, Number(request.query.limit) || 100) }));
api.delete('/accounts/:id', requireManagement, async (request, response, next) => {
  try {
    if (!manager.getAccount(request.params.id)) return response.status(404).json({ error: 'Konto nicht gefunden.' });
    await manager.deleteAccount(request.params.id);
    audit(request, 'account.delete', request.params.id);
    response.status(204).end();
  } catch (error) { next(error); }
});

api.get('/team/users', requireManagement, (request, response) => response.json({ users: db.prepare(`SELECT id,username,display_name AS displayName,role,disabled,created_at AS createdAt FROM users ORDER BY created_at`).all().map(publicUser) }));
api.patch('/team/users/:id', requireManagement, (request, response) => {
  const target = getUser(request.params.id);
  if (!target) return response.status(404).json({ error: 'Benutzer nicht gefunden.' });
  if (target.role === 'owner' || request.user.id === target.id) return response.status(403).json({ error: 'Owner und das eigene Konto können hier nicht geändert werden.' });
  const parsed = z.object({ role: z.enum(['admin', 'operator', 'viewer']).optional(), disabled: z.boolean().optional() }).refine((data) => Object.keys(data).length > 0).safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ error: 'Änderung ist ungültig.' });
  if (parsed.data.role === 'admin' && request.user.role !== 'owner') return response.status(403).json({ error: 'Nur der Owner kann Admin-Rechte vergeben.' });
  db.prepare('UPDATE users SET role=COALESCE(?,role),disabled=COALESCE(?,disabled) WHERE id=?').run(parsed.data.role || null, parsed.data.disabled === undefined ? null : Number(parsed.data.disabled), target.id);
  if (parsed.data.role !== undefined || parsed.data.disabled !== undefined) {
    db.prepare('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(new Date().toISOString(), target.id);
    for (const entry of clients) if (entry.user.id === target.id) entry.socket.close(1008, 'User access changed');
  }
  audit(request, 'team.user_update', target.id, parsed.data);
  response.json({ user: getUser(target.id) });
});

api.post('/team/invitations', requireManagement, (request, response) => {
  const parsed = z.object({ role: z.enum(['admin', 'operator', 'viewer']), accountIds: z.array(z.string().uuid()).max(200).default([]), expiresInHours: z.number().int().min(1).max(168).default(24) }).safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ error: 'Einladung ist ungültig.' });
  if (parsed.data.role === 'admin' && request.user.role !== 'owner') return response.status(403).json({ error: 'Nur der Owner kann Admin-Einladungen ausstellen.' });
  if (parsed.data.role !== 'admin' && parsed.data.accountIds.length === 0) return response.status(400).json({ error: 'Wähle mindestens einen Account für Operator oder Viewer.' });
  const existing = new Set(manager.getAccounts().map((account) => account.id));
  if (parsed.data.accountIds.some((id) => !existing.has(id))) return response.status(400).json({ error: 'Ein Account wurde nicht gefunden.' });
  const token = randomToken();
  const created = new Date();
  db.prepare(`INSERT INTO invitations(token_hash,role,account_scope,created_by,created_at,expires_at)
    VALUES(?,?,?,?,?,?)`).run(tokenHash(token), parsed.data.role, JSON.stringify(parsed.data.accountIds), request.user.id, created.toISOString(), new Date(created.getTime() + parsed.data.expiresInHours * 3600000).toISOString());
  audit(request, 'team.invitation_create', null, { role: parsed.data.role, accountCount: parsed.data.accountIds.length, expiresInHours: parsed.data.expiresInHours });
  response.status(201).json({ invite: token, expiresAt: new Date(created.getTime() + parsed.data.expiresInHours * 3600000).toISOString() });
});

api.get('/team/devices', requireManagement, (request, response) => {
  const devices = db.prepare(`SELECT d.id,d.user_id AS userId,u.username,d.label,d.approved,d.created_at AS createdAt,d.last_seen_at AS lastSeenAt,d.revoked_at AS revokedAt
    FROM devices d JOIN users u ON u.id=d.user_id ORDER BY d.created_at DESC`).all().map((device) => ({ ...device, approved: Boolean(device.approved) }));
  response.json({ devices });
});
api.patch('/team/devices/:id', requireManagement, (request, response) => {
  const parsed = z.object({ approved: z.boolean(), revoked: z.boolean().optional() }).safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ error: 'Geräteänderung ist ungültig.' });
  const device = db.prepare('SELECT * FROM devices WHERE id=?').get(request.params.id);
  if (!device) return response.status(404).json({ error: 'Gerät nicht gefunden.' });
  const now = new Date().toISOString();
  if (parsed.data.revoked) {
    db.prepare('UPDATE devices SET approved=0,revoked_at=? WHERE id=?').run(now, device.id);
    db.prepare('UPDATE sessions SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL').run(now, device.id);
  } else {
    db.prepare('UPDATE devices SET approved=?,approved_by=?,revoked_at=NULL WHERE id=?').run(Number(parsed.data.approved), request.user.id, device.id);
    if (!parsed.data.approved) db.prepare('UPDATE sessions SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL').run(now, device.id);
  }
  for (const session of db.prepare('SELECT token_hash FROM sessions WHERE device_id=?').all(device.id)) sessions.delete(session.token_hash);
  for (const entry of clients) if (entry.identity.deviceId === device.id && (!parsed.data.approved || parsed.data.revoked)) entry.socket.close(1008, 'Device approval changed');
  audit(request, parsed.data.revoked ? 'team.device_revoke' : parsed.data.approved ? 'team.device_approve' : 'team.device_unapprove', device.id, { userId: device.user_id });
  response.json({ ok: true });
});

api.get('/team/permissions', requireManagement, (request, response) => {
  const permissions = db.prepare(`SELECT p.user_id AS userId,u.username,p.account_id AS accountId,a.alias,
    p.can_read AS canRead,p.can_logs AS canLogs,p.can_start AS canStart,p.can_stop AS canStop,p.updated_at AS updatedAt
    FROM account_permissions p JOIN users u ON u.id=p.user_id JOIN accounts a ON a.id=p.account_id ORDER BY u.username,a.alias`).all()
    .map((item) => ({ ...item, canRead: Boolean(item.canRead), canLogs: Boolean(item.canLogs), canStart: Boolean(item.canStart), canStop: Boolean(item.canStop) }));
  response.json({ permissions });
});
api.put('/team/permissions/:userId/:accountId', requireManagement, (request, response) => {
  const user = getUser(request.params.userId);
  if (!user || isManagementRole(user)) return response.status(400).json({ error: 'Nur Operator- oder Viewer-Berechtigungen können hier geändert werden.' });
  if (!db.prepare('SELECT 1 FROM accounts WHERE id=?').get(request.params.accountId)) return response.status(404).json({ error: 'Konto nicht gefunden.' });
  const parsed = z.object({ canRead: z.boolean(), canLogs: z.boolean(), canStart: z.boolean(), canStop: z.boolean() }).safeParse(request.body);
  if (!parsed.success || parsed.data.canLogs && !parsed.data.canRead || user.role === 'viewer' && (parsed.data.canStart || parsed.data.canStop)) return response.status(400).json({ error: 'Berechtigungskombination ist ungültig.' });
  const now = new Date().toISOString();
  if (!parsed.data.canRead && !parsed.data.canLogs && !parsed.data.canStart && !parsed.data.canStop) db.prepare('DELETE FROM account_permissions WHERE user_id=? AND account_id=?').run(user.id, request.params.accountId);
  else db.prepare(`INSERT INTO account_permissions(user_id,account_id,can_read,can_logs,can_start,can_stop,granted_by,updated_at) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id,account_id) DO UPDATE SET can_read=excluded.can_read,can_logs=excluded.can_logs,can_start=excluded.can_start,can_stop=excluded.can_stop,granted_by=excluded.granted_by,updated_at=excluded.updated_at`)
    .run(user.id, request.params.accountId, Number(parsed.data.canRead), Number(parsed.data.canLogs), Number(parsed.data.canStart), Number(parsed.data.canStop), request.user.id, now);
  audit(request, 'team.permission_update', request.params.accountId, { userId: user.id, ...parsed.data });
  response.json({ ok: true });
});
api.get('/team/audit', requireManagement, (request, response) => response.json({ logs: listAudit(Number(request.query.limit) || 100) }));

api.get('/plugins', requireOwner, (request, response) => response.json({ plugins: pluginManager.list() }));
api.get('/network', requireOwner, async (request, response, next) => { try { response.json({ ...(await networkManager.list({includeInterfaces:request.query.interfaces!=='false'})), components: await networkManager.components() }); } catch(e) { next(e); } });
api.post('/network/import-local', requireOwner, async (request,response,next)=>{try{const result=await networkManager.importLocalConfigs();writeAudit({userId:request.user.id,action:'network.import_local',detail:{found:result.found,imported:result.imported.length,skipped:result.skipped.length}});response.json({result});}catch(e){next(e);}});
api.post('/network/profiles/:id/public-ip', requireOwner, async (request,response,next)=>{try{const input=z.object({family:z.enum(['ipv4','ipv6']).default('ipv4')}).parse(request.body);response.json({result:await networkManager.publicIp(request.params.id,input)});}catch(e){next(e);}});
api.post('/network/profiles', requireOwner, async (request, response, next) => { try { const p=z.object({name:z.string().min(1).max(48),protocol:z.enum(['wireguard','openvpn']),configPath:z.string().min(1).max(500),location:z.string().max(80).optional()}).parse(request.body);response.status(201).json({profile:await networkManager.add(p)}); } catch(e) { next(e); } });
api.patch('/network/profiles/:id/interface', requireOwner, async (request,response,next)=>{try{const parsed=z.object({interfaceAlias:z.string().min(1).max(128).nullable()}).safeParse(request.body);if(!parsed.success)return response.status(400).json({error:'VPN-Netzwerkadapter ist ungültig.'});const profile=await networkManager.setInterface(request.params.id,parsed.data.interfaceAlias);audit(request,'network.interface',request.params.id,{interfaceAlias:profile.interfaceAlias});response.json({profile});}catch(e){next(e);}});
api.post('/network/profiles/:id/connect', requireOwner, async (request,response,next)=>{try{response.json({profile:await networkManager.connect(request.params.id)});writeAudit({userId:request.user.id,action:'network.connect',resource:request.params.id});}catch(e){next(e);}});
api.post('/network/profiles/:id/disconnect', requireOwner, async (request,response,next)=>{try{response.json({profile:await networkManager.disconnect(request.params.id)});writeAudit({userId:request.user.id,action:'network.disconnect',resource:request.params.id});}catch(e){next(e);}});
api.delete('/network/profiles/:id', requireOwner, async (request,response,next)=>{try{await networkManager.remove(request.params.id);response.status(204).end();}catch(e){next(e);}});
api.get('/plugins/marketplace', requireOwner, async (request, response, next) => {
  try { response.json({ repositories: await pluginManager.marketplace(String(request.query.q || '')) }); } catch (error) { next(error); }
});
api.post('/plugins/inspect', requireOwner, async (request, response, next) => {
  try {
    const parsed = z.object({ repo: z.string().min(3).max(200) }).safeParse(request.body);
    if (!parsed.success) return response.status(400).json({ error: 'GitHub-Repository ist ungültig.' });
    response.json({ plugin: await pluginManager.inspect(parsed.data.repo) });
  } catch (error) { next(error); }
});
api.post('/plugins/install', requireOwner, async (request, response, next) => {
  try {
    const parsed = z.object({ repo: z.string().min(3).max(200), approvedCapabilities: z.array(z.string()).max(20), autoUpdate: z.boolean().default(false) }).safeParse(request.body);
    if (!parsed.success) return response.status(400).json({ error: 'Installationsanfrage ist ungültig.' });
    const plugin = await pluginManager.install(parsed.data.repo, parsed.data);
    audit(request, 'plugin.install', plugin.id, { version: plugin.version, fingerprint: plugin.fingerprint });
    response.status(201).json({ plugin });
  } catch (error) { next(error); }
});
api.patch('/plugins/:id', requireOwner, async (request, response, next) => {
  try {
    const parsed = z.object({ enabled: z.boolean().optional(), autoUpdate: z.boolean().optional() }).refine((data) => Object.keys(data).length > 0).safeParse(request.body);
    if (!parsed.success) return response.status(400).json({ error: 'Pluginänderung ist ungültig.' });
    let plugin = pluginManager.get(request.params.id);
    if (!plugin) return response.status(404).json({ error: 'Plugin nicht gefunden.' });
    if (parsed.data.enabled !== undefined) plugin = await pluginManager.setEnabled(request.params.id, parsed.data.enabled);
    if (parsed.data.autoUpdate !== undefined) {
      db.prepare('UPDATE installed_plugins SET auto_update=?,updated_at=? WHERE id=?').run(Number(parsed.data.autoUpdate), new Date().toISOString(), request.params.id);
      plugin = pluginManager.get(request.params.id);
    }
    audit(request, parsed.data.enabled === undefined ? 'plugin.auto_update' : `plugin.${parsed.data.enabled ? 'enable' : 'disable'}`, request.params.id, parsed.data);
    response.json({ plugin });
  } catch (error) { next(error); }
});
api.delete('/plugins/:id', requireOwner, async (request, response, next) => {
  try { await pluginManager.uninstall(request.params.id); audit(request, 'plugin.uninstall', request.params.id); response.status(204).end(); } catch (error) { next(error); }
});
api.get('/plugins/:id/logs', requireOwner, (request, response) => response.json({ logs: pluginManager.logs(request.params.id, Number(request.query.limit) || 100) }));
api.post('/plugins/check-updates', requireOwner, async (request, response, next) => {
  try { await pluginManager.checkAutomaticUpdates(); response.json({ plugins: pluginManager.list() }); } catch (error) { next(error); }
});

api.get('/updates', async (request, response, next) => {
  try {
    const repo = getSettings().githubRepository;
    if (!repo) return response.json({ configured: false, updateAvailable: false });
    const slug = repo.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) return response.status(400).json({ error: 'GitHub-Repository ist ungültig.' });
    const result = await fetch(`https://api.github.com/repos/${slug}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'HugoSMP-Bot-Launcher' }, signal: AbortSignal.timeout(10000) });
    if (!result.ok) throw new Error(`GitHub-API antwortete mit HTTP ${result.status}.`);
    const release = await result.json();
    const latestVersion = semver.clean(String(release.tag_name || '').replace(/^v/, ''));
    const updateAvailable = Boolean(latestVersion && semver.gt(latestVersion, appVersion));
    const platformAsset = process.platform === 'win32'
      ? `HugoSMP-${latestVersion}-Setup.exe`
      : `HugoSMP-${latestVersion}-${process.platform}-${process.arch}.tar.gz`;
    const asset = (release.assets || []).find((item) => item.name === platformAsset);
    response.json({ configured: true, updateAvailable, currentVersion: appVersion, version: latestVersion, releaseUrl: release.html_url, downloadUrl: asset?.browser_download_url || null, publishedAt: release.published_at });
  } catch (error) { next(error); }
});

app.use('/api', api);
app.get('/api/*path', (request, response) => response.status(404).json({ error: 'API-Endpunkt nicht gefunden.' }));

server.on('upgrade', (request, socket, head) => {
  const identity = sessionIdentity(request);
  if (request.url !== '/ws' || !originAllowed(request, true) || !identity) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  request.identity = identity;
  wsServer.handleUpgrade(request, socket, head, (client) => wsServer.emit('connection', client, request));
});

wsServer.on('connection', (socket, request) => {
  const entry = { socket, user: request.identity.user, identity: request.identity };
  clients.add(entry);
  socket.send(JSON.stringify({ type: 'refresh' }));
  if (isManagementRole(entry.user)) for (const account of manager.getAccounts()) {
    if (account.pendingAuth) socket.send(JSON.stringify({ type: 'auth-code', accountId: account.id, ...account.pendingAuth }));
  }
  socket.on('close', () => clients.delete(entry));
  socket.on('error', () => clients.delete(entry));
});

if (fs.existsSync(distDir)) {
  app.use(express.static(distDir, { index: false, maxAge: production ? '1h' : 0 }));
  app.get('*path', (request, response) => response.sendFile(path.join(distDir, 'index.html')));
} else {
  app.get('/', (request, response) => response.status(503).send('Frontend im Entwicklungsmodus mit npm run dev starten.'));
}

app.use((error, request, response, next) => {
  if (response.headersSent) return next(error);
  const message = sanitizeLogMessage(error.message || 'Fehler');
  const status = ['Konto nicht gefunden.', 'Plugin nicht gefunden.'].includes(message) ? 404 : message === 'Bot zuerst stoppen.' ? 409 : 500;
  if (status === 500) console.error(`[api] ${message}`);
  response.status(status).json({ error: status === 500 ? message : message });
});

server.listen(port, bindAddress, async () => {
  if (remoteMode && !authConfigured()) {
    const setupKey = process.env.HUGO_OWNER_SETUP_KEY || randomToken();
    db.prepare("INSERT INTO settings(key,value) VALUES('owner_setup_key_hash',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(tokenHash(setupKey));
    if (!process.env.HUGO_OWNER_SETUP_KEY) console.warn(`Einmaliger Owner-Einrichtungsschlüssel: ${setupKey}`);
  }
  console.log(`HugoSMP Bot Launcher startet: ${remoteMode ? publicOrigin : `http://127.0.0.1:${port}`}`);
  console.log(`Datenbank und Bot-Daten: ${dataDir}`);
  try {
    await assertTokenEncryptionAvailable();
    await manager.restore();
    await pluginManager.startEnabled();
    startupReady = true;
    console.log('HugoSMP Bot Launcher ist bereit.');
  } catch (error) {
    startupError = sanitizeLogMessage(error.message);
    console.error(`[startup] ${startupError}`);
  }
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Beende HugoSMP Bot Launcher (${signal}).`);
  for (const entry of clients) entry.socket.close(1001, 'Server shutting down');
  wsServer.close();
  await Promise.allSettled([pluginManager.shutdown()]);
  await Promise.allSettled([manager.shutdown()]);
  server.close(() => {});
  closeDatabase();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
