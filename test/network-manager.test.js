import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'hugosmp-network-test-'));
process.env.HUGO_DATA_DIR = path.join(temporaryDirectory, 'data');

const [{ networkManager, parseIpifyResponse, validWireGuardConfig, wireGuardTunnelName, wireGuardTunnelConfig }, { closeDatabase, db }, { PluginManager }] = await Promise.all([
  import('../src/network/manager.js'),
  import('../src/database/store.js'),
  import('../src/plugins/manager.js')
]);

test('network profile APIs keep private config paths out of returned data', async () => {
  const componentStatus = await networkManager.components();
  if (process.platform === 'win32' && componentStatus.openvpn) {
    assert.equal(path.isAbsolute(componentStatus.openvpnPath), true);
    assert.match(componentStatus.openvpnPath, /openvpn\.exe$/i);
    assert.ok(componentStatus.openvpnAdapters.some((adapter) => /dco|tap/i.test(adapter.driver)));
    const installedAdapters = await networkManager.interfaces({ includeDisconnected: true });
    assert.ok(installedAdapters.some((adapter) => /openvpn|tap|dco/i.test(`${adapter.name} ${adapter.description}`)));
  }
  const configPath = path.join(temporaryDirectory, 'profile.conf');
  const secretText = `[Interface]\nPrivateKey = ${crypto.randomBytes(32).toString('base64')}\nAddress = 10.2.0.2/32\nTable = auto\n[Peer]\nPublicKey = ${crypto.randomBytes(32).toString('base64')}\nEndpoint = 192.0.2.1:51820\nAllowedIPs = 0.0.0.0/0\n`;
  await fs.writeFile(configPath, secretText, { mode: 0o600 });
  const invalidConfigPath = path.join(temporaryDirectory, 'invalid.conf');
  await fs.writeFile(invalidConfigPath, '[Interface]\nPrivateKey = invalid\n', { mode: 0o600 });
  await assert.rejects(networkManager.add({ name: 'Invalid tunnel', protocol: 'wireguard', configPath: invalidConfigPath }), /WireGuard-Konfiguration ist ungültig/);

  try {
    const profile = await networkManager.add({
      name: 'Test tunnel',
      protocol: 'wireguard',
      configPath
    });

    assert.equal(profile.name, 'Test tunnel');
    assert.equal(Object.hasOwn(profile, 'config_path'), false);
    assert.equal(Object.hasOwn(profile, 'configPath'), false);
    const storedConfig = db.prepare('SELECT config_path FROM network_profiles WHERE id=?').get(profile.id).config_path;
    assert.match(path.basename(storedConfig), /^[a-f0-9]{32}\.conf$/i);
    assert.equal(wireGuardTunnelName(profile.id).length, 32);
    const legacyConfig = path.join(path.dirname(storedConfig), `${profile.id}.conf`);
    await fs.copyFile(storedConfig, legacyConfig);
    assert.equal(await wireGuardTunnelConfig({ id: profile.id, config_path: legacyConfig }), storedConfig);
    assert.equal((await fs.readFile(legacyConfig)).equals(await fs.readFile(storedConfig)), true);
    assert.deepEqual(await networkManager.run('status', profile.id), profile);
    await assert.rejects(networkManager.run('exec', profile.id), /VPN-Operation ist ungültig/);

    const originalInterfaces = networkManager.interfaces;
    networkManager.interfaces = async () => [{ name: 'WG-Test', description: 'WireGuard Tunnel', interfaceIndex: 42, status: 'Up' }];
    db.prepare("UPDATE network_profiles SET status='connected' WHERE id=?").run(profile.id);
    await networkManager.setInterface(profile.id, 'WG-Test');
    assert.deepEqual(await networkManager.routingConfig(profile.id), {
      interfaceIndex: 42,
      interfaceAlias: 'WG-Test',
      profileId: profile.id,
      profileName: 'Test tunnel'
    });
    networkManager.interfaces = async () => [];
    await assert.rejects(networkManager.routingConfig(profile.id), /VPN-Netzwerkadapter ist nicht aktiv/);
    networkManager.interfaces = originalInterfaces;

    db.prepare("UPDATE network_profiles SET status='offline' WHERE id=?").run(profile.id);
    const accountId = crypto.randomUUID();
    db.prepare('INSERT INTO accounts(id,alias,created_at,vpn_profile_id) VALUES(?,?,?,?)')
      .run(accountId, 'Test account', new Date().toISOString(), profile.id);
    await assert.rejects(networkManager.remove(profile.id), /Entferne zuerst die VPN-Zuweisungen/);
    db.prepare('DELETE FROM accounts WHERE id=?').run(accountId);

    const now = new Date().toISOString();
    db.prepare(`INSERT INTO installed_plugins
      (id,repo,name,category,version,api_version,directory,enabled,publisher_key,key_fingerprint,capabilities,manifest_json,installed_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'network-manager', 'example/network-manager', 'Network Manager', 'NETWORK', '1.0.0', 1,
      path.join(temporaryDirectory, 'plugin'), 1, 'public-key', 'fingerprint', '["network.manage"]', '{}', now, now
    );
    const pluginManager = new PluginManager({ botManager: { children: new Map() } });
    const responses = [];
    await pluginManager.handleRequest('network-manager', { child: { send: (message) => responses.push(message) } }, {
      id: 1,
      method: 'network.run',
      payload: { operation: 'status', profileId: profile.id, configPath: 'C:\\private.ovpn', protocol: 'openvpn' }
    });
    assert.equal(responses[0].result.id, profile.id);
    assert.equal(Object.hasOwn(responses[0].result, 'config_path'), false);
    await assert.rejects(pluginManager.handleRequest('network-manager', { child: { send() {} } }, {
      id: 2,
      method: 'network.run',
      payload: { operation: 'status', profileId: '../private.ovpn' }
    }), /VPN-Profil-ID ist ungültig/);

    const assignedAccountId = crypto.randomUUID();
    db.prepare('INSERT INTO accounts(id,alias,created_at) VALUES(?,?,?)')
      .run(assignedAccountId, 'Plugin assignment test', new Date().toISOString());
    db.prepare("UPDATE network_profiles SET status='offline',interface_alias=NULL WHERE id=?").run(profile.id);
    const exitAssignment = await networkManager.assignNetworkExit(assignedAccountId, profile.id);
    assert.equal(exitAssignment.networkExitProfileId, profile.id);
    assert.equal(db.prepare('SELECT network_exit_profile_id FROM accounts WHERE id=?').get(assignedAccountId).network_exit_profile_id, profile.id);
    const { BotManager } = await import('../src/bot/manager.js');
    const blockedBotManager = new BotManager();
    await assert.rejects(blockedBotManager.start(assignedAccountId), /nicht verbunden.*nicht über die Standardroute gestartet/);
    assert.equal(db.prepare('SELECT desired_online FROM accounts WHERE id=?').get(assignedAccountId).desired_online, 0);
    assert.equal(blockedBotManager.children.has(assignedAccountId), false);
    await networkManager.assignNetworkExit(assignedAccountId, null);
    await assert.rejects(networkManager.networkExitConfig(crypto.randomUUID()), /Zugewiesener Network Exit fehlt/);
    db.prepare("UPDATE network_profiles SET status='connected',interface_alias='WG-Test' WHERE id=?").run(profile.id);
    networkManager.interfaces = async () => [{ name: 'WG-Test', description: 'WireGuard Tunnel', interfaceIndex: 42, status: 'Up' }];
    await pluginManager.handleRequest('network-manager', { child: { send: (message) => responses.push(message) } }, {
      id: 3,
      method: 'network.assignAccount',
      payload: { accountId: assignedAccountId, profileId: profile.id }
    });
    assert.equal(db.prepare('SELECT network_exit_profile_id FROM accounts WHERE id=?').get(assignedAccountId).network_exit_profile_id, profile.id);
    await pluginManager.handleRequest('network-manager', { child: { send: (message) => responses.push(message) } }, {
      id: 4,
      method: 'network.assignAccount',
      payload: { accountId: assignedAccountId, profileId: null }
    });
    assert.equal(db.prepare('SELECT network_exit_profile_id FROM accounts WHERE id=?').get(assignedAccountId).network_exit_profile_id, null);
    db.prepare('DELETE FROM accounts WHERE id=?').run(assignedAccountId);

    const routedAccountId = crypto.randomUUID();
    db.prepare('INSERT INTO accounts(id,alias,created_at,desired_online,network_exit_profile_id) VALUES(?,?,?,?,?)')
      .run(routedAccountId, 'Route loss test', new Date().toISOString(), 1, profile.id);
    db.prepare("UPDATE network_profiles SET status='connected',interface_alias='WG-Test' WHERE id=?").run(profile.id);
    networkManager.interfaces = async () => [];
    const botManager = new BotManager();
    const childEntry = { child: { exitCode: null }, expectedStop: false };
    botManager.children.set(routedAccountId, childEntry);
    botManager.terminate = async () => { childEntry.child.exitCode = 0; botManager.children.delete(routedAccountId); };
    await botManager.enforceAssignedRoutes();
    assert.equal(db.prepare('SELECT desired_online FROM accounts WHERE id=?').get(routedAccountId).desired_online, 1);
    assert.match(botManager.getAccount(routedAccountId).error, /wartet auf die VPN-Wiederverbindung/);
    assert.equal(botManager.retryTimers.has(routedAccountId), true);
    botManager.clearRetry(routedAccountId);
    db.prepare('DELETE FROM accounts WHERE id=?').run(routedAccountId);
    db.prepare("UPDATE network_profiles SET status='offline',interface_alias=NULL WHERE id=?").run(profile.id);

    const listed = (await networkManager.list()).profiles;
    assert.equal(listed.length, 1);
    assert.equal(Object.hasOwn(listed[0], 'config_path'), false);
    assert.equal(await networkManager.remove(profile.id), true);
    assert.equal((await networkManager.list()).profiles.length, 0);
    await assert.rejects(fs.access(storedConfig));
    await fs.rm(legacyConfig, { force: true });
  } finally {
    db.prepare('DELETE FROM installed_plugins WHERE id=?').run('network-manager');
    closeDatabase();
    await fs.rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('public IP probe accepts only valid IPv4 responses', () => {
  assert.equal(parseIpifyResponse('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n203.0.113.8\n'), '203.0.113.8');
  assert.equal(parseIpifyResponse('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0b\r\n203.0.113.8\n\r\n0\r\n\r\n'), '203.0.113.8');
  assert.equal(parseIpifyResponse('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n2001:db8::8\n', 'ipv6'), '2001:db8::8');
  assert.throws(() => parseIpifyResponse('HTTP/1.1 200 OK\r\n\r\nnot-an-ip'), /keine gültige IPv4-Adresse/);
  assert.throws(() => parseIpifyResponse('HTTP/1.1 200 OK\r\n\r\n192.0.2.3', 'ipv6'), /keine gültige IPv6-Adresse/);
  assert.throws(() => parseIpifyResponse('HTTP/1.1 503 Unavailable\r\n\r\n'), /HTTP 503/);
});

test('local WireGuard import validates directives without interpreting comments', () => {
  const config = `# a comment is configuration data, not an instruction to this application\n[Interface]\nPrivateKey = ${'A'.repeat(43)}=\nAddress = 10.2.0.2/32, 2001:db8::2/128\nDNS = 10.2.0.1\nTable = auto\n[Peer]\nPublicKey = ${'B'.repeat(43)}=\nEndpoint = 192.0.2.1:51820\nAllowedIPs = 0.0.0.0/0, ::/0\nPersistentKeepalive = 25\n`;
  assert.equal(validWireGuardConfig(config), true);
  assert.equal(validWireGuardConfig(`${config}PostUp = Remove-Item -Recurse C:\\`), false);
  assert.equal(validWireGuardConfig(config.replace('AllowedIPs = 0.0.0.0/0, ::/0', 'AllowedIPs = invalid/999')), false);
  assert.equal(validWireGuardConfig(config.replace('Endpoint = 192.0.2.1:51820', 'Endpoint = example.org:bad')), false);
  assert.equal(validWireGuardConfig(config.replace(`PrivateKey = ${'A'.repeat(43)}=`, 'PrivateKey = not-a-key')), false);
  assert.equal(validWireGuardConfig(config.replace('PersistentKeepalive = 25', 'PersistentKeepalive = nope')), false);
});
