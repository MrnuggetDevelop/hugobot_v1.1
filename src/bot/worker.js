import 'dotenv/config';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMinecraftJavaAuthflow, getMinecraftJavaProfile } from '../auth/minecraft-auth.js';
import { friendlyError, sanitizeLogMessage } from '../logging/safe-log.js';

const require = createRequire(import.meta.url);
const mineflayer = require('mineflayer');
let bot = null;
let stopped = false;
let spawned = false;
let afkState = false;
let afkResponseTimer = null;
let resourceTimer = null;
let routeProxy = null;

function send(message) {
  if (process.connected) process.send(message);
}

function log(level, message) {
  send({ type: 'log', level, message: sanitizeLogMessage(message) });
}

function stripFormatting(value) {
  const text = value && typeof value.toString === 'function' ? value.toString() : String(value || '');
  return text.replace(/§[0-9a-fk-or]/gi, '').replace(/\s+/g, ' ').trim();
}

function isPositiveAfkConfirmation(value) {
  const text = stripFormatting(value).toLowerCase();
  if (!/\b(afk|away)\b/.test(text)) return false;
  if (/\b(not|no longer|isn't|is not|disabled|off|failed|cannot|can't|nicht|kein(?:e|en|er|es)?|abgebrochen|fehlgeschlagen)\b/.test(text)) return false;
  return [
    /\byou(?:'re| are)\s+(?:now\s+)?(?:afk|away)\b/,
    /\bnow\s+you(?:'re| are)\s+(?:afk|away)\b/,
    /\b(?:you have|you've)\s+(?:been\s+)?(?:set|marked)\s+(?:as\s+)?(?:afk|away)\b/,
    /\b(?:afk|away)(?:\s+mode|\s+status)?\s+(?:is\s+)?(?:enabled|activated|active|on)\b/,
    /\b(?:entered|entering)\s+(?:afk|away)(?:\s+mode)?\b/,
    /\b(?:set|marked)\s+(?:to\s+)?(?:afk|away)\b/,
    /\bdu\s+bist\s+(?:(?:jetzt|nun)\s+)?(?:im|in der|in den)\s+afk(?:[-\s](?:bereich|welt|modus))?\b/,
    /\bdu\s+befindest\s+dich\s+(?:(?:jetzt|nun)\s+)?(?:im|in der|in den)\s+afk(?:[-\s](?:bereich|welt|modus))?\b/,
    /\b(?:afk(?:[-\s](?:bereich|welt|zone|modus))?|abwesenheitsmodus)\s+(?:ist\s+)?(?:aktiv|aktiviert|eingeschaltet)\b/,
    /\b(?:betrittst|betreten|teleportiert|teleportiere|gelangst|wechselst)\b.*\bafk\b/,
    /\bafk\b.*\b(?:betreten|teleportiert|gelangt|gewechselt)\b/
  ].some((pattern) => pattern.test(text));
}

function isNegativeAfkResponse(value) {
  const text = stripFormatting(value).toLowerCase();
  return /\b(?:afk|away|abwesend|abwesenheit)\b/.test(text)
    && /\b(?:not|no longer|isn't|is not|disabled|off|failed|cannot|can't|nicht|kein(?:e|en|er|es)?|abgebrochen|fehlgeschlagen|unmöglich|verboten)\b/.test(text);
}

function onChatText(message) {
  const text = stripFormatting(message);
  if (!text) return;
  if (isPositiveAfkConfirmation(text)) {
    clearTimeout(afkResponseTimer);
    if (!afkState) {
      afkState = true;
      send({ type: 'afk', active: true, at: new Date().toISOString() });
    }
    log('success', `Server hat /afk bestätigt: ${text}`);
  } else if (afkState && isNegativeAfkResponse(text)) {
    afkState = false;
    send({ type: 'afk', active: false });
    log('warn', `Server hat /afk abgelehnt: ${text}`);
  } else {
    log('chat', text);
  }
}

function makeMicrosoftAuth(accountId) {
  return (client, options) => {
    const authflow = createMinecraftJavaAuthflow(
      accountId,
      (data) => {
        send({
          type: 'auth-code',
          verificationUri: data.verification_uri,
          userCode: data.user_code,
          expiresAt: Date.now() + (Number(data.expires_in) || 900) * 1000
        });
      }
    );
    client.authflow = authflow;
    authflow.getMinecraftJavaToken({ fetchProfile: true, fetchCertificates: !options.disableChatSigning })
      .then(({ token, profile, certificates }) => {
        const javaProfile = getMinecraftJavaProfile({ profile });
        options.haveCredentials = token !== null;
        Object.assign(client, certificates || {});
        const session = { accessToken: token, selectedProfile: profile, availableProfile: [profile] };
        client.session = session;
        client.username = javaProfile.name;
        options.accessToken = token;
        client.emit('session', session);
        send({ type: 'player', playerName: javaProfile.name, playerUuid: javaProfile.uuid });
        send({ type: 'status', status: 'connecting' });
        options.connect(client);
      })
      .catch((error) => {
        if (stopped) return;
        send({ type: 'status', status: 'error', error: friendlyError(error) });
        log('error', friendlyError(error));
        client.emit('error', error);
        setTimeout(() => process.exit(1), 100).unref?.();
      });
  };
}

async function minecraftTarget(host, port) {
  if (port !== 25565 || net.isIP(host) || host === 'localhost') return { host, port };
  try {
    const records = await dns.resolveSrv(`_minecraft._tcp.${host}`);
    if (records.length) return { host: records[0].name, port: records[0].port };
  } catch { /* use the configured host and port when there is no SRV record */ }
  return { host, port };
}

async function connectMinecraft(client, config) {
  if (!config.networkExit) {
    client.setSocket(net.connect(config.port, config.host));
    return;
  }
  if (process.platform !== 'win32') throw new Error('WireGuard Network-Exit-Routing ist derzeit nur unter Windows implementiert.');
  const target = await minecraftTarget(config.host, config.port);
  const helperPath = fileURLToPath(new URL('../network/windows-route-proxy.ps1', import.meta.url));
  const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
  const command = `& ([ScriptBlock]::Create((Get-Content -Raw -LiteralPath ${quote(helperPath)}))) -TargetHost ${quote(target.host)} -TargetPort ${target.port} -InterfaceIndex ${config.networkExit.interfaceIndex} -ParentPid ${process.pid}`;
  const child = spawn('powershell.exe', ['-NoProfile', '-Command', command], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  routeProxy = child;
  const localPort = await new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => reject(new Error('VPN-Relay wurde nicht rechtzeitig gestartet.')), 10000);
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      const line = output.split(/\r?\n/, 1)[0].trim();
      if (/^\d+$/.test(line)) { clearTimeout(timeout); resolve(Number(line)); }
    });
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('exit', (code) => { clearTimeout(timeout); reject(new Error(`VPN-Relay beendet mit Status ${code ?? 'unbekannt'}.`)); });
  });
  if (stopped) { child.kill(); return; }
  const socket = net.connect(localPort, '127.0.0.1');
  client.setSocket(socket);
  socket.once('error', (error) => client.emit('error', error));
}

async function start(config) {
  if (bot || stopped) return;
  send({ type: 'status', status: 'authenticating' });
  log('info', `Verbinde mit ${config.host}:${config.port} · Minecraft ${config.version}.`);
  let cpuBaseline = process.cpuUsage();
  let timeBaseline = process.hrtime.bigint();
  resourceTimer = setInterval(() => {
    const now = process.hrtime.bigint();
    const elapsedMs = Number(now - timeBaseline) / 1e6;
    const cpuDelta = process.cpuUsage(cpuBaseline);
    cpuBaseline = process.cpuUsage();
    timeBaseline = now;
    send({
      type: 'resources',
      cpuPercent: elapsedMs > 0 ? ((cpuDelta.user + cpuDelta.system) / (elapsedMs * 1000)) * 100 : 0,
      rssBytes: process.memoryUsage().rss,
      heapBytes: process.memoryUsage().heapUsed
    });
  }, 5000);
  resourceTimer.unref?.();

  try {
    const client = require('minecraft-protocol').createClient({
      username: config.id,
      auth: makeMicrosoftAuth(config.id),
      host: config.host,
      port: config.port,
      version: config.version,
      ...(config.networkExit ? { connect: (client) => { connectMinecraft(client, config).catch((error) => client.emit('error', error)); } } : {}),
      hideErrors: true,
      disableChatSigning: false,
      clientSettings: { viewDistance: 6, locale: 'de_de' }
    });
    bot = mineflayer.createBot({
      client,
      username: config.id,
      viewDistance: 'tiny',
      chat: 'enabled',
      loadInternalPlugins: true,
      hideErrors: true,
      logErrors: false
    });
    // Minecraft 1.21.11 marks registry entry NBT values optional. The current
    // prismarine-registry decoder simplifies every entry unconditionally, so
    // an entry without `value` can throw and strand the login in configuration.
    const registry = bot.registry;
    if (registry && typeof registry.loadDimensionCodec === 'function') {
      const loadDimensionCodec = registry.loadDimensionCodec.bind(registry);
      registry.loadDimensionCodec = (codec) => {
        if (!Array.isArray(codec?.entries)) return loadDimensionCodec(codec);
        const entries = codec.entries.filter((entry) => entry && entry.value != null);
        const skipped = codec.entries.length - entries.length;
        if (skipped > 0) {
          log('warn', `Minecraft-Registry: ${skipped} optionale Einträge ohne NBT-Wert übersprungen.`);
          return loadDimensionCodec({ ...codec, entries });
        }
        return loadDimensionCodec(codec);
      };
    }
    bot.on('error', (error) => {
      if (!stopped) {
        log('error', friendlyError(error));
        send({ type: 'status', status: 'error', error: friendlyError(error) });
      }
    });
    bot.on('kicked', (reason) => {
      const safeReason = stripFormatting(typeof reason === 'string' ? reason : JSON.stringify(reason));
      log('warn', `Server hat getrennt: ${safeReason || 'ohne Begründung'}`);
    });
    bot.on('messagestr', (message) => onChatText(message));
    bot.on('actionBar', (message) => {
      if (/\b(?:afk|away|abwesend|abwesenheit)\b/i.test(stripFormatting(message))) onChatText(message);
    });
    bot.on('spawn', () => {
      if (spawned || stopped) return;
      spawned = true;
      send({ type: 'status', status: 'online' });
      log('success', 'Vollständig verbunden. Sende /afk.');
      bot.chat('/afk');
      if (!afkState) {
        afkState = true;
        send({ type: 'afk', active: true, at: new Date().toISOString() });
        log('info', 'AFK-Zeit läuft ab dem gesendeten /afk-Befehl.');
      }
      afkResponseTimer = setTimeout(() => {
        if (afkState) log('warn', 'Der Server hat /afk nicht ausdrücklich bestätigt. Die Zeit läuft ab dem gesendeten Befehl.');
      }, 15000);
      afkResponseTimer.unref?.();
    });
    bot.on('end', (reason) => {
      clearTimeout(afkResponseTimer);
      if (afkState) {
        afkState = false;
        send({ type: 'afk', active: false });
      }
      if (!stopped) {
        log('warn', `Verbindung beendet${reason ? `: ${stripFormatting(reason)}` : ''}.`);
        send({ type: 'status', status: 'offline' });
      }
      bot = null;
      if (!stopped) setTimeout(() => process.exit(1), 250).unref?.();
    });
  } catch (error) {
    log('error', friendlyError(error));
    send({ type: 'status', status: 'error', error: friendlyError(error) });
    process.exitCode = 1;
  }
}

function stop(reason = 'user') {
  if (stopped) return;
  stopped = true;
  if (routeProxy && routeProxy.exitCode === null) routeProxy.kill();
  clearTimeout(afkResponseTimer);
  clearInterval(resourceTimer);
  if (afkState) {
    afkState = false;
    send({ type: 'afk', active: false });
  }
  send({ type: 'status', status: 'stopping' });
  log('info', 'Bot wird getrennt.');
  if (bot) {
    const current = bot;
    bot = null;
    current.quit('Manager stop');
    setTimeout(() => process.exit(0), 1200).unref?.();
  } else {
    process.exit(0);
  }
}

process.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'start') start(message).catch((error) => {
    log('error', friendlyError(error));
    send({ type: 'status', status: 'error', error: friendlyError(error) });
    process.exit(1);
  });
  if (message.type === 'stop') stop(message.reason);
});

process.on('disconnect', () => stop('backend-disconnected'));
process.on('SIGTERM', () => stop('sigterm'));
process.on('SIGINT', () => stop('sigint'));
