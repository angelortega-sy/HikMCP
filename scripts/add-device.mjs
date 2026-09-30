#!/usr/bin/env node
// add-device: alta o rotacion de credenciales de un equipo Hikvision (ISAPI).
//
// Por que es un SCRIPT y no una tool MCP: la contrasena NUNCA debe pasar por el
// chat. Todo lo que la IA recibe viaja al proveedor del modelo y queda en el log
// de la sesion. Aqui la contrasena se teclea en la terminal (sin eco), viaja
// solo a este proceso, y termina en secrets/<alias>.env con permisos 600.
// La IA puede orquestar (decirte que ejecutes esto con tal alias y tal host)
// sin ver jamas el secreto.
//
// Uso:
//   pnpm add-device                          # interactivo
//   pnpm add-device --alias lab --host 192.168.10.164
//   pnpm add-device --list                   # ver los equipos dados de alta
//   pnpm add-device --alias lab --host X --no-verify --yes
//
// No imprime nunca la contrasena, ni en errores ni en el resumen.

import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// --- argumentos -------------------------------------------------------------
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};

if (flag('help') || flag('h')) {
  console.log(`add-device — alta/rotacion de credenciales de un equipo ISAPI

  --alias <nombre>   alias del equipo (nombre del archivo secrets/<alias>.env)
  --host <host>      IP o host del equipo (acepta host:puerto)
  --user <usuario>   cuenta ISAPI (por defecto: la del archivo existente, o 'admin')
  --no-verify        no probar la conexion antes de guardar
  --yes              no preguntar confirmaciones (para automatizar)
  --list             listar los equipos dados de alta y salir
  --help             esta ayuda

La contrasena se pide por terminal y NO se muestra. Nunca se envia al modelo.`);
  process.exit(0);
}

const ALIAS_RE = /^[a-z0-9][a-z0-9._-]*$/;

// --- helpers de E/S ---------------------------------------------------------

/** Mismo criterio que el loader: HIKDEVICE_SECRET_DIR, o el primer `secrets`
 *  que exista subiendo (cwd, .., ../..). Si no hay ninguno, crea <cwd>/secrets. */
function resolveSecretDir() {
  const override = process.env.HIKDEVICE_SECRET_DIR;
  if (override) return resolve(process.cwd(), override);
  let dir = process.cwd();
  for (let i = 0; i < 3; i++) {
    const candidate = join(dir, 'secrets');
    if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return join(process.cwd(), 'secrets');
}

function parseEnvText(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

function readAlias(dir, alias) {
  const file = join(dir, `${alias}.env`);
  if (!existsSync(file)) return null;
  const parsed = parseEnvText(readFileSync(file, 'utf-8'));
  return {
    file,
    host: parsed.HIKDEVICE_HOST ?? parsed.HOST ?? '',
    user: parsed.HIKDEVICE_USER ?? parsed.USER ?? '',
    // La contrasena se lee solo para el probe; nunca se imprime.
    pass: parsed.HIKDEVICE_PASS ?? parsed.PASS ?? '',
  };
}

function listDevices(dir) {
  if (!existsSync(dir)) {
    console.log(`No hay directorio de secretos todavia: ${dir}`);
    return;
  }
  const files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.env')).sort();
  if (!files.length) {
    console.log(`Sin equipos dados de alta en ${dir}`);
    return;
  }
  console.log(`Equipos en ${dir}:`);
  for (const f of files) {
    const alias = f.replace(/\.env$/i, '');
    const d = readAlias(dir, alias);
    console.log(`  ${alias.padEnd(20)} host=${d?.host || '(del .env raiz)'}  user=${d?.user || '(sin definir)'}`);
  }
}

// --- prompts ----------------------------------------------------------------

// Cola de lineas sobre UN solo lector de stdin. Leer cada respuesta con un
// createInterface/question propio descarta lo que ya llego en el mismo chunk:
// con `echo pw & echo pw` la segunda linea se perdia y el asistente esperaba
// para siempre. Aqui cada linea se encola y se entrega cuando se pide.
const lineQueue = [];
let lineWaiter = null;
let lineReader = null;

function ensureLineReader() {
  if (lineReader) return;
  lineReader = createInterface({ input: process.stdin });
  lineReader.on('line', (l) => {
    if (lineWaiter) {
      const w = lineWaiter;
      lineWaiter = null;
      w(l);
    } else {
      lineQueue.push(l);
    }
  });
}

function nextLine() {
  ensureLineReader();
  if (lineQueue.length) return Promise.resolve(lineQueue.shift());
  return new Promise((res) => {
    lineWaiter = res;
  });
}

/** Suelta stdin para que el raw mode de askHidden no compita por la entrada. */
function closeLineReader() {
  if (lineReader) {
    lineReader.close();
    lineReader = null;
  }
}

async function ask(question, { defaultValue } = {}) {
  process.stdout.write(defaultValue ? `${question} [${defaultValue}]: ` : `${question}: `);
  const answer = (await nextLine()).trim();
  return answer || defaultValue || '';
}

/** Lee un secreto sin eco. En TTY va char a char; si la entrada no es TTY
 *  (tuberia/CI) lee una linea sin ocultar y avisa. */
function askHidden(question) {
  if (!process.stdin.isTTY) {
    process.stderr.write('aviso: entrada no interactiva; lo que teclees quedara visible.\n');
    return ask(question);
  }
  closeLineReader();
  return new Promise((res) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(wasRaw ?? false);
      stdin.pause();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          res(buf);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          buf = buf.slice(0, -1);
          continue;
        }
        if (ch >= ' ') buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

// --- validacion de host -----------------------------------------------------

/** ISAPI vive en http://<host>:80. Acepta lo que teclee el operador pero lo
 *  deja en la forma que espera el cliente. Avisa si venia con esquema. */
function cleanHost(input) {
  let h = input.trim();
  let warned = '';
  if (/^https?:\/\//i.test(h)) {
    warned = 'ojo: ISAPI es HTTP plano en el puerto 80; se ha quitado el esquema.';
    h = h.replace(/^https?:\/\//i, '');
  }
  h = h.replace(/\/.*$/, '');
  return { host: h, warned };
}

// --- verificacion contra el equipo -----------------------------------------

async function verify(host, user, pass) {
  const shared = await import(`file://${join(root, 'packages/shared/dist/index.js').replace(/\\/g, '/')}`);
  const cfg = { host, user, pass, readOnly: true, timeoutMs: 8000 };
  const info = await shared.isapiGet(cfg, '/System/deviceInfo');
  const rec = info && typeof info === 'object' ? info : {};
  const pick = (...keys) => {
    for (const k of keys) if (rec[k]) return String(rec[k]);
    return undefined;
  };
  return {
    name: pick('deviceName'),
    model: pick('model'),
    serial: pick('serialNumber', 'serialNo'),
  };
}

// --- flujo principal --------------------------------------------------------

async function main() {
  const dir = resolveSecretDir();

  if (flag('list')) {
    listDevices(dir);
    return;
  }

  let alias = (opt('alias') ?? '').toLowerCase();
  let hostInput = opt('host') ?? '';

  if (alias && !ALIAS_RE.test(alias)) {
    console.error(`Alias invalido: '${alias}'. Usa minusculas, numeros, punto, guion o guion bajo.`);
    process.exit(2);
  }

  if (!alias) {
    alias = (await ask('Alias del equipo (ej: matriz, sucursal-norte)')).toLowerCase();
    if (!ALIAS_RE.test(alias)) {
      console.error(`Alias invalido: '${alias}'.`);
      process.exit(2);
    }
  }

  const existing = readAlias(dir, alias);
  if (existing && !flag('yes')) {
    console.log(`\nYa existe '${alias}':`);
    console.log(`  archivo: ${existing.file}`);
    console.log(`  host:    ${existing.host || '(del .env raiz)'}`);
    console.log(`  usuario: ${existing.user || '(sin definir)'}`);
    const go = (await ask('Sobrescribir ese archivo? (s/N)', { defaultValue: 'n' })).toLowerCase();
    if (go !== 's' && go !== 'si' && go !== 'y' && go !== 'yes') {
      console.log('Cancelado. El archivo no se ha tocado.');
      return;
    }
  }

  if (!hostInput) {
    const shown = existing?.host;
    hostInput = await ask('IP o host del equipo', { defaultValue: shown });
  }
  if (!hostInput) {
    console.error('Falta el host: sin el no se puede guardar (ni probar) el equipo.');
    process.exit(2);
  }
  const { host, warned } = cleanHost(hostInput);
  if (warned) console.log(warned);

  let user = opt('user') ?? existing?.user ?? '';
  if (!user) user = await ask('Usuario ISAPI', { defaultValue: 'admin' });
  if (!user) {
    console.error('Falta el usuario.');
    process.exit(2);
  }

  console.log(`\nGuardando '${alias}' -> http://${host}  como '${user}'`);
  console.log('Escribe la contrasena (no se muestra; no se envia a ningun modelo).');

  let pass = '';
  for (let intento = 0; intento < 3; intento++) {
    pass = await askHidden('Contrasena: ');
    if (!pass) {
      console.log('Vacia. Reintenta.');
      continue;
    }
    const repeat = await askHidden('Repite la contrasena: ');
    if (repeat === pass) break;
    console.log('No coinciden. Reintenta.');
    pass = '';
  }
  if (!pass) {
    console.error('No se ha podido leer una contrasena. Nada guardado.');
    process.exit(2);
  }

  let verified = null;
  let verifyError = '';
  if (!flag('no-verify')) {
    process.stdout.write('Probando la conexion contra el equipo... ');
    try {
      verified = await verify(host, user, pass);
      console.log('OK');
      const bits = [
        verified.name && `nombre "${verified.name}"`,
        verified.model && `modelo ${verified.model}`,
        verified.serial && `serie ${verified.serial}`,
      ].filter(Boolean);
      if (bits.length) console.log(`  ${bits.join('  ·  ')}`);
    } catch (e) {
      verifyError = e instanceof Error ? e.message : String(e);
      console.log('FALLO');
      console.log(`  ${verifyError}`);
    }
  }

  if (verifyError && !flag('yes')) {
    console.log('\nLa conexion no ha funcionado con esos datos.');
    console.log('Guardar de todas formas? (s/N)');
    console.log('(util si el equipo esta apagado ahora pero quieres dejar la credencial lista)');
    const go = (await ask('Guardar? (s/N)', { defaultValue: 'n' })).toLowerCase();
    if (go !== 's' && go !== 'si' && go !== 'y' && go !== 'yes') {
      console.log('Nada guardado.');
      return;
    }
  }

  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${alias}.env`);
  const content = `# Credenciales del equipo '${alias}'. Generado por scripts/add-device.mjs
# Este archivo esta git-ignored. No lo pegues en un chat ni en un issue.
HIKDEVICE_USER=${user}
HIKDEVICE_PASS=${pass}
HIKDEVICE_HOST=${host}
`;
  writeFileSync(file, content, { mode: 0o600 });

  console.log(`\nGuardado: ${file}`);
  if (process.platform !== 'win32') console.log('Permisos: 600 (solo el propietario).');
  else console.log('Windows: hereda los permisos de la carpeta secrets/. Restringe la carpeta si te preocupa.');
  console.log(`\nYa puedes usarlo sin reiniciar nada:`);
  console.log(`  hd_storage_checks { "device": "${alias}" }`);
  console.log('El server lo detecta por mtime en la siguiente llamada.');
  closeLineReader();
}

main().catch((e) => {
  console.error(`Error inesperado: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
