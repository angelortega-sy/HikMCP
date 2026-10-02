#!/usr/bin/env node
// Prepara el puente que convierte una URL RTSP del grabador en algo que un
// NAVEGADOR pueda reproducir. Es un script y no una tool MCP a proposito: la
// instalacion descarga un binario de terceros y eso no puede pasar por el chat
// ni decidirse solo. Ver AGENTS.md.
//
// El MCP SI tiene una via sin instalar nada, y es la que debes intentar antes:
// las camaras que estan en HikCentral tienen playback en HLS
// (hc_video_playback_urls con protocol:'hls'), y el player de hc_view_camera
// lo abre en Chrome, Edge, Firefox y Safari. El puente solo hace falta para un
// canal suelto del grabador que NO esta en el gateway: ahi ISAPI solo entrega
// RTSP (verificado: cero menciones de m3u8 o HLS en los manuales oficiales de
// ISAPI) y ningun navegador reproduce un rtsp://.
//
// Uso:
//   pnpm setup-player            # que falta, que se puede hacer y como
//   pnpm setup-player --install  # descarga go2rtc pinneado a .cache/hikmcp/
//   pnpm setup-player --version 1.9.14   # otra version de go2rtc
//   pnpm setup-player --run      # levanta el puente con una URL de ejemplo
//   pnpm setup-player --help
//
// Nada de esto se commitea: los binarios van a .cache/hikmcp/, que esta en
// .gitignore. Ninguna tool MCP descarga nada por su cuenta.

import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cacheDir = join(root, '.cache', 'hikmcp');

// Pin, no "latest": una release nueva puede cambiar el nombre de los assets o
// el formato de la config, y un MCP que se rompe solo al actualizarse es peor
// que uno que se rompe al cambiar. Medido el 2026-10-02 sobre la release real.
const DEFAULT_VERSION = '1.9.14';
const RELEASE_BASE = 'https://github.com/AlexxIT/go2rtc/releases/download';

// go2rtc publica los assets con el nombre de la plataforma en el NOMBRE del
// archivo, y solo Windows/macOS vienen comprimidos: los de Linux son el
// binario pelado. Medido en la release v1.9.14, los 13 assets.
function assetFor(os, cpu) {
  const arm = cpu.startsWith('arm');
  const x64 = cpu === 'x64';
  if (os === 'win32') return { file: `go2rtc_win${arm ? '_arm64' : x64 ? '64' : '32'}.zip`, exe: 'go2rtc.exe', zipped: true };
  if (os === 'darwin') return { file: `go2rtc_mac_${arm ? 'arm64' : x64 ? 'amd64' : 'amd64'}.zip`, exe: 'go2rtc', zipped: true };
  if (os === 'freebsd') return { file: `go2rtc_freebsd_${arm ? 'arm64' : x64 ? 'amd64' : 'amd64'}`, exe: 'go2rtc', zipped: false };
  const linux = arm ? (cpu === 'armv7l' ? 'armv6' : 'arm64') : x64 ? 'amd64' : 'i386';
  return { file: `go2rtc_linux_${linux}`, exe: 'go2rtc', zipped: false };
}

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};

function usage() {
  console.log(`
setup-player: prepara el puente RTSP -> navegador para las grabaciones del grabador

  Antes de esto, prueba la via que NO instala nada:
    - camara en HikCentral  -> hc_video_playback_urls con protocol:"hls"
                               (m3u8 del media server, lo abre el player de
                                hc_view_camera; Safari directo, resto con hls.js)
    - canal suelto del NVR   -> hd_video_search devuelve RTSP y nada mas.
                               Ahi si hace falta este puente.

Opciones:
  (ninguna)                Diagnostico: que falta y el comando exacto.
  --install                Descarga go2rtc pinneado en .cache/hikmcp/.
  --version <semver>       Otra version de go2rtc (por defecto ${DEFAULT_VERSION}).
  --run [rtsp-url]         Levanta el puente y dice que URL abrir.
  --uninstall              Borra .cache/hikmcp/.
  --help                   Esto.

Notas:
  - No se commitea nada: los binarios van a .cache/hikmcp/ (esta en .gitignore).
  - Ningun tool MCP descarga binarios. Este script es el unico que lo hace, y
    solo cuando alguien lo ejecuta a mano.
`);
}

// ---------- deteccion ----------

const EXE_NAME = platform() === 'win32' ? 'go2rtc.exe' : 'go2rtc';

// Busca el ejecutable en el PATH y en nuestra cache. Devuelve de donde salio:
// 'cache', 'path' o null.
//
// Solo se MIRA, no se ejecuta: lanzar `go2rtc -version` para saber si existe
// tiene dos fallos (un shell que no resuelve igual en cada SO, y arrancar el
// puente sin querer). `where` en Windows y `command -v` en POSIX devuelven la
// ruta y nada mas.
function which(name) {
  const r = platform() === 'win32'
    ? spawnSync('where', [name], { encoding: 'utf8' })
    : spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  const first = (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  return first || null;
}

function findGo2rtc() {
  const cached = join(cacheDir, EXE_NAME);
  if (existsSync(cached)) return { where: 'cache', path: cached };
  const onPath = which(platform() === 'win32' ? 'go2rtc.exe' : 'go2rtc');
  return onPath ? { where: 'path', path: onPath } : null;
}

function hasBinary(name) {
  return which(name) !== null;
}

// ---------- instalacion ----------

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`descarga fallo: HTTP ${res.status} en ${url}`);
  await mkdirSync(dirname(dest), { recursive: true });
  await new Promise((resolve, reject) => {
    const out = createWriteStream(dest);
    Readable.fromWeb(res.body).pipe(out);
    out.on('finish', resolve);
    out.on('error', reject);
  });
  return dest;
}

// Descomprimir sin dependencias: Node no trae unzip, y meter una dependencia
// de runtime por esto seria peor que el propio puente. Windows tiene
// PowerShell Expand-Archive; macOS y Linux traen ditto/unzip.
function unzip(file, destDir) {
  if (platform() === 'win32') {
    execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${file}' -DestinationPath '${destDir}' -Force`], { stdio: 'pipe' });
  } else if (hasBinary('ditto')) {
    execFileSync('ditto', ['-x', '-k', file, destDir], { stdio: 'pipe' });
  } else {
    execFileSync('unzip', ['-o', file, '-d', destDir], { stdio: 'pipe' });
  }
}

async function install(version) {
  const asset = assetFor(platform(), arch());
  const url = `${RELEASE_BASE}/v${version}/${asset.file}`;
  console.log(`go2rtc v${version} (${platform()}/${arch()})`);
  console.log(`  asset: ${asset.file}${asset.zipped ? ' (comprimido)' : ' (binario directo)'}`);
  console.log(`  url:   ${url}`);

  const staging = join(cacheDir, '.staging');
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });

  try {
    const file = await download(url, join(staging, asset.file));
    if (asset.zipped) unzip(file, staging);
    // El zip de Windows trae UNA sola entrada, go2rtc.exe, en la raiz (medido).
    // Para los zip de mac el binario tambien va en la raiz, pero no me fio del
    // layout futuro: busco en profundidad y acepto el primer ejecutable.
    const found = findExe(staging, EXE_NAME);
    if (!found) throw new Error(`no encontre ${EXE_NAME} dentro de ${asset.file}`);
    rmSync(join(cacheDir, EXE_NAME), { force: true });
    renameSync(found, join(cacheDir, EXE_NAME));
    writeFileSync(join(cacheDir, 'VERSION'), `${version}\n`);
    if (platform() !== 'win32') {
      const p = spawnSync('chmod', ['+x', join(cacheDir, EXE_NAME)], { encoding: 'utf8' });
      if (p.error) console.log('  aviso: no pude chmod +x; dale permisos si da permission denied');
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return join(cacheDir, EXE_NAME);
}

function findExe(dir, name) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      const deep = findExe(p, name);
      if (deep) return deep;
    } else if (entry.name === name) return p;
  }
  return null;
}

// ---------- diagnostico ----------

function diagnose() {
  const go = findGo2rtc();
  const vlc = hasBinary('vlc') || hasBinary('VLC');
  const ff = hasBinary('ffmpeg');
  const winPlayer = hasBinary('VSPlayer');
  return { go, vlc, ffmpeg: ff, vsplayer: winPlayer };
}

function report() {
  const d = diagnose();
  console.log('Como ver video de Hikvision en el navegador\n');

  console.log('  1. Sin instalar nada (prueba esto primero)');
  console.log('     Si la camara esta en HikCentral, el playback en HLS ya funciona:');
  console.log('       hc_video_playback_urls { cameraIndexCode, beginTime, endTime, protocol: "hls" }');
  console.log('     El m3u8 lo sirve el media server del gateway. Safari lo abre directo;');
  console.log('     Chrome, Edge y Firefox con el player de hc_view_camera o con hls.js.');
  console.log('     Alcance: solo la LAN o VPN, y solo si el gateway tiene esa camara.\n');

  console.log('  2. Con puente (para un canal suelto del grabador)');
  if (d.go) {
    console.log(`     OK: go2rtc encontrado (${d.go.where === 'cache' ? d.go.path : 'en el PATH'}).`);
    console.log('     Usa el playback_uri de hd_video_search como origen:');
    console.log('       pnpm setup-player --run "rtsp://192.168.10.164/Streaming/tracks/801/?starttime=..."');
    console.log('     y abre lo que imprima (http://localhost:1984/).');
  } else {
    console.log('     FALTA el puente. Un playback_uri de hd_video_search es rtsp:// y');
    console.log('     ningun navegador lo reproduce, por muchos pasos que le des.');
    console.log(`     Para instalarlo (${DEFAULT_VERSION}, en .cache/, sin tocar el sistema):`);
    console.log('       pnpm setup-player --install');
  }
  console.log();

  console.log('  3. Reproductores nativos (sirven para grabar, no para ver en el navegador)');
  console.log(`     VLC:       ${d.vlc ? 'instalado' : 'no encontrado'}`);
  console.log(`     ffmpeg:    ${d.ffmpeg ? 'instalado' : 'no encontrado'}`);
  console.log(`     VSPlayer:  ${d.winPlayer ? 'instalado' : 'no encontrado'}`);
  if (!d.ffmpeg) {
    console.log('     (ffmpeg es util para recortar y exportar un fragmento a MP4,');
    console.log('      no para verlo en el navegador.)');
  }
  console.log();

  if (!d.go) {
    console.log('Siguiente paso: pnpm setup-player --install');
    console.log('Es el unico camino que descarga algo, y solo si lo ejecutas tu.');
  }
}

function runBridge(exe, url) {
  if (!url) {
    console.log('Uso: pnpm setup-player --run "<rtsp-url>"');
    console.log('La url sale de hd_video_search (campo playback_uri).');
    console.log('Ejemplo de lo que vas a ver:');
    console.log('  rtsp://192.168.10.164/Streaming/tracks/801/?starttime=20261001T134518Z&endtime=20261001T141641Z');
    process.exit(2);
  }
  console.log('Levantando go2rtc. La UI y el WebRTC salen en http://localhost:1984/');
  console.log('Ctrl+C para parar. La url que has puesto es origen:');
  console.log(`  ${url}`);
  console.log('');
  const r = spawnSync(exe, ['-api', '1984', '-webrtc', ':8555', '-hls', ':1935'], { stdio: 'inherit' });
  process.exit(r.status ?? 0);
}

// ---------- main ----------

async function main() {
  if (flag('help')) {
    usage();
    return;
  }
  // Sin argumentos, el diagnostico ES la ejecucion por defecto. Solo con
  // --help sale la ayuda: si `pnpm setup-player` imprimiera el usage, el
  // usuario tendria que adivinar que existe una forma de que le digan que
  // falta, que es justo lo que vino a buscar.
  if (flag('uninstall')) {
    rmSync(cacheDir, { recursive: true, force: true });
    console.log('Borrado .cache/hikmcp/.');
    return;
  }
  const version = opt('version') ?? DEFAULT_VERSION;
  let go = findGo2rtc();
  if (flag('install')) {
    const exe = await install(version);
    go = { where: 'cache', path: exe };
  }
  if (flag('run')) {
    const exe = go && go.where === 'cache' ? go.path : null;
    if (!exe) {
      console.error('Para --run hace falta el puente instalado: pnpm setup-player --install');
      console.error('(Si ya tienes go2rtc en el PATH, arráncalo a mano: go2rtc -api 1984)');
      process.exit(1);
    }
    runBridge(exe, argv[argv.indexOf('--run') + 1] && !argv[argv.indexOf('--run') + 1].startsWith('--') ? argv[argv.indexOf('--run') + 1] : undefined);
    return;
  }
  report();
}

main().catch((e) => {
  console.error(`setup-player fallo: ${e.message}`);
  console.error('Comprueba la red y que platform() coincida con go2rtc. Manual: https://github.com/AlexxIT/go2rtc/releases');
  process.exit(1);
});