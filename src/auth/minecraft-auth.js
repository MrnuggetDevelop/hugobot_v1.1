import { createRequire } from 'node:module';
import { createEncryptedCacheFactory } from './secure-cache.js';

const require = createRequire(import.meta.url);
const { Authflow, Titles } = require('prismarine-auth');

export function createMinecraftJavaAuthflow(accountId, onMsaCode) {
  return new Authflow(
    accountId,
    createEncryptedCacheFactory(accountId),
    { flow: 'live', authTitle: Titles.MinecraftNintendoSwitch, deviceType: 'Nintendo' },
    onMsaCode
  );
}

export function getMinecraftJavaProfile(result) {
  const profile = result?.profile;
  if (!profile || profile.error || typeof profile.name !== 'string' || typeof profile.id !== 'string') {
    throw new Error('Für dieses Microsoft-Konto wurde kein Java Edition Profil gefunden.');
  }
  const compactId = profile.id.replaceAll('-', '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(compactId)) throw new Error('Minecraft hat eine ungültige Profil-UUID zurückgegeben.');
  const uuid = `${compactId.slice(0, 8)}-${compactId.slice(8, 12)}-${compactId.slice(12, 16)}-${compactId.slice(16, 20)}-${compactId.slice(20)}`;
  return { name: profile.name.slice(0, 16), uuid, raw: profile };
}
