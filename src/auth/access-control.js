import { db } from '../database/store.js';

export const ROLES = Object.freeze(['owner', 'admin', 'operator', 'viewer']);
export const MANAGEMENT_ROLES = Object.freeze(['owner', 'admin']);

export function getUser(id) {
  return db.prepare(`SELECT id, username, display_name AS displayName, role, disabled, created_at AS createdAt
    FROM users WHERE id = ?`).get(id) || null;
}

export function getUserWithPassword(username) {
  return db.prepare(`SELECT id, username, display_name AS displayName, password_salt AS passwordSalt,
    password_hash AS passwordHash, role, disabled, created_at AS createdAt
    FROM users WHERE username = ? COLLATE NOCASE`).get(username) || null;
}

export function isManagementRole(user) {
  return Boolean(user && MANAGEMENT_ROLES.includes(user.role));
}

export function canAccessAccount(user, accountId, action = 'read') {
  if (!user || user.disabled) return false;
  if (MANAGEMENT_ROLES.includes(user.role)) return true;
  const permission = db.prepare(`SELECT can_read AS canRead, can_logs AS canLogs,
    can_start AS canStart, can_stop AS canStop FROM account_permissions
    WHERE user_id = ? AND account_id = ?`).get(user.id, accountId);
  if (!permission) return false;
  if (action === 'logs') return Boolean(permission.canRead && permission.canLogs);
  if (action === 'start') return user.role === 'operator' && Boolean(permission.canStart);
  if (action === 'stop') return user.role === 'operator' && Boolean(permission.canStop);
  return Boolean(permission.canRead);
}

export function listAccessibleAccountIds(user, action = 'read') {
  if (!user || user.disabled) return [];
  if (MANAGEMENT_ROLES.includes(user.role)) return db.prepare('SELECT id FROM accounts').all().map(({ id }) => id);
  return db.prepare(`SELECT account_id AS id FROM account_permissions WHERE user_id = ? AND
    ${action === 'logs' ? 'can_read = 1 AND can_logs = 1' : action === 'start' ? 'can_start = 1' : action === 'stop' ? 'can_stop = 1' : 'can_read = 1'}`)
    .all(user.id).map(({ id }) => id);
}

export function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName ?? row.display_name,
    role: row.role,
    disabled: Boolean(row.disabled),
    createdAt: row.createdAt ?? row.created_at
  };
}
