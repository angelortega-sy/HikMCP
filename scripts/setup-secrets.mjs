#!/usr/bin/env node
// setup-secrets: panel local para dar de alta TODAS las credenciales sin que
// pasen por el chat. Un formulario por producto (HikCentral / HPP / HKC) y una
// lista de equipos, cada uno con "probar conexion" (verifica contra el servicio
// real sin guardar) y "eliminar". Al guardar escribe secrets/hikcentral.env,
// secrets/hikpartnerpro.env, secrets/hikconnect.env y secrets/devices/<alias>.env
// con permiso 600, y mueve las claves que aun vivan en el .env raiz para no
// dejar dos fuentes en conflicto.
//
// Seguridad: escucha SOLO en 127.0.0.1, exige un token aleatorio en la URL,
// rechaza Host/Origin ajenos, sirve una CSP con nonce y se apaga al finalizar o
// al agotar --timeout de inactividad. Nunca devuelve un valor secreto (solo
// nombres de variables, alias, hosts y estados), ni al navegador ni a la
// terminal. El navegador puede PROBAR una credencial ya guardada sin recibirla:
// el servidor la lee del disco y la usa solo en memoria.

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const PAGE_FILE = join(dirname(fileURLToPath(import.meta.url)), 'setup-secrets.page.html');
const STATE_FILE = process.env.HIKMCP_SETUP_STATE_FILE
  ? resolve(process.cwd(), process.env.HIKMCP_SETUP_STATE_FILE)
  : join(ROOT, '.cache', 'setup-secrets-state.json');
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};

export const PRODUCT_FILES = { central: 'hikcentral.env', hpp: 'hikpartnerpro.env', hkc: 'hikconnect.env' };
const PRODUCT_SPEC = {
  central: {
    label: 'HikCentral',
    fields: [
      { key: 'host', env: 'HIKCENTRAL_HOST', label: 'host' },
      { key: 'appkey', env: 'HIKCENTRAL_APPKEY', label: 'appKey' },
      { key: 'appsecret', env: 'HIKCENTRAL_APPSECRET', label: 'appSecret' },
    ],
  },
  hpp: {
    label: 'Hik-Partner Pro',
    fields: [
      { key: 'appkey', env: 'HPP_APP_KEY', label: 'APP_KEY' },
      { key: 'appsecret', env: 'HPP_APP_SECRET', label: 'APP_SECRET' },
    ],
  },
  hkc: {
    label: 'Hik-Connect for Teams',
    fields: [
      { key: 'areadomain', env: 'HIKCONNECT_AREA_DOMAIN', label: 'area domain' },
      { key: 'appkey', env: 'HIKCONNECT_APP_KEY', label: 'APP_KEY' },
      { key: 'secretkey', env: 'HIKCONNECT_SECRET_KEY', label: 'SECRET_KEY' },
    ],
  },
};
const ALIAS_RE = /^[a-z0-9][a-z0-9._-]*$/;
export const BODY_LIMIT = 64 * 1024;

// --- E/S de archivos (puras salvo disco; sin valores en errores) ------------

export function parseEnvText(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    const quoted = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
    if (quoted) value = quoted[1];
    else value = value.replace(/\s+#.*$/, '').trim();
    out[m[1]] = value;
  }
  return out;
}

export function rootEnvFile() {
  const override = opt('dotenv') ?? process.env.HIKMCP_ENV_FILE;
  return override ? resolve(process.cwd(), override) : join(ROOT, '.env');
}

export function productEnvFile(which) {
  return join(ROOT, 'secrets', PRODUCT_FILES[which]);
}

export function devicesDir() {
  const override = process.env.HIKDEVICE_SECRET_DIR;
  if (override) return resolve(process.cwd(), override);
  let dir = process.cwd();
  for (let i = 0; i < 3; i++) {
    const candidate = join(dir, 'secrets');
    try {
      if (existsSync(candidate)) return join(candidate, 'devices');
    } catch { /* sigue subiendo */ }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return join(ROOT, 'secrets', 'devices');
}

function readFileEnv(file) {
  return existsSync(file) ? parseEnvText(readFileSync(file, 'utf-8')) : {};
}

/** Entorno efectivo con la misma precedencia que los servers: raiz > producto. */
function readAllEnv() {
  const merged = {};
  for (const which of Object.keys(PRODUCT_FILES)) Object.assign(merged, readFileEnv(productEnvFile(which)));
  Object.assign(merged, readFileEnv(rootEnvFile()));
  return merged;
}

function relLabel(file) {
  const rel = relative(ROOT, file).replace(/\\/g, '/');
  return rel.startsWith('..') ? file : rel;
}

const REQUIRED_KEYS = {
  central: ['HIKCENTRAL_HOST', 'HIKCENTRAL_APPKEY', 'HIKCENTRAL_APPSECRET'],
  hpp: ['HPP_APP_KEY', 'HPP_APP_SECRET'],
  hkc: ['HIKCONNECT_APP_KEY', 'HIKCONNECT_SECRET_KEY', 'HIKCONNECT_AREA_DOMAIN'],
};

export function productStatus(env, which) {
  const keys = REQUIRED_KEYS[which];
  if (!keys) return 'empty';
  const present = keys.filter((k) => String(env[k] ?? '').trim() !== '').length;
  return present === 0 ? 'empty' : present === keys.length ? 'ok' : 'partial';
}

function productInfo(env, which) {
  const status = productStatus(env, which);
  const hostKey = which === 'central' ? 'HIKCENTRAL_HOST' : which === 'hkc' ? 'HIKCONNECT_AREA_DOMAIN' : '';
  return {
    status,
    configured: status === 'ok',
    host: hostKey ? String(env[hostKey] ?? '') : '',
    file: relLabel(productEnvFile(which)),
  };
}

function normalizeDeviceEnv(env) {
  return {
    ...env,
    HIKDEVICE_HOST: env.HIKDEVICE_HOST ?? env.HOST ?? '',
    HIKDEVICE_USER: env.HIKDEVICE_USER ?? env.USER ?? '',
    HIKDEVICE_PASS: env.HIKDEVICE_PASS ?? env.PASS ?? '',
    HIKDEVICE_TYPE: env.HIKDEVICE_TYPE ?? env.TYPE ?? 'nvr',
    HIKDEVICE_SITE: env.HIKDEVICE_SITE ?? env.SITE ?? '',
  };
}

function listDevices() {
  const dir = devicesDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.toLowerCase().endsWith('.env'))
    .sort()
    .map((file) => {
      const env = normalizeDeviceEnv(parseEnvText(readFileSync(join(dir, file), 'utf-8')));
      return {
        alias: file.slice(0, -4),
        host: String(env.HIKDEVICE_HOST ?? ''),
        user: String(env.HIKDEVICE_USER ?? ''),
        kind: normalizeKind(env.HIKDEVICE_TYPE),
        site: String(env.HIKDEVICE_SITE ?? ''),
      };
    });
}

/** Estado que ve el navegador: jamas incluye un valor secreto. */
export function pageState() {
  const env = readAllEnv();
  const state = readTestState();
  const meta = state.devices;
  const policy = rotationPolicy();
  const dir = devicesDir();
  return {
    products: {
      central: productInfo(env, 'central'),
      hpp: productInfo(env, 'hpp'),
      hkc: productInfo(env, 'hkc'),
    },
    devices: listDevices().map((device) => {
      const entry = meta[device.alias] ?? null;
      let mtimeMs = null;
      try { mtimeMs = statSync(join(dir, `${device.alias}.env`)).mtimeMs; } catch { /* archivo desaparecido */ }
      return {
        ...device,
        last: entry,
        rotation: rotationInfo({ alias: device.alias, mtimeMs, meta: entry, maxAgeDays: policy.max_age_days }),
      };
    }),
    rotationPolicy: policy,
    devicesDir: relLabel(dir),
  };
}

/** Alias historico: foto sin valores de lo configurado. */
export function statusSnapshot() {
  return pageState();
}

export function readDeviceFile(dir, alias) {
  const clean = String(alias ?? '').trim().toLowerCase();
  if (!ALIAS_RE.test(clean)) return null;
  const file = join(dir, `${clean}.env`);
  if (!existsSync(file)) return null;
  return normalizeDeviceEnv(parseEnvText(readFileSync(file, 'utf-8')));
}

// --- estado de pruebas (solo metadatos, jamas secretos) ---------------------
//
// "Probar" contra un ISAPI puede bloquear la cuenta tras varios fallos. El
// estado vive en .cache/ (git-ignored), no en el archivo de credenciales, y
// guarda solo fechas, el mensaje de error y un contador. El panel lo usa para
// pintar el badge y para imponer un cooldown creciente entre intentos.

export function cooldownFor(failures) {
  const n = Math.max(0, Number(failures) || 0);
  if (n >= 5) return 15 * 60 * 1000;
  if (n === 4) return 5 * 60 * 1000;
  if (n === 3) return 60 * 1000;
  return 0;
}

function readTestState() {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
    if (raw && typeof raw === 'object' && raw.devices && typeof raw.devices === 'object') {
      if (!raw.products || typeof raw.products !== 'object') raw.products = {};
      return raw;
    }
  } catch { /* sin estado o corrupto: se empieza limpio */ }
  return { version: 1, devices: {}, products: {} };
}

async function writeTestState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  await writeSecure(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

// --- endurecimiento de ficheros (securePath opt-in, nunca lanza) ------------
//
// `securePath` vive en `packages/shared/dist` (Tarea 6) y ese dist puede no
// estar compilado. Por eso el importador es opcional: si falla, se avisa una
// sola vez por stderr y se sigue con los modos 0o600. `sharedApi()` no se
// toca: este importador es independiente y solo trae `securePath`.

let securePathWarned = false;
let securePathPending = null;

function securePathApi() {
  if (!securePathPending) {
    securePathPending = import(`file://${join(ROOT, 'packages/shared/dist/index.js').replace(/\\/g, '/')}`)
      .then((m) => (typeof m.securePath === 'function' ? m.securePath : null))
      .catch(() => null);
  }
  return securePathPending;
}

/**
 * Endurece un fichero ya escrito al usuario actual. Nunca lanza: si el
 * importador no esta disponible o el endurecimiento falla, avisa por stderr
 * con la ruta y el motivo y sigue.
 */
function hardenSecurePath(file, injected = null) {
  const done = (async () => {
    let harden = injected;
    if (!harden) {
      harden = await securePathApi();
      if (!harden) {
        if (!securePathWarned) {
          securePathWarned = true;
          console.error('setup-secrets: securePath no disponible (compila con pnpm -r --if-present build); se conservan los permisos 0o600.');
        }
        return;
      }
    }
    try {
      const r = await harden(file);
      if (!r?.ok) console.error(`setup-secrets: no se pudo restringir ${file}: ${r?.detail ?? 'sin detalle'}`);
    } catch (error) {
      console.error(`setup-secrets: no se pudo restringir ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  })();
  return done.catch(() => {});
}

export async function writeSecure(file, text, { securePath = null } = {}) {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch {
    // Windows puede bloquear el rename (antivirus, editor abierto): escribir
    // en sitio conserva el comportamiento y no pierde el cambio.
    try { unlinkSync(tmp); } catch { /* nada que limpiar */ }
    writeFileSync(file, text, { mode: 0o600 });
  }
  if (process.platform !== 'win32') chmodSync(file, 0o600);
  await hardenSecurePath(file, securePath);
  return file;
}

export function testMeta(alias) {
  const key = String(alias ?? '').trim().toLowerCase();
  if (!ALIAS_RE.test(key)) return null;
  return readTestState().devices[key] ?? null;
}

async function clearTestMeta(alias) {
  const key = String(alias ?? '').trim().toLowerCase();
  if (!ALIAS_RE.test(key)) return;
  const state = readTestState();
  if (!state.devices[key]) return;
  delete state.devices[key];
  await writeTestState(state);
}

export async function recordTest(alias, ok, detail) {
  const key = String(alias ?? '').trim().toLowerCase();
  if (!ALIAS_RE.test(key)) return null;
  const state = readTestState();
  const prev = state.devices[key] ?? {};
  if (ok) {
    state.devices[key] = {
      last_verified_at: new Date().toISOString(),
      last_error: null,
      failures: 0,
      cooldown_until: null,
    };
  } else {
    const failures = (Number(prev.failures) || 0) + 1;
    const ms = cooldownFor(failures);
    state.devices[key] = {
      last_verified_at: prev.last_verified_at ?? null,
      last_error: String(detail ?? 'Error de conexion').slice(0, 500),
      failures,
      cooldown_until: ms ? new Date(Date.now() + ms).toISOString() : null,
    };
  }
  await writeTestState(state);
  return state.devices[key];
}

const PRODUCT_WHICH = ['central', 'hpp', 'hkc'];

/** Metadatos de espera de un producto (central|hpp|hkc). */
export function productMeta(which) {
  if (!PRODUCT_WHICH.includes(which)) return null;
  const products = readTestState().products;
  return (products && typeof products === 'object' ? products[which] : null) ?? null;
}

/** Registra una prueba de producto reutilizando el cooldown de equipos. */
export async function recordProductTest(which, ok, detail) {
  if (!PRODUCT_WHICH.includes(which)) return null;
  const state = readTestState();
  if (!state.products || typeof state.products !== 'object') state.products = {};
  const prev = state.products[which] ?? {};
  if (ok) {
    state.products[which] = {
      last_verified_at: new Date().toISOString(),
      last_error: null,
      failures: 0,
      cooldown_until: null,
    };
  } else {
    const failures = (Number(prev.failures) || 0) + 1;
    const ms = cooldownFor(failures);
    state.products[which] = {
      last_verified_at: prev.last_verified_at ?? null,
      last_error: String(detail ?? 'Error de conexion').slice(0, 500),
      failures,
      cooldown_until: ms ? new Date(Date.now() + ms).toISOString() : null,
    };
  }
  await writeTestState(state);
  return state.products[which];
}

// --- tope global del panel (N intentos por sesion) --------------------------

export const PANEL_ATTEMPT_LIMIT = 30;
let panelAttempts = 0;

/** Suma un intento de /api/test o /api/rotate; false al superar el tope. */
export function bumpPanelAttempt() {
  panelAttempts += 1;
  return panelAttempts <= PANEL_ATTEMPT_LIMIT;
}

/** Reinicia el contador (al arrancar el panel). */
export function resetPanelAttempts() {
  panelAttempts = 0;
}

// --- cuerpo y token (modulo; el servidor los reutiliza) ---------------------

/**
 * Lee el cuerpo con tope. Al superar `limit` destruye el socket y resuelve null.
 */
export function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolvePromise) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    req.on('data', (chunk) => {
      size += chunk?.length ?? 0;
      if (size > limit) {
        try { req.destroy(); } catch { /* socket ya cerrado */ }
        done(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => done(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', () => done(''));
  });
}

/**
 * Token candidato: la cabecera `x-hikmcp-token` gana; `?t=` solo vale en
 * `GET /` y `GET /index.html`. Cualquier otro uso devuelve null.
 */
export function tokenFromRequest(req, url) {
  const raw = req?.headers?.['x-hikmcp-token'];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (typeof header === 'string' && header.length > 0) return header;
  try {
    const u = url instanceof URL ? url : new URL(String(url ?? '/'), 'http://127.0.0.1');
    if (String(req?.method ?? 'GET').toUpperCase() !== 'GET') return null;
    if (u.pathname !== '/' && u.pathname !== '/index.html') return null;
    const t = u.searchParams.get('t');
    return t ? t : null;
  } catch {
    return null;
  }
}

// --- rotacion: edad de la credencial y evidencia de la ultima verificacion ---
//
// Dos relojes distintos: la fecha del archivo (cuando se cambio el secreto) y
// la ultima prueba correcta. `last_verified_at` ya vivia en el estado de
// pruebas; aqui se expone junto a la edad para avisar antes de que caduque.

export const ROTATION_DAYS_DEFAULT = 180;
export const ROTATION_DUE_RATIO = 0.8;

/** Limite de edad configurable con HIKMCP_ROTATION_DAYS (1..3650 dias). */
export function rotationPolicy(env = process.env) {
  const raw = Number(env?.HIKMCP_ROTATION_DAYS);
  const days = Number.isFinite(raw) && raw >= 1 ? Math.min(3650, Math.floor(raw)) : ROTATION_DAYS_DEFAULT;
  return { max_age_days: days };
}

function ageDays(nowMs, thenMs) {
  if (thenMs === null || thenMs === undefined) return null;
  const ms = Number(thenMs);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((nowMs - ms) / 86_400_000));
}

/**
 * Estado de rotacion de una credencial. Puro: recibe el mtime del archivo y sus
 * metadatos de prueba. `stale` es solo por edad; `attention` incluye error o
 * falta de verificacion. Jamas recibe ni devuelve el secreto.
 */
export function rotationInfo({ alias = '', mtimeMs = null, meta = null, now = Date.now(), maxAgeDays = ROTATION_DAYS_DEFAULT } = {}) {
  const max = Number.isFinite(Number(maxAgeDays)) && Number(maxAgeDays) >= 1
    ? Math.floor(Number(maxAgeDays))
    : ROTATION_DAYS_DEFAULT;
  // La edad cuenta desde el cambio de secreto; si el estado lo sabe, manda
  // sobre el mtime (editar solo el host no rejuvenece la credencial).
  const rotatedMs = meta?.rotated_at ? Date.parse(meta.rotated_at) : NaN;
  const age_days = ageDays(now, Number.isFinite(rotatedMs) ? rotatedMs : mtimeMs);
  const verifiedMs = meta?.last_verified_at ? Date.parse(meta.last_verified_at) : NaN;
  const verified_age_days = ageDays(now, verifiedMs);
  let state = 'ok';
  if (meta?.last_error) state = 'error';
  else if (age_days === null) state = 'unknown';
  else if (age_days >= max) state = 'overdue';
  else if (verified_age_days === null) state = 'unverified';
  else if (age_days >= Math.floor(max * ROTATION_DUE_RATIO)) state = 'due';
  return {
    alias,
    age_days,
    max_age_days: max,
    last_verified_at: meta?.last_verified_at ?? null,
    verified_age_days,
    rotated_at: meta?.rotated_at ?? null,
    state,
    stale: age_days !== null && age_days >= max,
    attention: state !== 'ok',
  };
}

function readStateFile(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    if (raw && typeof raw === 'object' && raw.devices && typeof raw.devices === 'object') return raw;
  } catch { /* sin estado o corrupto: se empieza limpio */ }
  return { version: 1, devices: {} };
}

/**
 * Foto de rotacion de todos los equipos (y opcionalmente de los productos).
 * Nunca lee la contrasena: solo el mtime del archivo y el estado de pruebas.
 */
export function rotationReport({
  dir = devicesDir(),
  root = ROOT,
  now = Date.now(),
  stateFile = STATE_FILE,
  maxAgeDays = rotationPolicy().max_age_days,
  includeProducts = false,
} = {}) {
  const meta = readStateFile(stateFile).devices;
  const rows = [];
  const add = (alias, file, kind) => {
    let mtimeMs = null;
    try { mtimeMs = statSync(file).mtimeMs; } catch { return; }
    rows.push({ ...rotationInfo({ alias, mtimeMs, meta: meta[alias] ?? null, now, maxAgeDays }), kind, file: relLabel(file) });
  };
  if (existsSync(dir)) {
    for (const file of readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.env')).sort()) {
      add(file.slice(0, -4), join(dir, file), 'device');
    }
  }
  if (includeProducts) {
    for (const [which, name] of Object.entries(PRODUCT_FILES)) {
      const file = join(root, 'secrets', name);
      if (existsSync(file)) add(which, file, 'product');
    }
  }
  return {
    generated_at: new Date(now).toISOString(),
    max_age_days: maxAgeDays,
    rows: rows.sort((a, b) => (a.kind === b.kind ? a.alias.localeCompare(b.alias) : a.kind === 'device' ? -1 : 1)),
  };
}

/**
 * Registra una rotacion. La credencial nueva solo se da por verificada cuando
 * acaba de conectar; si no, `last_verified_at` vuelve a null (el valor viejo
 * ya no aplica) y se conserva el error como evidencia.
 */
export async function markRotated(alias, { previous = null, verified = false, detail = null, at = new Date().toISOString() } = {}) {
  const key = String(alias ?? '').trim().toLowerCase();
  if (!ALIAS_RE.test(key)) return null;
  const state = readTestState();
  state.devices[key] = {
    rotated_at: at,
    last_verified_at: verified ? at : null,
    last_error: verified ? null : (detail ? String(detail).slice(0, 500) : null),
    failures: verified ? 0 : (Number(previous?.failures) || 0),
    cooldown_until: verified ? null : (previous?.cooldown_until ?? null),
    previous_verified_at: previous?.last_verified_at ?? null,
  };
  await writeTestState(state);
  return state.devices[key];
}

export function assertTestAllowed(alias, meta) {
  const until = meta?.cooldown_until ? Date.parse(meta.cooldown_until) : 0;
  const left = until - Date.now();
  if (left <= 0) return;
  const error = new Error(`Espera ${Math.ceil(left / 1000)} s antes de volver a probar '${alias}'.`);
  error.cooldown_ms = left;
  error.retry_at = meta.cooldown_until;
  throw error;
}

/** Reescribe solo las claves indicadas; conserva el resto. Crea el archivo con 600. */
export async function updateEnvFile(file, pairs, title) {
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
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    out.push(`# ${title}`);
    for (const [k, v] of pending) out.push(`${k}=${v}`);
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  await writeSecure(file, `${out.join('\n').replace(/\n+$/, '\n')}`);
  return file;
}

export async function stripMovedKeys(rootFile, targetFile, keys) {
  if (rootFile === targetFile || !existsSync(rootFile)) return false;
  const wanted = new Set(keys);
  const lines = readFileSync(rootFile, 'utf-8').split(/\r?\n/);
  const kept = lines.filter((line) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    return !m || !wanted.has(m[1]);
  });
  if (kept.length === lines.length) return false;
  await writeSecure(rootFile, `${kept.join('\n').replace(/\n+$/, '\n')}`);
  return true;
}

/** Borra claves concretas sin tocar el resto (p. ej. al vaciar el sitio). */
async function removeEnvKeys(file, keys) {
  if (!existsSync(file)) return false;
  const wanted = new Set(keys);
  const lines = readFileSync(file, 'utf-8').split(/\r?\n/);
  const kept = lines.filter((line) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    return !m || !wanted.has(m[1]);
  });
  if (kept.length === lines.length) return false;
  await writeSecure(file, `${kept.join('\n').replace(/\n+$/, '\n')}`);
  return true;
}

const DEVICE_KINDS = ['nvr', 'camera', 'acs', 'intercom', 'switch', 'other'];
export function normalizeKind(t) {
  const s = String(t ?? '').trim().toLowerCase();
  return DEVICE_KINDS.includes(s) ? s : 'nvr';
}

export async function saveDeviceFile(dir, alias, { host, user, pass, kind, site = '' }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${alias}.env`);
  const cleanSite = String(site ?? '').trim();
  if (!cleanSite) await removeEnvKeys(file, ['HIKDEVICE_SITE']);
  await updateEnvFile(file, {
    HIKDEVICE_USER: user,
    HIKDEVICE_PASS: pass,
    HIKDEVICE_HOST: host,
    HIKDEVICE_TYPE: normalizeKind(kind),
    ...(cleanSite ? { HIKDEVICE_SITE: cleanSite } : {}),
  }, `Credenciales del equipo '${alias}' (scripts/setup-secrets.mjs)`);
  return file;
}

export function deleteDeviceFile(dir, alias) {
  if (!ALIAS_RE.test(String(alias ?? ''))) throw new Error(`Alias invalido: '${alias}'.`);
  const file = join(dir, `${alias}.env`);
  if (!existsSync(file)) return false;
  unlinkSync(file);
  return true;
}

/**
 * Mantiene HIKDEVICE_PROFILES alineado con los archivos reales. Sin esto, la
 * lista del .env raiz se queda con alias borrados (o sin los nuevos) y el
 * server elige un equipo por defecto que ya no existe. No toca secretos: solo
 * escribe nombres de alias, ordenados.
 */
export async function syncDeviceProfiles(dir = devicesDir(), rootFile = rootEnvFile()) {
  const aliases = existsSync(dir)
    ? readdirSync(dir)
      .filter((file) => file.toLowerCase().endsWith('.env'))
      .map((file) => file.slice(0, -4))
      .filter((alias) => ALIAS_RE.test(alias))
      .sort()
    : [];
  if (!aliases.length) {
    await removeEnvKeys(rootFile, ['HIKDEVICE_PROFILES']);
    return aliases;
  }
  if (!existsSync(rootFile)) return aliases;
  await updateEnvFile(rootFile, { HIKDEVICE_PROFILES: aliases.join(',') }, 'Lista de perfiles ISAPI (scripts/setup-secrets.mjs)');
  return aliases;
}

// --- verificacion contra las plataformas (valores solo en memoria) ----------

function sharedApi() {
  return import(`file://${join(ROOT, 'packages/shared/dist/index.js').replace(/\\/g, '/')}`);
}

function text(value) {
  return String(value ?? '').trim();
}

function firstText(...values) {
  for (const value of values) {
    const clean = text(value);
    if (clean) return clean;
  }
  return '';
}

/** Contrasenas: se conservan tal cual (un espacio puede ser parte del secreto). */
function firstRaw(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const raw = String(value);
    if (raw.length) return raw;
  }
  return '';
}

function cleanHost(value) {
  return text(value).replace(/^https?:\/\//i, '').split('/')[0].replace(/\/+$/, '');
}

function normalizeAreaDomain(value) {
  const area = text(value).replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return area ? `https://${area}` : '';
}

/**
 * Combina lo escrito con lo que ya esta guardado. Un campo vacio conserva el
 * valor del disco: asi se puede guardar o probar sin volver a escribir el
 * secreto y el navegador nunca lo recibe.
 */
export function mergeProductValues(which, values = {}, env = readAllEnv()) {
  if (which === 'central') {
    return {
      host: cleanHost(firstText(values.host, env.HIKCENTRAL_HOST)),
      appkey: firstText(values.appkey, env.HIKCENTRAL_APPKEY),
      appsecret: firstText(values.appsecret, env.HIKCENTRAL_APPSECRET),
    };
  }
  if (which === 'hpp') {
    return {
      appkey: firstText(values.appkey, env.HPP_APP_KEY),
      appsecret: firstText(values.appsecret, env.HPP_APP_SECRET),
    };
  }
  if (which === 'hkc') {
    return {
      areadomain: normalizeAreaDomain(firstText(values.areadomain, env.HIKCONNECT_AREA_DOMAIN)),
      appkey: firstText(values.appkey, env.HIKCONNECT_APP_KEY),
      secretkey: firstText(values.secretkey, env.HIKCONNECT_SECRET_KEY),
    };
  }
  return {};
}

function missingFieldLabels(which, merged) {
  return PRODUCT_SPEC[which].fields.filter((field) => !merged[field.key]).map((field) => field.label);
}

function joinList(items) {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`;
}

async function testCentral({ host, appkey, appsecret }) {
  const api = await sharedApi();
  const info = await api.hcPost({ host, appKey: appkey, appSecret: appsecret, timeoutMs: 15000, readOnly: true }, '/api/common/v1/version', {});
  const rec = info && typeof info === 'object' ? info : {};
  return [rec.produceName, rec.softVersion].filter(Boolean).map(String).join(' ') || 'OK';
}

async function testHpp({ appkey, appsecret }) {
  const api = await sharedApi();
  await api.createHppClient({ appKey: appkey, secretKey: appsecret }).ensureAuth();
  return 'OK';
}

async function testHkc({ appkey, secretkey, areadomain }) {
  const api = await sharedApi();
  await api.createHkcClient({ appKey: appkey, secretKey: secretkey, areaDomain: areadomain }).ensureAuth();
  return 'OK';
}

async function testDevice(payload) {
  const api = await sharedApi();
  const values = payload.values ?? payload;
  const dir = devicesDir();
  const alias = text(payload.alias).toLowerCase();
  const stored = alias ? (readDeviceFile(dir, alias) ?? {}) : {};
  const env = readAllEnv();
  const host = cleanHost(firstText(values.host, stored.HIKDEVICE_HOST, env.HIKDEVICE_HOST));
  const user = firstText(values.user, stored.HIKDEVICE_USER, 'admin');
  const pass = firstRaw(values.pass, stored.HIKDEVICE_PASS);
  if (!host) throw new Error('Falta el host del equipo.');
  if (!pass) throw new Error('Falta la contrasena del equipo.');
  if (alias) assertTestAllowed(alias, testMeta(alias));
  let info;
  try {
    info = await api.isapiGet({ host, user, pass, readOnly: true, timeoutMs: 8000 }, '/System/deviceInfo');
  } catch (error) {
    if (alias) await recordTest(alias, false, error instanceof Error ? error.message : String(error));
    throw error;
  }
  if (alias) await recordTest(alias, true, '');
  const rec = info && typeof info === 'object' ? info : {};
  return [rec.deviceName, rec.model].filter(Boolean).map(String).join(' ') || 'OK';
}

async function testProduct(which, values) {
  const merged = mergeProductValues(which, values);
  const missing = missingFieldLabels(which, merged);
  if (missing.length) throw new Error(`${PRODUCT_SPEC[which].label}: falta ${joinList(missing)}.`);
  assertTestAllowed(which, productMeta(which));
  let info;
  try {
    if (which === 'central') info = await testCentral(merged);
    else if (which === 'hpp') info = await testHpp(merged);
    else info = await testHkc(merged);
  } catch (error) {
    await recordProductTest(which, false, error instanceof Error ? error.message : String(error));
    throw error;
  }
  await recordProductTest(which, true, '');
  return info;
}

async function saveProduct(which, values) {
  const spec = PRODUCT_SPEC[which];
  const merged = mergeProductValues(which, values);
  const missing = missingFieldLabels(which, merged);
  if (missing.length) throw new Error(`${spec.label}: falta ${joinList(missing)}.`);
  const pairs = {};
  for (const field of spec.fields) pairs[field.env] = merged[field.key];
  const file = await updateEnvFile(productEnvFile(which), pairs, `${spec.label} (scripts/setup-secrets.mjs)`);
  const managed = spec.fields.map((field) => field.env);
  const moved = await stripMovedKeys(rootEnvFile(), file, managed);
  const where = relLabel(file);
  return moved
    ? `Guardado en ${where} (claves movidas del .env raiz).`
    : `Guardado en ${where}.`;
}

async function saveDevice(payload) {
  const dir = devicesDir();
  const alias = text(payload.alias).toLowerCase();
  if (!ALIAS_RE.test(alias)) {
    throw new Error('Alias no valido: usa minusculas, numeros, punto, guion o guion bajo.');
  }
  const stored = readDeviceFile(dir, alias) ?? {};
  const env = readAllEnv();
  const host = cleanHost(firstText(payload.host, stored.HIKDEVICE_HOST, env.HIKDEVICE_HOST));
  const user = firstText(payload.user, stored.HIKDEVICE_USER, 'admin');
  const pass = firstRaw(payload.pass, stored.HIKDEVICE_PASS);
  const site = payload.site === undefined ? text(stored.HIKDEVICE_SITE) : text(payload.site);
  if (!host) throw new Error(`Equipo '${alias}': falta el host.`);
  if (!pass) throw new Error(`Equipo '${alias}': falta la contrasena.`);
  if (site.length > 80 || /[\r\n]/.test(site)) {
    throw new Error(`Equipo '${alias}': el sitio debe ser una sola linea de 80 caracteres como maximo.`);
  }
  const rotated = !stored.HIKDEVICE_PASS || stored.HIKDEVICE_PASS !== pass;
  const previous = rotated ? testMeta(alias) : null;
  await saveDeviceFile(dir, alias, { host, user, pass, kind: payload.kind, site });
  // Cambiar la contrasena invalida la verificacion anterior (era otro secreto).
  // Si solo se edito el host o el sitio, la evidencia se conserva.
  if (rotated) await markRotated(alias, { previous, verified: false });
  await syncDeviceProfiles(dir);
  return rotated
    ? `Equipo '${alias}' guardado en ${relLabel(join(dir, `${alias}.env`))}. Credencial nueva sin verificar; usa "Probar" o el flujo de rotacion.`
    : `Equipo '${alias}' guardado en ${relLabel(join(dir, `${alias}.env`))}.`;
}

/**
 * Rotacion guiada de un equipo: probar la credencial actual, guardar la nueva
 * y verificarla. Si la nueva no conecta, restaura la anterior y su estado. La
 * contrasena vive solo en memoria; el navegador nunca recibe la guardada.
 */
async function rotateDevice(payload) {
  const dir = devicesDir();
  const alias = text(payload.alias).toLowerCase();
  if (!ALIAS_RE.test(alias)) {
    throw new Error('Alias no valido: usa minusculas, numeros, punto, guion o guion bajo.');
  }
  const stored = readDeviceFile(dir, alias);
  if (!stored) throw new Error(`El equipo '${alias}' no esta dado de alta.`);
  const newPass = firstRaw(payload.pass);
  if (!newPass) throw new Error(`Equipo '${alias}': falta la contrasena nueva.`);
  if (newPass === stored.HIKDEVICE_PASS) {
    throw new Error(`Equipo '${alias}': la contrasena nueva es igual a la actual; no hay nada que rotar.`);
  }
  const host = cleanHost(firstText(payload.host, stored.HIKDEVICE_HOST));
  if (!host) throw new Error(`Equipo '${alias}': falta el host.`);
  const user = firstText(payload.user, stored.HIKDEVICE_USER, 'admin');
  const kind = payload.kind ?? stored.HIKDEVICE_TYPE;
  const site = payload.site === undefined ? text(stored.HIKDEVICE_SITE) : text(payload.site);

  const api = await sharedApi();
  const previous = testMeta(alias);
  assertTestAllowed(alias, previous);
  let previousVerified = null;
  let previousError = '';
  if (stored.HIKDEVICE_PASS) {
    try {
      await api.isapiGet({ host, user, pass: stored.HIKDEVICE_PASS, readOnly: true, timeoutMs: 8000 }, '/System/deviceInfo');
      previousVerified = true;
      await recordTest(alias, true, '');
    } catch (error) {
      previousVerified = false;
      previousError = error instanceof Error ? error.message : String(error);
      await recordTest(alias, false, previousError);
    }
  }

  // Verificar antes de escribir: si la nueva no conecta, el disco conserva la
  // anterior y no hay ventana con una credencial rota.
  try {
    await api.isapiGet({ host, user, pass: newPass, readOnly: true, timeoutMs: 8000 }, '/System/deviceInfo');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    await recordTest(alias, false, detail);
    throw new Error(`La contrasena nueva no conecta en '${alias}'; no se guardo nada. ${detail}`);
  }
  await saveDeviceFile(dir, alias, { host, user, pass: newPass, kind, site });
  const at = new Date().toISOString();
  await markRotated(alias, { previous, verified: true, at });
  return { alias, rotated_at: at, previous_verified: previousVerified, previous_error: previousError || null };
}

// --- pagina -----------------------------------------------------------------

const PAGE_TEMPLATE = readFileSync(PAGE_FILE, 'utf-8');
if (!PAGE_TEMPLATE.includes('__BOOT__') || !PAGE_TEMPLATE.includes('__NONCE__')) {
  throw new Error(`Plantilla incompleta: faltan marcadores __BOOT__/__NONCE__ en ${PAGE_FILE}`);
}

export function renderPage(state, nonce, expiresAt) {
  const boot = JSON.stringify({ state, expiresAt }).replace(/</g, '\\u003c');
  return PAGE_TEMPLATE
    .replaceAll('__NONCE__', nonce)
    .replace('__BOOT__', boot);
}

// --- servidor ---------------------------------------------------------------

function isLocalRequest(req) {
  const remote = req.socket.remoteAddress ?? '';
  if (!(remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')) return false;
  const host = String(req.headers.host ?? '');
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host)) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function runServer() {
  resetPanelAttempts();
  const { createServer } = await import('node:http');
  const { randomBytes, timingSafeEqual } = await import('node:crypto');

  const token = randomBytes(24).toString('hex');
  const tokenBuf = Buffer.from(token);
  const nonce = randomBytes(16).toString('base64');
  const idleMs = Math.max(60, Number(opt('timeout') ?? 900)) * 1000;

  let expiresAt = Date.now() + idleMs;
  let idleTimer = null;
  let done = false;
  let server;

  const finish = (code) => {
    if (done) return;
    done = true;
    clearTimeout(idleTimer);
    try { server.close(); } catch { /* ya cerrado */ }
    setTimeout(() => process.exit(code), 200);
  };

  const armIdle = () => {
    clearTimeout(idleTimer);
    if (done) return;
    expiresAt = Date.now() + idleMs;
    idleTimer = setTimeout(() => {
      console.error(`\nTiempo de inactividad agotado (${Math.round(idleMs / 1000)}s). No se guardo nada mas.`);
      finish(1);
    }, idleMs);
  };

  const baseHeaders = {
    'cache-control': 'no-store, max-age=0',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  };
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    'img-src data:',
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');

  const sendJson = (res, code, payload) => {
    if (res.headersSent) return;
    const body = JSON.stringify({ ...payload, expiresAt });
    res.writeHead(code, {
      ...baseHeaders,
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  };

  const sendText = (res, code, text) => {
    if (res.headersSent) return;
    res.writeHead(code, {
      ...baseHeaders,
      'content-type': 'text/plain; charset=utf-8',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  };

  const handle = async (req, res) => {
    if (!isLocalRequest(req)) return sendText(res, 403, 'Forbidden');

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const given = tokenFromRequest(req, url) ?? '';
    const validToken = given.length === token.length && timingSafeEqual(Buffer.from(given), tokenBuf);
    if (!validToken) return sendText(res, 403, 'Forbidden');

    armIdle();

    if (url.pathname === '/api/test' || url.pathname === '/api/rotate') {
      if (!bumpPanelAttempt()) {
        return sendJson(res, 429, { ok: false, error: 'Demasiados intentos; cierra y vuelve a abrir el panel.' });
      }
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = renderPage(pageState(), nonce, expiresAt);
      res.writeHead(200, {
        ...baseHeaders,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': csp,
        'content-length': Buffer.byteLength(html),
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(204, baseHeaders);
      res.end();
      return;
    }

    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Metodo no permitido.' });
    if (!url.pathname.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'Ruta no encontrada.' });
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) {
      return sendJson(res, 415, { ok: false, error: 'Se esperaba application/json.' });
    }

    const raw = await readBody(req);
    if (raw === null) {
      if (!res.headersSent) {
        const body = JSON.stringify({ ok: false, error: 'Cuerpo demasiado grande.', expiresAt });
        res.writeHead(413, {
          ...baseHeaders,
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          Connection: 'close',
        });
        res.end(body);
      }
      try { req.destroy(); } catch { /* ya destruido */ }
      return;
    }

    let payload = {};
    try {
      payload = raw ? JSON.parse(raw) : {};
    } catch {
      return sendJson(res, 400, { ok: false, error: 'JSON ilegible.' });
    }

    try {
      if (url.pathname === '/api/test') {
        const kind = payload.kind;
        if (kind === 'device') {
          const info = await testDevice(payload);
          return sendJson(res, 200, { ok: true, info, last: testMeta(payload.alias) });
        }
        if (PRODUCT_SPEC[kind]) {
          return sendJson(res, 200, { ok: true, info: await testProduct(kind, payload.values ?? {}) });
        }
        return sendJson(res, 400, { ok: false, error: 'Seccion desconocida.' });
      }

      if (url.pathname === '/api/save') {
        const kind = payload.kind;
        if (kind === 'device') {
          const message = await saveDevice(payload.device ?? {});
          return sendJson(res, 200, { ok: true, message, state: pageState() });
        }
        if (PRODUCT_SPEC[kind]) {
          const message = await saveProduct(kind, payload.values ?? {});
          return sendJson(res, 200, { ok: true, message, state: pageState() });
        }
        return sendJson(res, 400, { ok: false, error: 'Seccion desconocida.' });
      }

      if (url.pathname === '/api/rotate') {
        const rotation = await rotateDevice(payload.device ?? {});
        return sendJson(res, 200, {
          ok: true,
          message: `Credencial de '${rotation.alias}' rotada y verificada.`,
          rotation,
          state: pageState(),
        });
      }

      if (url.pathname === '/api/delete') {
        const alias = text(payload.alias).toLowerCase();
        if (!alias) return sendJson(res, 400, { ok: false, error: 'Falta el alias del equipo.' });
        const removed = deleteDeviceFile(devicesDir(), alias);
        if (!removed) return sendJson(res, 404, { ok: false, error: `El equipo '${alias}' no esta dado de alta.` });
        await clearTestMeta(alias);
        await syncDeviceProfiles();
        return sendJson(res, 200, { ok: true, deleted: alias, state: pageState() });
      }

      if (url.pathname === '/api/finish') {
        sendJson(res, 200, { ok: true });
        res.on('finish', () => finish(0));
        return;
      }

      return sendJson(res, 404, { ok: false, error: 'Ruta no encontrada.' });
    } catch (error) {
      const extra = payload?.kind === 'device' ? { last: testMeta(payload.alias) } : {};
      if (error && typeof error === 'object' && Number.isFinite(error.cooldown_ms)) {
        extra.cooldown_ms = error.cooldown_ms;
        extra.retry_at = error.retry_at;
      }
      return sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error), ...extra });
    }
  };

  server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Error interno del panel.' });
      else res.end();
    });
  });

  server.on('error', (error) => {
    console.error(`No se pudo abrir el panel local: ${error.message}`);
    finish(1);
  });

  armIdle();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    const pageUrl = `http://127.0.0.1:${port}/?t=${token}`;
    console.log(`Panel de credenciales: ${pageUrl}`);
    console.log('Solo funciona desde este equipo. Se cierra al finalizar o tras inactividad.');
    if (!flag('no-open')) {
      import('node:child_process').then(({ spawn }) => {
        try {
          const [cmd, args] = process.platform === 'win32'
            ? ['cmd', ['/c', 'start', '', pageUrl]]
            : process.platform === 'darwin' ? ['open', [pageUrl]] : ['xdg-open', [pageUrl]];
          spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
        } catch { /* la URL ya se ha impreso */ }
      }).catch(() => {});
    }
  });
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  if (flag('help') || flag('h')) {
    console.log(`setup-secrets — panel local para dar de alta TODAS las credenciales
  pnpm setup-secrets [--timeout <seg>] [--no-open]
Escribe secrets/hikcentral.env, secrets/hikpartnerpro.env, secrets/hikconnect.env
y secrets/devices/<alias>.env (600). Nada pasa por el chat.
Escucha solo en 127.0.0.1, exige un token y se cierra al finalizar o tras
--timeout segundos de inactividad (900 por defecto).`);
    process.exit(0);
  }
  runServer().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
