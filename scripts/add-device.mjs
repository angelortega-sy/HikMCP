#!/usr/bin/env node
// add-device: alta o rotacion de credenciales de un equipo Hikvision (ISAPI).
//
// Por que es un SCRIPT y no una tool MCP: la contrasena NUNCA debe pasar por el
// chat. Todo lo que la IA recibe viaja al proveedor del modelo y queda en el log
// de la sesion. Aqui la contrasena se teclea en la terminal (sin eco), viaja
// solo a este proceso, y termina en secrets/devices/<alias>.env con permisos 600.
// La IA puede orquestar (decirte que ejecutes esto con tal alias y tal host)
// sin ver jamas el secreto.
//
// Uso:
//   pnpm add-device                          # equipo ISAPI, interactivo
//   pnpm add-device --alias lab --host 192.168.10.164
//   pnpm add-device --list                   # ver todo lo dado de alta
//   pnpm add-device --alias lab --host X --no-verify --yes
//   pnpm add-device --rotate --alias lab   # probar, cambiar, verificar
//   pnpm add-device --central --alias lab --host 192.168.10.164
//   pnpm add-device --hpp
//
// Tres destinos distintos, tres sitios distintos (todo bajo secrets/, git-ignored):
//   - equipo ISAPI  -> secrets/devices/<alias>.env (una credencial por equipo)
//   - HikCentral    -> secrets/hikcentral.env (HIKCENTRAL_* / HIKCENTRAL_PROFILE_<ALIAS>_*)
//   - Hik-Partner Pro -> secrets/hikpartnerpro.env (HPP_APP_KEY / HPP_APP_SECRET)
//   - Hik-Connect Teams -> secrets/hikconnect.env (HIKCONNECT_APP_KEY / _SECRET_KEY / _AREA_DOMAIN)
//
// La via con navegador es `pnpm setup-secrets` (un solo panel para plataformas
// y equipos, con probar/editar/eliminar). Este script se queda para terminal y
// automatizacion.
//
// No imprime nunca la contrasena ni las claves, ni en errores ni en el resumen.

import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { markRotated, saveDeviceFile, testMeta } from './setup-secrets.mjs';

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

Equipo ISAPI -> secrets/devices/<alias>.env
  --alias <nombre>   alias del equipo (nombre del archivo secrets/devices/<alias>.env)
  --host <host>      IP o host del equipo (acepta host:puerto)
  --user <usuario>   cuenta ISAPI (por defecto: la del archivo existente, o 'admin')
  --type <tipo>      nvr|camera|acs|intercom|switch|other (por defecto: 'nvr';
                     se pregunta en modo interactivo)
  --rotate           rotacion guiada de un equipo ya dado de alta: prueba la
                     credencial actual, pide la nueva y la verifica. Si la nueva
                     no conecta, la anterior se conserva. Solo hay una credencial
                     en disco: la vieja queda revocada al guardar la nueva.

HikCentral -> secrets/hikcentral.env
  --central          credenciales del gateway (appKey/appSecret, firma HMAC)
  --alias default    el gateway principal (HIKCENTRAL_HOST/APPKEY/APPSECRET)
  --alias <nombre>   un gateway extra (HIKCENTRAL_PROFILE_<ALIAS>_*) sumado a
                     HIKCENTRAL_PROFILES, para el selector "gateway" de las tools

Hik-Partner Pro -> secrets/hikpartnerpro.env
  --hpp              credenciales de la app (HPP_APP_KEY / HPP_APP_SECRET)

Hik-Connect for Teams -> secrets/hikconnect.env
  --hkc              credenciales de la app (HIKCONNECT_APP_KEY /
                     HIKCONNECT_SECRET_KEY / HIKCONNECT_AREA_DOMAIN)
                     El area domain es el host regional de tu cuenta: el
                     script ofrece los seis de la guia (cap. 2) y admite uno
                     propio con --area-domain
  --area-domain <url>  host regional de Hik-Connect for Teams

Comunes
  --dotenv <ruta>    .env de Central/HPP (por defecto: el de la raiz del repo)
                     (no se llama --env-file: ese es un flag NATIVO de Node y se
                     lo queda el interprete antes de llegar a este script)
  --no-verify        no probar la conexion antes de guardar
  --insecure         (SOLO laboratorio) acepta el certificado TLS no valido al probar
  --yes              no preguntar confirmaciones (para automatizar)
  --list             listar lo dado de alta y salir
  --help             esta ayuda

Para el formulario en el navegador usa pnpm setup-secrets: cubre plataformas
y equipos, permite probar y eliminar, y no cierra la sesion al guardar.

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
 *  que exista subiendo (cwd, .., ../..), siempre en su subdir `devices/`
 *  (layout nuevo: los .env de producto viven en secrets/ y no son equipos).
 *  Si secrets/ aun tiene archivos de equipo del layout viejo, los migra a
 *  devices/ en el acto (mismo disco, avisa por stderr). Sin secrets/, crea
 *  <cwd>/secrets/devices al guardar. */
function resolveSecretDir() {
  const override = process.env.HIKDEVICE_SECRET_DIR;
  if (override) return resolve(process.cwd(), override);
  let dir = process.cwd();
  for (let i = 0; i < 3; i++) {
    const candidate = join(dir, 'secrets');
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      const sub = join(candidate, 'devices');
      if (!existsSync(sub)) {
        for (const f of readdirSync(candidate)) {
          if (!f.toLowerCase().endsWith('.env')) continue;
          if (/^(hikcentral|hikpartnerpro|hikconnect)\.env$/i.test(f)) continue;
          mkdirSync(sub, { recursive: true });
          renameSync(join(candidate, f), join(sub, f));
          console.error(`add-device: migrado ${f} a secrets/devices/`);
        }
      }
      return sub;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return join(process.cwd(), 'secrets', 'devices');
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
    site: parsed.HIKDEVICE_SITE ?? parsed.SITE ?? '',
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

// --- guardado (nucleo compartido por terminal y setup-secrets) ---------------

/** Escribe secrets/devices/<alias>.env con permisos 600. Misma cabecera en los dos
 *  modos: un secreto guardado por formulario y uno guardado por terminal son
 *  indistinguibles despues. Devuelve la ruta. */
async function saveSecret(dir, alias, host, user, pass, kind = 'nvr') {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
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
  await hardenSecurePath(file);
  return file;
}

// --- plataformas (HikCentral / HPP) -----------------------------------------
//
// El gateway de HikCentral y las nubes de HPP/HKC no usan un archivo por equipo:
// cada una tiene su secrets/<producto>.env (hikcentral/hikpartnerpro/hikconnect),
// que los servers cargan ademas del .env raiz (la raiz manda si hay conflicto).
// Aqui se edita ese archivo de producto preservando lo que ya haya: solo se
// reemplazan las claves que toca esta alta. Al guardar, las mismas claves se
// borran del .env raiz para no dejar dos fuentes en conflicto.
// Nunca se imprime un valor, solo nombres de variables y hosts.

/** Importa el dist de shared (un bare specifier no resuelve fuera del paquete). */
function sharedApi() {
  return import(`file://${join(root, 'packages/shared/dist/index.js').replace(/\\/g, '/')}`);
}

// Importador opcional de `securePath` (Tarea 6): si el dist no esta
// compilado, se avisa una sola vez por stderr y se sigue con 0o600.
// `sharedApi()` no se toca.
let securePathWarned = false;
let securePathPending = null;

function securePathApi() {
  if (!securePathPending) {
    securePathPending = import(`file://${join(root, 'packages/shared/dist/index.js').replace(/\\/g, '/')}`)
      .then((m) => (typeof m.securePath === 'function' ? m.securePath : null))
      .catch(() => null);
  }
  return securePathPending;
}

/** Endurece un fichero ya escrito al usuario actual. Nunca lanza. */
function hardenSecurePath(file) {
  const done = (async () => {
    const harden = await securePathApi();
    if (!harden) {
      if (!securePathWarned) {
        securePathWarned = true;
        console.error('add-device: securePath no disponible (compila con pnpm -r --if-present build); se conservan los permisos 0o600.');
      }
      return;
    }
    try {
      const r = await harden(file);
      if (!r?.ok) console.error(`add-device: no se pudo restringir ${file}: ${r?.detail ?? 'sin detalle'}`);
    } catch (error) {
      console.error(`add-device: no se pudo restringir ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  })();
  return done.catch(() => {});
}

/** .env por defecto: el de la raiz del repo (los servers arrancan con cwd=raiz). */
function resolveEnvFile() {
  // OJO: no se puede llamar --env-file; Node lo intercepta como flag propio y
  // el script nunca lo ve (misma trampa que `pnpm setup` o `pnpm doctor`).
  const override = opt('dotenv') ?? process.env.HIKMCP_ENV_FILE;
  return override ? resolve(process.cwd(), override) : join(root, '.env');
}

/** Destino canonico de credenciales de plataforma: secrets/<producto>.env.
 *  Con override --dotenv/HIKMCP_ENV_FILE se respeta el archivo unico (legacy). */
const PRODUCT_FILES = { central: 'hikcentral.env', hpp: 'hikpartnerpro.env', hkc: 'hikconnect.env' };
function resolveProductEnvFile(which) {
  const override = opt('dotenv') ?? process.env.HIKMCP_ENV_FILE;
  if (override) return resolve(process.cwd(), override);
  return join(root, 'secrets', PRODUCT_FILES[which]);
}

/** Vista efectiva de credenciales: raiz primero (manda, como en los servers),
 *  luego los tres archivos de producto. Solo nombres de claves, nunca valores:
 *  esto refleja lo que el server usaria al arrancar. */
function readMergedEnv() {
  const merged = {};
  const files = [resolveEnvFile(), ...Object.keys(PRODUCT_FILES).map(resolveProductEnvFile)];
  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const [k, v] of Object.entries(parseEnvText(readFileSync(f, 'utf-8')))) {
      if (!(k in merged)) merged[k] = v;
    }
  }
  return merged;
}

/** Tras mover claves al archivo de producto, las borra de la raiz para que no
 *  haya dos fuentes en conflicto (la raiz manda y taparia lo recien guardado).
 *  No toca nada si origen y destino son el mismo archivo (modo legacy). */
async function stripMovedKeys(rootFile, targetFile, keys) {
  if (rootFile === targetFile || !existsSync(rootFile)) return;
  const wanted = new Set(keys);
  const lines = readFileSync(rootFile, 'utf-8').split(/\r?\n/);
  const kept = lines.filter((line) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    return !m || !wanted.has(m[1]);
  });
  if (kept.length === lines.length) return;
  writeFileSync(rootFile, `${kept.join('\n').replace(/\n+$/, '\n')}`, { mode: 0o600 });
  await hardenSecurePath(rootFile);
  console.error(`add-device: claves movidas fuera de ${rootFile} (ya viven en ${targetFile})`);
}

/** Reescribe solo las claves indicadas; el resto del archivo se conserva tal cual. */
async function updateEnvFile(file, pairs, title) {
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
  await hardenSecurePath(file);
  return file;
}

/** Clave de perfil: mismo criterio que readProfiles() en shared (alias -> MAYUSCULAS sin signos). */
function platformKey(alias) {
  return alias.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

/** Alias de gateway ya listados en HIKCENTRAL_PROFILES, sin duplicar. */
function profileAliasesFrom(env) {
  return (env.HIKCENTRAL_PROFILES ?? '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/** Alias de gateway ya listados en HIKCENTRAL_PROFILES, sin duplicar. */
function profileAliases(envFile) {
  const text = existsSync(envFile) ? readFileSync(envFile, 'utf-8') : '';
  return profileAliasesFrom(parseEnvText(text));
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

// El area domain de Hik-Connect for Teams lo publica la plataforma (guia
// cap. 2): un host por region. El token se pide al host configurado, pero la
// respuesta trae el areaDomain que hay que usar despues.
const HKC_REGIONS = [
  ['Singapore', 'https://isgp-team.hikcentralconnect.com'],
  ['Europe', 'https://ieu-team.hikcentralconnect.com'],
  ['North America', 'https://ius-team.hikcentralconnect.com'],
  ['South America', 'https://isa-team.hikcentralconnect.com'],
  ['India', 'https://iind-team.hikcentralconnect.com'],
  ['Russia', 'https://team.hikcentralconnectru.com'],
];

async function verifyHkc(appKey, secretKey, areaDomain) {
  const api = await sharedApi();
  const auth = await api.createHkcClient({ appKey, secretKey, areaDomain }).ensureAuth();
  return {
    area: auth.areaDomain,
    bootstrap: auth.bootstrapDomain,
    days: Math.max(0, Math.round((auth.expireTime - Date.now()) / 86400000)),
  };
}

function listPlatforms() {
  const env = readMergedEnv();
  const rows = [];
  if (env.HIKCENTRAL_HOST || env.HIKCENTRAL_APPKEY) rows.push(['default', env.HIKCENTRAL_HOST || '(sin host)']);
  for (const alias of profileAliasesFrom(env)) {
    rows.push([alias, env[`HIKCENTRAL_PROFILE_${platformKey(alias)}_HOST`] || '(sin host)']);
  }
  console.log('\nHikCentral (raiz + secrets/hikcentral.env):');
  if (!rows.length) console.log('  (ningun gateway dado de alta)');
  for (const [alias, host] of rows) console.log(`  ${alias.padEnd(20)} host=${host}`);
  console.log(`Hik-Partner Pro (raiz + secrets/hikpartnerpro.env): ${env.HPP_APP_KEY ? 'APP_KEY configurada' : '(sin configurar)'}`);
  console.log(`Hik-Connect for Teams (raiz + secrets/hikconnect.env): ${env.HIKCONNECT_APP_KEY ? `APP_KEY configurada (area ${env.HIKCONNECT_AREA_DOMAIN ?? 'sin area domain'})` : '(sin configurar)'}`);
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
  const current = readMergedEnv();

  const existingHost = current[hostK];
  if (existingHost && !flag('yes')) {
    console.log(`\nYa existe el gateway '${alias}' en ${envFile} (host=${existingHost}).`);
    const go = (await ask('Sobrescribir sus credenciales? (s/N)', { defaultValue: 'n' })).toLowerCase();
    if (!['s', 'si', 'y', 'yes'].includes(go)) {
      console.log('Cancelado. No se ha tocado nada.');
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
    const aliases = profileAliasesFrom(current);
    if (!aliases.includes(alias)) aliases.push(alias);
    pairs.HIKCENTRAL_PROFILES = aliases.join(',');
  }
  const file = await updateEnvFile(envFile, pairs, `HikCentral '${alias}' (scripts/add-device.mjs)`);
  await stripMovedKeys(resolveEnvFile(), file, [hostK, appKeyK, secretK, 'HIKCENTRAL_PROFILES']);

  console.log(`\nGuardado en ${file}`);
  console.log(`  alias '${alias}' -> ${host}${isDefault ? ' (perfil default)' : ''}`);
  if (isDefault) console.log('  HIKCENTRAL_HOST / APPKEY / APPSECRET');
  else console.log(`  HIKCENTRAL_PROFILE_${key}_HOST / _APPKEY / _APPSECRET (+ HIKCENTRAL_PROFILES)`);
  if (process.platform !== 'win32') console.log('  Permisos: 600 (solo el propietario).');
  else console.log('  Windows: el archivo hereda los permisos de la carpeta del repo.');
  console.log('\nYa puedes usarlo:');
  console.log(isDefault ? '  hc_version {}' : `  hc_version { "gateway": "${alias}" }`);
  console.log('El server lo lee al arrancar; si el cliente MCP ya estaba corriendo, reinicialo.');
  closeLineReader();
}

async function addHpp(envFile) {
  const current = readMergedEnv();
  if (current.HPP_APP_KEY && !flag('yes')) {
    console.log(`\nYa hay credenciales de HPP en ${envFile} (valor oculto).`);
    const go = (await ask('Sobrescribirlas? (s/N)', { defaultValue: 'n' })).toLowerCase();
    if (!['s', 'si', 'y', 'yes'].includes(go)) {
      console.log('Cancelado. No se ha tocado nada.');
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

  const file = await updateEnvFile(envFile, { HPP_APP_KEY: appKey, HPP_APP_SECRET: appSecret }, 'Hik-Partner Pro (scripts/add-device.mjs)');
  await stripMovedKeys(resolveEnvFile(), file, ['HPP_APP_KEY', 'HPP_APP_SECRET']);
  console.log(`\nGuardado en ${file}  (HPP_APP_KEY / HPP_APP_SECRET)`);
  if (process.platform !== 'win32') console.log('Permisos: 600 (solo el propietario).');
  else console.log('Windows: el archivo hereda los permisos de la carpeta del repo.');
  console.log('\nYa puedes usarlo:  hpp_whoami {}');
  console.log('El server lo lee al arrancar; si el cliente MCP ya estaba corriendo, reinicialo.');
  closeLineReader();
}

async function addHkc(envFile) {
  const current = readMergedEnv();
  if (current.HIKCONNECT_APP_KEY && !flag('yes')) {
    console.log(`\nYa hay credenciales de Hik-Connect for Teams en ${envFile} (valor oculto).`);
    const go = (await ask('Sobrescribirlas? (s/N)', { defaultValue: 'n' })).toLowerCase();
    if (!['s', 'si', 'y', 'yes'].includes(go)) {
      console.log('Cancelado. No se ha tocado nada.');
      return;
    }
  }

  console.log('\nHik-Connect for Teams publica un host por region (guia, cap. 2):');
  HKC_REGIONS.forEach(([name, host], i) => console.log(`  ${i + 1}) ${name.padEnd(14)} ${host}`));
  let areaDomain = (opt('area-domain') ?? current.HIKCONNECT_AREA_DOMAIN ?? '').trim();
  if (!areaDomain) {
    const answer = (await ask('Elige el host regional (numero) o escribe el que te dio tu portal')).trim();
    const asIndex = Number(answer);
    areaDomain = Number.isInteger(asIndex) && asIndex >= 1 && asIndex <= HKC_REGIONS.length
      ? HKC_REGIONS[asIndex - 1][1]
      : answer.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (!areaDomain) {
      console.error('Falta el area domain. Nada guardado.');
      process.exit(2);
    }
    if (!/^https:\/\//i.test(areaDomain)) areaDomain = `https://${areaDomain}`;
  }

  console.log('\nCredenciales de la app de Hik-Connect for Teams (portal -> integracion de API).');
  console.log('Se piden sin eco y no se muestran.');
  const appKey = (await askHidden('appKey: ')).trim();
  const secretKey = (await askHidden('secretKey: ')).trim();
  if (!appKey || !secretKey) {
    console.error('Faltan el appKey o el secretKey. Nada guardado.');
    process.exit(2);
  }
  const repeat = (await askHidden('Repite el secretKey: ')).trim();
  if (repeat !== secretKey) {
    console.error('Los secretKey no coinciden. Nada guardado.');
    process.exit(2);
  }

  let verifyError = '';
  if (!flag('no-verify')) {
    process.stdout.write('Pidiendo un token a la plataforma... ');
    try {
      const verified = await verifyHkc(appKey, secretKey, areaDomain);
      console.log('OK');
      console.log(`  areaDomain ${verified.area}  ·  token valido ~${verified.days} dias`);
      if (verified.area !== verified.bootstrap) {
        console.log(`  ojo: la plataforma responde en ${verified.area} (tu host era ${verified.bootstrap}). Se guardan los dos: el bootstrap para pedir el token, el de la plataforma para el resto.`);
      }
    } catch (e) {
      verifyError = e instanceof Error ? e.message : String(e);
      console.log('FALLO');
      console.log(`  ${verifyError}`);
    }
  }
  if (verifyError && !flag('yes')) {
    console.log('\nLa plataforma ha rechazado esos datos.');
    const go = (await ask('Guardar de todas formas? (s/N)', { defaultValue: 'n' })).toLowerCase();
    if (!['s', 'si', 'y', 'yes'].includes(go)) {
      console.log('Nada guardado.');
      return;
    }
  }

  const file = await updateEnvFile(envFile, {
    HIKCONNECT_APP_KEY: appKey,
    HIKCONNECT_SECRET_KEY: secretKey,
    HIKCONNECT_AREA_DOMAIN: areaDomain,
  }, 'Hik-Connect for Teams (scripts/add-device.mjs)');
  await stripMovedKeys(resolveEnvFile(), file, ['HIKCONNECT_APP_KEY', 'HIKCONNECT_SECRET_KEY', 'HIKCONNECT_AREA_DOMAIN']);
  console.log(`\nGuardado en ${file}  (HIKCONNECT_APP_KEY / HIKCONNECT_SECRET_KEY / HIKCONNECT_AREA_DOMAIN)`);
  if (process.platform !== 'win32') console.log('Permisos: 600 (solo el propietario).');
  else console.log('Windows: el archivo hereda los permisos de la carpeta del repo.');
  console.log('\nYa puedes usarlo:  hkc_whoami {}');
  console.log('El server lo lee al arrancar; si el cliente MCP ya estaba corriendo, reinicialo.');
  closeLineReader();
}

// --- rotacion guiada ---------------------------------------------------------
//
// Probar -> cambiar -> verificar -> revocar. La credencial anterior se revoca
// al sobrescribir el archivo (solo hay una); si la nueva no conecta, no se
// guarda nada y el equipo sigue con la anterior.

export async function rotateExisting(dir, alias) {
  const clean = String(alias ?? '').trim().toLowerCase();
  if (!ALIAS_RE.test(clean)) {
    console.error(`Alias invalido: '${alias}'.`);
    process.exit(2);
  }
  const existing = readAlias(dir, clean);
  if (!existing) {
    console.error(`El equipo '${clean}' no esta dado de alta en ${dir}.`);
    process.exit(2);
  }
  if (!existing.host) {
    console.error(`El equipo '${clean}' no declara host; edita su archivo antes de rotar.`);
    process.exit(2);
  }
  const previousMeta = testMeta(clean);
  console.log(`\nRotacion de '${clean}' [${existing.kind}] -> ${existing.host}`);
  console.log('Paso 1/3: probar la credencial actual.');

  let previousOk = null;
  if (existing.pass) {
    process.stdout.write('  Probando... ');
    try {
      await verify(existing.host, existing.user, existing.pass);
      previousOk = true;
      console.log('OK');
    } catch (e) {
      previousOk = false;
      console.log('FALLO');
      console.log(`  ${e instanceof Error ? e.message : String(e)}`);
      console.log('  Continuamos: la rotacion puede arreglar una credencial desincronizada.');
    }
  } else {
    console.log('  Sin credencial actual guardada; se omite la prueba previa.');
  }

  console.log('\nPaso 2/3: contrasena nueva (no se muestra).');
  let pass = '';
  for (let intento = 0; intento < 3; intento++) {
    pass = await askHidden('Contrasena nueva: ');
    if (!pass) {
      console.log('Vacia. Reintenta.');
      continue;
    }
    if (pass === existing.pass) {
      console.log('Es igual a la actual. Escribe una distinta.');
      pass = '';
      continue;
    }
    const repeat = await askHidden('Repite la contrasena nueva: ');
    if (repeat === pass) break;
    console.log('No coinciden. Reintenta.');
    pass = '';
  }
  if (!pass) {
    console.error('No se ha podido leer una contrasena nueva. Nada cambiado.');
    process.exit(2);
  }

  console.log('\nPaso 3/3: verificar la contrasena nueva antes de guardarla.');
  let verified = false;
  let verifyError = '';
  process.stdout.write('  Probando... ');
  try {
    await verify(existing.host, existing.user, pass);
    verified = true;
    console.log('OK');
  } catch (e) {
    verifyError = e instanceof Error ? e.message : String(e);
    console.log('FALLO');
    console.log(`  ${verifyError}`);
  }

  if (!verified && !flag('yes')) {
    console.log('\nLa contrasena nueva no conecta. Si la guardas, el equipo queda con una credencial que no funciona.');
    const go = (await ask('Guardar igualmente? (s/N)', { defaultValue: 'n' })).toLowerCase();
    if (!['s', 'si', 'y', 'yes'].includes(go)) {
      console.log('Nada cambiado: sigue vigente la credencial anterior.');
      closeLineReader();
      return { rotated: false, verified: false };
    }
  }

  await saveDeviceFile(dir, clean, {
    host: existing.host,
    user: existing.user,
    pass,
    kind: existing.kind,
    site: existing.site,
  });
  await markRotated(clean, { previous: previousMeta, verified, detail: verified ? null : verifyError });

  console.log(`\nCredencial de '${clean}' actualizada en ${join(dir, `${clean}.env`)}`);
  console.log(`  anterior: ${previousOk === null ? 'sin datos' : previousOk ? 'conectaba' : 'no conectaba'}`);
  console.log(`  nueva:    ${verified ? 'verificada' : 'guardada sin verificar'}`);
  console.log('  La credencial anterior ha quedado revocada en este equipo (solo se guarda una).');
  console.log('  Si el equipo conserva una cuenta/usuario viejo, borralo desde su UI: este script no toca hardware.');
  closeLineReader();
  return { rotated: true, verified, previous_ok: previousOk };
}

// --- flujo principal --------------------------------------------------------

async function main() {
  const dir = resolveSecretDir();
  const envFile = resolveEnvFile();
  const central = flag('central');
  const hpp = flag('hpp');
  const hkc = flag('hkc');

  if ([central, hpp, hkc].filter(Boolean).length > 1) {
    console.error('Elige uno: --central, --hpp o --hkc.');
    process.exit(2);
  }
  if (flag('insecure')) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    console.log('aviso: --insecure desactiva la validacion TLS. Solo para laboratorio, nunca en produccion.');
  }

  if (flag('list')) {
    listDevices(dir);
    listPlatforms();
    return;
  }

  if (flag('rotate')) {
    let rotateAlias = (opt('alias') ?? '').toLowerCase();
    if (!rotateAlias) rotateAlias = (await ask('Alias del equipo a rotar')).toLowerCase();
    if (!ALIAS_RE.test(rotateAlias)) {
      console.error(`Alias invalido: '${rotateAlias}'. Usa minusculas, numeros, punto, guion o guion bajo.`);
      process.exit(2);
    }
    return rotateExisting(dir, rotateAlias);
  }

  if (flag('web')) {
    console.error('--web se retiro. Usa el panel local:  pnpm setup-secrets');
    console.error('Cubre HikCentral, Hik-Partner Pro, Hik-Connect Teams y los equipos ISAPI.');
    process.exit(2);
  }

  if (central) return addCentral(resolveProductEnvFile('central'));
  if (hpp) return addHpp(resolveProductEnvFile('hpp'));
  if (hkc) return addHkc(resolveProductEnvFile('hkc'));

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

  const file = await saveSecret(dir, alias, host, user, pass, kind);

  console.log(`\nGuardado: ${file}`);
  if (process.platform !== 'win32') console.log('Permisos: 600 (solo el propietario).');
  else console.log('Windows: permisos restringidos al usuario actual (icacls).');
  console.log(`\nYa puedes usarlo sin reiniciar nada:`);
  console.log(`  hd_storage_checks { "device": "${alias}" }`);
  console.log('El server lo detecta por mtime en la siguiente llamada.');
  closeLineReader();
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  main().catch((e) => {
    console.error(`Error inesperado: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
