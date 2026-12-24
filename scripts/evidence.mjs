#!/usr/bin/env node
/**
 * evidence: bundle local y REDACTADO para abrir un ticket.
 *
 * Reune lo que hace falta para diagnosticar sin pedirle secretos a nadie:
 * inventario, informe del `hik_doctor` del umbrella, ultimo snapshot de salud
 * (si existe), cola del audit y, opcionalmente, capturas de Hikui. Todo se
 * escribe en `.cache/evidence/<fecha>/` y se intenta comprimir en un ZIP.
 *
 * Reglas:
 *  - nunca incluye valores de `secrets/` ni variables sensibles del entorno;
 *  - del audit conserva solo ts/tool/ok/ms/decision/reason/error, jamas `args`;
 *  - las capturas de UI pueden contener datos visibles: son opt-in y el README
 *    del bundle lo advierte.
 *
 * Uso:
 *   pnpm evidence [--out <dir>] [--audit <archivo>] [--audit-lines 200]
 *                 [--no-doctor] [--with-screenshots] [--hikui-evidence <dir>]
 *                 [--no-zip] [--json]
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, openSync, readSync, readFileSync, readdirSync, statSync, writeFileSync, closeSync, copyFileSync } from 'node:fs';
import { hostname, platform, release } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildInventory } from './inventory.mjs';
import { summarizeSnapshot } from './health.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_OUT = join(ROOT, '.cache', 'evidence');

// --- endurecimiento de ficheros (securePath opt-in, nunca lanza) ------------
//
// `securePath` vive en `packages/shared/dist` (Tarea 6). Este script no
// importaba `dist/`: el importador es opcional y, si falla, se avisa una sola
// vez por stderr y se sigue con los modos 0o600/0o700.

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
function hardenEvidencePath(file) {
  const done = (async () => {
    const harden = await securePathApi();
    if (!harden) {
      if (!securePathWarned) {
        securePathWarned = true;
        console.error('evidence: securePath no disponible (compila con pnpm -r --if-present build); se conservan los permisos 0o600.');
      }
      return;
    }
    try {
      const r = await harden(file);
      if (!r?.ok) console.error(`evidence: no se pudo restringir ${file}: ${r?.detail ?? 'sin detalle'}`);
    } catch (error) {
      console.error(`evidence: no se pudo restringir ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  })();
  return done.catch(() => {});
}
const SECRET_KEY = /(PASS|PASSWORD|SECRET|APPKEY|APP_KEY|API_KEY|APIKEY|TOKEN|CREDENTIAL)/i;
const NOT_SECRET_KEY = /(_ENV_FILE|_TIMEOUT_MS|_READONLY|_PROFILES|_SITE|_LABEL|_MODEL|_FIRMWARE|_HOST|_USER|_TYPE|_AUTH|_DIR|_FILE|_PYTHON|_SERVER|_CWD|_INCLUDE|_EXCLUDE|_CHILDREN|_BUDGET|_ALLOW|_AUDIT_FILE)$/i;
const SAFE_AUDIT_KEYS = ['ts', 'kind', 'tool', 'ok', 'ms', 'decision', 'reason', 'error', 'operator', 'session', 'approval_by', 'approval_reason'];

function stamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function rel(file) {
  const out = relative(ROOT, file).replace(/\\/g, '/');
  return out.startsWith('..') ? file : out;
}

function readEnvPairs(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, 'utf-8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    const quoted = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
    if (quoted) value = quoted[1];
    else value = value.replace(/\s+#.*$/, '').trim();
    out.push([m[1], value]);
  }
  return out;
}

/** Valores secretos reales, solo en memoria. Nunca se imprimen ni se escriben. */
export function collectSecrets(root = ROOT, env = process.env) {
  const files = [join(root, '.env')];
  for (const sub of ['secrets', join('secrets', 'devices')]) {
    const dir = join(root, sub);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) if (f.endsWith('.env')) files.push(join(dir, f));
  }
  const values = new Set();
  const add = (key, value) => {
    if (!value || value.length < 4) return;
    if (NOT_SECRET_KEY.test(key) || !SECRET_KEY.test(key)) return;
    values.add(value);
  };
  for (const file of files) for (const [k, v] of readEnvPairs(file)) add(k, v);
  for (const [k, v] of Object.entries(env)) add(k, v);
  return [...values].sort((a, b) => b.length - a.length);
}

/** Redacta valores exactos (y su forma escapada en JSON). Devuelve el conteo. */
export function redactText(input, secrets) {
  let text = String(input ?? '');
  let count = 0;
  for (const value of secrets) {
    if (!value) continue;
    for (const needle of new Set([value, JSON.stringify(value).slice(1, -1)])) {
      if (!needle) continue;
      const parts = text.split(needle);
      if (parts.length > 1) {
        count += parts.length - 1;
        text = parts.join('[REDACTED]');
      }
    }
  }
  return { text, count };
}

async function writeRedacted(file, text, secrets) {
  const { text: clean, count } = redactText(text, secrets);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, clean, { mode: 0o600 });
  await hardenEvidencePath(file);
  return count;
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function git(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? `${r.stdout ?? ''}`.trim() : '';
}

/** Ultimo health y diff, si el corte 2 ya los ha generado. */
export function findHealth(root = ROOT, env = process.env) {
  const dir = env.HIKMCP_HEALTH_DIR ? resolve(root, env.HIKMCP_HEALTH_DIR) : join(root, '.cache', 'health');
  if (!existsSync(dir)) return { dir, latest: null, diff: null };
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ file: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  const latest = files.find((f) => !/diff/i.test(basename(f.file))) ?? null;
  const diff = files.find((f) => /diff/i.test(basename(f.file))) ?? null;
  return { dir, latest: latest?.file ?? null, diff: diff?.file ?? null };
}

function tailBytes(file, maxBytes = 2 * 1024 * 1024) {
  const { size } = statSync(file);
  const start = Math.max(0, size - maxBytes);
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** Lee las ultimas N lineas y descarta `args` y cualquier campo no seguro. */
export function tailAudit(file, lines = 200) {
  if (!file || !existsSync(file)) return { path: file ?? null, lines: [], dropped: 0, missing: true };
  const all = tailBytes(file).split(/\r?\n/).filter(Boolean);
  const picked = all.slice(-Math.max(1, lines));
  const out = [];
  let dropped = 0;
  for (const line of picked) {
    try {
      const row = JSON.parse(line);
      const safe = {};
      for (const key of SAFE_AUDIT_KEYS) if (row[key] !== undefined) safe[key] = row[key];
      if (Object.keys(safe).length) out.push(safe);
      else dropped++;
    } catch {
      dropped++;
    }
  }
  return { path: file, lines: out, dropped, missing: false };
}

function auditPath(env = process.env) {
  return env.HIKROUTER_AUDIT_FILE ?? env.MCP_AUDIT_FILE ?? env.HIKCENTRAL_AUDIT_FILE ?? null;
}

/** Ejecuta `hik_doctor` por stdio contra el router compilado. */
export function runDoctor({ root = ROOT, timeoutMs = 60000, env = process.env } = {}) {
  const entry = join(root, 'servers', 'hik-router-mcp', 'dist', 'index.js');
  if (!existsSync(entry)) return Promise.resolve({ ok: false, error: `No existe ${rel(entry)}; ejecuta pnpm -r --if-present build.` });
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [entry], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    let err = '';
    let done = false;
    const timer = setTimeout(() => finish({ ok: false, error: `hik_doctor tardo mas de ${timeoutMs} ms.` }), timeoutMs);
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
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hik_doctor', arguments: {} } })}\n`);
        } else if (msg.id === 2) {
          if (msg.error) return finish({ ok: false, error: msg.error.message ?? JSON.stringify(msg.error) });
          const text = msg.result?.content?.find?.((c) => c.type === 'text')?.text;
          try {
            finish({ ok: true, report: JSON.parse(text) });
          } catch {
            finish({ ok: false, error: 'hik_doctor respondio algo que no es JSON.' });
          }
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'hikmcp-evidence', version: '0' } } })}\n`);
  });
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);
function listImages(dir, limit = 20) {
  if (!dir || !existsSync(dir)) return [];
  const out = [];
  const walk = (current, depth) => {
    if (depth < 0 || out.length >= limit) return;
    for (const name of readdirSync(current)) {
      if (out.length >= limit) break;
      const file = join(current, name);
      const st = statSync(file);
      if (st.isDirectory()) walk(file, depth - 1);
      else if (IMAGE_EXT.has(extname(name).toLowerCase()) && st.size <= 8 * 1024 * 1024) out.push(file);
    }
  };
  walk(dir, 2);
  return out.sort();
}

function detectHikuiEvidence(root) {
  const sibling = join(root, '..', 'Hikui-mcp');
  for (const sub of [join('backend', 'evidence'), 'evidence', join('.cache', 'evidence')]) {
    const dir = join(sibling, sub);
    if (existsSync(dir)) return dir;
  }
  return null;
}

// --- marca e informe cliente-ready -----------------------------------------
//
// El informe es HTML autocontenido: el logo viaja como data URI y no hay JS ni
// recursos remotos. Un integrador puede cambiar logo/empresa/color con un JSON
// y entregar el archivo sin editar nada. Nunca se lee `secrets/` para esto.

const LOGO_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
]);
const BRAND_DEFAULT_COLOR = '#0b5cad';
const BRAND_LOGO_MAX = 1024 * 1024;

function textValue(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Carga un JSON de marca. Devuelve `{ brand, warnings, file }`; lanza si el
 * archivo no existe o no es JSON. Las rutas del logo son relativas al JSON.
 */
export function loadBrand(file) {
  if (!file) return null;
  const abs = resolve(file);
  if (!existsSync(abs)) throw new Error(`No existe el archivo de marca: ${file}`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`El archivo de marca no es JSON valido: ${e?.message ?? e}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('El archivo de marca debe ser un objeto JSON.');
  const warnings = [];
  const company = textValue(raw.company ?? raw.name, 120) || 'HikMCP';
  let color = textValue(raw.color, 20);
  if (color && !/^#[0-9a-f]{6}$/i.test(color)) {
    warnings.push(`color "${color}" no es #rrggbb; se usa ${BRAND_DEFAULT_COLOR}.`);
    color = BRAND_DEFAULT_COLOR;
  }
  if (!color) color = BRAND_DEFAULT_COLOR;
  const brand = {
    company,
    tagline: textValue(raw.tagline, 160),
    footer: textValue(raw.footer, 200),
    color,
    logo: null,
    logo_name: null,
  };
  const logo = textValue(raw.logo, 400);
  if (logo) {
    const logoPath = resolve(dirname(abs), logo);
    const mime = LOGO_EXT.get(extname(logoPath).toLowerCase());
    if (!mime) warnings.push('logo: usa PNG, JPEG o WebP.');
    else if (!existsSync(logoPath)) warnings.push(`logo: no existe ${logo}.`);
    else {
      const { size } = statSync(logoPath);
      if (size > BRAND_LOGO_MAX) warnings.push('logo: supera 1 MB; se omite.');
      else {
        brand.logo = `data:${mime};base64,${readFileSync(logoPath).toString('base64')}`;
        brand.logo_name = basename(logoPath);
      }
    }
  }
  return { brand, warnings, file: abs };
}

const BROWSER_CANDIDATES = {
  win32: [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  linux: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'],
};

/** Primer navegador Chromium disponible; `HIKMCP_BROWSER` siempre gana. */
export function findBrowser({ env = process.env, exists = existsSync, platformName = platform() } = {}) {
  if (env.HIKMCP_BROWSER) return env.HIKMCP_BROWSER;
  for (const candidate of BROWSER_CANDIDATES[platformName] ?? BROWSER_CANDIDATES.linux) {
    if (platformName === 'linux' || exists(candidate)) return candidate;
  }
  return null;
}

/** Imprime el HTML local a PDF con el navegador instalado. Sin red. */
export function printPdf(htmlFile, pdfFile, { env = process.env, timeoutMs = 60000, browser = null } = {}) {
  const exe = browser ?? findBrowser({ env });
  if (!exe) return { ok: false, error: 'no se encontro Edge/Chrome; define HIKMCP_BROWSER=<ruta>.' };
  const url = pathToFileURL(htmlFile).href;
  const common = ['--disable-gpu', '--no-first-run', '--no-default-browser-check', '--print-to-pdf-no-header', '--no-pdf-header-footer', url];
  let last = '';
  for (const headless of ['--headless=new', '--headless']) {
    const r = spawnSync(exe, [headless, ...common, `--print-to-pdf=${pdfFile}`], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    });
    if (r.status === 0 && existsSync(pdfFile)) return { ok: true };
    last = `${r.stderr ?? ''}`.split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? '';
  }
  return { ok: false, error: last || 'el navegador no genero el PDF.' };
}

const ROT_LABEL = {
  ok: 'Al dia',
  due: 'Rotar pronto',
  overdue: 'Vencida',
  unverified: 'Sin verificar',
  error: 'Error de prueba',
  unknown: 'Sin fecha',
};

function rotCell(device) {
  const r = device.rotation;
  if (!r) return device.has_pass ? 'Guardada' : '<b class="bad">Falta</b>';
  const age = r.age_days === null || r.age_days === undefined ? '' : ` · ${r.age_days}d`;
  const cls = r.state === 'overdue' || r.state === 'error' ? 'bad' : r.state === 'due' || r.state === 'unverified' ? 'warn' : 'ok';
  return `<span class="${cls}">${escapeHtml(ROT_LABEL[r.state] ?? r.state)}${escapeHtml(age)}</span>`;
}

/**
 * Informe HTML autocontenido y seguro de compartir: portada, resumen, sitios,
 * salud, acciones y anexo. No incluye capturas ni valores de `secrets/`.
 */
export function renderEvidenceHtml({ info, brand = null, inventory = null, healthSummary = null, audit = null } = {}) {
  const b = brand ?? { company: 'HikMCP', color: BRAND_DEFAULT_COLOR, tagline: '', footer: '', logo: null };
  const totals = inventory?.totals ?? { sites: 0, devices: 0, with_site: 0, without_site: 0, without_pass: 0, stale_credentials: 0 };
  const warnings = inventory?.warnings ?? [];
  const sites = inventory?.sites ?? [];
  const stamp = info?.generated_at ? new Date(info.generated_at).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' }) : '';
  const logo = b.logo ? `<img class="logo" src="${escapeHtml(b.logo)}" alt="${escapeHtml(b.company)}">` : '';
  const siteNames = sites.map((s) => s.label).filter(Boolean);
  const subtitle = siteNames.length ? siteNames.slice(0, 6).join(' · ') + (siteNames.length > 6 ? ` · +${siteNames.length - 6}` : '') : 'Sin sitios declarados';

  const fleet = healthSummary?.fleet ?? null;
  const healthOk = fleet && !fleet.error;
  const fleetStatus = healthOk ? String(fleet.status ?? 'unknown') : 'sin datos';
  const siteData = healthSummary?.site && !healthSummary.site.error ? healthSummary.site : null;
  const healthSites = healthSummary?.sites ?? null;

  const cards = [
    ['Sitios', totals.sites],
    ['Equipos', totals.devices],
    ['Con credencial', Math.max(0, totals.devices - totals.without_pass)],
    ['Credenciales vencidas', totals.stale_credentials],
    ['Flota ISAPI', fleetStatus],
  ].map(([title, value]) => `<div class="card"><span>${escapeHtml(title)}</span><b>${escapeHtml(value)}</b></div>`).join('');

  const siteRows = sites.length
    ? sites.map((s) => `<tr><td>${escapeHtml(s.label)}</td><td>${s.count}</td><td>${s.devices.map((d) => escapeHtml(d.label)).join(', ')}</td></tr>`).join('')
    : '<tr><td colspan="3">No hay equipos inventariados.</td></tr>';

  const deviceRows = sites.flatMap((s) => s.devices.map((d) => `<tr><td>${escapeHtml(s.label)}</td><td>${escapeHtml(d.alias)}</td><td>${escapeHtml(d.label)}</td><td>${escapeHtml(d.kind)}</td><td>${escapeHtml(d.host || '—')}</td><td>${escapeHtml(d.model || '—')}</td><td>${rotCell(d)}</td></tr>`)).join('')
    || '<tr><td colspan="7">Sin equipos.</td></tr>';

  const healthRows = healthSites
    ? Object.entries(healthSites).sort(([a], [c]) => a.localeCompare(c, 'es')).map(([name, g]) => `<tr><td>${escapeHtml(name)}</td><td>${escapeHtml(siteStatusText(g))}</td><td>${g.devices}</td><td>${g.ok}</td><td>${g.warning}</td><td>${g.critical}</td><td>${g.unreachable}</td></tr>`).join('')
    : '';

  const actions = warnings.slice(0, 20).map((w) => `<li><span class="code">${escapeHtml(w.code ?? 'AVISO')}</span> ${escapeHtml(w.message)}</li>`).join('');
  const auditRows = audit?.lines?.length
    ? `<p class="muted">Auditoria: ${audit.lines.length} entrada(s) en la cola; ${audit.lines.filter((l) => l.decision === 'deny').length} denegada(s); ${audit.lines.filter((l) => l.ok === false).length} con error.</p>`
    : '<p class="muted">Sin cola de auditoria en este bundle.</p>';

  const executive = [];
  executive.push(`${totals.sites} sitio(s) y ${totals.devices} equipo(s) inventariados; ${totals.without_site} sin sitio declarado y ${totals.without_pass} sin contrasena guardada.`);
  if (healthOk) executive.push(`Flota ISAPI: ${fleetStatus}; ${fleet.ok ?? '—'} ok, ${fleet.warning ?? '—'} warning, ${fleet.critical ?? '—'} critical, ${fleet.unreachable ?? '—'} inalcanzables.`);
  if (siteData) executive.push(`Sitio consultado: ${siteData.status}; camaras ${siteData.cameras?.online ?? '—'}/${siteData.cameras?.total ?? '—'} online.`);
  if (!healthOk) executive.push('No hay una foto de salud en el bundle; ejecuta `pnpm health --save` antes de la proxima visita.');
  if (totals.stale_credentials) executive.push(`${totals.stale_credentials} credencial(es) vencida(s): usa \`pnpm inventory --rotate\`.`);
  if (warnings.length) executive.push(`${warnings.length} aviso(s) de configuracion; revisa las acciones recomendadas.`);

  return `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(b.company)} · Evidencia operativa</title><style>
:root{--brand:${escapeHtml(b.color)}}*{box-sizing:border-box}body{font:14px/1.55 system-ui,-apple-system,Segoe UI,sans-serif;max-width:1000px;margin:0 auto;padding:2rem 1.2rem 3rem;color:#17212b;background:#f4f7fb}
.cover{border-top:6px solid var(--brand);background:#fff;border-radius:12px;padding:2rem;margin-bottom:1.2rem}
.logo{max-height:64px;max-width:260px;display:block;margin-bottom:1rem}
h1{margin:0 0 .2rem;font-size:1.9rem}h2{font-size:1.1rem;margin:2rem 0 .6rem;color:var(--brand)}
.muted{color:#5a6b7b}.tagline{font-size:1.05rem;color:#3b4a5a;margin:.2rem 0 1rem}
.meta{display:flex;gap:1.5rem;flex-wrap:wrap;color:#5a6b7b;font-size:12px;margin-top:1rem}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:.7rem;margin:1rem 0}
.card{background:#fff;border:1px solid #dbe4ee;border-radius:10px;padding:.8rem 1rem}.card span{display:block;color:#5a6b7b;font-size:12px}.card b{font-size:1.4rem;color:var(--brand)}
ul{padding-left:1.2rem}li{margin:.25rem 0}.code{font:11px/1 ui-monospace,Consolas,monospace;background:#eef3f9;border-radius:4px;padding:2px 5px;color:#34495e}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #dbe4ee;border-radius:10px;overflow:hidden;font-size:13px}th,td{border-bottom:1px solid #e6ecf3;padding:.45rem .55rem;text-align:left;vertical-align:top}th{background:#eef3f9;color:#34495e;font-size:12px}
tr:last-child td{border-bottom:0}.ok{color:#147a4b;font-weight:600}.warn{color:#9a6300;font-weight:600}.bad{color:#b42318;font-weight:600}
footer{margin-top:2rem;padding-top:1rem;border-top:1px solid #dbe4ee;color:#5a6b7b;font-size:12px}
@media print{body{background:#fff;max-width:none;padding:0}.cover{border:0;border-top:6px solid var(--brand);border-radius:0}.card,table{break-inside:avoid}@page{margin:16mm}}
</style><body>
<header class="cover">${logo}<h1>Evidencia operativa</h1>${b.tagline ? `<p class="tagline">${escapeHtml(b.tagline)}</p>` : ''}<p class="muted">${escapeHtml(b.company)} · ${escapeHtml(subtitle)}</p><div class="meta"><span>Generado: ${escapeHtml(stamp)}</span><span>Equipo: ${escapeHtml(info?.hostname ?? '')}</span><span>Commit: ${escapeHtml(info?.commit || 'sin git')}</span><span>Node: ${escapeHtml(info?.node ?? '')}</span></div></header>
<h2>Resumen ejecutivo</h2><div class="cards">${cards}</div><ul>${executive.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>
<h2>Sitios</h2><table><thead><tr><th>Sitio</th><th>Equipos</th><th>Nombres</th></tr></thead><tbody>${siteRows}</tbody></table>
<h2>Salud por sitio</h2>${healthRows ? `<table><thead><tr><th>Sitio</th><th>Estado</th><th>Equipos</th><th>Ok</th><th>Warning</th><th>Critical</th><th>Inalcanzables</th></tr></thead><tbody>${healthRows}</tbody></table>` : '<p class="muted">Sin snapshot de salud por sitio. Ejecuta <code>pnpm health --save</code>.</p>'}
<h2>Acciones recomendadas</h2>${actions ? `<ul>${actions}</ul>` : '<p class="muted">Sin avisos de configuracion.</p>'}
<h2>Anexo tecnico</h2><table><thead><tr><th>Sitio</th><th>Alias</th><th>Nombre</th><th>Tipo</th><th>Host</th><th>Modelo</th><th>Credencial</th></tr></thead><tbody>${deviceRows}</tbody></table>${auditRows}
<footer>${b.footer ? `${escapeHtml(b.footer)}<br>` : ''}Generado por HikMCP. Sin contrasenas ni tokens.</footer></body></html>`;
}

function siteStatusText(group) {
  const critical = Number(group.critical ?? 0) + Number(group.unreachable ?? 0);
  if (critical > 0) return 'critical';
  if (Number(group.warning ?? 0) > 0) return 'warning';
  return 'ok';
}

function renderCover(info) {
  const lines = [];
  lines.push(`# Evidencia${info.brand?.company ? ` · ${info.brand.company}` : ' HikMCP'}`);
  lines.push('');
  if (info.brand?.company) lines.push(`Empresa: ${info.brand.company}`);
  lines.push(`Generado: ${info.generated_at}`);
  lines.push(`Equipo: ${info.hostname} (${info.platform} ${info.release})`);
  lines.push(`Node: ${info.node}`);
  lines.push(`Repo: ${info.root}`);
  lines.push(`Commit: ${info.commit || '(sin git)'}${info.dirty ? ' (con cambios locales)' : ''}`);
  lines.push('');
  lines.push('## Que se ejecuto');
  lines.push('');
  for (const item of info.ran) lines.push(`- ${item}`);
  lines.push('');
  lines.push('## Contenido');
  lines.push('');
  for (const item of info.contents) lines.push(`- ${item}`);
  lines.push('');
  lines.push('## Redaccion');
  lines.push('');
  lines.push(`- Valores secretos sustituidos por [REDACTED]: ${info.redactions}.`);
  lines.push('- Del audit solo se conservan ts/tool/ok/ms/decision/reason/error; los argumentos se descartan.');
  lines.push('- No se incluyen archivos de `secrets/` ni valores de variables sensibles.');
  if (info.screenshots) {
    lines.push('- ATENCION: las capturas de Hikui pueden mostrar datos visibles de la UI (nombres, IPs, personas). Revisalas antes de compartir el ZIP.');
  }
  lines.push('');
  if (info.missing.length) {
    lines.push('## No disponible');
    lines.push('');
    for (const item of info.missing) lines.push(`- ${item}`);
    lines.push('');
  }
  lines.push('Este bundle no contiene contrasenas ni claves. Si ves un secreto, no lo compartas: borra el archivo y avisa.');
  lines.push('');
  return lines.join('\n');
}

function tryZip(dir, zipPath) {
  const attempts = [];
  if (platform() === 'win32') {
    attempts.push(['tar', ['-a', '-c', '-f', zipPath, '-C', dir, '.']]);
    attempts.push(['powershell', ['-NoProfile', '-Command', `Compress-Archive -Path '${dir.replace(/'/g, "''")}\\*' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`]]);
  } else {
    attempts.push(['zip', ['-qr', zipPath, '.']]);
    attempts.push(['tar', ['-a', '-c', '-f', zipPath, '-C', dir, '.']]);
  }
  for (const [cmd, args] of attempts) {
    const r = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', windowsHide: true });
    if (r.status === 0 && existsSync(zipPath)) return true;
  }
  return false;
}

export async function createEvidence({
  outBase = DEFAULT_OUT,
  root = ROOT,
  env = process.env,
  doctor = true,
  auditLines = 200,
  auditFile = auditPath(env),
  withScreenshots = false,
  hikuiEvidence = null,
  devicesDir = null,
  brandFile = null,
  pdf = false,
  zip = true,
  now = new Date(),
} = {}) {
  const generatedAt = now.toISOString();
  const dir = join(outBase, stamp(now));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const secrets = collectSecrets(root, env);
  const ran = [];
  const contents = [];
  const missing = [];
  let redactions = 0;

  const inventory = buildInventory({
    root,
    dir: devicesDir ?? (env.HIKDEVICE_SECRET_DIR ? resolve(root, env.HIKDEVICE_SECRET_DIR) : join(root, 'secrets', 'devices')),
    stateFile: env.HIKMCP_SETUP_STATE_FILE ? resolve(root, env.HIKMCP_SETUP_STATE_FILE) : join(root, '.cache', 'setup-secrets-state.json'),
    now,
  });
  redactions += await writeRedacted(join(dir, 'inventory.json'), `${JSON.stringify(inventory, null, 2)}\n`, secrets);
  contents.push('inventory.json: equipos, sitios y edad de credencial, sin contrasenas.');
  ran.push('inventory: lectura local de secrets/devices/*.env y del estado de pruebas.');

  const doctorResult = doctor ? await runDoctor({ root, env }) : { ok: false, error: 'omitido con --no-doctor' };
  if (doctorResult.ok) {
    redactions += await writeRedacted(join(dir, 'doctor.json'), `${JSON.stringify(doctorResult.report, null, 2)}\n`, secrets);
    contents.push('doctor.json: informe unico de los doctores (sin secretos).');
    ran.push('hik_doctor: fan-out a los doctores del umbrella.');
  } else {
    missing.push(`hik_doctor: ${doctorResult.error}`);
  }

  const health = findHealth(root, env);
  for (const [name, file] of [['latest', health.latest], ['diff', health.diff]]) {
    if (!file) continue;
    const dest = join(dir, 'health', `${name}.json`);
    redactions += await writeRedacted(dest, readFileSync(file, 'utf8'), secrets);
    contents.push(`health/${name}.json: ${rel(file)}.`);
  }
  if (!health.latest) missing.push(`salud: no hay snapshots en ${rel(health.dir)} (ejecuta pnpm health --save).`);
  let healthSummary = null;
  if (health.latest) {
    try {
      healthSummary = summarizeSnapshot(JSON.parse(readFileSync(health.latest, 'utf8')));
    } catch {
      missing.push(`salud: no se pudo leer ${rel(health.latest)} como JSON.`);
    }
  }

  let auditTail = null;
  if (auditFile) {
    const audit = tailAudit(auditFile, auditLines);
    auditTail = audit;
    if (!audit.missing) {
      const body = audit.lines.map((l) => JSON.stringify(l)).join('\n');
      redactions += await writeRedacted(join(dir, 'audit', 'tail.jsonl'), body ? `${body}\n` : '', secrets);
      contents.push(`audit/tail.jsonl: ultimas ${audit.lines.length} entradas de ${rel(auditFile)} (sin args).`);
      ran.push(`audit: cola de ${auditLines} lineas, solo campos seguros.`);
    } else {
      missing.push(`audit: no existe ${auditFile}.`);
    }
  } else {
    missing.push('audit: no hay HIKROUTER_AUDIT_FILE / MCP_AUDIT_FILE / HIKCENTRAL_AUDIT_FILE configurado.');
  }

  if (withScreenshots) {
    const src = hikuiEvidence ?? detectHikuiEvidence(root);
    if (src && existsSync(src)) {
      const images = listImages(src);
      if (images.length) {
        for (const image of images) {
          const dest = join(dir, 'hikui', 'screenshots', basename(image));
          mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
          copyFileSync(image, dest);
          if (process.platform !== 'win32') chmodSync(dest, 0o600);
          await hardenEvidencePath(dest);
        }
        contents.push(`hikui/screenshots/: ${images.length} captura(s) de ${rel(src)}.`);
        ran.push('hikui: capturas copiadas (opt-in).');
      } else {
        missing.push(`hikui: no hay imagenes en ${rel(src)}.`);
      }
    } else {
      missing.push('hikui: no se encontro un directorio de capturas; usa --hikui-evidence <dir>.');
    }
  }

  const loadedBrand = brandFile ? loadBrand(brandFile) : null;
  if (loadedBrand) {
    for (const warning of loadedBrand.warnings) missing.push(`marca: ${warning}`);
    contents.push(`informe.html: informe cliente-ready con la marca de ${loadedBrand.brand.company}.`);
    ran.push(`marca: ${rel(loadedBrand.file)} (logo, empresa, color y pie).`);
  } else {
    contents.push('informe.html: informe cliente-ready con la identidad por defecto de HikMCP.');
  }

  const info = {
    generated_at: generatedAt,
    hostname: hostname(),
    platform: platform(),
    release: release(),
    node: process.version,
    root,
    commit: git(['rev-parse', '--short', 'HEAD']),
    dirty: Boolean(git(['status', '--porcelain'])),
    ran,
    contents,
    missing,
    redactions,
    screenshots: withScreenshots,
    brand: loadedBrand ? { company: loadedBrand.brand.company, color: loadedBrand.brand.color, logo: loadedBrand.brand.logo_name } : null,
  };

  const html = renderEvidenceHtml({
    info,
    brand: loadedBrand?.brand ?? null,
    inventory,
    healthSummary,
    audit: auditTail,
  });
  redactions += await writeRedacted(join(dir, 'informe.html'), html, secrets);
  if (pdf) {
    const pdfFile = join(dir, 'informe.pdf');
    const printed = printPdf(join(dir, 'informe.html'), pdfFile, { env });
    if (printed.ok) {
      contents.push('informe.pdf: version imprimible del informe (sin recursos externos).');
      ran.push('pdf: impreso con el navegador local.');
    } else {
      missing.push(`pdf: ${printed.error}`);
    }
  }

  contents.push('manifest.json: inventario de archivos con SHA-256.');
  ran.push('redaccion: valores exactos de secrets/ y entorno sustituidos por [REDACTED].');
  redactions += await writeRedacted(join(dir, 'README.md'), `${renderCover(info)}\n`, secrets);

  const files = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const file = join(current, name);
      const st = statSync(file);
      if (st.isDirectory()) walk(file);
      else if (basename(file) !== 'manifest.json') files.push({ path: relative(dir, file).replace(/\\/g, '/'), bytes: st.size, sha256: sha256(file) });
    }
  };
  walk(dir);
  info.redactions = redactions;
  const manifest = { ...info, files };
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  await hardenEvidencePath(join(dir, 'manifest.json'));

  let zipPath = null;
  if (zip) {
    zipPath = `${dir}.zip`;
    if (!tryZip(dir, zipPath)) {
      zipPath = null;
      missing.push('zip: no se pudo comprimir; el directorio sigue siendo valido.');
    } else if (existsSync(zipPath)) {
      await hardenEvidencePath(zipPath);
    }
  }

  return { dir, zip: zipPath, manifest, redactions, missing };
}

// --- CLI --------------------------------------------------------------------

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parseArgs(argv) {
  const o = { out: DEFAULT_OUT, audit: null, auditLines: 200, doctor: true, screenshots: false, hikui: null, brand: null, pdf: false, zip: true, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') o.out = resolve(process.cwd(), argv[++i] ?? DEFAULT_OUT);
    else if (a.startsWith('--out=')) o.out = resolve(process.cwd(), a.slice(6));
    else if (a === '--audit') o.audit = resolve(process.cwd(), argv[++i] ?? '');
    else if (a.startsWith('--audit=')) o.audit = resolve(process.cwd(), a.slice(8));
    else if (a === '--audit-lines') o.auditLines = positiveInt(argv[++i], 200);
    else if (a.startsWith('--audit-lines=')) o.auditLines = positiveInt(a.slice(14), 200);
    else if (a === '--no-doctor') o.doctor = false;
    else if (a === '--with-screenshots') o.screenshots = true;
    else if (a === '--hikui-evidence') o.hikui = resolve(process.cwd(), argv[++i] ?? '');
    else if (a.startsWith('--hikui-evidence=')) o.hikui = resolve(process.cwd(), a.slice(17));
    else if (a === '--brand') o.brand = resolve(process.cwd(), argv[++i] ?? '');
    else if (a.startsWith('--brand=')) o.brand = resolve(process.cwd(), a.slice(8));
    else if (a === '--pdf') o.pdf = true;
    else if (a === '--no-zip') o.zip = false;
    else if (a === '--json') o.json = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else {
      console.error(`evidence: argumento desconocido: ${a}`);
      process.exit(2);
    }
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    console.log(`evidence: bundle local redactado para un ticket.

  pnpm evidence [--out <dir>] [--audit <archivo>] [--audit-lines 200]
                [--no-doctor] [--with-screenshots] [--hikui-evidence <dir>]
                [--brand <archivo.json>] [--pdf] [--no-zip] [--json]

Incluye inventario, hik_doctor, ultimo health+diff, cola del audit, un informe
HTML cliente-ready y capturas opt-in. Nunca incluye secrets/ ni argumentos del
audit. Sale en .cache/evidence/<fecha>/ y, si puede, en un ZIP al lado.

Marca (JSON, todo opcional):
  {"company":"Mi Integradora","tagline":"Soporte Hikvision",
   "logo":"logo.png","color":"#0b5cad","footer":"Confidencial"}

El logo se incrusta en el HTML (PNG/JPEG/WebP, <=1 MB) y las rutas son
relativas al JSON. --pdf usa Edge/Chrome; si no esta, define HIKMCP_BROWSER.
Tambien se puede fijar el JSON con HIKMCP_BRAND sin pasar --brand.`);
    return;
  }
  const result = await createEvidence({
    outBase: o.out,
    auditFile: o.audit ?? auditPath(),
    auditLines: o.auditLines,
    doctor: o.doctor,
    withScreenshots: o.screenshots,
    hikuiEvidence: o.hikui,
    brandFile: o.brand ?? (process.env.HIKMCP_BRAND ? resolve(process.cwd(), process.env.HIKMCP_BRAND) : null),
    pdf: o.pdf,
    zip: o.zip,
  });
  if (o.json) {
    process.stdout.write(`${JSON.stringify({
      dir: result.dir,
      zip: result.zip,
      report: join(result.dir, 'informe.html'),
      pdf: result.manifest.files.some((f) => f.path === 'informe.pdf') ? join(result.dir, 'informe.pdf') : null,
      files: result.manifest.files.length,
      redactions: result.redactions,
      missing: result.missing,
    }, null, 2)}\n`);
    return;
  }
  console.log('');
  console.log('Evidencia HikMCP');
  console.log('================');
  console.log(`Directorio: ${rel(result.dir)}`);
  console.log(`Informe:    ${rel(join(result.dir, 'informe.html'))}`);
  if (result.manifest.files.some((f) => f.path === 'informe.pdf')) console.log(`PDF:        ${rel(join(result.dir, 'informe.pdf'))}`);
  if (result.zip) console.log(`ZIP:        ${rel(result.zip)}`);
  else if (o.zip) console.log('ZIP:        no se pudo crear; comparte el directorio.');
  else console.log('ZIP:        omitido (--no-zip); comparte el directorio.');
  console.log(`Archivos:   ${result.manifest.files.length}`);
  console.log(`Redaccion:  ${result.redactions} valor(es) sustituido(s).`);
  if (result.missing.length) {
    console.log('');
    console.log('No disponible:');
    for (const m of result.missing) console.log(`  - ${m}`);
  }
  console.log('');
  console.log('No contiene contrasenas. Revisa las capturas (si las hay) antes de compartirlo.');
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  main().catch((e) => {
    console.error(`evidence: ${e?.message ?? e}`);
    process.exit(1);
  });
}
