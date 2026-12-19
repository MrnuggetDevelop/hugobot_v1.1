import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import yazl from 'yazl';
const [sourceArg, outputArg] = process.argv.slice(2);
if (!sourceArg || !outputArg || !process.env.HUGO_PLUGIN_PRIVATE_KEY || !process.env.HUGO_PLUGIN_PUBLIC_KEY) {
  console.error('Verwendung: HUGO_PLUGIN_PRIVATE_KEY=… HUGO_PLUGIN_PUBLIC_KEY=… node scripts/sign-plugin-release.js <plugin-ordner> <release-ordner>');
  process.exit(2);
}
const source = path.resolve(sourceArg);
const output = path.resolve(outputArg);
const privateKey = crypto.createPrivateKey(fs.readFileSync(process.env.HUGO_PLUGIN_PRIVATE_KEY));
const publicKey = crypto.createPublicKey(fs.readFileSync(process.env.HUGO_PLUGIN_PUBLIC_KEY));

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

async function collect(directory, relative = '') {
  const entries = await fsp.readdir(path.join(directory, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (['.git', 'node_modules', '.env'].includes(entry.name) || entry.name.endsWith('.pem') || entry.name.endsWith('.key')) continue;
    const item = path.posix.join(relative.replaceAll('\\', '/'), entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symlinks sind nicht erlaubt: ${item}`);
    if (entry.isDirectory()) files.push(...await collect(directory, item));
    else if (entry.isFile() && item !== 'hugo-plugin.json') files.push(item);
  }
  return files;
}

async function main() {
  const manifestPath = path.join(source, 'plugin.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  if (privateKey.asymmetricKeyType !== 'ed25519' || publicKey.asymmetricKeyType !== 'ed25519') throw new Error('Nur Ed25519-Schlüssel werden unterstützt.');
  manifest.signingPublicKey = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const manifestText = `${canonical(manifest)}\n`;
  await fsp.mkdir(output, { recursive: true });
  const archivePath = path.join(output, 'hugo-plugin.zip');
  await new Promise((resolve, reject) => {
    const stream = fs.createWriteStream(archivePath, { mode: 0o600 });
    const archive = new yazl.ZipFile();
    stream.on('close', resolve);
    stream.on('error', reject);
    archive.on('error', reject);
    archive.outputStream.pipe(stream);
    archive.addBuffer(Buffer.from(manifestText), 'hugo-plugin.json', { mode: 0o600 });
    collect(source).then((files) => {
      for (const file of files) archive.addFile(path.join(source, file), file.replaceAll('\\', '/'));
      archive.end();
    }).catch(reject);
  });
  const bytes = await fsp.readFile(archivePath);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  const signed = Buffer.from(`${canonical(manifest)}\n${digest}`, 'utf8');
  const signature = crypto.sign(null, signed, privateKey).toString('base64');
  await fsp.writeFile(path.join(output, 'hugo-plugin.json'), manifestText, { mode: 0o600 });
  await fsp.writeFile(path.join(output, 'hugo-plugin.sig'), `${signature}\n`, { mode: 0o600 });
  console.log(`Signiertes Plugin erstellt: ${output}`);
  console.log(`Version ${manifest.version} · SHA-256 ${digest}`);
}

main().catch((error) => {
  console.error(`Plugin-Signierung fehlgeschlagen: ${error.message}`);
  process.exitCode = 1;
});
