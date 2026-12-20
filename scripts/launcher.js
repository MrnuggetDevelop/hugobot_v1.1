import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dataDir, ensureDataDirectories } from '../src/paths.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pidFile = path.join(dataDir, 'server.pid');
const controlKeyFile = path.join(dataDir, 'launcher-control.key');
const ownerSetupKeyFile = path.join(dataDir, 'owner-setup.key');
const port = Number(process.env.PORT || 3000);
const publicOrigin = process.env.PUBLIC_ORIGIN || '';
const remote = Boolean(process.env.ENABLE_REMOTE === 'true' && publicOrigin);
const origin = remote ? new URL(publicOrigin) : null;
const dashboardUrl = remote ? publicOrigin : `http://127.0.0.1:${port}`;

function nodeRuntime() {
  const bundled = path.join(root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'bin/node');
  return fs.existsSync(bundled) ? bundled : process.execPath;
}

function npmCliPath() {
  const candidates = [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function runNpm(args, label) {
  const npmCli = npmCliPath();
  if (!npmCli) throw new Error('npm wurde nicht mit Node.js installiert. Installiere Node.js erneut oder füge npm hinzu.');
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`${label} fehlgeschlagen${result.error ? `: ${result.error.message}` : ` (Exit-Code ${result.status})`}.`);
}

function ensureRuntimeAndBuild() {
  const node = nodeRuntime();
  const version = process.versions.node.split('.').map(Number);
  if (version[0] < 22 || version[0] === 22 && version[1] < 13) throw new Error('Node.js 22.13 oder neuer wird benötigt. Installiere die Anwendung erneut oder aktualisiere Node.js.');
  if (!fs.existsSync(path.join(root, 'node_modules', 'express')) || !fs.existsSync(path.join(root, 'node_modules', 'better-sqlite3'))) {
    console.log('Abhängigkeiten fehlen. npm ci wird ausgeführt …');
    runNpm(fs.existsSync(path.join(root, 'dist', 'index.html')) ? ['ci', '--omit=dev'] : ['ci'], 'Installation der Abhängigkeiten');
  }
  if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) {
    if (!fs.existsSync(path.join(root, 'node_modules', 'vite'))) {
      throw new Error('Produktionsfrontend fehlt und Vite ist nicht installiert. Installiere die vollständigen Abhängigkeiten und erstelle den Build.');
    }
    console.log('Produktionsdashboard fehlt. Erstelle es einmalig …');
    runNpm(['run', 'build'], 'Frontend-Build');
  } else {
    console.log('Verwende das vorhandene Produktionsdashboard …');
  }
  if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) throw new Error('Produktionsfrontend fehlt. Führe npm ci und npm run build aus.');
  if (node !== process.execPath) console.log(`Verwende mitgelieferte Node.js-Laufzeit ${process.versions.node}.`);
}

function localRequest(method, requestPath, key = '') {
  return new Promise((resolve, reject) => {
    const transport = remote ? https : http;
    const headers = {};
    let hostname = '127.0.0.1';
    let servername;
    if (remote) {
      headers.host = origin.host;
      headers.origin = origin.origin;
      servername = origin.hostname;
    } else {
      headers.host = `127.0.0.1:${port}`;
      if (method !== 'GET') headers.origin = `http://127.0.0.1:${port}`;
    }
    if (key) headers['x-hugo-launcher-key'] = key;
    const request = transport.request({ hostname, port, path: requestPath, method, headers, servername, rejectUnauthorized: !remote, timeout: 5000 }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode || 0, body }));
    });
    request.on('timeout', () => request.destroy(new Error('Zeitüberschreitung beim lokalen Server.')));
    request.on('error', reject);
    request.end();
  });
}

async function waitReady(timeoutMs = 120000) {
  const until = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < until) {
    try {
      const response = await localRequest('GET', '/api/health/ready');
      if (response.status === 200 && JSON.parse(response.body).ready === true) return true;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Der Server wurde nicht rechtzeitig bereit. ${lastError?.message || ''}`.trim());
}

function openDashboard() {
  if (process.platform === 'win32') {
    // Let Windows resolve the HTTP URL through the user's default browser.
    // `start` needs an explicit empty window title before the URL argument.
    const browser = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', dashboardUrl], { detached: true, stdio: 'ignore', windowsHide: true });
    browser.on('error', () => {});
    browser.unref();
  } else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
    const browser = spawn('xdg-open', [dashboardUrl], { detached: true, stdio: 'ignore' });
    browser.on('error', () => {});
    browser.unref();
  }
}

async function start() {
  ensureDataDirectories();
  let existing = null;
  try { existing = await localRequest('GET', '/api/health/ready'); } catch {}
  if (existing) {
    let health = null;
    try { health = JSON.parse(existing.body); } catch {}
    if (existing.status === 200 && health?.ready) {
      console.log(`HugoSMP Bot Launcher läuft bereits: ${dashboardUrl}`);
      try {
        const status = await localRequest('GET', '/api/auth/status');
        if (JSON.parse(status.body).setupKeyRequired) {
          const setupKey = fs.readFileSync(ownerSetupKeyFile, 'utf8').trim();
          console.log(`Einmaliger Owner-Einrichtungsschlüssel: ${setupKey}`);
        }
      } catch {}
      openDashboard();
      return;
    }
    if (existing.status === 503 && health?.service === 'HugoSMP Bot Launcher') {
      console.log('HugoSMP Bot Launcher wird bereits gestartet. Warte auf die vollständige Bereitschaft …');
      await waitReady();
      openDashboard();
      return;
    }
  }
  ensureRuntimeAndBuild();
  const key = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(controlKeyFile, key, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(controlKeyFile, 0o600); } catch {}
  const ownerSetupKey = process.env.HUGO_OWNER_SETUP_KEY || crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(ownerSetupKeyFile, ownerSetupKey, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(ownerSetupKeyFile, 0o600); } catch {}
  const serverLogPath = path.join(dataDir, 'server.log');
  const serverLogFd = fs.openSync(serverLogPath, 'a');
  const child = spawn(nodeRuntime(), ['src/server/index.js'], {
    cwd: root,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', serverLogFd, serverLogFd],
    env: { ...process.env, NODE_ENV: 'production', HUGO_LAUNCHER_KEY: key, HUGO_OWNER_SETUP_KEY: ownerSetupKey }
  });
  fs.closeSync(serverLogFd);
  child.unref();
  fs.writeFileSync(pidFile, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600 });
  try {
    await waitReady();
  } catch (error) {
    try { process.kill(child.pid, 'SIGTERM'); } catch {}
    throw new Error(`${error.message} Prüfe TLS-Konfiguration, Port und Installation.`);
  }
  const authStatus = await localRequest('GET', '/api/auth/status').catch(() => null);
  if (authStatus && JSON.parse(authStatus.body).setupKeyRequired) console.log(`Einmaliger Owner-Einrichtungsschlüssel: ${ownerSetupKey}`);
  else try { fs.unlinkSync(ownerSetupKeyFile); } catch {}
  console.log(`HugoSMP Bot Launcher ist bereit: ${dashboardUrl}`);
  console.log(`Anwendungsdaten: ${dataDir}`);
  console.log(`Serverprotokoll: ${serverLogPath}`);
  openDashboard();
}

async function stop() {
  ensureDataDirectories();
  let key;
  try { key = fs.readFileSync(controlKeyFile, 'utf8').trim(); } catch {}
  if (!key) {
    try {
      const response = await localRequest('GET', '/api/health/ready');
      if (response.status === 200) throw new Error('Server wurde manuell gestartet. Beende ihn im zugehörigen Terminal mit Strg+C.');
    } catch (error) { if (error.message.includes('manuell gestartet')) throw error; }
    console.log('HugoSMP Bot Launcher läuft nicht.');
    return;
  }
  let response;
  try { response = await localRequest('POST', '/api/launcher/shutdown', key); }
  catch { response = null; }
  if (!response || response.status !== 200) {
    console.log('Der Launcher-Prozess ist nicht erreichbar; PID-Information wird bereinigt.');
    try { fs.unlinkSync(pidFile); } catch {}
    return;
  }
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    try { await localRequest('GET', '/api/health/ready'); }
    catch {
      try { fs.unlinkSync(pidFile); } catch {}
      try { fs.unlinkSync(controlKeyFile); } catch {}
      console.log('HugoSMP Bot Launcher und Bot-Prozesse wurden kontrolliert beendet.');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error('Der Server hat das Beenden nicht bestätigt. Prüfe den Prozessstatus.');
}

async function main() {
  const command = process.argv[2] || 'start';
  if (command === 'start') await start();
  else if (command === 'stop') await stop();
  else if (command === 'restart') { await stop(); await start(); }
  else throw new Error('Verwendung: node scripts/launcher.js start|stop|restart');
}

main().catch((error) => {
  console.error(`HugoSMP Bot Launcher: ${error.message}`);
  process.exitCode = 1;
});
