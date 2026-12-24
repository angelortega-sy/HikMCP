#!/usr/bin/env node
// Salud con memoria: una foto redactada de HikCentral + flota ISAPI, y un diff
// contra la visita anterior. No reimplementa HTTP: habla con el router por
// stdio y llama a las tools de salud que ya existen.
//
//   pnpm health                 imprime la foto actual
//   pnpm health --save          guarda .cache/health/<fecha>.json (600)
//   pnpm health --diff          compara las dos ultimas fotos
//   pnpm health --deep          anade hd_site_health por equipo (disco/firmware)
//
// Nunca escribe contrasenas: las tools de salud no las devuelven y, por si
// acaso, stripSecrets() elimina cualquier clave con forma de secreto.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { configuredChannels, loadNotifyConfig, notifyChannels, testMessage } from './notify.mjs';
import { parseEnvText } from './setup-secrets.mjs';
import { hostname } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SECRET_KEY = /(pass(word)?|secret|token|authorization|cookie|appkey|app_secret|api_key|apikey|credential|authentication|validatecode|verifycoderef|set-cookie|session|sid|app_key)/i;

// --- endurecimiento de ficheros (securePath opt-in, nunca lanza) ------------
//
// `securePath` vive en `packages/shared/dist` (Tarea 6). Este script no
// importaba `dist/`: el importador es opcional y, si falla, se avisa una sola
// vez por stderr y se sigue con los modos 0o600. Los escritores de este
// modulo son asincronos y esperan (`await`) el endurecimiento; solo los
// avisos de fallo salen por stderr sin interrumpir.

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

/** Endurece un fichero ya escrito al usuario actual. Nunca lanza. */
function hardenHealthPath(file) {
  const done = (async () => {
    const harden = await securePathApi();
    if (!harden) {
      if (!securePathWarned) {
        securePathWarned = true;
        console.error('health: securePath no disponible (compila con pnpm -r --if-present build); se conservan los modos 0o600.');
      }
      return;
    }
    try {
      const r = await harden(file);
      if (!r?.ok) console.error(`health: no se pudo restringir ${file}: ${r?.detail ?? 'sin detalle'}`);
    } catch (error) {
      console.error(`health: no se pudo restringir ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  })();
  return done.catch(() => {});
}

function rel(root, file) {
  const out = file.startsWith(root) ? file.slice(root.length).replace(/^[\\/]/, '') : file;
  return out.replace(/\\/g, '/');
}

function gitCommit(root) {
  try {
    const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

/** Quita claves con forma de secreto en cualquier nivel. No imprime nada. */
export function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY.test(k)) continue;
    out[k] = stripSecrets(v);
  }
  return out;
}

function compactError(e) {
  return String(e?.message ?? e ?? 'error').slice(0, 500);
}

// --- sitios: alias -> HIKDEVICE_SITE ----------------------------------------
//
// La foto global dice "la flota"; con dos sitios hace falta saber cual. El
// unico lugar donde vive el sitio es secrets/devices/<alias>.env. Se lee solo
// esa clave: los valores de conexion no salen de aqui.

export const NO_SITE = '(sin sitio)';

/** Lee alias -> HIKDEVICE_SITE de secrets/devices/*.env. Nunca contrasenas. */
export function readDeviceSites({ root = ROOT, devicesDir = null } = {}) {
  const dir = devicesDir ?? resolve(root, 'secrets', 'devices');
  const map = new Map();
  if (!existsSync(dir)) return map;
  let files;
  try { files = readdirSync(dir); } catch { return map; }
  for (const file of files) {
    if (!file.toLowerCase().endsWith('.env')) continue;
    const alias = file.slice(0, -4);
    try {
      const env = parseEnvText(readFileSync(join(dir, file), 'utf8'));
      const site = String(env.HIKDEVICE_SITE ?? '').trim();
      if (site) map.set(alias, site);
    } catch { /* un archivo ilegible no tumba la foto */ }
  }
  return map;
}

const DEVICE_STATUSES = ['ok', 'warning', 'critical', 'unreachable', 'unknown'];

/** Agrupa los equipos de la flota por sitio. Puro: recibe el alias -> sitio. */
export function groupSites(devices, aliasSites = new Map()) {
  const sites = {};
  for (const d of Array.isArray(devices) ? devices : []) {
    if (!d?.alias) continue;
    const name = (aliasSites instanceof Map ? aliasSites.get(d.alias) : aliasSites?.[d.alias]) || NO_SITE;
    const group = sites[name] ?? (sites[name] = { devices: 0, ok: 0, warning: 0, critical: 0, unreachable: 0, unknown: 0 });
    group.devices++;
    const status = String(d.status ?? 'unknown').toLowerCase();
    group[DEVICE_STATUSES.includes(status) ? status : 'unknown']++;
  }
  return sites;
}

/** Alias -> sitio del snapshot, para anotar alertas de equipo. */
export function deviceSitesOf(snap) {
  const map = new Map();
  if (snap?.device_sites && typeof snap.device_sites === 'object') {
    for (const [alias, site] of Object.entries(snap.device_sites)) if (site) map.set(alias, String(site));
    return map;
  }
  const devices = snap?.fleet?.ok ? snap.fleet.data?.devices : null;
  if (!Array.isArray(devices)) return map;
  for (const d of devices) if (d?.alias && d.site) map.set(d.alias, String(d.site));
  return map;
}

function siteSuffix(snap, alias) {
  const site = deviceSitesOf(snap).get(alias);
  return site ? ` (sitio ${site})` : '';
}

// --- cliente MCP minimo (mismo patron que scripts/evidence.mjs) --------------

function runCalls({ entry, calls, timeoutMs, env, cwd }) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [entry], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    let err = '';
    let done = false;
    const results = new Map();
    const timer = setTimeout(() => finish({ ok: false, error: `El router tardo mas de ${timeoutMs} ms.` }), timeoutMs);
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ya cerro */ }
      resolvePromise(result);
    };
    child.stderr.on('data', (d) => { err = `${err}${d}`.slice(-4000); });
    child.on('error', (e) => finish({ ok: false, error: e.message }));
    child.on('exit', (code) => {
      if (!done && results.size < calls.length) finish({ ok: false, error: `El router salio (${code}) antes de responder. ${err.split(/\r?\n/).filter(Boolean).slice(-2).join(' ')}` });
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
          calls.forEach((call, i) => {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: { name: call.name, arguments: call.args ?? {} } })}\n`);
          });
        } else if (typeof msg.id === 'number' && msg.id >= 2) {
          const index = msg.id - 2;
          if (index >= 0 && index < calls.length) {
            if (msg.error) results.set(index, { ok: false, error: msg.error.message ?? JSON.stringify(msg.error) });
            else {
              const text = msg.result?.content?.find?.((c) => c.type === 'text')?.text;
              try { results.set(index, { ok: true, data: JSON.parse(text) }); }
              catch { results.set(index, { ok: false, error: 'La tool respondio algo que no es JSON.' }); }
            }
          }
          if (results.size === calls.length) {
            finish({ ok: true, results: calls.map((c, i) => results.get(i) ?? { ok: false, error: 'sin respuesta' }) });
          }
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'hikmcp-health', version: '0' } } })}\n`);
  });
}

/** Recolecta la foto. `deep` anade una llamada por equipo (mas lenta). */
export async function collectHealth({ root = ROOT, env = process.env, timeoutMs = 60000, deep = false } = {}) {
  const entry = join(root, 'servers', 'hik-router-mcp', 'dist', 'index.js');
  if (!existsSync(entry)) return { ok: false, error: `No existe ${rel(root, entry)}; ejecuta pnpm -r --if-present build.` };
  const first = await runCalls({
    entry,
    cwd: root,
    env,
    timeoutMs,
    calls: [
      { name: 'hc_site_health', args: {} },
      { name: 'hd_fleet_health', args: {} },
    ],
  });
  if (!first.ok) return first;
  const [site, fleet] = first.results;
  const aliasSites = readDeviceSites({ root });
  const snap = {
    schema: 1,
    generated_at: new Date().toISOString(),
    host: hostname(),
    commit: gitCommit(root),
    site: site.ok ? { ok: true, data: stripSecrets(site.data) } : { ok: false, error: compactError(site.error) },
    fleet: fleet.ok ? { ok: true, data: stripSecrets(fleet.data) } : { ok: false, error: compactError(fleet.error) },
  };
  if (fleet.ok) {
    const list = fleet.data?.devices ?? [];
    snap.sites = groupSites(list, aliasSites);
    snap.device_sites = {};
    for (const d of list) {
      const name = d?.alias ? aliasSites.get(d.alias) : null;
      if (name) snap.device_sites[d.alias] = name;
    }
    const nvrs = (fleet.data?.devices ?? []).filter((d) => d.alias && String(d.kind ?? '').toLowerCase() === 'nvr');
    if (nvrs.length) {
      const chans = await runCalls({
        entry,
        cwd: root,
        env,
        timeoutMs: Math.max(timeoutMs, 30000 * nvrs.length),
        calls: nvrs.map((d) => ({ name: 'hd_channel_status', args: { device: d.alias } })),
      });
      snap.channels = {};
      nvrs.forEach((d, i) => {
        const r = chans.ok ? chans.results[i] : { ok: false, error: chans.error };
        snap.channels[d.alias] = r.ok ? { ok: true, data: stripSecrets(r.data) } : { ok: false, error: compactError(r.error) };
      });
    }
  }
  if (deep && fleet.ok) {
    const aliases = (fleet.data?.devices ?? []).map((d) => d.alias).filter(Boolean);
    if (aliases.length) {
      const each = await runCalls({
        entry,
        cwd: root,
        env,
        timeoutMs: Math.max(timeoutMs, 30000 * aliases.length),
        calls: aliases.map((alias) => ({ name: 'hd_site_health', args: { device: alias } })),
      });
      snap.deep = {};
      aliases.forEach((alias, i) => {
        const r = each.ok ? each.results[i] : { ok: false, error: each.error };
        snap.deep[alias] = r.ok ? { ok: true, data: stripSecrets(r.data) } : { ok: false, error: compactError(r.error) };
      });
    }
  }
  return { ok: true, snapshot: snap };
}

/** Estado de un grupo de sitio a partir de sus conteos. */
export function siteStatus(group) {
  if (!group) return 'unknown';
  if (Number(group.critical ?? 0) + Number(group.unreachable ?? 0) > 0) return 'critical';
  if (Number(group.warning ?? 0) > 0) return 'warning';
  return 'ok';
}

function summarizeSites(sites) {
  if (!sites || typeof sites !== 'object') return null;
  const out = {};
  for (const [name, g] of Object.entries(sites)) {
    if (!g || typeof g !== 'object') continue;
    out[name] = {
      devices: Number(g.devices ?? 0),
      ok: Number(g.ok ?? 0),
      warning: Number(g.warning ?? 0),
      critical: Number(g.critical ?? 0),
      unreachable: Number(g.unreachable ?? 0),
      unknown: Number(g.unknown ?? 0),
    };
  }
  return Object.keys(out).length ? out : null;
}

export function summarizeSnapshot(snap) {
  const site = snap?.site?.ok ? snap.site.data : null;
  const fleet = snap?.fleet?.ok ? snap.fleet.data : null;
  return {
    generated_at: snap?.generated_at ?? null,
    site: site ? {
      status: site.status ?? 'unknown',
      host: site.host ?? null,
      cameras: site.cameras ? { total: site.cameras.total ?? null, online: site.cameras.online ?? null, offline: site.cameras.offline ?? null } : null,
      recorders: site.recorders ? { total: site.recorders.total ?? null, online: site.recorders.online ?? null, offline: site.recorders.offline ?? null } : null,
    } : { error: snap?.site?.error ?? 'sin datos' },
    fleet: fleet ? {
      status: fleet.fleet ?? 'unknown',
      devices_total: fleet.devices_total ?? null,
      ok: fleet.ok ?? null,
      warning: fleet.warning ?? null,
      critical: fleet.critical ?? null,
      unreachable: fleet.unreachable ?? null,
    } : { error: snap?.fleet?.error ?? 'sin datos' },
    sites: summarizeSites(snap?.sites),
    channels: snap?.channels_summary ?? null,
  };
}

function offlineCameras(snap) {
  const list = snap?.site?.ok ? snap.site.data?.cameras?.offline_cameras : null;
  if (!Array.isArray(list)) return new Map();
  const map = new Map();
  for (const c of list) {
    const key = String(c.cameraIndexCode ?? c.indexCode ?? c.name ?? c.cameraName ?? JSON.stringify(c));
    map.set(key, c.cameraName ?? c.name ?? key);
  }
  return map;
}

function fleetMap(snap) {
  const list = snap?.fleet?.ok ? snap.fleet.data?.devices : null;
  const map = new Map();
  if (!Array.isArray(list)) return map;
  for (const d of list) if (d.alias) map.set(d.alias, d);
  return map;
}

function unexpectedChannels(snap) {
  const list = snap?.fleet?.ok ? snap.fleet.data?.devices : null;
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const d of list) for (const ch of d.channels ?? []) {
    if (ch.state === 'offline' && !ch.expected_offline) out.push(`${d.alias}:${ch.id}`);
  }
  return out;
}

function findingCodes(snap) {
  const out = new Set();
  const list = snap?.site?.ok ? snap.site.data?.findings : null;
  if (Array.isArray(list)) for (const f of list) if (f.code) out.add(f.code);
  const devices = snap?.fleet?.ok ? snap.fleet.data?.devices : null;
  if (Array.isArray(devices)) for (const d of devices) if (d.alias && d.status && d.status !== 'ok') out.add(`${d.alias}:${d.status}`);
  return out;
}

function flatten(value, prefix = '', out = [], skip = new Set()) {
  if (out.length >= 200) return out;
  if (value === null || typeof value !== 'object') {
    if (prefix) out.push([prefix, value]);
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out, skip));
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    if (skip.has(k)) continue;
    flatten(v, prefix ? `${prefix}.${k}` : k, out, skip);
  }
  return out;
}

function channelMap(snap) {
  const out = new Map();
  const devices = snap?.fleet?.ok ? snap.fleet.data?.devices : null;
  if (!Array.isArray(devices)) return out;
  for (const d of devices) {
    for (const ch of d.channels ?? []) {
      const id = String(ch.id ?? '');
      out.set(`${d.alias}\u0000${id}`, {
        alias: d.alias,
        id,
        state: String(ch.state ?? 'unknown'),
        expected: Boolean(ch.expected_offline),
      });
    }
  }
  return out;
}

/** Diff legible y estable. Ignora ruido de tiempo y metadatos de la corrida. */
export function diffSnapshots(prev, next, { maxChanges = 40 } = {}) {
  const a = summarizeSnapshot(prev);
  const b = summarizeSnapshot(next);
  const prevCams = offlineCameras(prev);
  const nextCams = offlineCameras(next);
  const newlyOffline = [...nextCams].filter(([k]) => !prevCams.has(k)).map(([k, name]) => ({ id: k, name }));
  const recovered = [...prevCams].filter(([k]) => !nextCams.has(k)).map(([k, name]) => ({ id: k, name }));
  const prevFleet = fleetMap(prev);
  const nextFleet = fleetMap(next);
  const devices = [];
  for (const [alias, d] of nextFleet) {
    const before = prevFleet.get(alias);
    if (!before) devices.push({ alias, change: 'added', from: null, to: d.status ?? null });
    else if ((before.status ?? null) !== (d.status ?? null)) devices.push({ alias, change: 'changed', from: before.status ?? null, to: d.status ?? null });
  }
  for (const alias of prevFleet.keys()) if (!nextFleet.has(alias)) devices.push({ alias, change: 'removed', from: prevFleet.get(alias)?.status ?? null, to: null });

  const prevCh = channelMap(prev);
  const nextCh = channelMap(next);
  const newlyUnexpected = [];
  const newlyExpected = [];
  const recoveredChannels = [];
  for (const [key, c] of nextCh) {
    const before = prevCh.get(key);
    if (c.state === 'offline' && !c.expected && (!before || before.state !== 'offline' || before.expected)) {
      newlyUnexpected.push({ alias: c.alias, id: c.id });
    }
    if (c.state === 'offline' && c.expected && before?.state === 'offline' && !before.expected) {
      newlyExpected.push({ alias: c.alias, id: c.id });
    }
    if (c.state === 'online' && before?.state === 'offline') {
      recoveredChannels.push({ alias: c.alias, id: c.id });
    }
  }

  const prevFindings = findingCodes(prev);
  const nextFindings = findingCodes(next);
  const newFindings = [...nextFindings].filter((c) => !prevFindings.has(c));
  const resolvedFindings = [...prevFindings].filter((c) => !nextFindings.has(c));

  const skip = new Set(['generated_at', 'elapsedMs', 'host', 'commit', 'schema', 'channels', 'channel_counts', 'channels_summary']);
  const flatA = new Map(flatten(prev, '', [], skip));
  const flatB = new Map(flatten(next, '', [], skip));
  const changes = [];
  for (const [path, value] of flatB) {
    if (JSON.stringify(flatA.get(path)) !== JSON.stringify(value)) changes.push({ path, from: flatA.get(path) ?? null, to: value });
    if (changes.length >= maxChanges) break;
  }
  for (const [path, value] of flatA) {
    if (!flatB.has(path)) changes.push({ path, from: value, to: null });
    if (changes.length >= maxChanges) break;
  }
  const auth = changes.filter((c) => /(401|403|unauthor|forbidden|auth)/i.test(`${c.path} ${JSON.stringify(c.to)}`)).slice(0, 10);

  return {
    from: prev?.generated_at ?? null,
    to: next?.generated_at ?? null,
    site: { from: a.site.status ?? null, to: b.site.status ?? null },
    fleet: { from: a.fleet.status ?? null, to: b.fleet.status ?? null },
    cameras: { offline: b.site.cameras?.offline ?? null, newly_offline: newlyOffline, recovered },
    channels: {
      expected_offline: b.channels?.expected_offline ?? null,
      unexpected_offline: b.channels?.unexpected_offline ?? null,
      newly_unexpected: newlyUnexpected,
      newly_expected: newlyExpected,
      recovered: recoveredChannels,
    },
    devices,
    findings: { new: newFindings, resolved: resolvedFindings },
    auth,
    changes,
  };
}

// --- almacenamiento ---------------------------------------------------------

export function healthDir({ root = ROOT, env = process.env, dir = null } = {}) {
  if (dir) return resolve(root, dir);
  if (env.HIKMCP_HEALTH_DIR) return resolve(root, env.HIKMCP_HEALTH_DIR);
  return join(root, '.cache', 'health');
}

// --- baseline de canales esperados -----------------------------------------
//
// Un NVR de 16 puertos con 15 libres no esta "caido": esta vacio. El baseline
// es intencion del operador, no un secreto: alias + channel id + nota. Se
// guarda junto a las fotos de salud y se aplica antes de guardar/diffundir.

export function baselineFile({ root = ROOT, env = process.env, dir = null } = {}) {
  return join(healthDir({ root, env, dir }), 'baseline.json');
}

export function emptyBaseline() {
  return { version: 1, updated_at: null, devices: {} };
}

export function readBaseline({ root = ROOT, env = process.env, dir = null } = {}) {
  const file = baselineFile({ root, env, dir });
  if (!existsSync(file)) return emptyBaseline();
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || !data.devices || typeof data.devices !== 'object') return emptyBaseline();
    return { version: 1, updated_at: data.updated_at ?? null, devices: data.devices };
  } catch {
    return emptyBaseline();
  }
}

export async function writeBaseline(baseline, { root = ROOT, env = process.env, dir = null } = {}) {
  const out = healthDir({ root, env, dir });
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const file = baselineFile({ root, env, dir });
  writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`, { mode: 0o600 });
  await hardenHealthPath(file);
  return file;
}

/** "1,3-16" -> ["1","3",...,"16"]; falla con un mensaje claro. */
export function parseChannelList(input) {
  const out = new Set();
  for (const part of String(input ?? '').split(',')) {
    const s = part.trim();
    if (!s) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(s);
    if (range) {
      let a = Number(range[1]);
      let b = Number(range[2]);
      if (a > b) [a, b] = [b, a];
      for (let i = a; i <= b; i++) out.add(String(i));
    } else if (/^\d+$/.test(s)) {
      out.add(String(Number(s)));
    } else {
      throw new Error(`Canal invalido: '${s}'. Usa 1,3-16.`);
    }
  }
  return [...out].sort((a, b) => Number(a) - Number(b));
}

export function markBaseline(baseline, alias, ids, { note = '', now = new Date() } = {}) {
  const next = JSON.parse(JSON.stringify(baseline ?? emptyBaseline()));
  const devices = next.devices ?? (next.devices = {});
  const dev = devices[alias] ?? (devices[alias] = { channels: {} });
  dev.channels ??= {};
  for (const id of ids) {
    const key = String(id);
    const before = dev.channels[key];
    dev.channels[key] = {
      expected_offline: true,
      acknowledged_at: now.toISOString(),
      note: note || before?.note || '',
      expected_since: before?.expected_since ?? now.toISOString(),
    };
  }
  next.updated_at = now.toISOString();
  return next;
}

export function clearBaseline(baseline, alias, ids = null) {
  const next = JSON.parse(JSON.stringify(baseline ?? emptyBaseline()));
  const dev = next.devices?.[alias];
  if (!dev) return next;
  if (ids === null || ids === undefined) delete next.devices[alias];
  else {
    for (const id of ids) delete dev.channels?.[String(id)];
    if (!Object.keys(dev.channels ?? {}).length) delete next.devices[alias];
  }
  next.updated_at = new Date().toISOString();
  return next;
}

function channelStatus(snap, alias) {
  const r = snap?.channels?.[alias];
  if (!r?.ok) return [];
  const list = r.data?.channels;
  return Array.isArray(list) ? list : [];
}

/** Adjunta el baseline a una foto y calcula esperados vs caidos inesperados. */
export function applyBaseline(snapshot, baseline = emptyBaseline()) {
  const out = JSON.parse(JSON.stringify(snapshot ?? {}));
  const devices = out.fleet?.ok ? out.fleet.data?.devices : null;
  let total = 0;
  let online = 0;
  let offline = 0;
  let expected = 0;
  let unexpected = 0;
  const byDevice = {};
  if (Array.isArray(devices)) {
    for (const d of devices) {
      const list = channelStatus(out, d.alias);
      if (!list.length) continue;
      const entries = baseline?.devices?.[d.alias]?.channels ?? {};
      const counts = { total: 0, online: 0, offline: 0, expected_offline: 0, unexpected_offline: 0 };
      d.channels = list.map((ch) => {
        const id = String(ch.id ?? ch.channelId ?? '');
        const b = entries[id];
        const state = String(ch.state ?? 'unknown');
        const isExpected = Boolean(b?.expected_offline);
        counts.total++;
        if (state === 'online') counts.online++;
        else if (state === 'offline') {
          counts.offline++;
          if (isExpected) counts.expected_offline++;
          else counts.unexpected_offline++;
        }
        return {
          ...ch,
          id,
          expected_offline: isExpected,
          acknowledged_at: b?.acknowledged_at ?? null,
          note: b?.note ?? null,
          expected_since: b?.expected_since ?? null,
        };
      });
      d.channel_counts = counts;
      byDevice[d.alias] = counts;
      total += counts.total;
      online += counts.online;
      offline += counts.offline;
      expected += counts.expected_offline;
      unexpected += counts.unexpected_offline;
    }
  }
  out.channels_summary = total
    ? { total, online, offline, expected_offline: expected, unexpected_offline: unexpected, by_device: byDevice }
    : null;
  return out;
}

/** Consulta en vivo los canales de un NVR (solo para `health baseline`). */
async function collectChannelStatus(alias, { root = ROOT, env = process.env, timeoutMs = 60000 } = {}) {
  const entry = join(root, 'servers', 'hik-router-mcp', 'dist', 'index.js');
  if (!existsSync(entry)) throw new Error(`No existe ${rel(root, entry)}; ejecuta pnpm -r --if-present build.`);
  const r = await runCalls({ entry, cwd: root, env, timeoutMs, calls: [{ name: 'hd_channel_status', args: { device: alias } }] });
  if (!r.ok) throw new Error(r.error);
  const one = r.results[0];
  if (!one.ok) throw new Error(one.error);
  const data = stripSecrets(one.data);
  const list = data?.channels;
  if (!Array.isArray(list)) throw new Error(`El equipo '${alias}' no devolvio una lista de canales.`);
  return list;
}

function stamp(now = new Date()) {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

export async function saveSnapshot(snapshot, { root = ROOT, env = process.env, dir = null, now = new Date() } = {}) {
  const out = healthDir({ root, env, dir });
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const name = `health-${stamp(now)}.json`;
  const file = join(out, name);
  const body = `${JSON.stringify(snapshot, null, 2)}\n`;
  writeFileSync(file, body, { mode: 0o600 });
  writeFileSync(join(out, 'latest.json'), body, { mode: 0o600 });
  await hardenHealthPath(file);
  await hardenHealthPath(join(out, 'latest.json'));
  return { dir: out, file, latest: join(out, 'latest.json') };
}

export async function saveDiff(diff, { root = ROOT, env = process.env, dir = null, now = new Date() } = {}) {
  const out = healthDir({ root, env, dir });
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const file = join(out, `diff-${stamp(now)}.json`);
  const body = `${JSON.stringify(diff, null, 2)}\n`;
  writeFileSync(file, body, { mode: 0o600 });
  writeFileSync(join(out, 'diff.json'), body, { mode: 0o600 });
  await hardenHealthPath(file);
  await hardenHealthPath(join(out, 'diff.json'));
  return { file, latest: join(out, 'diff.json') };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function snapshots(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^health-.*\.json$/i.test(f))
    .sort((a, b) => b.localeCompare(a))
    .map((f) => ({ file: join(dir, f) }));
}

export function loadLatest({ root = ROOT, env = process.env, dir = null } = {}) {
  const out = healthDir({ root, env, dir });
  const list = snapshots(out);
  if (!list.length) return null;
  return { file: list[0].file, snapshot: readJson(list[0].file) };
}

export function loadPrevious({ root = ROOT, env = process.env, dir = null } = {}) {
  const out = healthDir({ root, env, dir });
  const list = snapshots(out);
  if (list.length < 2) return null;
  return { file: list[1].file, snapshot: readJson(list[1].file) };
}

// --- render -----------------------------------------------------------------

export function renderHealth(snap) {
  const s = summarizeSnapshot(snap);
  const lines = [];
  lines.push('');
  lines.push(`Salud HikMCP - ${s.generated_at ?? 'sin fecha'}`);
  lines.push('==============================');
  if (s.site.error) lines.push(`HikCentral: ERROR  ${s.site.error}`);
  else lines.push(`HikCentral: ${s.site.status.toUpperCase()}  ${s.site.cameras?.online ?? '?'}/${s.site.cameras?.total ?? '?'} camaras online  ${s.site.recorders?.online ?? '?'}/${s.site.recorders?.total ?? '?'} grabadores online`);
  if (s.fleet.error) lines.push(`Flota ISAPI: ERROR  ${s.fleet.error}`);
  else lines.push(`Flota ISAPI: ${s.fleet.status.toUpperCase()}  ${s.fleet.ok ?? '?'} ok, ${s.fleet.warning ?? '?'} warning, ${s.fleet.critical ?? '?'} critical, ${s.fleet.unreachable ?? '?'} inalcanzables`);
  if (s.sites) {
    for (const name of Object.keys(s.sites).sort((a, b) => a.localeCompare(b, 'es'))) {
      const g = s.sites[name];
      const unknown = g.unknown ? `, ${g.unknown} sin estado` : '';
      lines.push(`Sitio ${name}: ${g.devices} equipo(s) -> ${g.ok} ok, ${g.warning} warning, ${g.critical} critical, ${g.unreachable} inalcanzables${unknown}`);
    }
  }
  if (s.channels) {
    lines.push(`Canales NVR: ${s.channels.online} online, ${s.channels.offline} offline (${s.channels.expected_offline} esperados, ${s.channels.unexpected_offline} inesperados)`);
    const bad = unexpectedChannels(snap);
    if (bad.length) lines.push(`Caidos inesperados: ${bad.join(', ')}`);
    else if (s.channels.offline) lines.push('Todos los canales offline estan marcados como esperados.');
  } else if (s.fleet.ok) {
    lines.push('Canales NVR: sin datos de canales (el equipo no los expone).');
  }
  lines.push('');
  lines.push('No contiene contrasenas. Seguro para pegar en un ticket.');
  lines.push('');
  return lines.join('\n');
}

export function renderDiff(diff) {
  const lines = [];
  lines.push('');
  lines.push('Cambios desde la ultima visita');
  lines.push('=============================');
  lines.push(`${diff.from ?? '?'}  ->  ${diff.to ?? '?'}`);
  lines.push(`HikCentral: ${diff.site.from ?? '?'} -> ${diff.site.to ?? '?'}`);
  lines.push(`Flota ISAPI: ${diff.fleet.from ?? '?'} -> ${diff.fleet.to ?? '?'}`);
  if (diff.cameras.newly_offline.length) lines.push(`Camaras nuevas offline: ${diff.cameras.newly_offline.map((c) => c.name).join(', ')}`);
  if (diff.cameras.recovered.length) lines.push(`Camaras recuperadas: ${diff.cameras.recovered.map((c) => c.name).join(', ')}`);
  if (diff.channels) {
    lines.push(`Canales NVR: ${diff.channels.expected_offline ?? '?'} esperados, ${diff.channels.unexpected_offline ?? '?'} inesperados`);
    if (diff.channels.newly_unexpected.length) lines.push(`Caidos inesperados: ${diff.channels.newly_unexpected.map((c) => `${c.alias}:${c.id}`).join(', ')}`);
    if (diff.channels.newly_expected.length) lines.push(`Marcados como esperados: ${diff.channels.newly_expected.map((c) => `${c.alias}:${c.id}`).join(', ')}`);
    if (diff.channels.recovered.length) lines.push(`Canales recuperados: ${diff.channels.recovered.map((c) => `${c.alias}:${c.id}`).join(', ')}`);
  }
  if (diff.devices.length) lines.push(`Equipos: ${diff.devices.map((d) => `${d.alias} ${d.from ?? '-'}->${d.to ?? '-'}`).join(', ')}`);
  if (diff.findings.new.length) lines.push(`Hallazgos nuevos: ${diff.findings.new.join(', ')}`);
  if (diff.findings.resolved.length) lines.push(`Hallazgos resueltos: ${diff.findings.resolved.join(', ')}`);
  if (diff.auth.length) lines.push(`Posibles fallos de auth: ${diff.auth.map((a) => a.path).join(', ')}`);
  if (diff.changes.length) {
    lines.push('');
    lines.push(`Otros cambios (${diff.changes.length}):`);
    for (const c of diff.changes.slice(0, 15)) lines.push(`  ${c.path}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`);
  }
  if (!diff.cameras.newly_offline.length && !diff.cameras.recovered.length && !diff.devices.length && !diff.findings.new.length && !diff.findings.resolved.length && !diff.auth.length && !(diff.channels && (diff.channels.newly_unexpected.length || diff.channels.newly_expected.length || diff.channels.recovered.length)) && !diff.changes.length) lines.push('Sin cambios.');
  lines.push('');
  return lines.join('\n');
}

// --- CLI --------------------------------------------------------------------

function parseArgs(argv) {
  const o = { save: false, diff: false, deep: false, json: false, dir: null, timeout: 60, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--save') o.save = true;
    else if (a === '--diff') o.diff = true;
    else if (a === '--deep') o.deep = true;
    else if (a === '--json') o.json = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--dir') o.dir = argv[++i] ?? null;
    else if (a.startsWith('--dir=')) o.dir = a.slice('--dir='.length);
    else if (a === '--timeout') o.timeout = Number(argv[++i]);
    else if (a.startsWith('--timeout=')) o.timeout = Number(a.slice('--timeout='.length));
    else {
      console.error(`health: argumento desconocido: ${a}`);
      process.exit(2);
    }
  }
  if (!Number.isFinite(o.timeout) || o.timeout < 5) o.timeout = 60;
  return o;
}

// --- baseline de canales ----------------------------------------------------

function parseBaselineArgs(argv) {
  const o = { action: 'list', device: null, channels: null, allOffline: false, note: '', json: false, dir: null, timeout: 60, help: false };
  let i = 0;
  if (argv[0] && !argv[0].startsWith('--')) { o.action = argv[0]; i = 1; }
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--device') o.device = argv[++i] ?? null;
    else if (a.startsWith('--device=')) o.device = a.slice('--device='.length);
    else if (a === '--channels') o.channels = argv[++i] ?? null;
    else if (a.startsWith('--channels=')) o.channels = a.slice('--channels='.length);
    else if (a === '--all-offline') o.allOffline = true;
    else if (a === '--note') o.note = argv[++i] ?? '';
    else if (a.startsWith('--note=')) o.note = a.slice('--note='.length);
    else if (a === '--json') o.json = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--dir') o.dir = argv[++i] ?? null;
    else if (a.startsWith('--dir=')) o.dir = a.slice('--dir='.length);
    else if (a === '--timeout') o.timeout = Number(argv[++i]);
    else if (a.startsWith('--timeout=')) o.timeout = Number(a.slice('--timeout='.length));
    else throw new Error(`argumento desconocido: ${a}`);
  }
  if (!Number.isFinite(o.timeout) || o.timeout < 5) o.timeout = 60;
  if (!['list', 'set', 'clear'].includes(o.action)) throw new Error(`accion desconocida: ${o.action} (usa list, set o clear)`);
  return o;
}

function baselineHelp() {
  console.log(`health baseline: marca canales offline como esperados (sin camara conectada).

  pnpm health baseline list
  pnpm health baseline set --device nvr --all-offline [--note "sin camaras"]
  pnpm health baseline set --device nvr --channels 1,3-16 [--note "..."]
  pnpm health baseline clear --device nvr [--channels 1,3-16]

  --all-offline consulta el NVR y marca los canales que estan offline ahora.
  --channels acepta ids y rangos (1,3-16).
  --dir <ruta>       otro directorio (default .cache/health)
  --timeout <seg>    timeout de la consulta en vivo (default 60)
  --json             salida JSON
El baseline solo guarda alias, id de canal, fecha y nota: nunca credenciales.`);
}

async function baselineCli(argv) {
  const o = parseBaselineArgs(argv);
  if (o.help) { baselineHelp(); return; }
  const base = readBaseline({ dir: o.dir });
  const path = baselineFile({ dir: o.dir });

  if (o.action === 'list') {
    const devices = base.devices ?? {};
    if (o.json) {
      console.log(JSON.stringify({ path: rel(ROOT, path), baseline: base }, null, 2));
      return;
    }
    const lines = ['', 'Baseline de canales esperados', '=============================', ''];
    const aliases = Object.keys(devices).sort();
    if (!aliases.length) lines.push('Vacio: todos los canales offline cuentan como inesperados.');
    for (const alias of aliases) {
      const channels = devices[alias]?.channels ?? {};
      const ids = Object.keys(channels).sort((a, b) => Number(a) - Number(b));
      lines.push(`${alias}: ${ids.length} canal(es) esperado(s) offline`);
      for (const id of ids) {
        const c = channels[id];
        const note = c.note ? `  ${c.note}` : '';
        lines.push(`  ${id}  desde ${c.expected_since ?? c.acknowledged_at ?? '?'}${note}`);
      }
    }
    lines.push('', `Archivo: ${rel(ROOT, path)}`, '');
    process.stdout.write(lines.join('\n'));
    return;
  }

  if (!o.device || !/^[a-z0-9][a-z0-9._-]*$/.test(o.device)) throw new Error('indica --device <alias> valido');
  let ids = o.channels ? parseChannelList(o.channels) : null;
  if (o.action === 'set' && !ids) {
    if (!o.allOffline) throw new Error('indica --channels <ids> o --all-offline');
    const list = await collectChannelStatus(o.device, { timeoutMs: o.timeout * 1000 });
    ids = list.filter((c) => c.state === 'offline').map((c) => c.id);
    if (!ids.length) {
      console.log(`health baseline: '${o.device}' no tiene canales offline ahora; no se marco nada.`);
      return;
    }
  }

  const next = o.action === 'set'
    ? markBaseline(base, o.device, ids, { note: o.note })
    : clearBaseline(base, o.device, ids);
  await writeBaseline(next, { dir: o.dir });
  const n = ids ? ids.length : Object.keys(base.devices?.[o.device]?.channels ?? {}).length;
  if (o.json) {
    console.log(JSON.stringify({ path: rel(ROOT, path), action: o.action, device: o.device, channels: ids, baseline: next }, null, 2));
  } else if (o.action === 'set') {
    console.log(`health baseline: ${n} canal(es) de '${o.device}' marcados como esperados offline.`);
  } else {
    console.log(ids ? `health baseline: ${n} canal(es) de '${o.device}' desmarcados.` : `health baseline: baseline de '${o.device}' borrado.`);
  }
}

// --- alertas de transicion ---------------------------------------------------

const ALERT_RANK = { ok: 0, warning: 1, critical: 2 };

function rank(status) {
  return ALERT_RANK[String(status ?? '')] ?? -1;
}

/** Estado y severidad en español: el aviso va a una persona, no a un parser. */
const estadoEs = (status) => {
  const s = String(status ?? '').toLowerCase();
  if (s === 'ok') return 'correcto';
  if (s === 'warning') return 'con avisos';
  if (s === 'critical') return 'crítico';
  if (s === 'unreachable') return 'inalcanzable';
  if (s === '' || s === 'unknown') return 'desconocido';
  return s;
};
const severidadEs = (sev) => (String(sev) === 'critical' ? 'crítico' : String(sev) === 'warning' ? 'aviso' : String(sev ?? ''));

/** Códigos de hallazgo que se repiten, en español (solo los medidos; el resto se muestra tal cual). */
const FINDING_ES = {
  NO_DISK_TELEMETRY: 'el gateway no informa del espacio en disco',
  CAMERAS_OFFLINE: 'hay cámaras caídas',
  CAMERA_STATUS_UNKNOWN: 'hay cámaras sin estado',
  CAMERA_LIST_TRUNCATED: 'la lista de cámaras está truncada',
  NO_CAMERAS: 'no hay cámaras',
  CAMERAS_UNREPORTED: 'la lista de cámaras no respondió',
  RECORDER_OFFLINE: 'hay grabadores caídos',
  RECORDER_STATUS_UNKNOWN: 'hay grabadores sin estado',
  NO_RECORDERS: 'no hay grabadores',
  RECORDERS_UNREPORTED: 'la lista de grabadores no respondió',
  PLATFORM_UNREPORTED: 'la plataforma no respondió',
};

/** Huella estable de una alerta: mismo problema -> mismo dedupe. */
export function alertFingerprint(a) {
  return `${a.code}|${a.alias ?? ''}|${a.id ?? ''}|${a.message ?? ''}`;
}

/**
 * Solo transiciones: una foto inicial resume; las siguientes avisan de lo que
 * empeora. Un canal que sigue offline y ya estaba marcado no vuelve a sonar.
 */
export function buildAlerts(prev, next, { max = 20 } = {}) {
  const alerts = [];
  const push = (severity, code, message, extra = {}) => alerts.push({ severity, code, message, ...extra });
  const n = summarizeSnapshot(next);

  if (!prev) {
    if (n.site?.status === 'critical') push('critical', 'SITE_CRITICAL', 'HikCentral está en estado crítico.');
    else if (n.site?.status === 'warning') push('warning', 'SITE_WARNING', 'HikCentral está con avisos.');
    if (n.fleet?.status === 'critical') push('critical', 'FLEET_CRITICAL', 'La flota ISAPI está en estado crítico.');
    else if (n.fleet?.status === 'warning') push('warning', 'FLEET_WARNING', 'La flota ISAPI está con avisos.');
    if (Number(n.channels?.unexpected_offline ?? 0) > 0) {
      push('warning', 'CHANNELS_UNEXPECTED', `${n.channels.unexpected_offline} canal(es) offline sin baseline.`, { count: n.channels.unexpected_offline });
    }
    for (const [name, g] of Object.entries(n.sites ?? {})) {
      const down = Number(g.critical ?? 0) + Number(g.unreachable ?? 0);
      if (down > 0) push('critical', 'SITE_DEVICES_DOWN', `Sitio ${name}: ${down} de ${g.devices} equipo(s) caído(s).`, { site: name, count: down });
    }
    return alerts.slice(0, max);
  }

  const p = summarizeSnapshot(prev);
  if (rank(n.site?.status) > rank(p.site?.status)) push('critical', 'SITE_WORSENED', `HikCentral pasó de ${estadoEs(p.site?.status)} a ${estadoEs(n.site?.status)}.`);
  if (rank(n.fleet?.status) > rank(p.fleet?.status)) push('critical', 'FLEET_WORSENED', `La flota ISAPI pasó de ${estadoEs(p.fleet?.status)} a ${estadoEs(n.fleet?.status)}.`);
  if (p.sites && n.sites) {
    for (const [name, cur] of Object.entries(n.sites)) {
      const before = p.sites[name];
      if (!before) {
        const down = Number(cur.critical ?? 0) + Number(cur.unreachable ?? 0);
        if (down > 0) push('warning', 'SITE_NEW', `Sitio ${name} aparece con ${down} de ${cur.devices} equipo(s) caído(s).`, { site: name, count: down });
        continue;
      }
      if (rank(siteStatus(cur)) > rank(siteStatus(before))) {
        push(siteStatus(cur) === 'critical' ? 'critical' : 'warning', 'SITE_HEALTH_WORSENED', `Sitio ${name} pasó de ${estadoEs(siteStatus(before))} a ${estadoEs(siteStatus(cur))}.`, { site: name });
      }
    }
  }

  const d = diffSnapshots(prev, next);
  const byAlias = new Map();
  for (const c of d.channels?.newly_unexpected ?? []) {
    const list = byAlias.get(c.alias) ?? [];
    list.push(c.id);
    byAlias.set(c.alias, list);
  }
  for (const [alias, ids] of byAlias) {
    push('warning', 'CHANNEL_UNEXPECTED', `${alias}${siteSuffix(next, alias)}: canal(es) ${ids.join(', ')} offline sin baseline.`, { alias, ids });
  }
  for (const c of d.cameras?.newly_offline ?? []) {
    push('warning', 'CAMERA_OFFLINE', `Camara offline: ${c.name ?? c.id}.`, { id: c.id });
  }
  for (const code of d.findings?.new ?? []) {
    const known = FINDING_ES[code];
    push('warning', 'FINDING_NEW', known ? `Nuevo hallazgo: ${known} (${code}).` : `Nuevo hallazgo: ${code}.`, { code });
  }
  for (const dev of d.devices ?? []) {
    if (dev.change === 'changed' && (dev.to === 'critical' || dev.to === 'unreachable')) {
      push('critical', 'DEVICE_CRITICAL', `${dev.alias}${siteSuffix(next, dev.alias)} pasó de ${estadoEs(dev.from)} a ${estadoEs(dev.to)}.`, { alias: dev.alias });
    }
  }
  return alerts.slice(0, max);
}

/** Aplica cooldown por huella: el mismo aviso no se repite dentro de la ventana. */
export function filterAlerts(alerts, state, { now = Date.now(), cooldownMs = 3600000 } = {}) {
  const send = [];
  const skipped = [];
  for (const a of alerts) {
    const last = Number(state?.last?.[alertFingerprint(a)] ?? 0);
    if (cooldownMs > 0 && last && now - last < cooldownMs) skipped.push(a);
    else send.push(a);
  }
  return { send, skipped };
}

export const ALERT_SCHEMA_VERSION = 1;
export const WEBHOOK_FORMATS = ['auto', 'generic', 'slack', 'teams'];

/**
 * Enriquecer una alerta con el sitio y una clave estable permite que n8n o un
 * PSA la dedupliquen sin mirar el texto. El sitio sale del snapshot, no de
 * adivinar el mensaje.
 */
function enrichAlert(a, snapshot) {
  const site = a.site ?? (a.alias ? deviceSitesOf(snapshot).get(a.alias) ?? null : null);
  return {
    ...a,
    event: a.code,
    site,
    device: a.alias ?? null,
    dedupe_key: alertFingerprint(a),
  };
}

export function alertPayload(alerts, snapshot, { reportUrl = null } = {}) {
  const s = summarizeSnapshot(snapshot);
  const generated = snapshot?.generated_at ?? new Date().toISOString();
  const lines = [
    `HikMCP: ${alerts.length} alerta(s)`,
    `Sitio: ${estadoEs(s.site?.status)}  |  Flota: ${estadoEs(s.fleet?.status)}`,
  ];
  if (s.sites) {
    const parts = Object.keys(s.sites)
      .sort((a, b) => a.localeCompare(b, 'es'))
      .map((name) => `${name}: ${estadoEs(siteStatus(s.sites[name]))} (${s.sites[name].ok}/${s.sites[name].devices} ok)`);
    if (parts.length) lines.push(`Sitios: ${parts.join('  |  ')}`);
  }
  lines.push(...alerts.map((a) => `- [${severidadEs(a.severity)}] ${a.message}`));

  const events = alerts.map((a) => enrichAlert(a, snapshot));
  const id = `evt_${createHash('sha1')
    .update([ALERT_SCHEMA_VERSION, generated, ...events.map((a) => a.dedupe_key)].join('|'))
    .digest('hex')
    .slice(0, 12)}`;
  return {
    schema_version: ALERT_SCHEMA_VERSION,
    id,
    source: 'hikmcp.health',
    occurred_at: generated,
    severity: alerts.some((a) => a.severity === 'critical') ? 'critical' : 'warning',
    sites: Object.keys(s.sites ?? {}).sort((a, b) => a.localeCompare(b, 'es')),
    report_url: reportUrl || null,
    text: lines.join('\n'),
    alerts: events,
    summary: { site: s.site, fleet: s.fleet, sites: s.sites, channels: s.channels },
    generated_at: generated,
  };
}

/** Elige el formato por host cuando `--format auto`; nunca inventa uno. */
export function webhookFormat(url, requested = 'auto') {
  const asked = String(requested ?? 'auto').toLowerCase();
  if (WEBHOOK_FORMATS.includes(asked) && asked !== 'auto') return asked;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'hooks.slack.com') return 'slack';
    if (host.endsWith('.webhook.office.com') || host === 'webhook.office.com' || host === 'office.com' || host.endsWith('.office.com')) return 'teams';
  } catch {
    // Una URL invalida la rechaza el envio; aqui solo elegimos formato.
  }
  return 'generic';
}

function slackText(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Convierte el contrato v1 al cuerpo que espera cada destino. */
export function formatWebhookBody(payload, format = 'generic') {
  if (format === 'slack') {
    const blocks = [
      { type: 'header', text: { type: 'plain_text', text: `HikMCP · ${payload.severity === 'critical' ? 'Crítico' : 'Aviso'}` } },
      { type: 'section', text: { type: 'mrkdwn', text: slackText(payload.text.split('\n').slice(0, 2).join(' · ')) } },
    ];
    for (const a of payload.alerts.slice(0, 10)) {
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `${a.severity === 'critical' ? ':red_circle:' : ':warning:'} *${slackText(a.site ?? 'sin sitio')}* · ${slackText(a.message)}`,
        },
      });
    }
    if (payload.report_url) {
      blocks.push({ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Ver informe' }, url: payload.report_url }] });
    }
    return { text: payload.text, blocks };
  }
  if (format === 'teams') {
    const facts = payload.alerts.slice(0, 10).map((a) => ({
      title: `${a.severity === 'critical' ? 'Crítico' : 'Aviso'} · ${a.site ?? 'sin sitio'}`,
      value: a.message,
    }));
    const content = {
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
      type: 'AdaptiveCard',
      version: '1.4',
      body: [
        { type: 'TextBlock', text: `HikMCP · ${payload.severity === 'critical' ? 'Crítico' : 'Aviso'}`, weight: 'Bolder', size: 'Medium', wrap: true },
        { type: 'TextBlock', text: payload.text.split('\n').slice(0, 2).join(' · '), isSubtle: true, wrap: true },
        { type: 'FactSet', facts },
      ],
      ...(payload.report_url ? { actions: [{ type: 'Action.OpenUrl', title: 'Ver informe', url: payload.report_url }] } : {}),
    };
    return {
      type: 'message',
      attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content }],
    };
  }
  return payload;
}

const OUTBOX_MAX = 100;
const OUTBOX_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const OUTBOX_MAX_ATTEMPTS = 20;

export function outboxFile({ root = ROOT, env = process.env, dir = null } = {}) {
  return join(healthDir({ root, env, dir }), 'outbox.json');
}

export function readOutbox(opts = {}) {
  try {
    const parsed = JSON.parse(readFileSync(outboxFile(opts), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function writeOutbox(entries, opts = {}) {
  const file = outboxFile(opts);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
  await hardenHealthPath(file);
  return file;
}

function outboxDelayMs(attempts) {
  return Math.min(3600_000, 300_000 * 2 ** Math.max(0, Number(attempts) - 1));
}

/** Guarda un envio fallido una sola vez por `payload.id`. */
export async function queueWebhook({ url, body, payload, format = 'generic', error = '', attempts = 1, now = Date.now() }, opts = {}) {
  const alive = readOutbox(opts).filter((e) => now - Date.parse(e.created_at ?? 0) < OUTBOX_MAX_AGE_MS);
  const existing = alive.find((e) => e.id === payload.id);
  const entry = {
    id: payload.id,
    url,
    format,
    body,
    created_at: existing?.created_at ?? new Date(now).toISOString(),
    attempts: Math.max(1, Number(attempts)),
    last_error: String(error ?? '').slice(0, 300),
    next_attempt_at: new Date(now + outboxDelayMs(attempts)).toISOString(),
  };
  if (existing) Object.assign(existing, entry);
  else alive.push(entry);
  while (alive.length > OUTBOX_MAX) alive.shift();
  await writeOutbox(alive, opts);
  return entry;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Valida una vez y reintenta solo lo que tiene sentido reintentar. */
export async function deliverWebhook(url, body, { timeoutMs = 10000, attempts = 3, fetchFn = globalThis.fetch, sleep = defaultSleep } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: 'webhook invalido: se esperaba una URL http(s).', attempts: 0 };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'webhook invalido: se esperaba una URL http(s).', attempts: 0 };
  }
  let lastError = 'error de red';
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetchFn(parsed, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const err = new Error(`el webhook respondio HTTP ${res.status}.`);
        err.status = res.status;
        throw err;
      }
      return { ok: true, status: res.status, attempts: attempt + 1 };
    } catch (e) {
      lastError = e?.message ?? String(e);
      const status = Number(e?.status ?? 0);
      const retryable = !status || status === 408 || status === 429 || status >= 500;
      if (!retryable || attempt === attempts - 1) break;
      await sleep(1000 * 5 ** attempt);
    }
  }
  return { ok: false, error: String(lastError).slice(0, 300), attempts };
}

/** Reintenta la cola local; un fallo actualiza el backoff, no borra la alerta. */
export async function flushWebhookOutbox({ now = Date.now(), max = 3, timeoutMs = 10000, fetchFn = globalThis.fetch, sleep = defaultSleep, ...opts } = {}) {
  const entries = readOutbox(opts);
  const keep = [];
  let sent = 0;
  let failed = 0;
  for (const entry of entries) {
    const created = Date.parse(entry.created_at ?? 0);
    if (!created || now - created >= OUTBOX_MAX_AGE_MS) continue;
    const dueAt = Date.parse(entry.next_attempt_at ?? '');
    const due = !Number.isFinite(dueAt) || dueAt <= now;
    if (!due || sent + failed >= max) {
      keep.push(entry);
      continue;
    }
    const r = await deliverWebhook(entry.url, entry.body, { timeoutMs, attempts: 2, fetchFn, sleep });
    if (r.ok) {
      sent += 1;
      continue;
    }
    failed += 1;
    const attempts = Number(entry.attempts ?? 1) + 1;
    if (attempts > OUTBOX_MAX_ATTEMPTS) continue;
    keep.push({
      ...entry,
      attempts,
      last_error: String(r.error ?? 'error').slice(0, 300),
      next_attempt_at: new Date(now + outboxDelayMs(attempts)).toISOString(),
    });
  }
  await writeOutbox(keep, opts);
  return { sent, failed, remaining: keep.length };
}

function alertStateFile({ root = ROOT, env = process.env, dir = null } = {}) {
  return join(healthDir({ root, env, dir }), 'alert-state.json');
}

export function readAlertState({ root = ROOT, env = process.env, dir = null } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(alertStateFile({ root, env, dir }), 'utf8'));
    return { version: 1, updated_at: parsed.updated_at ?? null, last: parsed.last ?? {} };
  } catch {
    return { version: 1, updated_at: null, last: {} };
  }
}

export async function writeAlertState(state, { root = ROOT, env = process.env, dir = null } = {}) {
  const file = alertStateFile({ root, env, dir });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await hardenHealthPath(file);
  return file;
}

function rememberAlerts(state, alerts, now = Date.now()) {
  const last = { ...(state?.last ?? {}) };
  for (const a of alerts) last[alertFingerprint(a)] = now;
  const cutoff = now - 7 * 24 * 3600 * 1000;
  for (const [k, v] of Object.entries(last)) if (Number(v) < cutoff) delete last[k];
  return { version: 1, updated_at: new Date(now).toISOString(), last };
}

function parseAlertArgs(argv) {
  const o = { webhook: null, format: 'auto', json: false, dryRun: false, flush: false, fail: false, dir: null, timeout: 60, cooldown: 3600, help: false, notify: false, telegram: false, email: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--webhook') o.webhook = argv[++i] ?? null;
    else if (a.startsWith('--webhook=')) o.webhook = a.slice('--webhook='.length);
    else if (a === '--format') o.format = argv[++i] ?? 'auto';
    else if (a.startsWith('--format=')) o.format = a.slice('--format='.length);
    else if (a === '--json') o.json = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--flush') o.flush = true;
    else if (a === '--fail') o.fail = true;
    else if (a === '--notify') o.notify = true;
    else if (a === '--telegram') o.telegram = true;
    else if (a === '--email') o.email = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--dir') o.dir = argv[++i] ?? null;
    else if (a.startsWith('--dir=')) o.dir = a.slice('--dir='.length);
    else if (a === '--timeout') o.timeout = Number(argv[++i]);
    else if (a.startsWith('--timeout=')) o.timeout = Number(a.slice('--timeout='.length));
    else if (a === '--cooldown') o.cooldown = Number(argv[++i]);
    else if (a.startsWith('--cooldown=')) o.cooldown = Number(a.slice('--cooldown='.length));
    else throw new Error(`argumento desconocido: ${a}`);
  }
  o.format = String(o.format ?? 'auto').toLowerCase();
  if (!WEBHOOK_FORMATS.includes(o.format)) throw new Error(`--format debe ser ${WEBHOOK_FORMATS.join(', ')}.`);
  if (!Number.isFinite(o.timeout) || o.timeout < 5) o.timeout = 60;
  if (!Number.isFinite(o.cooldown) || o.cooldown < 0) o.cooldown = 3600;
  return o;
}

function alertHelp() {
  console.log(`health alert: avisa solo de transiciones (no repite el estado cada vez).

  pnpm health alert [--json] [--dry-run] [--fail]
  pnpm health alert --webhook https://hooks.slack.com/... [--cooldown 3600]
  pnpm health alert --flush

  Compara la foto actual con la ultima guardada; guarda la nueva y envia un
  mensaje solo si algo empeora: sitio/flota, canal nuevo inesperado, camara
  nueva offline, hallazgo nuevo o equipo critical/unreachable. La primera foto
  manda un resumen, no una alerta por equipo.
  --cooldown <seg>   no repite la misma alerta dentro de la ventana (default 3600; 0 = off)
  --dry-run          muestra el mensaje sin enviarlo ni guardar
  --flush            reintenta la cola local y sale (no consulta la salud)
  --format <f>       auto|slack|teams|generic (auto detecta Slack/Teams por host)
  --fail             sale 1 si hay alertas o un webhook queda en cola
  Webhook v1: JSON estable (schema_version, id, site, severity, dedupe_key).
  Si el destino falla, la alerta queda en .cache/health/outbox.json y se
  reintenta con backoff. Tambien HIKMCP_ALERT_WEBHOOK y HIKMCP_REPORT_URL.
  No imprime la URL del webhook ni credenciales.`);
}

async function alertCli(argv) {
  const o = parseAlertArgs(argv);
  if (o.help) { alertHelp(); return; }

  if (o.flush) {
    if (o.dryRun) {
      const pending = readOutbox({ dir: o.dir });
      if (o.json) console.log(JSON.stringify({ outbox: { dry_run: true, remaining: pending.length } }, null, 2));
      else console.log(`Outbox: dry-run, ${pending.length} pendiente(s), no enviadas.`);
      return;
    }
    const flushed = await flushWebhookOutbox({ dir: o.dir, timeoutMs: Math.min(o.timeout, 30) * 1000 });
    if (o.json) console.log(JSON.stringify({ outbox: flushed }, null, 2));
    else console.log(`Outbox: ${flushed.sent} enviada(s), ${flushed.failed} fallida(s), ${flushed.remaining} pendiente(s).`);
    if (o.fail && (flushed.failed || flushed.remaining)) process.exitCode = 1;
    return;
  }

  // La cola se intenta antes de consultar la salud: si algo viejo ya puede
  // salir, no espera a que termine el fan-out del router.
  let outboxFlush = null;
  if (!o.dryRun) outboxFlush = await flushWebhookOutbox({ dir: o.dir, timeoutMs: Math.min(o.timeout, 30) * 1000 });

  const prev = loadLatest({ dir: o.dir });
  const baseline = readBaseline({ dir: o.dir });
  const res = await collectHealth({ timeoutMs: o.timeout * 1000 });
  if (!res.ok) throw new Error(res.error);
  const snapshot = applyBaseline(res.snapshot, baseline);
  const alerts = buildAlerts(prev ? applyBaseline(prev.snapshot, baseline) : null, snapshot);
  const state = readAlertState({ dir: o.dir });
  const { send, skipped } = filterAlerts(alerts, state, { cooldownMs: o.cooldown * 1000 });
  const webhook = o.webhook ?? process.env.HIKMCP_ALERT_WEBHOOK ?? null;
  const payload = alertPayload(send, snapshot, { reportUrl: process.env.HIKMCP_REPORT_URL || null });
  let webhookStatus = 'none';
  let webhookFormatUsed = null;
  let info = null;

  if (send.length && webhook && !o.dryRun) {
    webhookFormatUsed = webhookFormat(webhook, o.format);
    const body = formatWebhookBody(payload, webhookFormatUsed);
    const delivery = await deliverWebhook(webhook, body, { timeoutMs: Math.min(o.timeout, 30) * 1000 });
    if (delivery.ok) {
      webhookStatus = 'sent';
    } else {
      await queueWebhook({ url: webhook, body, payload, format: webhookFormatUsed, error: delivery.error });
      webhookStatus = 'queued';
    }
  }

  const notifyConfig = loadNotifyConfig();
  const notifyTargets = configuredChannels(notifyConfig, o);
  let notify = [];
  if (o.notify && !notifyTargets.length) {
    console.error('health: --notify sin canales configurados. Rellena secrets/notifications.env o usa --telegram/--email.');
  }
  if (send.length && !o.dryRun && notifyTargets.length) {
    notify = await notifyChannels({ text: payload.text, subject: 'HikMCP alerta' }, { channels: notifyTargets, config: notifyConfig });
  }

  if (!o.dryRun) {
    info = await saveSnapshot(snapshot, { dir: o.dir });
    if (send.length) await writeAlertState(rememberAlerts(state, send), { dir: o.dir });
  }

  if (o.json) {
    console.log(JSON.stringify({
      alerts: send,
      skipped: skipped.length,
      webhook: o.dryRun && webhook ? 'dry-run' : webhookStatus,
      webhook_format: webhookFormatUsed,
      outbox: outboxFlush,
      notify,
      snapshot: info ? rel(ROOT, info.file) : null,
    }, null, 2));
  } else if (!send.length) {
    console.log(`Sin transiciones nuevas.${skipped.length ? ` (${skipped.length} en cooldown)` : ''}${info ? ` Guardado: ${rel(ROOT, info.file)}` : ''}`);
  } else {
    process.stdout.write(`${payload.text}\n`);
    if (skipped.length) console.log(`(${skipped.length} alerta(s) en cooldown, no reenviadas.)`);
    if (webhookStatus === 'sent') console.log(`Webhook: enviado (${webhookFormatUsed}).`);
    else if (webhookStatus === 'queued') console.log(`Webhook: en cola para reintento (${webhookFormatUsed}).`);
    else if (webhook && o.dryRun) console.log('Webhook: dry-run, no enviado.');
    for (const n of notify) console.log(`Notificacion ${n.channel}: ${n.ok ? 'enviada' : `error (${n.error})`}`);
    if (info) console.log(`Guardado: ${rel(ROOT, info.file)}`);
  }
  if (outboxFlush && (outboxFlush.sent || outboxFlush.failed)) {
    console.log(`Outbox previa: ${outboxFlush.sent} enviada(s), ${outboxFlush.failed} fallida(s), ${outboxFlush.remaining} pendiente(s).`);
  }
  if (o.fail && (send.length || webhookStatus === 'queued' || notify.some((n) => !n.ok))) process.exitCode = 1;
}

function parseScheduleArgs(argv) {
  const o = { action: 'print', time: '08:00', taskName: 'HikMCP health alert', dir: null, json: false, help: false, webhook: null, yes: false };
  let i = 0;
  if (argv[0] && !argv[0].startsWith('--')) { o.action = argv[0]; i = 1; }
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--time') o.time = argv[++i] ?? o.time;
    else if (a.startsWith('--time=')) o.time = a.slice('--time='.length);
    else if (a === '--task-name') o.taskName = argv[++i] ?? o.taskName;
    else if (a.startsWith('--task-name=')) o.taskName = a.slice('--task-name='.length);
    else if (a === '--webhook') o.webhook = argv[++i] ?? null;
    else if (a.startsWith('--webhook=')) o.webhook = a.slice('--webhook='.length);
    else if (a === '--yes') o.yes = true;
    else if (a === '--dir') o.dir = argv[++i] ?? null;
    else if (a.startsWith('--dir=')) o.dir = a.slice('--dir='.length);
    else if (a === '--json') o.json = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`argumento desconocido: ${a}`);
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(o.time)) throw new Error('--time debe ser HH:MM (24h).');
  if (!['print', 'install', 'remove', 'status'].includes(o.action)) throw new Error(`accion desconocida: ${o.action} (usa print, install, remove o status)`);
  return o;
}

export function alertEnvFile({ root = ROOT, env = process.env, dir = null } = {}) {
  return join(healthDir({ root, env, dir }), 'alert.env');
}

/**
 * Texto de `run-alert.ps1`: carga el webhook desde `alert.env` y ejecuta
 * `health alert`. Nunca incrusta la URL: vive solo en `alert.env` (600).
 */
export function renderAlertWrapper({ node, script, dir }) {
  return [
    `$alertEnv = ${psQuote(join(dir, 'alert.env'))}`,
    "if (Test-Path $alertEnv) { Get-Content $alertEnv | ForEach-Object { if ($_ -match '^HIKMCP_ALERT_WEBHOOK=(.*)$') { $env:HIKMCP_ALERT_WEBHOOK = $Matches[1] } } }",
    `& ${psQuote(node)} ${psQuote(script)} alert --json --notify --dir ${psQuote(dir)} *>> ${psQuote(join(dir, 'alert.log'))}`,
    '',
  ].join('\r\n');
}

function writeAlertEnvSync(dir, webhook) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'alert.env');
  writeFileSync(file, `HIKMCP_ALERT_WEBHOOK=${webhook}\n`, { mode: 0o600 });
  return file;
}

/**
 * Guarda el webhook en `<dir>/alert.env` (600 + securePath). El wrapper de
 * Task Scheduler y la linea de cron lo cargan desde ahi; nunca va incrustado
 * en la tarea programada.
 */
export async function writeAlertEnv(dir, webhook) {
  const file = writeAlertEnvSync(dir, webhook);
  const harden = await securePathApi();
  if (!harden) {
    if (!securePathWarned) {
      securePathWarned = true;
      console.error('health: securePath no disponible (compila con pnpm -r --if-present build); se conservan los modos 0o600.');
    }
    return file;
  }
  try {
    const r = await harden(file);
    if (!r?.ok) console.error(`health: no se pudo restringir ${file}: ${r?.detail ?? 'sin detalle'}`);
  } catch (error) {
    console.error(`health: no se pudo restringir ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return file;
}

export function scheduleCommand({ platform = process.platform, time = '08:00', taskName = 'HikMCP health alert', root = ROOT, dir = null } = {}) {
  const node = process.execPath;
  const script = join(root, 'scripts', 'health.mjs');
  const hd = healthDir({ root, dir });
  const args = [node, script, 'alert', '--json', ...(dir ? ['--dir', dir] : [])];
  if (platform === 'win32') {
    // La tarea ejecuta el wrapper, que carga el webhook desde alert.env
    // (nunca va incrustado en la tarea programada).
    const tr = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${join(hd, 'run-alert.ps1')}"`;
    return {
      platform,
      command: `schtasks /Create /SC DAILY /ST ${time} /TN "${taskName}" /TR "${tr.replace(/"/g, '\\"')}" /F`,
      note: `Ejecuta como el usuario que tiene acceso a secrets/; el webhook vive en ${hd}/alert.env (lo crea schedule install --webhook <url> y lo carga run-alert.ps1).`,
    };
  }
  const mmhh = time.split(':');
  const loadEnv = `{ [ -f "${hd}/alert.env" ] && . "${hd}/alert.env" && export HIKMCP_ALERT_WEBHOOK || true; }`;
  const cron = args.map((x) => (x.includes(' ') ? `"${x}"` : x)).join(' ');
  return {
    platform,
    command: `${Number(mmhh[1])} ${Number(mmhh[0])} * * * ${loadEnv} && cd "${root}" && ${cron} >> ".cache/health/alert.log" 2>&1`,
    note: `Anade la linea con \`crontab -e\`; el webhook vive en ${hd}/alert.env (lo crea schedule install --webhook <url>).`,
  };
}

function scheduleMetaFile({ dir = null } = {}) {
  return join(healthDir({ dir }), 'schedule.json');
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runPowerShell(script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || `powershell exit ${r.status}`).trim());
  return (r.stdout || '').trim();
}

export async function scheduleInstall(o, { platform = process.platform } = {}) {
  const hd = healthDir({ dir: o.dir });
  if (platform !== 'win32') {
    // En POSIX la tarea la pone el operador en cron: aun asi el webhook se
    // guarda aqui para que la linea impresa (que carga alert.env) funcione.
    if (o.webhook) {
      await writeAlertEnv(hd, o.webhook);
      console.log(`health schedule: webhook guardado en ${rel(ROOT, join(hd, 'alert.env'))} (600).`);
    } else if (!existsSync(join(hd, 'alert.env'))) {
      console.log('health schedule: sin webhook; la linea de cron cargara alert.env si existe.');
    }
    console.log('health schedule install: en este SO usa `pnpm health schedule print` y añade la línea a cron.');
    console.log(scheduleCommand({ time: o.time, taskName: o.taskName, dir: o.dir }).command);
    return;
  }
  if (!o.yes) throw new Error('schedule install cambia el Task Scheduler; repite con --yes');
  mkdirSync(hd, { recursive: true, mode: 0o700 });
  if (o.webhook) await writeAlertEnv(hd, o.webhook);
  const wrapper = join(hd, 'run-alert.ps1');
  const node = process.execPath;
  const script = join(ROOT, 'scripts', 'health.mjs');
  writeFileSync(wrapper, renderAlertWrapper({ node, script, dir: hd }), { mode: 0o600 });
  await hardenHealthPath(wrapper);
  const ps = [
    `$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ${psQuote(`-NoProfile -ExecutionPolicy Bypass -File "${wrapper}"`)}`,
    `$trigger = New-ScheduledTaskTrigger -Daily -At ${o.time}`,
    `Register-ScheduledTask -TaskName ${psQuote(o.taskName)} -Action $action -Trigger $trigger -Description 'HikMCP health alert' -Force | Out-Null`,
  ].join('; ');
  runPowerShell(ps);
  const metaFile = scheduleMetaFile({ dir: o.dir });
  writeFileSync(metaFile, `${JSON.stringify({ version: 1, task_name: o.taskName, time: o.time, wrapper, webhook: Boolean(o.webhook), installed_at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  await hardenHealthPath(metaFile);
  console.log(`health schedule: tarea '${o.taskName}' instalada a las ${o.time}.`);
  console.log(`Wrapper: ${rel(ROOT, wrapper)} (600).`);
  if (!o.webhook) console.log('Webhook: no configurado; se usan los canales de secrets/notifications.env (si estan configurados).');
}

function scheduleRemove(o) {
  if (process.platform !== 'win32') {
    console.log('health schedule remove: en este SO borra la línea de `pnpm health schedule print` de tu cron.');
    return;
  }
  try {
    runPowerShell(`Unregister-ScheduledTask -TaskName ${psQuote(o.taskName)} -Confirm:$false`);
  } catch (e) {
    if (!/No se encontraron|not found|No existe/i.test(String(e?.message ?? e))) throw e;
  }
  try { unlinkSync(scheduleMetaFile({ dir: o.dir })); } catch { /* no estaba */ }
  console.log(`health schedule: tarea '${o.taskName}' eliminada (o no existia).`);
}

function scheduleStatus(o) {
  const meta = scheduleMetaFile({ dir: o.dir });
  if (process.platform !== 'win32') {
    console.log(scheduleCommand({ time: o.time, taskName: o.taskName, dir: o.dir }).command);
    return;
  }
  let out = '';
  try {
    out = runPowerShell(`Get-ScheduledTask -TaskName ${psQuote(o.taskName)} | Select-Object TaskName,State | ConvertTo-Json -Compress`);
  } catch (e) {
    if (!/No se encontraron|not found|No existe/i.test(String(e?.message ?? e))) throw e;
    console.log(`health schedule: no existe la tarea '${o.taskName}'.`);
    return;
  }
  console.log(out || `health schedule: no existe la tarea '${o.taskName}'.`);
  if (existsSync(meta)) console.log(`Metadatos: ${rel(ROOT, meta)} (sin webhook).`);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

/** Filas semanales a partir de los snapshots guardados. Sin secretos. */
export function reportRows({ dir = null, days = 7, now = new Date() } = {}) {
  const d = healthDir({ dir });
  if (!existsSync(d)) return [];
  const baseline = readBaseline({ dir });
  const cutoff = now.getTime() - Math.max(1, days) * 86400000;
  const files = readdirSync(d).filter((f) => /^health-.*\.json$/.test(f)).sort().reverse();
  const rows = [];
  for (const file of files) {
    let snap;
    try { snap = JSON.parse(readFileSync(join(d, file), 'utf8')); } catch { continue; }
    const at = Date.parse(snap?.generated_at ?? '');
    if (!Number.isFinite(at) || at < cutoff) continue;
    const s = summarizeSnapshot(applyBaseline(snap, baseline));
    rows.push({
      at: snap.generated_at,
      site: s.site?.status ?? 'unknown',
      fleet: s.fleet?.status ?? 'unknown',
      cameras_online: s.site?.cameras?.online ?? 0,
      cameras_total: s.site?.cameras?.total ?? 0,
      cameras_offline: s.site?.cameras?.offline ?? 0,
      channels_expected: s.channels?.expected_offline ?? 0,
      channels_unexpected: s.channels?.unexpected_offline ?? 0,
      devices_ok: s.fleet?.ok ?? 0,
      devices_warning: s.fleet?.warning ?? 0,
      devices_critical: s.fleet?.critical ?? 0,
      devices_unreachable: s.fleet?.unreachable ?? 0,
      sites: s.sites ?? null,
    });
  }
  return rows.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

export function renderReportCsv(rows) {
  const head = ['timestamp', 'site', 'fleet', 'cameras_online', 'cameras_total', 'cameras_offline', 'channels_expected', 'channels_unexpected', 'devices_ok', 'devices_warning', 'devices_critical', 'devices_unreachable'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  return `${head.join(',')}\n${rows.map((r) => [r.at, r.site, r.fleet, r.cameras_online, r.cameras_total, r.cameras_offline, r.channels_expected, r.channels_unexpected, r.devices_ok, r.devices_warning, r.devices_critical, r.devices_unreachable].map(esc).join(',')).join('\n')}\n`;
}

export function renderReportHtml(rows, { days = 7 } = {}) {
  const last = rows[rows.length - 1] ?? {};
  const cards = [
    ['HikCentral', last.site ?? '?', last.cameras_online ?? 0, last.cameras_total ?? 0],
    ['Flota ISAPI', last.fleet ?? '?', last.devices_ok ?? 0, (last.devices_ok ?? 0) + (last.devices_warning ?? 0) + (last.devices_critical ?? 0) + (last.devices_unreachable ?? 0)],
    ['Canales', (last.channels_unexpected ?? 0) > 0 ? 'critical' : 'ok', last.channels_expected ?? 0, (last.channels_expected ?? 0) + (last.channels_unexpected ?? 0)],
  ];
  const body = rows.map((r) => `<tr><td>${escapeHtml(r.at)}</td><td>${escapeHtml(r.site)}</td><td>${escapeHtml(r.fleet)}</td><td>${r.cameras_online}/${r.cameras_total}</td><td>${r.channels_expected}/${r.channels_unexpected}</td><td>${r.devices_ok}/${r.devices_warning}/${r.devices_critical}/${r.devices_unreachable}</td></tr>`).join('');
  const sitesLine = last.sites
    ? `<p class="muted">Sitios (última foto): ${Object.keys(last.sites).sort((a, b) => a.localeCompare(b, 'es')).map((name) => `${escapeHtml(name)} ${escapeHtml(siteStatus(last.sites[name]))} (${last.sites[name].ok}/${last.sites[name].devices} ok)`).join(' · ')}</p>`
    : '';
  return `<!doctype html><html lang="es"><meta charset="utf-8"><title>Informe HikMCP</title><style>
body{font:14px/1.5 system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem;color:#1b2430;background:#f7f9fc}h1{margin:0 0 .2rem}p.muted{color:#5a6b7b}.cards{display:flex;gap:1rem;flex-wrap:wrap;margin:1.5rem 0}.card{border:1px solid #d8e0ea;border-radius:10px;padding:1rem 1.2rem;background:#fff;min-width:200px}.card b{font-size:1.5rem}table{width:100%;border-collapse:collapse;background:#fff}th,td{border-bottom:1px solid #e3e9f0;padding:.5rem;text-align:left;font-variant-numeric:tabular-nums}th{background:#eef3f9}footer{margin-top:1.5rem;color:#5a6b7b;font-size:12px}</style><body><h1>Informe HikMCP</h1><p class="muted">Últimos ${escapeHtml(days)} días · ${rows.length} foto(s) · generado ${escapeHtml(new Date().toISOString())}</p><div class="cards">${cards.map(([title, status, a, b]) => `<div class="card"><div>${escapeHtml(title)}</div><div>${escapeHtml(status)}</div><b>${a}/${b}</b></div>`).join('')}</div>${sitesLine}<table><thead><tr><th>Fecha</th><th>Sitio</th><th>Flota</th><th>Cámaras</th><th>Canales (esp/inesp)</th><th>Equipos (ok/warn/crit/unreach)</th></tr></thead><tbody>${body || '<tr><td colspan="6">Sin fotos en el periodo.</td></tr>'}</tbody></table><footer>Sin contraseñas ni tokens. Generado por HikMCP.</footer></body></html>`;
}

async function reportCli(argv) {
  const o = { days: 7, dir: null, out: null, json: false, help: false, notify: false, telegram: false, email: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--days') o.days = Number(argv[++i]);
    else if (a.startsWith('--days=')) o.days = Number(a.slice('--days='.length));
    else if (a === '--weekly') o.days = 7;
    else if (a === '--notify') o.notify = true;
    else if (a === '--telegram') o.telegram = true;
    else if (a === '--email') o.email = true;
    else if (a === '--dir') o.dir = argv[++i] ?? null;
    else if (a.startsWith('--dir=')) o.dir = a.slice('--dir='.length);
    else if (a === '--out') o.out = argv[++i] ?? null;
    else if (a.startsWith('--out=')) o.out = a.slice('--out='.length);
    else if (a === '--json') o.json = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`argumento desconocido: ${a}`);
  }
  if (o.help) {
    console.log(`health report: informe HTML + CSV de los snapshots (sin secretos).

  pnpm health report [--days 7] [--dir <ruta>] [--out <dir>] [--json]
  pnpm health report --weekly

Escribe report-<fecha>.html y .csv en .cache/health/reports/ (600).
No envia nada ni toca la red; solo lee fotos locales.`);
    return;
  }
  if (!Number.isFinite(o.days) || o.days < 1 || o.days > 365) throw new Error('--days debe ser un entero entre 1 y 365');
  const rows = reportRows({ dir: o.dir, days: o.days });
  const outDir = o.out ? resolve(ROOT, o.out) : join(healthDir({ dir: o.dir }), 'reports');
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const htmlFile = join(outDir, `report-${stamp}.html`);
  const csvFile = join(outDir, `report-${stamp}.csv`);
  writeFileSync(htmlFile, renderReportHtml(rows, { days: o.days }), { mode: 0o600 });
  writeFileSync(csvFile, renderReportCsv(rows), { mode: 0o600 });
  await hardenHealthPath(htmlFile);
  await hardenHealthPath(csvFile);

  const notifyConfig = loadNotifyConfig();
  const notifyTargets = configuredChannels(notifyConfig, o);
  let notify = [];
  if (notifyTargets.length) {
    notify = await notifyChannels({
      subject: 'HikMCP informe semanal',
      text: `HikMCP informe semanal: ${rows.length} foto(s) en ${o.days} dia(s).`,
      html: readFileSync(htmlFile, 'utf8'),
      attachments: [{ filename: csvFile.replace(/^.*[\\/]/, ''), path: csvFile }],
    }, { channels: notifyTargets, config: notifyConfig });
  }
  if (o.json) console.log(JSON.stringify({ html: rel(ROOT, htmlFile), csv: rel(ROOT, csvFile), rows: rows.length, days: o.days, notify }, null, 2));
  else {
    console.log(`health report: ${rows.length} foto(s) en ${o.days} dia(s).\n  ${rel(ROOT, htmlFile)}\n  ${rel(ROOT, csvFile)}`);
    for (const n of notify) console.log(`Notificacion ${n.channel}: ${n.ok ? 'enviada' : `error (${n.error})`}`);
  }
}

async function scheduleCli(argv) {
  const o = parseScheduleArgs(argv);
  if (o.help) {
    console.log(`health schedule: imprime la programacion diaria (no instala nada).

  pnpm health schedule print [--time 08:00] [--task-name "HikMCP health alert"]
                            [--dir <ruta>] [--json]

  Windows: comando schtasks (ejecuta run-alert.ps1). POSIX: linea de cron.
  El webhook vive en <dir>/alert.env (lo crea schedule install --webhook <url>); nunca va incrustado en la tarea.`);
    return;
  }
  if (o.action === 'install') { await scheduleInstall(o); return; }
  if (o.action === 'remove') { scheduleRemove(o); return; }
  if (o.action === 'status') { scheduleStatus(o); return; }
  const cmd = scheduleCommand({ time: o.time, taskName: o.taskName, dir: o.dir });
  if (o.json) console.log(JSON.stringify(cmd, null, 2));
  else console.log(`\n${cmd.platform === 'win32' ? 'Windows Task Scheduler' : 'cron'}\n${'-'.repeat(24)}\n${cmd.command}\n\n${cmd.note}\n`);
}

function parseNotifyArgs(argv) {
  const o = { action: 'test', json: false, telegram: false, email: false, help: false };
  let i = 0;
  if (argv[0] && !argv[0].startsWith('--')) { o.action = argv[0]; i = 1; }
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--telegram') o.telegram = true;
    else if (a === '--email') o.email = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`argumento desconocido: ${a}`);
  }
  if (o.action !== 'test') throw new Error(`accion desconocida: ${o.action} (solo test)`);
  return o;
}

async function notifyCli(argv) {
  const o = parseNotifyArgs(argv);
  if (o.help) {
    console.log(`health notify: prueba los canales nativos de notificacion.

  pnpm health notify test [--telegram] [--email] [--json]

  Lee secrets/notifications.env (600) y las variables HIKMCP_* equivalentes.
  Sin flags usa HIKMCP_NOTIFY_CHANNELS. No imprime tokens ni contrasenas.`);
    return;
  }
  const config = loadNotifyConfig();
  const channels = configuredChannels(config, o);
  if (!channels.length) throw new Error('no hay canales configurados: rellena secrets/notifications.env o usa --telegram/--email');
  const results = await notifyChannels(testMessage(), { channels, config });
  if (o.json) console.log(JSON.stringify({ channels: results }, null, 2));
  else for (const r of results) console.log(`Notificacion ${r.channel}: ${r.ok ? 'enviada' : `error (${r.error})`}`);
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}

async function main() {
  if (process.argv[2] === 'report') {
    await reportCli(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === 'notify') {
    await notifyCli(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === 'baseline') {
    await baselineCli(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === 'alert') {
    await alertCli(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === 'schedule') {
    await scheduleCli(process.argv.slice(3));
    return;
  }
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    console.log(`health: foto y diff de salud, con memoria local.

  pnpm health [--json]           imprime la foto actual
  pnpm health --save             guarda .cache/health/<fecha>.json (600)
  pnpm health --diff             compara las dos ultimas fotos guardadas
  pnpm health --save --diff      guarda y muestra el diff contra la anterior
  pnpm health --deep             anade hd_site_health por equipo (disco/firmware)
  pnpm health baseline ...       marca canales offline esperados (ver --help)
  pnpm health alert ...          avisa solo de transiciones (ver --help)
  pnpm health schedule print     imprime la tarea diaria (Task Scheduler/cron)

  --dir <ruta>       otro directorio (default .cache/health o HIKMCP_HEALTH_DIR)
  --timeout <seg>    timeout por ronda (default 60)
No contiene contrasenas.`);
    return;
  }

  if (o.diff) {
    if (o.save) {
      const prev = loadLatest({ dir: o.dir });
      const baseline = readBaseline({ dir: o.dir });
      const res = await collectHealth({ timeoutMs: o.timeout * 1000, deep: o.deep });
      if (!res.ok) { console.error(`health: ${res.error}`); process.exitCode = 1; return; }
      const snapshot = applyBaseline(res.snapshot, baseline);
      const info = await saveSnapshot(snapshot, { dir: o.dir });
      if (prev) {
        const diff = diffSnapshots(applyBaseline(prev.snapshot, baseline), snapshot);
        const d = await saveDiff(diff, { dir: o.dir });
        console.log(o.json ? JSON.stringify({ snapshot: info.file, diff: d.file, summary: summarizeSnapshot(snapshot), changes: diff }, null, 2) : `${renderHealth(snapshot)}${renderDiff(diff)}Guardado: ${rel(ROOT, info.file)}`);
      } else {
        console.log(o.json ? JSON.stringify({ snapshot: info.file, summary: summarizeSnapshot(snapshot), diff: null }, null, 2) : `${renderHealth(snapshot)}Primera foto: linea base guardada en ${rel(ROOT, info.file)}.`);
      }
      return;
    }
    const latest = loadLatest({ dir: o.dir });
    const prev = loadPrevious({ dir: o.dir });
    if (!latest || !prev) {
      console.error('health: hacen falta al menos dos fotos. Ejecuta `pnpm health --save` dos veces (o usa --save --diff).');
      process.exitCode = 1;
      return;
    }
    const baseline = readBaseline({ dir: o.dir });
    const diff = diffSnapshots(applyBaseline(prev.snapshot, baseline), applyBaseline(latest.snapshot, baseline));
    process.stdout.write(o.json ? `${JSON.stringify(diff, null, 2)}\n` : renderDiff(diff));
    return;
  }

  const res = await collectHealth({ timeoutMs: o.timeout * 1000, deep: o.deep });
  if (!res.ok) { console.error(`health: ${res.error}`); process.exitCode = 1; return; }
  const snapshot = applyBaseline(res.snapshot, readBaseline({ dir: o.dir }));
  const saved = o.save ? await saveSnapshot(snapshot, { dir: o.dir }) : null;
  if (o.json) {
    console.log(JSON.stringify({ summary: summarizeSnapshot(snapshot), snapshot: saved?.file ?? null, raw: snapshot }, null, 2));
  } else {
    process.stdout.write(renderHealth(snapshot));
    if (saved) console.log(`Guardado: ${rel(ROOT, saved.file)}\n`);
  }
  const bothFailed = !snapshot.site.ok && !snapshot.fleet.ok;
  if (bothFailed) process.exitCode = 1;
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  main().catch((e) => { console.error(`health: ${e?.message ?? e}`); process.exit(1); });
}
