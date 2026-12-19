import Database from 'better-sqlite3';
import path from 'node:path';
import { dataDir, ensureDataDirectories } from '../paths.js';

ensureDataDirectories();
export { dataDir, pluginsDir, pluginStagingDir } from '../paths.js';

export const db = new Database(path.join(dataDir, 'manager.sqlite'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('secure_delete = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    alias TEXT NOT NULL,
    player_name TEXT,
    player_uuid TEXT,
    created_at TEXT NOT NULL,
    desired_online INTEGER NOT NULL DEFAULT 0,
    afk_total_ms INTEGER NOT NULL DEFAULT 0,
    afk_started_at TEXT
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS auth_cache (
    cache_key TEXT PRIMARY KEY,
    ciphertext BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    level TEXT NOT NULL,
    message TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS logs_account_id_id ON logs(account_id, id DESC);
  CREATE TABLE IF NOT EXISTS local_auth (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    salt BLOB NOT NULL,
    password_hash BLOB NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_salt BLOB NOT NULL,
    password_hash BLOB NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('owner', 'admin', 'operator', 'viewer')),
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    created_by TEXT REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    secret_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    approved INTEGER NOT NULL DEFAULT 0,
    approved_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS devices_user_id ON devices(user_id, revoked_at);
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions(user_id, expires_at);
  CREATE TABLE IF NOT EXISTS invitations (
    token_hash TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK(role IN ('admin', 'operator', 'viewer')),
    account_scope TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    redeemed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS account_permissions (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    can_read INTEGER NOT NULL DEFAULT 0,
    can_logs INTEGER NOT NULL DEFAULT 0,
    can_start INTEGER NOT NULL DEFAULT 0,
    can_stop INTEGER NOT NULL DEFAULT 0,
    granted_by TEXT REFERENCES users(id),
    updated_at TEXT NOT NULL,
    PRIMARY KEY(user_id, account_id)
  );
  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    user_id TEXT,
    device_id TEXT,
    action TEXT NOT NULL,
    resource TEXT,
    detail_json TEXT NOT NULL DEFAULT '{}',
    ip_address TEXT
  );
  CREATE INDEX IF NOT EXISTS audit_logs_created_at ON audit_logs(id DESC);
  CREATE TABLE IF NOT EXISTS installed_plugins (
    id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL CHECK(category IN ('NETWORK', 'COMMUNITY', 'MANAGEMENT')),
    version TEXT NOT NULL,
    api_version INTEGER NOT NULL,
    directory TEXT NOT NULL UNIQUE,
    enabled INTEGER NOT NULL DEFAULT 0,
    auto_update INTEGER NOT NULL DEFAULT 0,
    publisher_key TEXT NOT NULL,
    key_fingerprint TEXT NOT NULL,
    capabilities TEXT NOT NULL DEFAULT '[]',
    dependencies TEXT NOT NULL DEFAULT '{}',
    manifest_json TEXT NOT NULL,
    update_available TEXT,
    error TEXT,
    installed_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS plugin_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plugin_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    level TEXT NOT NULL,
    message TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS plugin_logs_plugin_id ON plugin_logs(plugin_id, id DESC);
  CREATE TABLE IF NOT EXISTS plugin_storage (
    plugin_id TEXT NOT NULL, storage_key TEXT NOT NULL, value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL, PRIMARY KEY(plugin_id, storage_key)
  );
  CREATE TABLE IF NOT EXISTS network_profiles (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, protocol TEXT NOT NULL CHECK(protocol IN ('wireguard','openvpn')),
    config_path TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', interface_alias TEXT,
    status TEXT NOT NULL DEFAULT 'offline',
    connected_at TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
`);

if (!db.pragma('table_info(accounts)').some((column) => column.name === 'vpn_profile_id')) {
  db.exec('ALTER TABLE accounts ADD COLUMN vpn_profile_id TEXT REFERENCES network_profiles(id) ON DELETE SET NULL');
}
// Keep legacy VPN assignments intact while adding an independent, fail-closed bot exit.
if (!db.pragma('table_info(accounts)').some((column) => column.name === 'network_exit_profile_id')) {
  db.exec('ALTER TABLE accounts ADD COLUMN network_exit_profile_id TEXT');
}
if (!db.pragma('table_info(network_profiles)').some((column) => column.name === 'interface_alias')) {
  db.exec('ALTER TABLE network_profiles ADD COLUMN interface_alias TEXT');
}

// Add profile UUIDs without replacing existing account or auth-cache rows.
if (!db.pragma('table_info(accounts)').some((column) => column.name === 'player_uuid')) {
  db.exec('ALTER TABLE accounts ADD COLUMN player_uuid TEXT');
}

// Keep the legacy owner password hash and all bot/account data during migration.
const legacy = db.prepare('SELECT salt, password_hash, created_at FROM local_auth WHERE id = 1').get();
if (legacy && !db.prepare("SELECT 1 FROM users WHERE role = 'owner' LIMIT 1").get()) {
  db.prepare(`INSERT OR IGNORE INTO users(id, username, display_name, password_salt, password_hash, role, created_at)
    VALUES('owner', 'owner', 'Owner', ?, ?, 'owner', ?)`).run(legacy.salt, legacy.password_hash, legacy.created_at);
}

const insertSetting = db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES(?, ?)');
insertSetting.run('server_host', process.env.MINECRAFT_HOST || 'hugosmp.net');
insertSetting.run('server_port', process.env.MINECRAFT_PORT || '25565');
insertSetting.run('minecraft_version', '1.21.11');
insertSetting.run('github_repository', process.env.GITHUB_REPOSITORY || '');
db.pragma('user_version = 3');

export function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const values = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  return {
    serverHost: values.server_host || 'hugosmp.net',
    serverPort: Number(values.server_port || 25565),
    minecraftVersion: '1.21.11',
    githubRepository: values.github_repository || ''
  };
}

export function updateSettings({ serverHost, serverPort, githubRepository }) {
  const save = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const transaction = db.transaction(() => {
    if (serverHost !== undefined) save.run('server_host', serverHost);
    if (serverPort !== undefined) save.run('server_port', String(serverPort));
    if (githubRepository !== undefined) save.run('github_repository', githubRepository);
  });
  transaction();
  return getSettings();
}

export function writeAudit({ userId = null, deviceId = null, action, resource = null, detail = {}, ipAddress = null }) {
  db.prepare(`INSERT INTO audit_logs(created_at,user_id,device_id,action,resource,detail_json,ip_address)
    VALUES(?,?,?,?,?,?,?)`).run(new Date().toISOString(), userId, deviceId, action, resource, JSON.stringify(detail).slice(0, 2000), ipAddress);
}

export function listAudit(limit = 100) {
  return db.prepare(`SELECT id, created_at AS createdAt, user_id AS userId, device_id AS deviceId,
    action, resource, detail_json AS detail, ip_address AS ipAddress FROM audit_logs ORDER BY id DESC LIMIT ?`)
    .all(Math.min(500, Math.max(1, limit))).map((row) => ({ ...row, detail: JSON.parse(row.detail || '{}') }));
}

export function closeDatabase() {
  if (db.open) db.close();
}
