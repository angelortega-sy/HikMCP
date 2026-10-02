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

// Pin, no "latest": una release nueva puede cambiar el nombre de los assets o
// el formato de la config, y un MCP que se rompe solo al actualizarse es peor
// que uno que se rompe al cambiar. Medido el 2026-10-02 sobre la release real.
const DEFAULT_VERSION = '1.9.14';
const RELEASE_BASE = 'https://github.com/AlexxIT/go2rtc/releases/download';

// El mapa de assets y la busqueda del binario viven en packages/shared, NO aqui.
// Este script los reimplementaba y divergieron: el instalador bajaba armv6 en
// armv7l mientras el doctor (que usa bridge.ts) caia en la rama que no existe.
// Un doctor que nombra un asset distinto del que el instalador descarga es una
// mentira con pasos. Si el import falla casi siempre es que falta el build, y
// el remedio es uno solo, no dos.
const shared = await import(`file://${join(root, 'packages/shared/dist/index.js').replace(/\\/g, '/')}`).catch(() => null);
if (!shared) {
  console.error('setup-player: no encuentro packages/shared/dist/.');
  console.error('El mapa de assets vive en el paquete compartido. Compilalo una vez: pnpm -r --if-present build');
  process.exit(1);
}
const { BRIDGE_CACHE_DIR, bridgeAssetFor, bridgeExeName, findBridge, BRIDGE_VERSION, bridgeSha256, bridgeTargetLabel, bridgeFileHash } = shared;

const cacheDir = join(root, BRIDGE_CACHE_DIR);
const EXE_NAME = bridgeExeName();

// Enmascara user:pass@ en cualquier linea antes de escribirla. go2rtc imprime
// la url de origen CON la credencial en su log (medido), asi que sin esto el
// puente escribiria la contraseña del grabador en la consola.
const CRED_RE = /(\w+):[^@/\s]*@/g;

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
  --allow-unverified       Instala sin comprobar el hash de integridad. El
                           lock solo cubre las plataformas medidas a mano; esto
                           es TOFU y solo detecta descargas corruptas, NO
                           protege de un upstream comprometido.
  --run [rtsp-url]         Levanta el puente y dice que URL abrir.
  --uninstall              Borra .cache/hikmcp/.
  --help                   Esto.

Notas:
  - No se commitea nada: los binarios van a .cache/hikmcp/ (esta en .gitignore).
  - Ningun tool MCP descarga binarios. Este script es el unico que lo hace, y
    solo cuando alguien lo ejecuta a mano.
`);
}

// ---------- deteccion ---------

// `which` sigue siendo local porque `hasBinary` lo necesita para VLC, ffmpeg y
// VSPlayer, que no son parte del puente. Para el puente mismo se usa
// findBridge() del paquete compartido, que es la misma funcion que ejecuta
// hd_doctor.
function which(name) {
  const r = platform() === 'win32'
    ? spawnSync('where', [name], { encoding: 'utf8' })
    : spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  const first = (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  return first || null;
}

function findGo2rtc() {
  const found = findBridge(root, platform());
  return found ? { where: found.source, path: found.path } : null;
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
  const asset = bridgeAssetFor(platform(), arch());
  const url = `${RELEASE_BASE}/v${version}/${asset.file}`;
  console.log(`go2rtc v${version} (${platform()}/${arch()})`);
  console.log(`  asset: ${asset.file}${asset.zipped ? ' (comprimido)' : ' (binario directo)'}`);
  console.log(`  url:   ${url}`);

  // La version pineada debe coincidir con la del lock: un lock viejo con un
  // --version nuevo validaria el hash contra un binario distinto.
  if (version !== BRIDGE_VERSION && !flag('allow-unverified')) {
    throw new Error(
      `el lock de integridad esta pineado en go2rtc v${BRIDGE_VERSION} y pediste v${version}.\n` +
      `  Para usar otra version: pasa --allow-unverified (no se verificara el hash), o\n` +
      `  actualiza BRIDGE_VERSION y BRIDGE_LOCK en packages/shared/src/bridgeLock.ts.`,
    );
  }

  // Pin de integridad. go2rtc NO publica checksums.txt (medido 2026-10-02), asi
  // que el lock es TOFU: detecta descarga truncada, zip corrupto o asset
  // cambiado, NO protege de un upstream ya comprometido. Sin hash para esta
  // plataforma no instalo: un binario de terceros sin verificar no es
  // ofrecible, y --allow-unverified lo dice en voz alta.
  const expected = bridgeSha256(platform(), arch());
  if (!expected) {
    if (!flag('allow-unverified')) {
      throw new Error(
        `no hay hash pineado para ${bridgeTargetLabel(platform(), arch())}.\n` +
        `  El lock solo cubre las plataformas verificadas a mano; esta no lo esta.\n` +
        `  Pasame --allow-unverified si de verdad quieres instalarlo sin verificar.`,
      );
    }
    console.log(`  aviso: SIN verificacion de integridad (no hay hash pineado para esta plataforma)`);
  }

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
    // Verifico ANTES del rename: hasta aqui el binario es descartable, y a
    // partir del rename es el que se ejecuta.
    if (expected) {
      const actual = await bridgeFileHash(found);
      if (actual !== expected) {
        throw new Error(
          `hash no coincide: ${asset.file} descarga ${actual.slice(0, 16)}..., esperado ${expected.slice(0, 16)}...\n` +
          `  Descarga truncada, zip corrupto o el asset cambio upstream. No lo instalo.`,
        );
      }
      console.log(`  sha256: ok (${expected.slice(0, 16)}...)`);
    }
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

// go2rtc v1.9.14 solo acepta -c/--config, -d/--daemon y -v/--version. Medido:
// pasarle '-api 1984' responde `flag provided but not defined: -api` y no
// arranca. TODO (api, webrtc, hls, streams, log) va por YAML, asi que el YAML
// es la unica forma de decirlo.
function bridgeYaml(name, url) {
  // El valor va entre comillas: la url trae '&' y '?' de su query string, que
  // en YAML plano seria sintaxis.
  return [
    '# Generado por pnpm setup-player. Se puede borrar sin consecuencias.',
    'api:',
    '  listen: ":1984"',
    'webrtc:',
    '  listen: ":8555"',
    'hls:',
    '  listen: ":1935"',
    'streams:',
    `  ${name}: "${url}"`,
    'log:',
    '  level: info',
    '',
  ].join('\n');
}

function runBridge(exe, url) {
  if (!url) {
    console.log('Uso: pnpm setup-player --run "<rtsp-url>"');
    console.log('La url sale de hd_video_search (campo playback_uri).');
    console.log('Ejemplo de lo que vas a ver:');
    console.log('  rtsp://192.168.10.164/Streaming/tracks/801/?starttime=20261001T134518Z&endtime=20261001T141641Z');
    process.exit(2);
  }
  const name = opt('name') ?? 'lab';
  const cfg = join(cacheDir, 'bridge.yaml');
  mkdirSync(cacheDir, { recursive: true });
  // 0600: la url puede traer user:pass@, y este fichero es el unico sitio donde
  // esa credencial puede existir (nunca en la linea de comandos, que queda en el
  // historial y en el visor de procesos).
  writeFileSync(cfg, bridgeYaml(name, url), { mode: 0o600 });
  console.log('Levantando go2rtc. La UI y el WebRTC salen en http://localhost:1984/');
  console.log(`Stream "${name}". HLS en http://127.0.0.1:1984/api/stream.m3u8?src=${name}`);
  console.log('Ctrl+C para parar.');
  console.log(`Config: ${cfg} (se regenera en cada --run; bórrala si no la quieres).`);
  console.log('');
  // go2rtc escribe el log en stdout, y su linea de productor incluye la url DE
  // ORIGEN COMPLETA con la credencial dentro. Filtrar stdout por stdout no
  // protege nada si lo dejamos en inherit: hay que pasar por el filtro.
  const r = spawnSync(exe, ['-c', cfg], {
    stdio: ['inherit', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  for (const stream of [r.stdout, r.stderr]) {
    if (stream) process.stdout.write(String(stream).replace(CRED_RE, '$1:***@'));
  }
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