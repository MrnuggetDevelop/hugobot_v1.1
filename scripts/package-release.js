import 'dotenv/config';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import yazl from 'yazl';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const nodeVersion = 'v26.15.1';
const packageDir = path.join(root, 'release', 'package');
const platformName = process.platform === 'win32' ? 'windows' : process.platform;
const outputName = `HugoSMP-${pkg.version}-${platformName}-${process.arch}.${process.platform === 'win32' ? 'zip' : 'tar.gz'}`;
const outputFile = path.join(root, 'release', outputName);

function execute(command, args) {
  const commandProcessor = process.platform === 'win32' && /\.cmd$/i.test(command);
  const result = commandProcessor
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `${command} ${args.map((arg) => /[\s"&<>|^]/.test(arg) ? `"${String(arg).replaceAll('"', '""')}"` : arg).join(' ')}`], { cwd: root, stdio: 'inherit', windowsHide: true })
    : spawnSync(command, args, { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`Befehl fehlgeschlagen: ${command} ${args.join(' ')}`);
}

function pruneDevDependencies(targetDirectory) {
  const candidates = [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')].filter(Boolean);
  const npmCli = candidates.find((candidate) => fs.existsSync(candidate));
  if (!npmCli) throw new Error('npm-CLI konnte für die Release-Paketierung nicht gefunden werden.');
  const result = spawnSync(process.execPath, [npmCli, 'prune', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: targetDirectory, stdio: 'inherit', windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`Entwicklungsabhängigkeiten konnten nicht entfernt werden (Exit-Code ${result.status}).`);
}

async function copyAppFiles() {
  const files = ['package.json', 'package-lock.json', 'README.md', '.env.example', 'index.html', 'Launcher.bat', 'Start.bat', 'Stop.bat', 'Restart.bat', 'Start.sh', 'Stop.sh', 'Restart.sh'];
  for (const file of files) if (fs.existsSync(path.join(root, file))) await fsp.copyFile(path.join(root, file), path.join(packageDir, file));
  for (const directory of ['src', 'dist', 'scripts', 'docs', 'installer', 'plugins']) {
    await fsp.cp(path.join(root, directory), path.join(packageDir, directory), { recursive: true, filter: (source) => !source.includes(`${path.sep}.git${path.sep}`) && !source.includes(`${path.sep}release${path.sep}`) });
  }
}

async function collectFiles(directory, relative = '') {
  const entries = await fsp.readdir(path.join(directory, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const item = path.join(relative, entry.name);
    if (entry.isSymbolicLink() || entry.name === '.bin') continue;
    if (entry.isDirectory()) files.push(...await collectFiles(directory, item));
    else if (entry.isFile()) files.push(item);
  }
  return files;
}

async function bundleNode() {
  if (process.platform !== 'win32' || process.arch !== 'x64') return;
  const url = `https://nodejs.org/dist/${nodeVersion}/node-${nodeVersion}-win-x64.zip`;
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`Node.js Laufzeit konnte nicht geladen werden: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const checksumResponse = await fetch(`https://nodejs.org/dist/${nodeVersion}/SHASUMS256.txt`, { signal: AbortSignal.timeout(30000) });
  if (!checksumResponse.ok) throw new Error('Node.js Prüfsummenliste konnte nicht geladen werden.');
  const sums = await checksumResponse.text();
  const line = sums.split(/\r?\n/).find((item) => item.endsWith(`  node-${nodeVersion}-win-x64.zip`));
  const actual = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');
  if (!line || line.split(/\s+/)[0] !== actual) throw new Error('Node.js Laufzeit-Prüfsumme stimmt nicht überein.');
  const zipPath = path.join(os.tmpdir(), `hugo-node-${process.pid}.zip`);
  const extractPath = path.join(os.tmpdir(), `hugo-node-${process.pid}`);
  await fsp.writeFile(zipPath, bytes, { mode: 0o600 });
  await fsp.mkdir(extractPath, { recursive: true });
  try {
    execute('tar', ['-xf', zipPath, '-C', extractPath]);
    const source = path.join(extractPath, `node-${nodeVersion}-win-x64`);
    await fsp.mkdir(path.join(packageDir, 'runtime'), { recursive: true });
    await fsp.copyFile(path.join(source, 'node.exe'), path.join(packageDir, 'runtime', 'node.exe'));
    await fsp.copyFile(path.join(source, 'LICENSE'), path.join(packageDir, 'runtime', 'NODE-LICENSE.txt'));
  } finally {
    await fsp.rm(zipPath, { force: true }).catch(() => {});
    await fsp.rm(extractPath, { recursive: true, force: true }).catch(() => {});
  }
}

async function archivePackage() {
  if (process.platform !== 'win32') {
    execute('tar', ['-czf', outputFile, '-C', packageDir, '.']);
    return;
  }
  await new Promise(async (resolve, reject) => {
    const output = fs.createWriteStream(outputFile);
    const archive = new yazl.ZipFile();
    output.on('close', resolve);
    output.on('error', reject);
    archive.on('error', reject);
    archive.outputStream.pipe(output);
    try {
      for (const file of await collectFiles(packageDir)) archive.addFile(path.join(packageDir, file), file.replaceAll('\\', '/'));
      archive.end();
    } catch (error) { reject(error); }
  });
}

async function main() {
  if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) throw new Error('Bitte npm run build vor dem Release-Paket ausführen.');
  await fsp.rm(path.join(root, 'release'), { recursive: true, force: true });
  await fsp.mkdir(packageDir, { recursive: true });
  await copyAppFiles();
  if (process.platform === 'win32') await bundleNode();
  await fsp.cp(path.join(root, 'node_modules'), path.join(packageDir, 'node_modules'), { recursive: true, dereference: false });
  pruneDevDependencies(packageDir);
  await archivePackage();
  console.log(`Paket erstellt: ${outputFile}`);
}

main().catch((error) => {
  console.error(`Release-Paketierung fehlgeschlagen: ${error.message}`);
  process.exitCode = 1;
});
