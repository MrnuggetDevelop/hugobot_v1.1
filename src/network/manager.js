import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import net from 'node:net';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { db, dataDir } from '../database/store.js';

const root = path.join(dataDir, 'network-profiles');
const wireGuardServiceRoot = process.platform==='win32'&&!process.env.HUGO_DATA_DIR&&!process.env.APP_DATA_DIR
  ? path.join(process.env.ProgramData||'C:\\ProgramData','HugoSMP','WireGuard','Profiles')
  : root;
const importRoot = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'SpawnerBot', 'VPN')
  : null;
const wgBin = process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files','WireGuard','wireguard.exe') : 'wg-quick';
function resolveOpenVpnExecutable() {
  if (process.platform !== 'win32') return 'openvpn';
  const candidates = [
    process.env.OPENVPN_EXE,
    path.join(process.env.ProgramW6432 || 'C:\\Program Files', 'OpenVPN', 'bin', 'openvpn.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'OpenVPN', 'bin', 'openvpn.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'OpenVPN', 'bin', 'openvpn.exe')
  ].filter((item) => item && path.isAbsolute(item));
  return candidates.find((item) => fs.existsSync(item)) || candidates[0];
}
const openvpnBin = resolveOpenVpnExecutable();
function safe(row) { return { id:row.id,name:row.name,protocol:row.protocol,location:row.location,interfaceAlias:row.interface_alias || '',status:row.status,connectedAt:row.connected_at,lastError:row.last_error,createdAt:row.created_at }; }
function safeCommandOutput(output) { return output.replace(/[A-Za-z0-9+/]{40,}={0,2}/g, '[Schlüssel redigiert]').trim().slice(0, 800); }
function exec(bin,args,timeout=30000,windowsHide=true) { return new Promise((resolve,reject)=>{const p=spawn(bin,args,{windowsHide,stdio:['ignore','pipe','pipe']});let out='',err='';const t=setTimeout(()=>{p.kill();reject(new Error(`VPN-Befehl ${path.basename(bin)} hat das Zeitlimit von ${Math.round(timeout/1000)} Sekunden überschritten.`));},timeout);p.stdout.on('data',d=>out+=d.toString());p.stderr.on('data',d=>err+=d.toString());p.on('error',e=>{clearTimeout(t);reject(new Error(`${path.basename(bin)} konnte nicht gestartet werden: ${e.message}`));});p.on('close',code=>{clearTimeout(t);if(code===0){resolve();return;}const details=safeCommandOutput(err||out);reject(new Error(`${path.basename(bin)} beendet mit Code ${code}${details?`: ${details}`:''}`));});}); }
function capture(bin,args,timeout=10000){return new Promise((resolve,reject)=>{const p=spawn(bin,args,{windowsHide:true,stdio:['ignore','pipe','ignore']});let out='';const t=setTimeout(()=>{p.kill();reject(new Error('Adapterabfrage hat das Zeitlimit überschritten.'));},timeout);p.stdout.on('data',d=>{out+=d.toString();if(out.length>1024*1024)p.kill();});p.on('error',e=>{clearTimeout(t);reject(e);});p.on('close',code=>{clearTimeout(t);code===0?resolve(out.trim()):reject(new Error('Adapterabfrage fehlgeschlagen.'));});});}
function elevated(bin,args,timeout=45000){if(process.platform!=='win32')return exec(bin,args,timeout);const quote=value=>`'${String(value).replaceAll("'","''")}'`;const argumentLine=args.map((value)=>`"${String(value).replaceAll('"','\\"')}"`).join(' ');const command=`$p=Start-Process -FilePath ${quote(bin)} -ArgumentList ${quote(argumentLine)} -Verb RunAs -Wait -PassThru; exit $p.ExitCode`;return exec('powershell.exe',['-NoProfile','-Command',command],timeout,false);}
async function startExistingWireGuardService(profileId){
  const serviceName=`WireGuardTunnel$${wireGuardTunnelName(profileId)}`;
  try{
    await capture('sc.exe',['query',serviceName],5000);
  }catch{
    return false;
  }
  await elevated('sc.exe',['start',serviceName]);
  return true;
}
function openVpnPidFile(id) { return path.join(root, `${id}.openvpn.pid`); }
export function validWireGuardConfig(contents) {
  let section = '';
  let interfaceCount = 0;
  const interfaceFields = new Set();
  const peerFields = [];
  let currentFields = null;
  for (const rawLine of contents.split(/\r?\n/)) {
    const raw = rawLine.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith(';')) continue;
    const line = raw.split('#', 1)[0].trim();
    if (!line) continue;
    const header = line.match(/^\[([a-z]+)\]$/i);
    if (header) {
      section = header[1].toLowerCase();
      if (!['interface', 'peer'].includes(section)) return false;
      if (section === 'interface') { interfaceCount += 1; currentFields = interfaceFields; }
      else { currentFields = new Set(); peerFields.push(currentFields); }
      continue;
    }
    const entry = line.match(/^([a-z][a-z0-9]*)\s*=\s*(.+)$/i);
    if (!entry || !['interface', 'peer'].includes(section)) return false;
    const key = entry[1].toLowerCase();
    const allowed = section === 'interface'
      ? ['privatekey', 'address', 'dns', 'mtu', 'listenport', 'table']
      : ['publickey', 'presharedkey', 'allowedips', 'endpoint', 'persistentkeepalive'];
    if (!allowed.includes(key)) return false;
    const value=entry[2].trim();
    if(currentFields.has(key))return false;
    if (key === 'privatekey' || key === 'publickey' || key === 'presharedkey') {
      if (!/^[A-Za-z0-9+/]{43}=$/.test(value) || Buffer.from(value,'base64').length!==32) return false;
    } else if (key === 'address' || key === 'allowedips') {
      const prefixes=value.split(',').map(item=>item.trim());
      if(!prefixes.length||prefixes.some(item=>!validIpPrefix(item)))return false;
    } else if (key === 'dns') {
      const servers=value.split(',').map(item=>item.trim());
      if(!servers.length||servers.some(item=>net.isIP(item)===0&&!/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*\.?$/.test(item)))return false;
    } else if (key === 'endpoint' && !validEndpoint(value)) return false;
    else if (key === 'listenport' && !validPort(value,true)) return false;
    else if (key === 'mtu' && (!/^\d+$/.test(value)||Number(value)<576||Number(value)>65535)) return false;
    else if (key === 'persistentkeepalive' && value.toLowerCase()!=='off'&&!validPort(value,true)) return false;
    else if (key === 'table' && !validTable(value)) return false;
    currentFields.add(key);
  }
  return interfaceCount === 1 && interfaceFields.has('privatekey') && interfaceFields.has('address') && peerFields.length >= 1
    && peerFields.every((fields) => fields.has('publickey') && fields.has('endpoint') && fields.has('allowedips'));
}
function validPort(value,allowZero=false){if(!/^\d+$/.test(value))return false;const port=Number(value);return Number.isSafeInteger(port)&&port>=(allowZero?0:1)&&port<=65535;}
function validTable(value){if(/^(?:off|auto|main)$/i.test(value))return true;if(!/^\d+$/.test(value))return false;const table=Number(value);return Number.isSafeInteger(table)&&table<=0xffffffff;}
function validIpPrefix(value){const parts=value.split('/');if(parts.length>2)return false;const family=net.isIP(parts[0]);if(!family)return false;if(parts.length===1)return true;if(!/^\d+$/.test(parts[1]))return false;const prefix=Number(parts[1]);return Number.isInteger(prefix)&&prefix>=0&&prefix<=(family===4?32:128);}
function validEndpoint(value){let host,portText;if(value.startsWith('[')){const end=value.indexOf(']');if(end<0||value[end+1]!==':')return false;host=value.slice(1,end);portText=value.slice(end+2);if(net.isIP(host)!==6)return false;}else{const separator=value.lastIndexOf(':');if(separator<1)return false;host=value.slice(0,separator);portText=value.slice(separator+1);if(net.isIP(host)!==4&&!/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*\.?$/.test(host))return false;}return validPort(portText);}
export function wireGuardTunnelName(profileId){const name=String(profileId).replaceAll('-','');if(!/^[a-f0-9]{32}$/i.test(name))throw new Error('WireGuard-Profil-ID ist ungültig.');return name;}
function wireGuardServiceConfigPath(profileId){return path.join(wireGuardServiceRoot,`${wireGuardTunnelName(profileId)}.conf`);}
async function removeWireGuardServiceConfig(profile){const staged=wireGuardServiceConfigPath(profile.id);if(path.resolve(staged)!==path.resolve(profile.config_path))await fsp.rm(staged,{force:true});}
export async function wireGuardTunnelConfig(profile){const target=wireGuardServiceConfigPath(profile.id),source=path.resolve(profile.config_path);await fsp.mkdir(wireGuardServiceRoot,{recursive:true,mode:0o700});await restrictConfigPermissions(wireGuardServiceRoot,true);if(source!==target){try{await fsp.copyFile(source,target,fs.constants.COPYFILE_EXCL);}catch(error){if(error.code!=='EEXIST')throw error;const [sourceContents,targetContents]=await Promise.all([fsp.readFile(source),fsp.readFile(target)]);if(!sourceContents.equals(targetContents))throw new Error('WireGuard-Tunneldatei existiert bereits mit abweichendem Inhalt.');}}try{await fsp.chmod(target,0o600);}catch{}await restrictConfigPermissions(target);return target;}
async function restrictConfigPermissions(targetPath, isDirectory = false) {
  if (process.platform !== 'win32') return;
  const owner = `${process.env.USERDOMAIN || '.'}\\${process.env.USERNAME || ''}`;
  const inheritance = isDirectory ? '(OI)(CI)F' : 'F';
  await exec('icacls.exe', [targetPath, '/inheritance:r', '/grant:r', `${owner}:${inheritance}`, `*S-1-5-18:${inheritance}`, `*S-1-5-32-544:${inheritance}`], 15000);
}
function digestConfig(contents) { return crypto.createHash('sha256').update(contents).digest('hex'); }
function quotePowerShell(value) { return `'${String(value).replaceAll("'", "''")}'`; }
function relayScriptPath() { return fileURLToPath(new URL('./windows-route-proxy.ps1', import.meta.url)); }
export function parseIpifyResponse(response, family = 'ipv4') {
  const split = response.indexOf('\r\n\r\n');
  if (split < 0) throw new Error('Antwort des IP-Prüfdienstes ist ungültig.');
  const header = response.slice(0, split);
  const status = Number(header.match(/^HTTP\/\d(?:\.\d)?\s+(\d+)/i)?.[1]);
  if (status !== 200) throw new Error(`IP-Prüfdienst antwortete mit HTTP ${status || 'unbekannt'}.`);
  let body = response.slice(split + 4).trim();
  if (/\btransfer-encoding:\s*chunked\b/i.test(header)) {
    let decoded = '';
    while (body) {
      const end = body.indexOf('\r\n');
      if (end < 0) break;
      const length = Number.parseInt(body.slice(0, end).split(';')[0], 16);
      if (!Number.isFinite(length) || length <= 0) break;
      decoded += body.slice(end + 2, end + 2 + length);
      body = body.slice(end + 2 + length + 2);
    }
    body = decoded.trim();
  }
  if (net.isIP(body) !== (family === 'ipv6' ? 6 : 4)) throw new Error(`IP-Prüfdienst lieferte keine gültige ${family === 'ipv6' ? 'IPv6' : 'IPv4'}-Adresse.`);
  return body;
}
function startRouteRelay({ host, port, interfaceIndex, family = 'IPv4' }) {
  return new Promise((resolve, reject) => {
    const command = `& ([ScriptBlock]::Create((Get-Content -Raw -LiteralPath ${quotePowerShell(relayScriptPath())}))) -TargetHost ${quotePowerShell(host)} -TargetPort ${port} -InterfaceIndex ${interfaceIndex} -ParentPid ${process.pid} -AddressFamily ${quotePowerShell(family)}`;
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', command], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    const timeout = setTimeout(() => { child.kill(); reject(new Error('VPN-Relay wurde nicht rechtzeitig gestartet.')); }, 10000);
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      const portLine = output.split(/\r?\n/, 1)[0].trim();
      if (/^\d+$/.test(portLine)) { clearTimeout(timeout); resolve({ child, port: Number(portLine) }); }
    });
    child.once('error', (error) => { clearTimeout(timeout); reject(new Error(`VPN-Relay konnte nicht gestartet werden: ${error.message}`)); });
    child.once('exit', (code) => { clearTimeout(timeout); reject(new Error(`VPN-Relay wurde vorzeitig beendet (${code ?? 'unbekannt'}).`)); });
  });
}
function requestPublicIpThroughRelay(localPort, family = 'ipv4') {
  const host = family === 'ipv6' ? 'api6.ipify.org' : 'api.ipify.org';
  return new Promise((resolve, reject) => {
    const transport = net.connect(localPort, '127.0.0.1');
    const secure = tls.connect({ socket: transport, servername: host, rejectUnauthorized: true });
    let response = '';
    const timeout = setTimeout(() => secure.destroy(new Error('IP-Prüfung über VPN hat das Zeitlimit überschritten.')), 12000);
    secure.once('secureConnect', () => secure.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\nAccept: text/plain\r\n\r\n`));
    secure.on('data', (chunk) => {
      response += chunk.toString('utf8');
      if (response.length > 32768) secure.destroy(new Error('Antwort des IP-Prüfdienstes ist zu groß.'));
    });
    secure.once('end', () => {
      clearTimeout(timeout);
      try { resolve(parseIpifyResponse(response, family)); } catch (error) { reject(error); }
    });
    secure.once('error', (error) => { clearTimeout(timeout); reject(error); });
    secure.once('close', () => clearTimeout(timeout));
  });
}
async function startOpenVpnWindows(profile) {
  const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
  const argumentLine = `--config "${profile.config_path}"${profile.interface_alias ? ` --dev-node "${profile.interface_alias}"` : ''}`;
  const command = `$p=Start-Process -FilePath ${quote(openvpnBin)} -ArgumentList ${quote(argumentLine)} -Verb RunAs -WindowStyle Hidden -PassThru; Set-Content -LiteralPath ${quote(openVpnPidFile(profile.id))} -Value $p.Id`;
  await exec('powershell.exe', ['-NoProfile', '-Command', command], 45000, false);
}
async function stopOpenVpnProfile(profile) {
  const pidText = await fsp.readFile(openVpnPidFile(profile.id), 'utf8').catch(() => '');
  const pid = Number(pidText.trim());
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('OpenVPN-Prozess-ID fehlt.');
  if (process.platform === 'win32') {
    const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
    const command = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if (!$p -or !$p.CommandLine.Contains(${quote(profile.config_path)})) { exit 3 }; Stop-Process -Id ${pid} -Force`;
    await elevated('powershell.exe', ['-NoProfile', '-Command', command]);
  } else {
    let commandLine = '';
    try { commandLine = await fsp.readFile(`/proc/${pid}/cmdline`, 'utf8'); }
    catch { commandLine = await new Promise((resolve, reject) => {
      const child = spawn('ps', ['-p', String(pid), '-o', 'command='], { stdio: ['ignore', 'pipe', 'ignore'] });
      let output = '';
      child.stdout.on('data', (chunk) => { output += chunk; });
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve(output) : reject(new Error('OpenVPN-Prozess ist nicht mehr verfügbar.')));
    }); }
    if (!commandLine.includes(profile.config_path) || !commandLine.toLowerCase().includes('openvpn')) throw new Error('OpenVPN-Prozess stimmt nicht mit diesem Profil überein.');
    process.kill(pid, 'SIGTERM');
  }
  await fsp.rm(openVpnPidFile(profile.id), { force: true });
}
export const networkManager = {
  async list({includeInterfaces=true}={}) { await fsp.mkdir(root,{recursive:true,mode:0o700});return {platform:process.platform,profiles:db.prepare('SELECT * FROM network_profiles ORDER BY created_at').all().map(safe),interfaces:includeInterfaces?await this.interfaces({includeDisconnected:true}):[]}; },
  async interfaces({includeDisconnected=false}={}) {
    if(process.platform!=='win32')return [];
    const activeFilter=includeDisconnected?'':'$_.Status -eq \'Up\' -and ';
    const script=`Get-NetAdapter -IncludeHidden | Where-Object { ${activeFilter}$_.InterfaceDescription -match '(?i)wireguard|openvpn|wintun|tap|vpn' } | Select-Object Name,InterfaceDescription,ifIndex,Status | ConvertTo-Json -Compress`;
    try {const output=await capture('powershell.exe',['-NoProfile','-Command',script]);if(!output)return [];const values=JSON.parse(output);return (Array.isArray(values)?values:[values]).map(item=>({name:String(item.Name||''),description:String(item.InterfaceDescription||''),interfaceIndex:Number(item.ifIndex),status:String(item.Status||'')})).filter(item=>item.name&&Number.isSafeInteger(item.interfaceIndex)&&item.interfaceIndex>0);}catch{return [];}
  },
  async add({name,protocol,configPath,location=''}) {
    if(!/^[A-Za-z0-9][A-Za-z0-9_. -]{0,47}$/.test(name)||!['wireguard','openvpn'].includes(protocol))throw new Error('Profilname oder Protokoll ungültig.');
    const ext=protocol==='wireguard'?'.conf':'.ovpn';if(path.extname(configPath).toLowerCase()!==ext)throw new Error(`Für ${protocol} wird ${ext} erwartet.`);
    const stat=await fsp.stat(configPath);if(!stat.isFile()||stat.size>256*1024)throw new Error('Konfigurationsdatei fehlt oder überschreitet 256 KB.');if(protocol==='wireguard'&&!validWireGuardConfig(await fsp.readFile(configPath,'utf8')))throw new Error('WireGuard-Konfiguration ist ungültig oder enthält nicht unterstützte Direktiven. Prüfe Interface/Peer, Schlüssel, Adressen, Endpoint und AllowedIPs.');
    const id=crypto.randomUUID(),fileId=protocol==='wireguard'?wireGuardTunnelName(id):id,dest=path.join(root,`${fileId}${ext}`);await fsp.mkdir(root,{recursive:true,mode:0o700});await restrictConfigPermissions(root,true);await fsp.copyFile(configPath,dest);try{await fsp.chmod(dest,0o600);}catch{}await restrictConfigPermissions(dest);
    const now=new Date().toISOString();db.prepare('INSERT INTO network_profiles(id,name,protocol,config_path,location,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,name,protocol,dest,String(location).slice(0,80),now,now);return this.get(id);
  },
  async importLocalConfigs(){
    if(process.platform!=='win32'||!importRoot)throw new Error('Der lokale WireGuard-Importordner ist nur unter Windows verfügbar.');
    await fsp.mkdir(importRoot,{recursive:true,mode:0o700});
    await restrictConfigPermissions(importRoot,true);
    const imported=[];const skipped=[];
    const entries=(await fsp.readdir(importRoot,{withFileTypes:true})).filter((entry)=>entry.isFile()&&path.extname(entry.name).toLowerCase()==='.conf').sort((a,b)=>a.name.localeCompare(b.name));
    const knownNames=new Set(db.prepare('SELECT name FROM network_profiles WHERE protocol=?').all('wireguard').map((row)=>row.name.toLowerCase()));
    const knownDigests=new Set();
    for(const row of db.prepare('SELECT config_path FROM network_profiles WHERE protocol=?').all('wireguard')){try{knownDigests.add(digestConfig(await fsp.readFile(row.config_path)));}catch{}}
    for(const entry of entries){
      const source=path.join(importRoot,entry.name);
      try{
        await restrictConfigPermissions(source);
        const stat=await fsp.stat(source);if(stat.size<1||stat.size>256*1024){skipped.push({file:entry.name,reason:'invalid-size'});continue;}
        const contents=await fsp.readFile(source,'utf8');if(!validWireGuardConfig(contents)){skipped.push({file:entry.name,reason:'invalid-wireguard-config'});continue;}
        const digest=digestConfig(contents);if(knownDigests.has(digest)){skipped.push({file:entry.name,reason:'already-imported'});continue;}
        const stem=path.basename(entry.name,path.extname(entry.name)).replace(/[^A-Za-z0-9_. -]/g,'-').replace(/^[^A-Za-z0-9]+/,'').slice(0,48)||'WireGuard';
        let name=stem;let suffix=2;while(knownNames.has(name.toLowerCase())){const tail=`-${suffix++}`;name=`${stem.slice(0,48-tail.length)}${tail}`;}
        const profile=await this.add({name,protocol:'wireguard',configPath:source});
        knownNames.add(name.toLowerCase());knownDigests.add(digest);imported.push(profile);
      }catch{skipped.push({file:entry.name,reason:'import-failed'});}
    }
    return {directory:importRoot,found:entries.length,imported,skipped};
  },
  get(id){const row=db.prepare('SELECT * FROM network_profiles WHERE id=?').get(id);if(!row)throw new Error('Profil nicht gefunden.');return safe(row);},
  async setInterface(id,interfaceAlias){
    const profile=db.prepare('SELECT id,protocol FROM network_profiles WHERE id=?').get(id);if(!profile)throw new Error('Profil nicht gefunden.');
    if(db.prepare('SELECT 1 FROM accounts WHERE (vpn_profile_id=? OR network_exit_profile_id=?) AND desired_online=1 LIMIT 1').get(id,id))throw new Error('Stoppe zuerst die zugewiesenen Bots, bevor du den Netzwerkadapter wechselst.');
    if(interfaceAlias!==null){const alias=String(interfaceAlias);const match=(await this.interfaces({includeDisconnected:true})).find(item=>item.name===alias);if(!match)throw new Error('Der gewählte VPN-Netzwerkadapter ist nicht installiert.');const adapterInfo=`${match.name} ${match.description}`;if(profile.protocol==='openvpn'&&!/openvpn|tap|dco/i.test(adapterInfo))throw new Error('Wähle für ein OpenVPN-Profil einen OpenVPN-, TAP- oder DCO-Adapter.');if(profile.protocol==='wireguard'&&!/wireguard|wintun/i.test(adapterInfo))throw new Error('Wähle für ein WireGuard-Profil einen WireGuard- oder Wintun-Adapter.');if(db.prepare("SELECT 1 FROM network_profiles WHERE interface_alias=? AND id<>?").get(alias,id))throw new Error('Dieser VPN-Adapter ist bereits einem anderen Profil zugeordnet.');interfaceAlias=alias;}
    db.prepare('UPDATE network_profiles SET interface_alias=?,updated_at=? WHERE id=?').run(interfaceAlias,new Date().toISOString(),id);return this.get(id);
  },
  async routingConfig(id){
    const row=db.prepare('SELECT * FROM network_profiles WHERE id=?').get(id);if(!row)throw new Error('VPN-Profil nicht gefunden.');
    if(row.status!=='connected')throw new Error('Das zugewiesene VPN-Profil ist nicht verbunden.');
    if(process.platform!=='win32')throw new Error('Individuelle VPN-Routen pro Account sind derzeit nur unter Windows verfügbar.');
    if(!row.interface_alias)throw new Error('Wähle im Network Manager zuerst den passenden VPN-Netzwerkadapter.');
    const adapter=(await this.interfaces()).find(item=>item.name===row.interface_alias);if(!adapter)throw new Error('Der VPN-Netzwerkadapter ist nicht aktiv. Bot wurde aus Sicherheitsgründen nicht gestartet.');
    return {interfaceIndex:adapter.interfaceIndex,interfaceAlias:adapter.name,profileId:row.id,profileName:row.name};
  },
  async networkExitConfig(id){
    const profile=db.prepare('SELECT id,name,protocol,status,interface_alias FROM network_profiles WHERE id=?').get(id);
    if(!profile)throw new Error('Zugewiesener Network Exit fehlt. Bot wurde nicht über die Standardroute gestartet.');
    if(profile.protocol!=='wireguard')throw new Error('Network Exits unterstützen derzeit nur WireGuard-Profile.');
    if(profile.status!=='connected')throw new Error(`Network Exit „${profile.name}“ ist nicht verbunden. Bot wurde nicht über die Standardroute gestartet.`);
    try{return await this.routingConfig(id);}catch(error){
      try{
        // WireGuard may report the service as running before Windows exposes
        // its adapter after boot. Wait for the exact adapter, then re-check
        // the route before starting any bot.
        await this.waitForAdapter(profile,new Set(),60000);
        return await this.routingConfig(id);
      }catch(retryError){
        const detail=retryError?.message||error.message;
        throw new Error(`Network Exit „${profile.name}“ ist nicht verfügbar. Bot wurde nicht über die Standardroute gestartet. (${detail})`);
      }
    }
  },
  async waitForAdapter(profile,previousNames,timeoutMs=60000){
    const adapterPattern=profile.protocol==='openvpn'?/openvpn|tap|dco/i:/wireguard|wintun/i;
    const deadline=Date.now()+timeoutMs;
    while(Date.now()<deadline){
      const adapters=await this.interfaces({includeDisconnected:true});
      const candidates=adapters.filter((adapter)=>adapter.status==='Up'&&adapterPattern.test(`${adapter.name} ${adapter.description}`));
      const match=profile.interface_alias?candidates.find((adapter)=>adapter.name===profile.interface_alias):candidates.find((adapter)=>!previousNames.has(adapter.name))||candidates.find((adapter)=>!db.prepare("SELECT 1 FROM network_profiles WHERE interface_alias=? AND id<>? AND status='connected'").get(adapter.name,profile.id));
      if(match){if(!profile.interface_alias)db.prepare('UPDATE network_profiles SET interface_alias=?,updated_at=? WHERE id=?').run(match.name,new Date().toISOString(),profile.id);return match;}
      await new Promise((resolve)=>setTimeout(resolve,1000));
    }
    throw new Error(`Für ${profile.name} wurde innerhalb von ${Math.round(timeoutMs/1000)} Sekunden kein aktiver ${profile.protocol==='openvpn'?'OpenVPN':'WireGuard'}-Adapter erkannt.`);
  },
  async publicIp(id,{family='ipv4'}={}){
    if(!['ipv4','ipv6'].includes(family))throw new Error('IP-Adressfamilie ist ungültig.');
    const route=await this.routingConfig(id);
    const host=family==='ipv6'?'api6.ipify.org':'api.ipify.org';
    const relay=await startRouteRelay({host,port:443,interfaceIndex:route.interfaceIndex,family:family==='ipv6'?'IPv6':'IPv4'});
    try { return {profileId:route.profileId,profileName:route.profileName,interfaceAlias:route.interfaceAlias,family,ip:await requestPublicIpThroughRelay(relay.port,family),checkedAt:new Date().toISOString()}; }
    finally { if(relay.child.exitCode===null)relay.child.kill(); }
  },
  async assignAccount(accountId,profileId){
    const account=db.prepare('SELECT desired_online FROM accounts WHERE id=?').get(accountId);if(!account)throw new Error('Konto nicht gefunden.');
    if(account.desired_online)throw new Error('Stoppe den Bot zuerst, bevor du seine VPN-Zuweisung änderst.');
    if(profileId!==null)await this.routingConfig(profileId);
    db.prepare('UPDATE accounts SET vpn_profile_id=? WHERE id=?').run(profileId,accountId);
    return {accountId,vpnProfileId:profileId,profileName:profileId?this.get(profileId).name:null};
  },
  async assignNetworkExit(accountId,profileId){
    const account=db.prepare('SELECT desired_online FROM accounts WHERE id=?').get(accountId);if(!account)throw new Error('Konto nicht gefunden.');
    if(account.desired_online)throw new Error('Stoppe den Bot zuerst, bevor du seinen Network Exit änderst.');
    if(profileId!==null){const profile=db.prepare('SELECT name,protocol FROM network_profiles WHERE id=?').get(profileId);if(!profile)throw new Error('WireGuard-Exit-Profil nicht gefunden.');if(profile.protocol!=='wireguard')throw new Error('Network Exits unterstützen derzeit nur WireGuard-Profile.');}
    db.prepare('UPDATE accounts SET network_exit_profile_id=? WHERE id=?').run(profileId,accountId);
    return {accountId,networkExitProfileId:profileId,profileName:profileId?this.get(profileId).name:null};
  },
  async run(operation,id){if(!['connect','disconnect','status'].includes(operation))throw new Error('VPN-Operation ist ungültig.');if(operation==='connect')return this.connect(id);if(operation==='disconnect')return this.disconnect(id);return this.get(id);},
  async connect(id){const p=db.prepare('SELECT * FROM network_profiles WHERE id=?').get(id);if(!p)throw new Error('Profil nicht gefunden.');if(p.interface_alias&&db.prepare("SELECT 1 FROM network_profiles WHERE interface_alias=? AND id<>? AND status='connected' LIMIT 1").get(p.interface_alias,id))throw new Error('Der ausgewählte VPN-Adapter wird bereits von einem anderen verbundenen Profil verwendet.');let cleanupOnFailure=false;try{const before=new Set(process.platform==='win32'?(await this.interfaces({includeDisconnected:true})).map((item)=>item.name):[]);if(process.platform==='win32'){if(p.protocol==='wireguard'){const existing=await startExistingWireGuardService(p.id);if(!existing){await elevated(wgBin,['/installtunnelservice',await wireGuardTunnelConfig(p)]);cleanupOnFailure=true;}}else{await startOpenVpnWindows(p);cleanupOnFailure=true;}await this.waitForAdapter(p,before);}else if(p.protocol==='wireguard'){await exec('wg-quick',['up',p.config_path]);cleanupOnFailure=true;}else{await exec(openvpnBin,['--config',p.config_path,'--writepid',openVpnPidFile(id),'--daemon']);cleanupOnFailure=true;}db.prepare("UPDATE network_profiles SET status='connected',connected_at=?,last_error=NULL,updated_at=? WHERE id=?").run(new Date().toISOString(),new Date().toISOString(),id);}catch(e){if(cleanupOnFailure){if(process.platform==='win32'&&p.protocol==='wireguard'){try{await elevated(wgBin,['/uninstalltunnelservice',wireGuardTunnelName(p.id)]);await removeWireGuardServiceConfig(p);}catch{}}else try{await stopOpenVpnProfile(p);}catch{}}const message=e.message.slice(0,800);db.prepare("UPDATE network_profiles SET status='error',last_error=?,updated_at=? WHERE id=?").run(message,new Date().toISOString(),id);throw new Error(message);}return this.get(id);},
  async disconnect(id){const p=db.prepare('SELECT * FROM network_profiles WHERE id=?').get(id);if(!p)throw new Error('Profil nicht gefunden.');if(db.prepare('SELECT 1 FROM accounts WHERE (vpn_profile_id=? OR network_exit_profile_id=?) AND desired_online=1 LIMIT 1').get(id,id))throw new Error('Stoppe zuerst die Bots, die diesem Netzwerkprofil zugewiesen sind.');const base=p.protocol==='wireguard'?wireGuardTunnelName(p.id):path.basename(p.config_path,path.extname(p.config_path));try{if(process.platform==='win32'){if(p.protocol==='wireguard')await elevated(wgBin,['/uninstalltunnelservice',base]);else await stopOpenVpnProfile(p);}else if(p.protocol==='wireguard')await exec('wg-quick',['down',p.config_path]);else await stopOpenVpnProfile(p);if(p.protocol==='wireguard')await removeWireGuardServiceConfig(p);db.prepare("UPDATE network_profiles SET status='offline',connected_at=NULL,last_error=NULL,updated_at=? WHERE id=?").run(new Date().toISOString(),id);}catch(e){const message=e.message.slice(0,800);db.prepare('UPDATE network_profiles SET last_error=?,updated_at=? WHERE id=?').run(message,new Date().toISOString(),id);throw new Error(message);}return this.get(id);},
  async remove(id){const p=db.prepare('SELECT * FROM network_profiles WHERE id=?').get(id);if(!p)throw new Error('Profil nicht gefunden.');if(p.status==='connected')throw new Error('Tunnel zuerst trennen.');if(db.prepare('SELECT 1 FROM accounts WHERE vpn_profile_id=? OR network_exit_profile_id=? LIMIT 1').get(id,id))throw new Error('Entferne zuerst die VPN-Zuweisungen oder Network-Exit-Zuweisungen zu diesem Profil.');db.prepare('DELETE FROM network_profiles WHERE id=?').run(id);await fsp.rm(p.config_path,{force:true});if(p.protocol==='wireguard')await removeWireGuardServiceConfig(p);return true;},
  async components(){
    const found={platform:os.platform(),wireguard:false,wireguardImportDirectory:importRoot,openvpn:false,openvpnPath:null,openvpnAdapters:[],openvpnServices:[]};
    if(process.platform==='win32'){
      found.wireguard=fs.existsSync(wgBin);
      found.openvpn=Boolean(openvpnBin&&fs.existsSync(openvpnBin));
      found.openvpnPath=found.openvpn?openvpnBin:null;
      if(found.openvpn){
        try{const output=await capture(openvpnBin,['--show-adapters']);found.openvpnAdapters=[...output.matchAll(/^'([^']+)'\s+\{([^}]+)\}\s+(\S+)/gm)].map(([,name,guid,driver])=>({name,guid,driver}));}catch{}
        try{const output=await capture('powershell.exe',['-NoProfile','-Command',"Get-Service -Name 'OpenVPNService','OpenVPNServiceInteractive' -ErrorAction SilentlyContinue | Select-Object Name,@{Name='Status';Expression={$_.Status.ToString()}} | ConvertTo-Json -Compress"]);const services=JSON.parse(output);found.openvpnServices=(Array.isArray(services)?services:[services]).map((service)=>({name:String(service.Name||''),status:String(service.Status||'')}));}catch{}
      }
      return found;
    }
    for(const [key,bin] of [['wireguard','wg-quick'],['openvpn','openvpn']])try{await exec(bin,['--version'],5000);found[key]=true;}catch{}
    return found;
  }
};
