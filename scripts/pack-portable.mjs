#!/usr/bin/env node
/**
 * pack-portable: arma un ZIP de instalacion con lo que un clon limpio
 * necesita y sin nada que no deba salir de la maquina.
 *
 * Incluye solo archivos versionados o nuevos no ignorados (git ls-files),
 * excluye secretos (.env, secrets/*.env, PEM/KEY), cache, corpus descargado,
 * node_modules y dist. El ZIP lleva install.ps1 y uninstall.ps1.
 *
 * Uso:
 *   pnpm pack-portable              crea .cache/portable/HikMCP-<version>.zip
 *   pnpm pack-portable --no-zip     solo deja la carpeta preparada
 *   pnpm pack-portable --out DIR    cambia el destino
 *   pnpm pack-portable --json       salida maquina-legible
 */
import { existsSync, mkdirSync, copyFileSync, rmSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SKIP_PREFIXES = [
  'node_modules/', 'dist/', 'doc/', '.knowledge/', '.cache/', '.superpowers/',
  '.jarvis/', '.cursor/', '.vscode/', '.archify/', 'API-DOCS/',
];

/** True = el archivo no debe viajar en el paquete. */
export function isExcluded(rel) {
  const path = String(rel ?? '').replace(/\\/g, '/');
  if (!path) return true;
  if (path === '.env') return true;
  if (path.startsWith('.env.') && path !== '.env.example') return true;
  if (path === 'config.local.json') return true;
  if (/\.(pem|key)$/i.test(path)) return true;
  if (path.startsWith('secrets/') && path.endsWith('.env')) return true;
  if (SKIP_PREFIXES.some((prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix))) return true;
  if (path.includes('/node_modules/') || path.includes('/dist/')) return true;
  return false;
}

export function filterBundleFiles(files) {
  return files.map((f) => String(f).replace(/\\/g, '/')).filter((f) => f && !isExcluded(f)).sort();
}

function trackedFiles(root = ROOT) {
  const raw = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
  });
  return raw.toString('utf8').split('\0').filter(Boolean);
}

function version(root = ROOT) {
  try { return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? '0.0.0'; }
  catch { return '0.0.0'; }
}

export function packPortable({ root = ROOT, out = null, zip = true, log = () => {} } = {}) {
  const files = filterBundleFiles(trackedFiles(root));
  if (!files.includes('install.ps1')) throw new Error('falta install.ps1 en la raiz del repo');
  const name = `HikMCP-${version(root)}`;
  const base = out ? resolve(out) : join(root, '.cache', 'portable');
  const stage = join(base, name);
  const archive = join(base, `${name}.zip`);

  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  for (const rel of files) {
    const dest = join(stage, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(root, rel), dest);
  }
  log(`paquete: ${files.length} archivo(s) en ${stage}`);

  let zipped = null;
  if (zip) {
    rmSync(archive, { force: true });
    if (process.platform === 'win32') {
      const q = (p) => p.replace(/'/g, "''");
      execFileSync('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        `Compress-Archive -Path '${q(stage)}\\*' -DestinationPath '${q(archive)}' -Force`,
      ], { stdio: 'pipe' });
    } else {
      try {
        execFileSync('zip', ['-qr', archive, '.'], { cwd: stage, stdio: 'pipe' });
      } catch {
        log('zip no esta instalado: queda la carpeta preparada');
      }
    }
    zipped = existsSync(archive) ? archive : null;
    if (zipped) log(`zip: ${zipped}`);
  }

  return { stage, zip: zipped, files: files.length, name };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('pnpm pack-portable [--out DIR] [--no-zip] [--json]');
    return;
  }
  const outIdx = argv.indexOf('--out');
  const out = outIdx >= 0 ? argv[outIdx + 1] : null;
  if (outIdx >= 0 && !out) { console.error('pack-portable: --out necesita una ruta'); process.exitCode = 2; return; }
  const result = packPortable({
    out,
    zip: !argv.includes('--no-zip'),
    log: argv.includes('--json') ? () => {} : (m) => console.log(m),
  });
  if (argv.includes('--json')) console.log(JSON.stringify(result, null, 1));
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  try { main(); } catch (err) { console.error(`pack-portable: ${err.message}`); process.exitCode = 1; }
}
