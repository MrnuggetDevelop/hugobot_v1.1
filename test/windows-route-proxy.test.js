import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const relayScript = path.join(root, 'src', 'network', 'windows-route-proxy.ps1');

async function verifyLocalRelay({ family, host }) {
  const echoServer = net.createServer((socket) => { socket.on('error', () => {}); socket.pipe(socket); });
  await new Promise((resolve, reject) => {
    echoServer.once('error', reject);
    echoServer.listen(0, host, resolve);
  });
  const targetPort = echoServer.address().port;
  const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
  const command = `& ([ScriptBlock]::Create((Get-Content -Raw -LiteralPath ${quote(relayScript)}))) -TargetHost ${quote(host)} -TargetPort ${targetPort} -InterfaceIndex 1 -ParentPid ${process.pid} -AddressFamily ${quote(family)}`;
  const relay = spawn('powershell.exe', ['-NoProfile', '-Command', command], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });

  try {
    const relayPort = await new Promise((resolve, reject) => {
      let output = '';
      const timeout = setTimeout(() => reject(new Error('Relay did not start.')), 10000);
      relay.stdout.on('data', (chunk) => {
        output += chunk.toString();
        const line = output.split(/\r?\n/, 1)[0].trim();
        if (/^\d+$/.test(line)) { clearTimeout(timeout); resolve(Number(line)); }
      });
      relay.once('error', (error) => { clearTimeout(timeout); reject(error); });
      relay.once('exit', (code) => { clearTimeout(timeout); reject(new Error(`Relay exited with ${code}.`)); });
    });

    const response = await new Promise((resolve, reject) => {
      const socket = net.connect(relayPort, '127.0.0.1');
      const timeout = setTimeout(() => reject(new Error('Relay connection timed out.')), 5000);
      socket.once('connect', () => socket.write(`route-check-${family}`));
      socket.once('data', (data) => { clearTimeout(timeout); socket.destroy(); resolve(data.toString()); });
      socket.once('error', (error) => { clearTimeout(timeout); reject(error); });
    });
    assert.equal(response, `route-check-${family}`);
  } finally {
    relay.kill();
    echoServer.close();
  }
}

test('Windows per-interface relay pins IPv4 TCP to the selected interface', { skip: process.platform !== 'win32' }, async () => {
  await verifyLocalRelay({ family: 'IPv4', host: '127.0.0.1' });
});

test('Windows per-interface relay pins IPv6 TCP to the selected interface', { skip: process.platform !== 'win32' }, async () => {
  await verifyLocalRelay({ family: 'IPv6', host: '::1' });
});
