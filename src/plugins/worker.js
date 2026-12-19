import path from 'node:path';
import { pathToFileURL } from 'node:url';

const pluginDirectory = path.resolve(process.argv[2] || '');
const entryFile = path.resolve(pluginDirectory, process.argv[3] || '');
if (!entryFile.startsWith(`${pluginDirectory}${path.sep}`)) throw new Error('Plugin entry path is outside its directory.');

let deactivate = null;
let requestId = 0;
const pending = new Map();
const listeners = new Map();

function send(message) {
  if (process.connected) process.send(message);
}

function request(method, payload = {}) {
  const id = ++requestId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Plugin API request timed out.'));
    }, 10000);
    pending.set(id, { resolve, reject, timer });
    send({ type: 'request', id, method, payload });
  });
}

const api = Object.freeze({
  version: 1,
  accounts: Object.freeze({ list: () => request('accounts.list') }),
  bots: Object.freeze({
    start: (accountId) => request('bots.start', { accountId }),
    stop: (accountId) => request('bots.stop', { accountId })
  }),
  logs: Object.freeze({ read: (accountId, limit = 100) => request('logs.read', { accountId, limit }) }),
  settings: Object.freeze({ read: () => request('settings.read') }),
  notifications: Object.freeze({ send: (text) => request('notifications.send', { text }) }),
  storage: Object.freeze({ get: (key) => request('storage.get', { key }), set: (key, value) => request('storage.set', { key, value }) }),
  network: Object.freeze({
    run: (operation, profile) => request('network.run', { operation, ...profile }),
    assignAccount: (accountId, profileId) => request('network.assignAccount', { accountId, profileId })
  }),
  events: Object.freeze({
    on(name, callback) {
      if (typeof callback !== 'function' || typeof name !== 'string') throw new TypeError('Expected event name and callback.');
      const callbacks = listeners.get(name) || new Set();
      callbacks.add(callback);
      listeners.set(name, callbacks);
      return () => callbacks.delete(callback);
    }
  }),
  log: Object.freeze({
    info: (message) => send({ type: 'log', level: 'info', message: String(message) }),
    warn: (message) => send({ type: 'log', level: 'warn', message: String(message) }),
    error: (message) => send({ type: 'error', message: String(message) })
  })
});

process.on('message', async (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'response') {
    const waiter = pending.get(message.id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    pending.delete(message.id);
    message.error ? waiter.reject(new Error(message.error)) : waiter.resolve(message.result);
  } else if (message.type === 'event') {
    const callbacks = listeners.get(message.name);
    if (callbacks) for (const callback of callbacks) {
      try { await callback(Object.freeze(message.data)); } catch (error) { send({ type: 'error', message: error?.message || 'Plugin event failed.' }); }
    }
  } else if (message.type === 'deactivate') {
    try { if (typeof deactivate === 'function') await deactivate(); } catch (error) {
      send({ type: 'error', message: error?.message || 'Plugin deactivate failed.' });
    }
    send({ type: 'deactivated' });
    process.exit(0);
  }
});

process.on('disconnect', async () => {
  try { if (typeof deactivate === 'function') await deactivate(); } catch {}
  process.exit(0);
});

try {
  const plugin = await import(pathToFileURL(entryFile).href);
  if (typeof plugin.activate !== 'function') throw new Error('Plugin entry must export activate(api).');
  const result = await plugin.activate(api);
  deactivate = typeof result === 'function' ? result : null;
  send({ type: 'activated' });
} catch (error) {
  send({ type: 'error', message: error?.message || 'Plugin activation failed.' });
  process.exit(1);
}
