import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../database/store.js';
import { dataDir } from '../paths.js';

const legacyEntropy = Buffer.from('HugoSMP-AFK-Manager/auth-cache/v1', 'utf8');
const v2Prefix = Buffer.from('HUGO-AUTH-CACHE-V2\0');
let dpapiModule;

function linuxKey() {
  const raw = process.env.APP_TOKEN_ENCRYPTION_KEY || '';
  if (raw) {
    if (!/^[a-f0-9]{64}$/i.test(raw)) throw new Error('APP_TOKEN_ENCRYPTION_KEY muss aus 64 Hex-Zeichen bestehen.');
    return Buffer.from(raw, 'hex');
  }
  const keyPath = path.join(dataDir, 'token-encryption.key');
  try {
    const descriptor = fs.openSync(keyPath, 'wx', 0o600);
    const key = crypto.randomBytes(32);
    fs.writeFileSync(descriptor, key.toString('hex'), 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    return key;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const stored = fs.readFileSync(keyPath, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/i.test(stored)) throw new Error('Der lokale Token-Schlüssel ist ungültig.');
    try { fs.chmodSync(keyPath, 0o600); } catch {}
    return Buffer.from(stored, 'hex');
  }
}

async function getDpapi() {
  if (!dpapiModule) dpapiModule = import('@primno/dpapi');
  const module = await dpapiModule;
  if (!module.isPlatformSupported) throw new Error('Windows-Tokenverschlüsselung benötigt Windows x64 oder ARM64.');
  return module.Dpapi;
}

export async function assertTokenEncryptionAvailable() {
  if (process.platform === 'win32') await getDpapi();
  else if (process.platform === 'linux') linuxKey();
  else throw new Error('Tokenverschlüsselung wird auf Windows und Linux unterstützt.');
}

async function protect(value, cacheKey) {
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  const aad = crypto.createHash('sha256').update(`${legacyEntropy.toString('hex')}:${cacheKey}`).digest();
  let payload;
  if (process.platform === 'win32') {
    const Dpapi = await getDpapi();
    payload = Buffer.concat([Buffer.from('DPAPI\0'), Buffer.from(Dpapi.protectData(plaintext, aad, 'CurrentUser'))]);
  } else {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', linuxKey(), nonce);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    payload = Buffer.concat([Buffer.from('AES256GCM\0'), nonce, cipher.getAuthTag(), encrypted]);
  }
  return Buffer.concat([v2Prefix, payload]);
}

async function unprotect(value, cacheKey) {
  const ciphertext = Buffer.from(value);
  if (!ciphertext.subarray(0, v2Prefix.length).equals(v2Prefix)) {
    if (process.platform !== 'win32') throw new Error('Älterer Windows-DPAPI-Cache kann auf diesem System nicht entschlüsselt werden.');
    const Dpapi = await getDpapi();
    return JSON.parse(Buffer.from(Dpapi.unprotectData(ciphertext, legacyEntropy, 'CurrentUser')).toString('utf8'));
  }
  const payload = ciphertext.subarray(v2Prefix.length);
  const aad = crypto.createHash('sha256').update(`${legacyEntropy.toString('hex')}:${cacheKey}`).digest();
  let plaintext;
  if (payload.subarray(0, 6).equals(Buffer.from('DPAPI\0'))) {
    const Dpapi = await getDpapi();
    plaintext = Dpapi.unprotectData(payload.subarray(6), aad, 'CurrentUser');
  } else if (payload.subarray(0, 10).equals(Buffer.from('AES256GCM\0'))) {
    const nonce = payload.subarray(10, 22);
    const tag = payload.subarray(22, 38);
    const decipher = crypto.createDecipheriv('aes-256-gcm', linuxKey(), nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(payload.subarray(38)), decipher.final()]);
  } else {
    throw new Error('Unbekanntes Format des verschlüsselten Token-Caches.');
  }
  return JSON.parse(Buffer.from(plaintext).toString('utf8'));
}

class EncryptedCache {
  constructor(cacheKey) {
    this.cacheKey = cacheKey;
    this.cache = undefined;
  }

  async getCached() {
    if (this.cache !== undefined) return this.cache;
    const row = db.prepare('SELECT ciphertext FROM auth_cache WHERE cache_key = ?').get(this.cacheKey);
    this.cache = row ? await unprotect(row.ciphertext, this.cacheKey) : {};
    return this.cache;
  }

  async setCached(value) {
    this.cache = value;
    const ciphertext = await protect(value, this.cacheKey);
    db.prepare(`INSERT INTO auth_cache(cache_key, ciphertext, updated_at) VALUES(?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET ciphertext=excluded.ciphertext, updated_at=excluded.updated_at`)
      .run(this.cacheKey, ciphertext, new Date().toISOString());
  }

  async setCachedPartial(value) {
    await this.setCached({ ...(await this.getCached()), ...value });
  }

  async reset() {
    await this.setCached({});
    return this.cache;
  }
}

export function createEncryptedCacheFactory(accountId) {
  return ({ username, cacheName }) => {
    const suffix = crypto.createHash('sha256').update(`${username}:${cacheName}`).digest('hex');
    return new EncryptedCache(`${accountId}:${suffix}`);
  };
}

export function deleteAccountAuthCache(accountId) {
  db.prepare('DELETE FROM auth_cache WHERE cache_key LIKE ?').run(`${accountId}:%`);
}
