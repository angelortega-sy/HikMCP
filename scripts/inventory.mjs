#!/usr/bin/env node
// Inventario local de equipos, agrupado por sitio.
//
// No es un panel ni un servicio: lee secrets/devices/*.env y produce una foto
// REDACTADA (host, usuario, tipo, metadatos; nunca la contrasena). Los equipos
// pueden declarar su sitio y etiqueta con claves opcionales del mismo archivo:
//
//   HIKDEVICE_SITE=Matriz
//   HIKDEVICE_LABEL=Puerta principal
//   HIKDEVICE_TAGS=entrada,acceso
//   HIKDEVICE_MODEL=DS-2CD2143G2-I
//   HIKDEVICE_FIRMWARE=V5.7.3
//
// updateEnvFile() conserva esas claves al editar el equipo desde el panel, asi
// que no hace falta un esquema nuevo ni tocar los secretos existentes.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripSecrets } from './health.mjs';
import { devicesDir as defaultDevicesDir, parseEnvText, rotationPolicy, rotationReport } from './setup-secrets.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ALIAS_RE = /^[a-z0-9][a-z0-9._-]*$/;
const NO_SITE = '(sin sitio)';
const KINDS = ['nvr', 'camera', 'acs', 'intercom', 'switch', 'other'];

function text(value) {
  return String(value ?? '').trim();
}

function kindOf(value) {
  const s = text(value).toLowerCase();
  return KINDS.includes(s) ? s : 'nvr';
}

function tagsOf(value) {
  return text(value)
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

function rel(root, file) {
  const out = relative(root, file).replace(/\\/g, '/');
  return out.startsWith('..') ? file : out;
}

/**
 * Lee los equipos y los agrupa por sitio. Puro salvo disco: no toca la red ni
 * devuelve valores secretos (solo `has_pass`).
 */
export function buildInventory({ dir = defaultDevicesDir(), root = ROOT, now = new Date(), stateFile = null } = {}) {
  const warnings = [];
  const devices = [];

  if (!existsSync(dir)) {
    warnings.push({ code: 'DEVICES_DIR_MISSING', message: `No existe ${rel(root, dir)}.`, aliases: [] });
    return {
      generated_at: now.toISOString(),
      root,
      devices_dir: rel(root, dir),
      sites: [],
      totals: { sites: 0, devices: 0, with_site: 0, without_site: 0, without_pass: 0, stale_credentials: 0 },
      warnings,
    };
  }

  const files = readdirSync(dir)
    .filter((file) => file.toLowerCase().endsWith('.env'))
    .sort();

  for (const file of files) {
    const alias = file.slice(0, -4);
    if (!ALIAS_RE.test(alias)) {
      warnings.push({ code: 'ALIAS_INVALID', message: `Archivo ignorado por alias invalido: ${file}.`, aliases: [alias] });
      continue;
    }
    let env;
    try {
      env = parseEnvText(readFileSync(join(dir, file), 'utf-8'));
    } catch (e) {
      warnings.push({ code: 'DEVICE_UNREADABLE', message: `No se pudo leer ${alias}.env: ${e?.message ?? e}`, aliases: [alias] });
      continue;
    }
    const host = text(env.HIKDEVICE_HOST ?? env.HOST);
    const user = text(env.HIKDEVICE_USER ?? env.USER);
    const pass = text(env.HIKDEVICE_PASS ?? env.PASS);
    const site = text(env.HIKDEVICE_SITE);
    const label = text(env.HIKDEVICE_LABEL) || alias;
    const device = {
      alias,
      label,
      site: site || null,
      host,
      user,
      kind: kindOf(env.HIKDEVICE_TYPE ?? env.TYPE),
      auth: text(env.HIKDEVICE_AUTH) || 'digest',
      model: text(env.HIKDEVICE_MODEL) || null,
      firmware: text(env.HIKDEVICE_FIRMWARE) || null,
      tags: tagsOf(env.HIKDEVICE_TAGS),
      has_pass: Boolean(pass),
      file: rel(root, join(dir, file)),
    };
    if (!host) warnings.push({ code: 'HOST_MISSING', message: `${alias} no declara HIKDEVICE_HOST.`, aliases: [alias] });
    if (!pass) warnings.push({ code: 'PASS_MISSING', message: `${alias} no tiene contrasena guardada.`, aliases: [alias] });
    if (!site) warnings.push({ code: 'SITE_MISSING', message: `${alias} no declara HIKDEVICE_SITE; aparece en "${NO_SITE}".`, aliases: [alias] });
    devices.push(device);
  }

  const byHostUser = new Map();
  for (const d of devices) {
    if (!d.host || !d.user) continue;
    const key = `${d.host}\u0000${d.user}`.toLowerCase();
    const list = byHostUser.get(key) ?? [];
    list.push(d.alias);
    byHostUser.set(key, list);
  }
  for (const [key, aliases] of byHostUser) {
    if (aliases.length < 2) continue;
    const [host, user] = key.split('\u0000');
    warnings.push({
      code: 'DUPLICATE_ENDPOINT',
      message: `${aliases.join(', ')} apuntan al mismo host/usuario (${host} / ${user}).`,
      aliases,
    });
  }
  const siteSpellings = new Map();
  for (const d of devices) {
    if (!d.site) continue;
    const key = d.site.toLowerCase();
    const seen = siteSpellings.get(key);
    if (!seen) siteSpellings.set(key, new Set([d.site]));
    else if (!seen.has(d.site)) {
      seen.add(d.site);
      warnings.push({ code: 'SITE_CASE', message: `El sitio "${d.site}" difiere solo en mayusculas de otro.`, aliases: [d.alias] });
    }
  }

  // Rotacion: solo cuando el llamador pide leer el estado de pruebas. Los tests
  // con fixtures no incluyen `stateFile`, asi no dependen de .cache/ real.
  if (stateFile) {
    const report = rotationReport({
      dir,
      root,
      now: now.getTime(),
      stateFile,
      maxAgeDays: rotationPolicy().max_age_days,
    });
    const byAlias = new Map(report.rows.map((row) => [row.alias, row]));
    for (const d of devices) {
      d.rotation = byAlias.get(d.alias) ?? null;
      if (!d.rotation?.stale) continue;
      warnings.push({
        code: 'CREDENTIAL_STALE',
        message: `${d.alias}: credencial de ${d.rotation.age_days} dias (limite ${d.rotation.max_age_days}); rota con pnpm inventory --rotate ${d.alias}.`,
        aliases: [d.alias],
      });
    }
  }

  const groups = new Map();
  for (const d of devices) {
    const site = d.site || NO_SITE;
    const key = site.toLowerCase();
    if (!groups.has(key)) groups.set(key, { site: d.site ? site : null, label: site, devices: [] });
    groups.get(key).devices.push(d);
  }
  const sites = [...groups.values()]
    .map((g) => ({ ...g, count: g.devices.length }))
    .sort((a, b) => (a.site === null ? 1 : b.site === null ? -1 : a.label.localeCompare(b.label, 'es')));

  const withSite = devices.filter((d) => d.site).length;
  return {
    generated_at: now.toISOString(),
    root,
    devices_dir: rel(root, dir),
    sites,
    totals: {
      sites: sites.length,
      devices: devices.length,
      with_site: withSite,
      without_site: devices.length - withSite,
      without_pass: devices.filter((d) => !d.has_pass).length,
      stale_credentials: devices.filter((d) => d.rotation?.stale).length,
    },
    warnings,
  };
}

/** Texto para terminal. Nunca imprime contrasenas ni contenido de archivos. */
export function renderInventory(inv) {
  const lines = [];
  lines.push('');
  lines.push('Inventario HikMCP');
  lines.push('=================');
  lines.push('');
  if (!inv.totals.devices) {
    lines.push(`No hay equipos en ${inv.devices_dir}.`);
  }
  for (const site of inv.sites) {
    lines.push(`${site.label} (${site.count})`);
    for (const d of site.devices) {
      const bits = [
        d.alias.padEnd(14),
        d.kind.padEnd(7),
        (d.host || '(sin host)').padEnd(18),
        (d.user || '(sin usuario)').padEnd(12),
        d.has_pass ? 'pass ok' : 'SIN PASS',
      ];
      if (d.model) bits.push(d.model);
      if (d.tags.length) bits.push(`[${d.tags.join(',')}]`);
      if (d.rotation) {
        if (d.rotation.state === 'overdue') bits.push(`ROTAR (${d.rotation.age_days}d)`);
        else if (d.rotation.state === 'due') bits.push(`rot ${d.rotation.age_days}d (pronto)`);
        else if (d.rotation.state === 'unverified') bits.push('sin verificar');
        else if (d.rotation.state === 'error') bits.push('error de prueba');
        else if (d.rotation.age_days !== null) bits.push(`rot ${d.rotation.age_days}d`);
      }
      if (d.probe) {
        if (d.probe.ok) {
          if (d.probe.device.model && d.probe.device.model !== d.model) bits.push(d.probe.device.model);
          if (d.probe.device.firmware) bits.push(`fw ${d.probe.device.firmware}`);
          if (d.probe.device.serial) bits.push(`sn ${d.probe.device.serial}`);
          if (d.probe.counts.total) bits.push(`${d.probe.counts.online}/${d.probe.counts.total} canales`);
        } else {
          bits.push(`probe: ${d.probe.error || 'sin respuesta'}`);
        }
      }
      lines.push(`  ${bits.join('  ')}`);
      for (const c of d.probe?.channels ?? []) {
        const detail = [c.ip, c.model, c.serial ? `sn ${c.serial}` : null].filter(Boolean).join('  ');
        lines.push(`      - canal ${c.id}: ${c.state}${detail ? `  ${detail}` : ''}`);
      }
    }
    lines.push('');
  }
  lines.push(`${inv.totals.devices} equipo(s) en ${inv.totals.sites} sitio(s); ${inv.totals.without_site} sin sitio; ${inv.totals.without_pass} sin contrasena.`);
  if (inv.totals.stale_credentials) {
    lines.push(`${inv.totals.stale_credentials} credencial(es) vencida(s): rota con pnpm inventory --rotate <alias>.`);
  }
  if (inv.probed_at) lines.push(`Topologia consultada: ${inv.probed_at}.`);
  if (inv.warnings.length) {
    lines.push('');
    lines.push(`Avisos (${inv.warnings.length}):`);
    for (const w of inv.warnings) lines.push(`  - [${w.code}] ${w.message}`);
  }
  lines.push('');
  lines.push('No contiene contrasenas. Seguro para pegar en un ticket.');
  lines.push('');
  return lines.join('\n');
}

const ROTATION_LABELS = {
  ok: 'ok',
  due: 'pronto',
  overdue: 'VENCIDA',
  unverified: 'sin verificar',
  error: 'error de prueba',
  unknown: 'sin datos',
};

/** Tabla de rotacion para terminal. Solo fechas y estados, jamas secretos. */
export function renderRotation(report) {
  const lines = [];
  lines.push('');
  lines.push(`Rotacion de credenciales (limite ${report.max_age_days} dias)`);
  lines.push('=================================================');
  lines.push('');
  const rows = report.rows ?? [];
  if (!rows.length) {
    lines.push('No hay credenciales guardadas.');
    lines.push('');
    return lines.join('\n');
  }
  for (const row of rows) {
    const age = row.age_days === null ? '?' : `${row.age_days}d`;
    const verified = row.last_verified_at ? row.last_verified_at.slice(0, 10) : 'nunca';
    lines.push(
      `  ${row.alias.padEnd(16)} ${String(row.kind).padEnd(8)} edad ${age.padEnd(6)} ultima prueba ${verified.padEnd(11)} ${ROTATION_LABELS[row.state] ?? row.state}`,
    );
  }
  lines.push('');
  lines.push('Rota un equipo con: pnpm inventory --rotate <alias>');
  lines.push('Nunca se imprime la contrasena; el cambio se hace en la terminal.');
  lines.push('');
  return lines.join('\n');
}

// --- topologia opcional (--probe) ------------------------------------------

function toolboxText(msg) {
  if (msg?.error) return { ok: false, error: msg.error.message ?? JSON.stringify(msg.error) };
  const text = msg?.result?.content?.find?.((c) => c.type === 'text')?.text;
  if (msg?.result?.isError) return { ok: false, error: text ?? 'tool error' };
  if (typeof text !== 'string') return { ok: false, error: 'respuesta sin texto' };
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, error: 'respuesta no JSON' };
  }
}

/**
 * Arranca el router compilado por stdio y ejecuta varias tools en una sesion.
 * Mismo protocolo que evidence/health; no habla HTTP directamente.
 */
export function callRouterTools({ root = ROOT, env = process.env, calls = [], timeoutMs = 20000 } = {}) {
  const entry = join(root, 'servers', 'hik-router-mcp', 'dist', 'index.js');
  if (!existsSync(entry)) return Promise.resolve({ ok: false, error: `No existe ${rel(root, entry)}; ejecuta pnpm -r --if-present build.` });
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [entry], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    let err = '';
    let done = false;
    const results = new Array(calls.length);
    let received = 0;
    const timer = setTimeout(
      () => finish({ ok: false, error: `La consulta de topologia tardo mas de ${timeoutMs * Math.max(1, calls.length) + 5000} ms.` }),
      timeoutMs * Math.max(1, calls.length) + 5000,
    );
    const finish = (out) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ya cerro */ }
      resolvePromise(out);
    };
    child.stderr.on('data', (d) => { err = `${err}${d}`.slice(-4000); });
    child.on('error', (e) => finish({ ok: false, error: e.message }));
    child.on('exit', (code) => {
      if (!done) finish({ ok: false, error: `El router salio (${code}) antes de responder. ${err.split(/\r?\n/).filter(Boolean).slice(-2).join(' ')}` });
    });
    child.stdout.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
          calls.forEach((c, i) => {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: { name: c.name, arguments: c.args ?? {} } })}\n`);
          });
        } else if (typeof msg.id === 'number' && msg.id >= 2 && msg.id < calls.length + 2) {
          if (!results[msg.id - 2]) {
            results[msg.id - 2] = toolboxText(msg);
            received++;
          }
          if (received === calls.length) finish({ ok: true, results });
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'hikmcp-inventory', version: '0' } } })}\n`);
  });
}

function channelFrom(ch, st) {
  const src = ch?.sourceInputPortDescriptor ?? {};
  return {
    id: String(ch?.id ?? st?.id ?? ''),
    ip: text(src.ipAddress ?? st?.ip ?? ch?.ipAddress) || null,
    port: src.managePortNo ?? st?.managePort ?? null,
    protocol: text(src.proxyProtocol ?? st?.protocol) || null,
    conn_mode: text(src.connMode ?? st?.connMode) || null,
    state: text(st?.state) || 'unknown',
    model: text(ch?.deviceModel ?? ch?.model ?? src.deviceModel) || null,
    serial: text(ch?.serialNumber ?? ch?.serial ?? src.serialNumber) || null,
    firmware: text(ch?.firmwareVersion ?? src.firmwareVersion) || null,
    detect: text(st?.detect) || null,
    advice: text(st?.advice) || null,
  };
}

/** Normaliza las tres respuestas a un bloque `probe` sin secretos. */
export function normalizeProbe({ info, channels, status } = {}) {
  const clean = (r) => (r && r.ok ? { ...r, data: stripSecrets(r.data) } : r);
  info = clean(info);
  channels = clean(channels);
  status = clean(status);
  const d = info?.ok && info.data && typeof info.data === 'object' ? info.data : {};
  const raw = channels?.ok ? channels.data?.InputProxyChannel ?? [] : [];
  const st = status?.ok && status.data && typeof status.data === 'object' ? status.data : {};
  const byId = new Map((Array.isArray(st.channels) ? st.channels : []).map((c) => [String(c.id), c]));
  const list = [];
  for (const ch of Array.isArray(raw) ? raw : []) list.push(channelFrom(ch, byId.get(String(ch.id))));
  for (const s of Array.isArray(st.channels) ? st.channels : []) {
    if (!list.some((c) => c.id === String(s.id))) list.push(channelFrom({}, s));
  }
  const counted = (state) => list.filter((c) => c.state === state).length;
  const count = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  const counts = {
    total: count(st.total, list.length),
    online: count(st.online, counted('online')),
    offline: count(st.offline, counted('offline')),
    unknown: count(st.unknown, counted('unknown')),
  };
  const errors = [];
  if (info && !info.ok) errors.push(`deviceInfo: ${info.error}`);
  if (channels && !channels.ok) errors.push(`channels: ${channels.error}`);
  if (status && !status.ok) errors.push(`status: ${status.error}`);
  return {
    ok: Boolean(info?.ok),
    checked_at: new Date().toISOString(),
    device: {
      name: text(d.deviceName) || null,
      model: text(d.model) || null,
      serial: text(d.serialNumber) || null,
      firmware: text(d.firmwareVersion) || null,
      mac: text(d.macAddress) || null,
    },
    channels: list,
    counts,
    error: errors.length ? errors.join('; ') : null,
  };
}

/**
 * Consulta en serie la topologia de cada equipo. Un ACS puede rechazar las
 * tools de canales: se guarda el error parcial, no se tumba el inventario.
 */
export async function probeInventory(inv, { root = ROOT, env = process.env, timeoutMs = 20000, call = callRouterTools } = {}) {
  const devices = inv.sites.flatMap((s) => s.devices);
  if (!devices.length) return inv;
  const names = ['hd_device_info', 'hd_input_channels', 'hd_channel_status'];
  const calls = [];
  for (const d of devices) for (const name of names) calls.push({ alias: d.alias, name, args: { device: d.alias } });
  let res;
  try {
    res = await call({ root, env, calls, timeoutMs });
  } catch (e) {
    res = { ok: false, error: e?.message ?? String(e) };
  }
  if (!res.ok) {
    inv.warnings.push({ code: 'PROBE_FAILED', message: `No se pudo consultar la topologia: ${res.error}`, aliases: devices.map((d) => d.alias) });
    return inv;
  }
  const keyOf = (alias, name) => `${alias}\u0000${name}`;
  const byKey = new Map(calls.map((c, i) => [keyOf(c.alias, c.name), res.results[i]]));
  const get = (alias, name) => byKey.get(keyOf(alias, name)) ?? { ok: false, error: 'sin respuesta' };
  for (const d of devices) {
    d.probe = normalizeProbe({
      info: get(d.alias, 'hd_device_info'),
      channels: get(d.alias, 'hd_input_channels'),
      status: get(d.alias, 'hd_channel_status'),
    });
    if (!d.probe.ok) inv.warnings.push({ code: 'PROBE_FAILED', message: `${d.alias}: ${d.probe.error ?? 'sin respuesta'}`, aliases: [d.alias] });
    else if (d.probe.error) {
      // Un ACS no tiene canales de grabador: el 404 es normal y no debe hacer
      // fallar --strict. Solo un NVR con topologia incompleta es accionable.
      if (d.kind === 'nvr') inv.warnings.push({ code: 'PROBE_PARTIAL', message: `${d.alias}: ${d.probe.error}`, aliases: [d.alias] });
      else d.probe.note = `Canales no aplicables a un equipo ${d.kind}: ${d.probe.error}`;
    }
  }
  inv.probed_at = new Date().toISOString();
  return inv;
}

// --- CLI --------------------------------------------------------------------

function parseArgs(argv) {
  const o = { json: false, write: null, dir: null, strict: false, help: false, probe: false, probeTimeout: 20, rotate: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--strict') o.strict = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--probe') o.probe = true;
    else if (a === '--rotate') {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { o.rotate = next; i++; } else o.rotate = true;
    } else if (a.startsWith('--rotate=')) o.rotate = a.slice('--rotate='.length);
    else if (a === '--probe-timeout') {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v < 1) {
        console.error('inventory: --probe-timeout necesita un numero de segundos >= 1.');
        process.exit(2);
      }
      o.probeTimeout = v;
    } else if (a.startsWith('--probe-timeout=')) {
      const v = Number(a.slice('--probe-timeout='.length));
      if (!Number.isFinite(v) || v < 1) {
        console.error('inventory: --probe-timeout necesita un numero de segundos >= 1.');
        process.exit(2);
      }
      o.probeTimeout = v;
    } else if (a === '--devices-dir') o.dir = argv[++i] ?? null;
    else if (a.startsWith('--devices-dir=')) o.dir = a.slice('--devices-dir='.length);
    else if (a === '--write') {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { o.write = next; i++; } else o.write = '.cache/inventory.json';
    } else if (a.startsWith('--write=')) o.write = a.slice('--write='.length);
    else {
      console.error(`inventory: argumento desconocido: ${a}`);
      process.exit(2);
    }
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    console.log(`inventory: foto redactada de los equipos, agrupada por sitio.

  pnpm inventory [--json] [--write [ruta]] [--strict] [--devices-dir <dir>]
  pnpm inventory --probe [--probe-timeout <seg>]
  pnpm inventory --rotate              # edad y ultima verificacion
  pnpm inventory --rotate <alias>      # rotacion guiada en la terminal

Lee secrets/devices/*.env. Para asignar un sitio, anade al archivo del equipo:
  HIKDEVICE_SITE=Matriz
  HIKDEVICE_LABEL=Puerta principal
  HIKDEVICE_TAGS=entrada,acceso
  HIKDEVICE_MODEL=DS-2CD2143G2-I
  HIKDEVICE_FIRMWARE=V5.7.3

--probe            consulta el router (en serie): modelo, serie, firmware y
                   canales/camaras online de cada equipo. Es la unica opcion
                   que toca la red; sin ella el inventario es offline.
--probe-timeout    segundos por consulta (20 por defecto).
--write sin ruta escribe .cache/inventory.json (git-ignored).
--strict sale 1 si hay avisos (equipo sin host, sin pass, sin sitio, duplicado,
credencial vencida o NVR con canales incompletos). Un ACS sin rutas de canal no
es un fallo.
--rotate sin alias muestra la edad de cada credencial y su ultima verificacion.
--rotate <alias> guia el cambio en la terminal (probando antes y despues); si la
nueva no conecta, conserva la anterior. La contrasena nunca pasa por el chat.
Nunca lee ni imprime contrasenas.`);
    return;
  }
  const dir = o.dir ? resolve(process.cwd(), o.dir) : defaultDevicesDir();
  const stateFile = join(ROOT, '.cache', 'setup-secrets-state.json');
  if (o.rotate && o.rotate !== true) {
    const alias = String(o.rotate).toLowerCase();
    if (!ALIAS_RE.test(alias)) {
      console.error(`inventory: alias invalido: '${o.rotate}'.`);
      process.exit(2);
    }
    const { rotateExisting } = await import('./add-device.mjs');
    await rotateExisting(dir, alias);
    return;
  }
  if (o.rotate === true) {
    const report = rotationReport({ dir, now: Date.now(), stateFile, includeProducts: true });
    process.stdout.write(o.json ? `${JSON.stringify(report, null, 2)}\n` : renderRotation(report));
    return;
  }
  const inv = buildInventory({ dir, stateFile });
  if (o.probe) {
    probeInventory(inv, { timeoutMs: o.probeTimeout * 1000 })
      .then(() => finish(o, inv))
      .catch((e) => {
        console.error(`inventory: ${e?.message ?? e}`);
        process.exit(1);
      });
    return;
  }
  finish(o, inv);
}

function finish(o, inv) {
  if (o.write) {
    const file = resolve(ROOT, o.write);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(inv, null, 2)}\n`, { mode: 0o600 });
    console.error(`Inventario escrito en ${rel(ROOT, file)} (sin secretos).`);
  }
  process.stdout.write(o.json ? `${JSON.stringify(inv, null, 2)}\n` : renderInventory(inv));
  if (o.strict && inv.warnings.length) process.exitCode = 1;
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  main().catch((e) => {
    console.error(`inventory: ${e?.message ?? e}`);
    process.exit(1);
  });
}
