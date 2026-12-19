import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultDataRoot = process.platform === 'win32'
  ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  : process.platform === 'linux'
    ? process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
    : path.join(os.homedir(), 'Library', 'Application Support');
export const dataDir = path.resolve(process.env.HUGO_DATA_DIR || process.env.APP_DATA_DIR || path.join(defaultDataRoot, 'HugoSMP-AFK-Manager'));
export const pluginsDir = path.join(dataDir, 'plugins');
export const pluginStagingDir = path.join(dataDir, 'plugin-staging');

export function ensureDataDirectories() {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(pluginsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(pluginStagingDir, { recursive: true, mode: 0o700 });
}
