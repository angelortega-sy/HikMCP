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
//   pnpm add-device                          # equipo ISAPI, interactivo
//   pnpm add-device --alias lab --host 192.168.10.164
//   pnpm add-device --list                   # ver todo lo dado de alta
//   pnpm add-device --web                    # formulario en el navegador (ISAPI)
//   pnpm add-device --alias lab --host X --no-verify --yes
//   pnpm add-device --central --alias lab --host 192.168.10.164
//   pnpm add-device --hpp
//
// Tres destinos distintos, tres sitios distintos:
//   - equipo ISAPI  -> secrets/<alias>.env (una credencial por equipo)
//   - HikCentral    -> .env del repo (HIKCENTRAL_* / HIKCENTRAL_PROFILE_<ALIAS>_*)
//   - Hik-Partner Pro -> .env del repo (HPP_APP_KEY / HPP_APP_SECRET)
//
// No imprime nunca la contrasena ni las claves, ni en errores ni en el resumen.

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
  console.log(`add-device — alta/rotacion de credenciales (equipo ISAPI, HikCentral o HPP)

Equipo ISAPI -> secrets/<alias>.env
  --alias <nombre>   alias del equipo (nombre del archivo secrets/<alias>.env)
  --host <host>      IP o host del equipo (acepta host:puerto)
  --user <usuario>   cuenta ISAPI (por defecto: la del archivo existente, o 'admin')
  --type <tipo>      nvr|camera|acs|intercom|switch|other (por defecto: 'nvr';
                     se pregunta en modo interactivo)

HikCentral -> .env del repo
  --central          credenciales del gateway (appKey/appSecret, firma HMAC)
  --alias default    el gateway principal (HIKCENTRAL_HOST/APPKEY/APPSECRET)
  --alias <nombre>   un gateway extra (HIKCENTRAL_PROFILE_<ALIAS>_*) sumado a
                     HIKCENTRAL_PROFILES, para el selector "gateway" de las tools

Hik-Partner Pro -> .env del repo
  --hpp              credenciales de la app (HPP_APP_KEY / HPP_APP_SECRET)

Comunes
  --dotenv <ruta>    .env de Central/HPP (por defecto: el de la raiz del repo)
                     (no se llama --env-file: ese es un flag NATIVO de Node y se
                     lo queda el interprete antes de llegar a este script)
  --no-verify        no probar la conexion antes de guardar
  --insecure         (SOLO laboratorio) acepta el certificado TLS no valido al probar
  --yes              no preguntar confirmaciones (para automatizar)
  --list             listar lo dado de alta y salir
  --web              formulario en el navegador (solo 127.0.0.1), para equipos ISAPI
  --no-open          con --web, no abrir el navegador automaticamente
  --timeout <seg>    segundos que espera el formulario web (por defecto 300)
  --help             esta ayuda

Los secretos se piden por terminal o en el formulario local y NO se muestran ni
se registran. Nunca se envian al modelo ni a ningun servicio remoto.`);
  process.exit(0);
}

const ALIAS_RE = /^[a-z0-9][a-z0-9._-]*$/;

// Tipos de equipo (misma lista que normalizeDeviceKind en shared/isapi.ts).
// Es solo metadata para onboarding/diagnostico: no cambia auth ni blast-radius.
const DEVICE_KINDS = ['nvr', 'camera', 'acs', 'intercom', 'switch', 'other'];
const KIND_SYNONYMS = { camara: 'camera', cam: 'camera', acceso: 'acs', access: 'acs', videoportero: 'intercom', portero: 'intercom', otro: 'other', desconocido: 'other', unknown: 'other' };
function normalizeKind(raw) {
  const t = String(raw ?? '').trim().toLowerCase();
  if (!t) return 'nvr';
  if (KIND_SYNONYMS[t]) return KIND_SYNONYMS[t];
  if (DEVICE_KINDS.includes(t)) return t;
  return 'other';
}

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
    kind: normalizeKind(parsed.HIKDEVICE_TYPE ?? parsed.TYPE),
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
    console.log(`  ${alias.padEnd(20)} [${d?.kind || 'nvr'}]  host=${d?.host || '(del .env raiz)'}  user=${d?.user || '(sin definir)'}`);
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
  const api = await sharedApi();
  const cfg = { host, user, pass, readOnly: true, timeoutMs: 8000 };
  const info = await api.isapiGet(cfg, '/System/deviceInfo');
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

// --- guardado (nucleo compartido por terminal y --web) ----------------------

/** Escribe secrets/<alias>.env con permisos 600. Misma cabecera en los dos
 *  modos: un secreto guardado por formulario y uno guardado por terminal son
 *  indistinguibles despues. Devuelve la ruta. */
function saveSecret(dir, alias, host, user, pass, kind = 'nvr') {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${alias}.env`);
  const content = `# Credenciales del equipo '${alias}'. Generado por scripts/add-device.mjs
# Este archivo esta git-ignored. No lo pegues en un chat ni en un issue.
# HIKDEVICE_TYPE: nvr|camera|acs|intercom|switch|other (metadata para onboarding, no cambia auth)
HIKDEVICE_USER=${user}
HIKDEVICE_PASS=${pass}
HIKDEVICE_HOST=${host}
HIKDEVICE_TYPE=${normalizeKind(kind)}
`;
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}

// --- plataformas (HikCentral / HPP) -----------------------------------------
//
// El gateway de HikCentral y la nube de HPP no usan un archivo por equipo: se
// configuran por variables de entorno, y el .env de la raiz es donde los tres
// servers las buscan (loadEnvFile sube desde su cwd). Aqui se edita ese .env
// preservando lo que ya haya: solo se reemplazan las claves que toca esta alta.
// Nunca se imprime un valor, solo nombres de variables y hosts.

/** Importa el dist de shared (un bare specifier no resuelve fuera del paquete). */
function sharedApi() {
  return import(`file://${join(root, 'packages/shared/dist/index.js').replace(/\\/g, '/')}`);
}

/** .env por defecto: el de la raiz del repo (los servers arrancan con cwd=raiz). */
function resolveEnvFile() {
  // OJO: no se puede llamar --env-file; Node lo intercepta como flag propio y
  // el script nunca lo ve (misma trampa que `pnpm setup` o `pnpm doctor`).
  const override = opt('dotenv') ?? process.env.HIKMCP_ENV_FILE;
  return override ? resolve(process.cwd(), override) : join(root, '.env');
}

/** Reescribe solo las claves indicadas; el resto del archivo se conserva tal cual. */
function updateEnvFile(file, pairs, title) {
  const existing = existsSync(file) ? readFileSync(file, 'utf-8') : '';
  const pending = new Map(Object.entries(pairs));
  const out = existing.split(/\r?\n/).map((line) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (!m || !pending.has(m[1])) return line;
    const value = pending.get(m[1]);
    pending.delete(m[1]);
    return `${m[1]}=${value}`;
  });
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  if (pending.size) {
    out.push(`# ${title}`);
    for (const [k, v] of pending) out.push(`${k}=${v}`);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${out.join('\n')}\n`, { mode: 0o600 });
  return file;
}

/** Clave de perfil: mismo criterio que readProfiles() en shared (alias -> MAYUSCULAS sin signos). */
function platformKey(alias) {
  return alias.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

/** Alias de gateway ya listados en HIKCENTRAL_PROFILES, sin duplicar. */
function profileAliases(envFile) {
  const text = existsSync(envFile) ? readFileSync(envFile, 'utf-8') : '';
  return (parseEnvText(text).HIKCENTRAL_PROFILES ?? '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/** El gateway exige HTTPS: se guarda solo host[:puerto], sin esquema ni ruta. */
function cleanGatewayHost(input) {
  let h = input.trim().replace(/^https?:\/\//i, '');
  const hadPath = h.includes('/');
  h = h.split('/')[0];
  return { host: h, warned: hadPath ? 'ojo: se ha guardado solo el host (sin ruta).' : '' };
}

async function verifyCentral(host, appKey, appSecret) {
  const api = await sharedApi();
  const info = await api.hcPost({ host, appKey, appSecret, timeoutMs: 15000, readOnly: true }, '/api/common/v1/version', {});
  const rec = info && typeof info === 'object' ? info : {};
  return {
    product: rec.produceName ? String(rec.produceName) : undefined,
    version: rec.softVersion ? String(rec.softVersion) : undefined,
  };
}

async function verifyHpp(appKey, appSecret) {
  const api = await sharedApi();
  const auth = await api.createHppClient({ appKey, secretKey: appSecret }).ensureAuth();
  return {
    area: auth.areaDomain,
    days: Math.max(0, Math.round((auth.expireTime - Date.now()) / 86400000)),
  };
}

function listPlatforms(envFile) {
  const env = existsSync(envFile) ? parseEnvText(readFileSync(envFile, 'utf-8')) : {};
  const rows = [];
  if (env.HIKCENTRAL_HOST || env.HIKCENTRAL_APPKEY) rows.push(['default', env.HIKCENTRAL_HOST || '(sin host)']);
  for (const alias of profileAliases(envFile)) {
    rows.push([alias, env[`HIKCENTRAL_PROFILE_${platformKey(alias)}_HOST`] || '(sin host)']);
  }
  console.log(`\nHikCentral (${envFile}):`);
  if (!rows.length) console.log('  (ningun gateway dado de alta)');
  for (const [alias, host] of rows) console.log(`  ${alias.padEnd(20)} host=${host}`);
  console.log(`Hik-Partner Pro: ${env.HPP_APP_KEY ? 'APP_KEY configurada' : '(sin configurar)'}`);
}

async function addCentral(envFile) {
  let alias = (opt('alias') ?? '').toLowerCase();
  const isDefault = alias === 'default';
  if (alias && !isDefault && !ALIAS_RE.test(alias)) {
    console.error(`Alias invalido: '${alias}'. Usa minusculas, numeros, punto, guion o guion bajo.`);
    process.exit(2);
  }
  if (!alias) {
    alias = (await ask('Alias del gateway (ej: matriz; "default" para el principal)')).toLowerCase();
    if (!ALIAS_RE.test(alias) && alias !== 'default') {
      console.error(`Alias invalido: '${alias}'.`);
      process.exit(2);
    }
  }

  const key = platformKey(alias);
  const hostK = isDefault ? 'HIKCENTRAL_HOST' : `HIKCENTRAL_PROFILE_${key}_HOST`;
  const appKeyK = isDefault ? 'HIKCENTRAL_APPKEY' : `HIKCENTRAL_PROFILE_${key}_APPKEY`;
  const secretK = isDefault ? 'HIKCENTRAL_APPSECRET' : `HIKCENTRAL_PROFILE_${key}_APPSECRET`;
  const current = existsSync(envFile) ? parseEnvText(readFileSync(envFile, 'utf-8')) : {};

  const existingHost = current[hostK];
  if (existingHost && !flag('yes')) {
    console.log(`\nYa existe el gateway '${alias}' en ${envFile} (host=${existingHost}).`);
    const go = (await ask('Sobrescribir sus credenciales? (s/N)', { defaultValue: 'n' })).toLowerCase();
    if (!['s', 'si', 'y', 'yes'].includes(go)) {
      console.log('Cancelado. El .env no se ha tocado.');
      return;
    }
  }

  let hostInput = opt('host') ?? existingHost ?? '';
  if (!hostInput) hostInput = await ask('Host del gateway (IP o nombre; HTTPS, sin ruta)');
  if (!hostInput) {
    console.error('Falta el host del gateway.');
    process.exit(2);
  }
  const { host, warned } = cleanGatewayHost(hostInput);
  if (warned) console.log(warned);

  console.log(`\nCredenciales de OpenAPI del gateway '${alias}' (Control Client -> Configuracion -> OpenAPI).`);
  console.log('Se piden sin eco y no se muestran.');
  const appKey = (await askHidden('appKey: ')).trim();
  const appSecret = (await askHidden('appSecret: ')).trim();
  if (!appKey || !appSecret) {
    console.error('Faltan el appKey o el appSecret. Nada guardado.');
    process.exit(2);
  }
  const repeat = (await askHidden('Repite el appSecret: ')).trim();
  if (repeat !== appSecret) {
    console.error('Los appSecret no coinciden. Nada guardado.');
    process.exit(2);
  }

  let verified = null;
  let verifyError = '';
  if (!flag('no-verify')) {
    process.stdout.write('Probando contra el gateway (firma HMAC)... ');
    try {
      verified = await verifyCentral(host, appKey, appSecret);
      console.log('OK');
      const bits = [
        verified.product && `producto "${verified.product}"`,
        verified.version && `version ${verified.version}`,
      ].filter(Boolean);
      if (bits.length) console.log(`  ${bits.join('  ·  ')}`);
    } catch (e) {
      verifyError = e instanceof Error ? e.message : String(e);
      console.log('FALLO');
      console.log(`  ${verifyError}`);
      if (/certificate|self.signed|UNABLE_TO_VERIFY/i.test(verifyError)) {
        console.log('  Si el gateway usa un certificado propio: exporta HIKCENTRAL_CA_FILE + NODE_EXTRA_CA_CERTS,');
        console.log('  o repite con --insecure (solo laboratorio).');
      }
    }
  }
  if (verifyError && !flag('yes')) {
    console.log('\nLa conexion no ha funcionado con esos datos.');
    console.log('Guardar de todas formas? (s/N)');
    const go = (await ask('Guardar? (s/N)', { defaultValue: 'n' })).toLowerCase();
    if (!['s', 'si', 'y', 'yes'].includes(go)) {
      console.log('Nada guardado.');
      return;
    }
  }

  const pairs = { [hostK]: host, [appKeyK]: appKey, [secretK]: appSecret };
  if (!isDefault) {
    const aliases = profileAliases(envFile);
    if (!aliases.includes(alias)) aliases.push(alias);
    pairs.HIKCENTRAL_PROFILES = aliases.join(',');
  }
  const file = updateEnvFile(envFile, pairs, `HikCentral '${alias}' (scripts/add-device.mjs)`);

  console.log(`\nGuardado en ${file}`);
  console.log(`  alias '${alias}' -> ${host}${isDefault ? ' (perfil default)' : ''}`);
  if (isDefault) console.log('  HIKCENTRAL_HOST / APPKEY / APPSECRET');
  else console.log(`  HIKCENTRAL_PROFILE_${key}_HOST / _APPKEY / _APPSECRET (+ HIKCENTRAL_PROFILES)`);
  if (process.platform !== 'win32') console.log('  Permisos: 600 (solo el propietario).');
  else console.log('  Windows: el archivo hereda los permisos de la carpeta del repo.');
  console.log('\nYa puedes usarlo:');
  console.log(isDefault ? '  hc_version {}' : `  hc_version { "gateway": "${alias}" }`);
  console.log('El server lee el .env al arrancar; si el cliente MCP ya estaba corriendo, reinicialo.');
  closeLineReader();
}

async function addHpp(envFile) {
  const current = existsSync(envFile) ? parseEnvText(readFileSync(envFile, 'utf-8')) : {};
  if (current.HPP_APP_KEY && !flag('yes')) {
    console.log(`\nYa hay credenciales de HPP en ${envFile} (valor oculto).`);
    const go = (await ask('Sobrescribirlas? (s/N)', { defaultValue: 'n' })).toLowerCase();
    if (!['s', 'si', 'y', 'yes'].includes(go)) {
      console.log('Cancelado. El .env no se ha tocado.');
      return;
    }
  }

  console.log('\nCredenciales de la app de Hik-Partner Pro (portal -> cuenta de desarrollador).');
  console.log('Se piden sin eco y no se muestran.');
  const appKey = (await askHidden('appKey: ')).trim();
  const appSecret = (await askHidden('appSecret (secretKey): ')).trim();
  if (!appKey || !appSecret) {
    console.error('Faltan el appKey o el appSecret. Nada guardado.');
    process.exit(2);
  }
  const repeat = (await askHidden('Repite el appSecret: ')).trim();
  if (repeat !== appSecret) {
    console.error('Los appSecret no coinciden. Nada guardado.');
    process.exit(2);
  }

  let verified = null;
  let verifyError = '';
  if (!flag('no-verify')) {
    process.stdout.write('Pidiendo un token a la nube... ');
    try {
      verified = await verifyHpp(appKey, appSecret);
      console.log('OK');
      console.log(`  areaDomain ${verified.area}  ·  token valido ~${verified.days} dias`);
    } catch (e) {
      verifyError = e instanceof Error ? e.message : String(e);
      console.log('FALLO');
      console.log(`  ${verifyError}`);
    }
  }
  if (verifyError && !flag('yes')) {
    console.log('\nLa nube ha rechazado esos datos.');
    console.log('Guardar de todas formas? (s/N)');
    const go = (await ask('Guardar? (s/N)', { defaultValue: 'n' })).toLowerCase();
    if (!['s', 'si', 'y', 'yes'].includes(go)) {
      console.log('Nada guardado.');
      return;
    }
  }

  const file = updateEnvFile(envFile, { HPP_APP_KEY: appKey, HPP_APP_SECRET: appSecret }, 'Hik-Partner Pro (scripts/add-device.mjs)');
  console.log(`\nGuardado en ${file}  (HPP_APP_KEY / HPP_APP_SECRET)`);
  if (process.platform !== 'win32') console.log('Permisos: 600 (solo el propietario).');
  else console.log('Windows: el archivo hereda los permisos de la carpeta del repo.');
  console.log('\nYa puedes usarlo:  hpp_whoami {}');
  console.log('El server lee el .env al arrancar; si el cliente MCP ya estaba corriendo, reinicialo.');
  closeLineReader();
}

// --- modo web (opcion B) ----------------------------------------------------
//
// Mismo nucleo de guardado, otra puerta de entrada: en vez de teclear en la
// terminal, el operador rellena un formulario en el navegador. El listener
// existe solo lo que dura el formulario:
//   - escucha SOLO en 127.0.0.1 (nunca en la LAN),
//   - exige un token aleatorio de un solo uso que va en la propia URL,
//   - se cierra solo al guardar o al agotar el tiempo.
// Sigue siendo un script y no una tool: la contrasena no cruza nunca al modelo.

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  return import('node:child_process').then(({ spawn }) => {
    try {
      spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
    } catch {
      /* si no hay navegador, la URL ya se ha impreso */
    }
  }).catch(() => {});
}

function webPage(preset) {
  return `<!doctype html>
<html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>HikMCP — alta de equipo</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:2.5rem auto;padding:0 1rem}label{display:block;margin:.9rem 0 .25rem}input[type=text],input[type=password],select{width:100%;padding:.5rem;font:inherit;box-sizing:border-box}button{margin-top:1.2rem;padding:.6rem 1.3rem;font:inherit;cursor:pointer}.m{margin-top:1rem;padding:.75rem;border-radius:.4rem;white-space:pre-wrap}.err{background:#fee;color:#900}.ok{background:#efe;color:#060}.warn{background:#ffd;color:#640}small{color:#555}h1{font-size:1.3rem}</style>
<h1>Alta de equipo</h1>
<p><small>La contrasena va solo a este proceso local (127.0.0.1). No pasa por el chat, ni por el modelo, ni por ningun servicio remoto.</small></p>
<form id="f">
<label>Alias <small>(nombre del archivo de credenciales)</small></label><input type="text" name="alias" required pattern="[a-z0-9][a-z0-9._-]*" value="${preset.alias ?? ''}">
<label>Tipo de equipo</label><select name="kind">${['nvr', 'camera', 'acs', 'intercom', 'switch', 'other'].map((k) => `<option value="${k}"${(preset.kind ?? 'nvr') === k ? ' selected' : ''}>${k}</option>`).join('')}</select>
<label>IP o host del equipo</label><input type="text" name="host" required value="${preset.host ?? ''}">
<label>Usuario ISAPI</label><input type="text" name="user" value="${preset.user ?? 'admin'}">
<label>Contrasena</label><input type="password" name="pass" required>
<label>Repite la contrasena</label><input type="password" name="pass2" required>
<label><input type="checkbox" name="verify" checked style="width:auto"> Probar la conexion antes de guardar</label>
<button type="submit">Guardar</button>
</form><div id="m" class="m" hidden></div>
<script>
const f=document.getElementById('f'),m=document.getElementById('m');
f.addEventListener('submit',async(e)=>{e.preventDefault();m.hidden=false;m.className='m';m.textContent='Trabajando...';
const d=Object.fromEntries(new FormData(f));d.verify=d.verify==='on';
if(f.dataset.force)d.force=true;
const r=await fetch(location.href,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(d)});
const j=await r.json().catch(()=>({ok:false,error:'Respuesta ilegible'}));
if(j.ok){m.className='m ok';m.textContent='Guardado: '+j.path+(j.verified&&j.verified.model?'\\n'+j.verified.model:'')+'\\n\\nYa puedes cerrar esta pestana.';f.querySelectorAll('input,button').forEach(x=>x.disabled=true);}
else if(j.needsConfirm){m.className='m warn';m.textContent=j.error+'\\n\\nPulsa Guardar otra vez para guardar igualmente.';f.dataset.force='1';}
else{m.className='m err';m.textContent=j.error||'Error inesperado';}});
</script></html>`;
}

async function runWeb(dir) {
  const { createServer } = await import('node:http');
  const { randomBytes, timingSafeEqual } = await import('node:crypto');

  const token = randomBytes(24).toString('hex');
  const tokenBuf = Buffer.from(token);
  const timeoutMs = Math.max(30, Number(opt('timeout') ?? 300)) * 1000;
  const preset = { alias: (opt('alias') ?? '').toLowerCase(), host: opt('host') ?? '', user: opt('user') ?? 'admin', kind: normalizeKind(opt('type')) };

  let done = false;
  let timer;
  const finish = (code) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    server.close();
    closeLineReader();
    setTimeout(() => process.exit(code), 250);
  };

  const json = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const given = url.searchParams.get('t') ?? '';
    const ok = given.length === token.length && timingSafeEqual(Buffer.from(given), tokenBuf);
    if (!ok) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(webPage(preset));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 65536) req.destroy();
    });
    req.on('end', async () => {
      let p = {};
      try { p = JSON.parse(body || '{}'); } catch { /* validacion abajo */ }
      const alias = String(p.alias ?? '').trim().toLowerCase();
      const user = String(p.user ?? '').trim() || 'admin';
      const kind = normalizeKind(p.kind);
      const pass = String(p.pass ?? '');
      const pass2 = String(p.pass2 ?? '');
      const hostRaw = String(p.host ?? '').trim();

      if (!ALIAS_RE.test(alias)) return json(res, 400, { ok: false, error: 'Alias invalido: usa minusculas, numeros, punto, guion o guion bajo.' });
      if (!hostRaw) return json(res, 400, { ok: false, error: 'Falta la IP o el host del equipo.' });
      if (!pass) return json(res, 400, { ok: false, error: 'La contrasena no puede estar vacia.' });
      if (pass !== pass2) return json(res, 400, { ok: false, error: 'Las contrasenas no coinciden.' });

      const { host, warned } = cleanHost(hostRaw);

      let verified = null;
      let verifyError = '';
      if (p.verify !== false) {
        try {
          verified = await verify(host, user, pass);
        } catch (e) {
          verifyError = e instanceof Error ? e.message : String(e);
        }
      }
      if (verifyError && !p.force) {
        return json(res, 200, { ok: false, needsConfirm: true, error: `No se pudo conectar con el equipo: ${verifyError}` });
      }

      const file = saveSecret(dir, alias, host, user, pass, kind);
      json(res, 200, { ok: true, path: file, alias, host, user, kind, verified, warned: warned || undefined });
      finish(0);
    });
  });

  server.on('error', (e) => {
    console.error(`No se pudo abrir el formulario local: ${e.message}`);
    finish(1);
  });

  timer = setTimeout(() => {
    console.error(`\nTiempo agotado (${timeoutMs / 1000}s) esperando el formulario. Nada guardado.`);
    finish(1);
  }, timeoutMs);

  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/?t=${token}`;
    console.log(`Formulario local: ${url}`);
    console.log('Se abre en el navegador. El enlace vale una sola vez y solo funciona desde este equipo.');
    if (!flag('no-open')) void openBrowser(url);
  });
}

// --- flujo principal --------------------------------------------------------

async function main() {
  const dir = resolveSecretDir();
  const envFile = resolveEnvFile();
  const central = flag('central');
  const hpp = flag('hpp');

  if (central && hpp) {
    console.error('Elige uno: --central o --hpp.');
    process.exit(2);
  }
  if (flag('insecure')) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    console.log('aviso: --insecure desactiva la validacion TLS. Solo para laboratorio, nunca en produccion.');
  }

  if (flag('list')) {
    listDevices(dir);
    listPlatforms(envFile);
    return;
  }

  if (flag('web')) {
    if (central || hpp) {
      console.error('--web solo sirve para equipos ISAPI.');
      process.exit(2);
    }
    await runWeb(dir);
    return;
  }

  if (central) return addCentral(envFile);
  if (hpp) return addHpp(envFile);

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
    console.log(`  tipo:    ${existing.kind || 'nvr'}`);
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

  let kind = normalizeKind(opt('type') ?? existing?.kind ?? '');
  const kindAnswer = await ask(`Tipo de equipo (${DEVICE_KINDS.join('/')})`, { defaultValue: kind });
  kind = normalizeKind(kindAnswer || kind);
  if (!DEVICE_KINDS.includes(kind)) {
    console.error(`Tipo invalido: '${kindAnswer}'. Usa: ${DEVICE_KINDS.join(', ')}.`);
    process.exit(2);
  }

  console.log(`\nGuardando '${alias}' [${kind}] -> http://${host}  como '${user}'`);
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

  const file = saveSecret(dir, alias, host, user, pass, kind);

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
