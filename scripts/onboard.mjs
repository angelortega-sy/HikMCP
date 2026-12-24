#!/usr/bin/env node
/**
 * onboard: deja HikMCP operativo en una maquina, en el orden que evita el
 * fallo de la primera vez.
 *
 * Comprueba runtime, dependencias, build, secretos, clientes MCP y selfcheck,
 * y (si hay credenciales) guarda la primera foto de salud. No escribe
 * credenciales ni las pide por chat: si falta configuracion, imprime el
 * comando que la abre en local.
 *
 * Uso:
 *   pnpm onboard              diagnostico + primer health si hay credenciales
 *   pnpm onboard --fix        arregla lo seguro: crea .env, compila dist/
 *   pnpm onboard --no-health  no toca la red
 *   pnpm onboard --json       salida maquina-legible
 *
 * Nunca imprime valores de secretos: solo rutas, conteos y nombres.
 */
import { existsSync, readFileSync, readdirSync, copyFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnvText } from './setup-secrets.mjs';

export const MIN_NODE = [22, 12];
export const BUILD_TARGETS = [
  'packages/shared/dist/index.js',
  'servers/hikcentral-mcp/dist/index.js',
  'servers/hikcentral-admin-mcp/dist/index.js',
  'servers/hikdevice-mcp/dist/index.js',
  'servers/hikpartnerpro-mcp/dist/index.js',
  'servers/hikconnect-mcp/dist/index.js',
  'servers/hik-router-mcp/dist/index.js',
];
export const PRODUCT_SECRETS = ['hikcentral.env', 'hikpartnerpro.env', 'hikconnect.env'];

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);

/** "22.12.0" -> [22,12,0]; basura -> null. */
export function parseNodeVersion(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Compara contra MIN_NODE sin depender del patch. */
export function nodeOk(version, min = MIN_NODE) {
  const v = parseNodeVersion(version);
  if (!v) return false;
  return v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]);
}

export function missingBuilds(root = ROOT, exists = existsSync) {
  return BUILD_TARGETS.filter((rel) => !exists(join(root, rel)));
}

/** Nombres y conteos, jamas valores. */
export function readConfigSummary({ root = ROOT, exists = existsSync, readdir = readdirSync, read = readFileSync } = {}) {
  const envFile = join(root, '.env');
  const hasEnv = exists(envFile);
  const secretsDir = join(root, 'secrets');
  const productFiles = PRODUCT_SECRETS.filter((f) => exists(join(secretsDir, f)));

  let devices = 0;
  let withSite = 0;
  const deviceDir = join(secretsDir, 'devices');
  if (exists(deviceDir)) {
    let names = [];
    try { names = readdir(deviceDir); } catch { names = []; }
    for (const name of names) {
      if (!name.endsWith('.env')) continue;
      devices++;
      try {
        const parsed = parseEnvText(read(join(deviceDir, name), 'utf8'));
        if (parsed.HIKDEVICE_SITE) withSite++;
      } catch { /* un archivo roto se reporta en selfcheck */ }
    }
  }

  let profiles = [];
  if (hasEnv) {
    try {
      const env = parseEnvText(read(envFile, 'utf8'));
      if (env.HIKDEVICE_PROFILES) {
        profiles = String(env.HIKDEVICE_PROFILES).split(',').map((s) => s.trim()).filter(Boolean);
      }
    } catch { /* el parser tolera casi todo; si falla, selfcheck lo dira */ }
  }

  return {
    hasEnv,
    productFiles: productFiles.length,
    productNames: productFiles.map((f) => f.replace(/\.env$/, '')),
    devices,
    withSite,
    profiles,
    configured: productFiles.length + devices > 0,
  };
}

/** Resume el JSON de audit-clients sin copiar rutas ni valores. */
export function auditSummary(report) {
  const clients = Array.isArray(report?.clients) ? report.clients : [];
  const configured = clients.filter((c) => c.status === 'OK').length;
  const empty = clients.filter((c) => c.status === 'VACIO').length;
  const absent = clients.filter((c) => c.status === 'SIN ARCHIVO').length;
  const legacy = clients.filter((c) => c.status === 'LEGACY' || c.status === 'PARCIAL').length;
  const shadows = clients.reduce((n, c) => n + (Array.isArray(c.shadows) ? c.shadows.length : 0), 0);
  return {
    total: clients.length,
    configured,
    empty,
    absent,
    legacy,
    shadows,
    shadowedEnv: Array.isArray(report?.env?.shadowed) ? report.env.shadowed.length : 0,
    onlyRegistry: Array.isArray(report?.env?.onlyInRegistry) ? report.env.onlyInRegistry.length : 0,
  };
}

/** Linea unica del selfcheck; no incluye valores. */
export function parseSelfcheck(output) {
  const text = String(output ?? '');
  const m = /(\d+)\s+checks\s+.*?(\d+)\s+error\(s\)\s+.*?(\d+)\s+warning\(s\)/s.exec(text);
  if (!m) return { checks: null, errors: null, warnings: null };
  return { checks: Number(m[1]), errors: Number(m[2]), warnings: Number(m[3]) };
}

export function renderOnboard(result) {
  const lines = [];
  const mark = (level) => ({ ok: '  ok ', warn: ' WARN', error: 'ERROR', info: ' INFO' }[level] ?? '     ');
  const add = (level, text, fix) => {
    lines.push(`${mark(level)} ${text}`);
    if (fix) lines.push(`       -> ${fix}`);
  };

  lines.push('');
  lines.push('HikMCP onboard');
  lines.push('==============');

  const n = result.node;
  add(n.ok ? 'ok' : 'error', `Node ${n.version ?? '(desconocido)'} (necesita >= ${n.required}).`,
    n.ok ? null : `Instala Node >= ${n.required} desde https://nodejs.org y vuelve a abrir la terminal.`);
  add(result.pnpm.ok ? 'ok' : 'warn', result.pnpm.version ? `pnpm ${result.pnpm.version}.` : 'pnpm no esta en el PATH.',
    result.pnpm.ok ? null : 'Activa Corepack: corepack enable  (o instala pnpm 10.34.6).');
  add(result.deps.ok ? 'ok' : 'error', result.deps.ok ? 'Dependencias instaladas (node_modules).' : 'Faltan dependencias (node_modules).',
    result.deps.ok ? null : 'Ejecuta: pnpm install');
  add(result.build.ok ? 'ok' : 'error',
    result.build.ok ? 'Build presente (dist/ completo).' : `Faltan ${result.build.missing.length} build(s): ${result.build.missing.join(', ')}.`,
    result.build.ok ? null : 'Ejecuta: pnpm -r --if-present build');

  const c = result.config;
  if (!c.hasEnv) {
    add('warn', 'No hay .env en la raiz.', 'Copia .env.example a .env (o usa pnpm onboard --fix).');
  } else {
    add('ok', '.env presente (valores no mostrados).');
    if (!c.configured) {
      add('warn', 'No hay credenciales de producto ni equipos configurados.',
        'Ejecuta: pnpm setup-secrets  (panel local) o pnpm setup-hikcentral (guiado).');
    } else {
      add('ok', `Config: ${c.productFiles} producto(s) [${c.productNames.join(', ') || 'ninguno'}], ${c.devices} equipo(s), ${c.withSite} con sitio.`);
    }
    if (c.devices > 1 && c.profiles.length === 0) {
      add('warn', 'Hay varios equipos y HIKDEVICE_PROFILES esta vacia: una tool sin `device` elegira uno arbitrario.',
        'Define HIKDEVICE_PROFILES=alias1,alias2 en .env.');
    }
  }

  if (!result.clients) {
    add('warn', 'No se pudo revisar la configuracion de los clientes MCP.', 'Ejecuta: pnpm audit-clients');
  } else if (result.clients.configured === 0) {
    add('warn', 'Ningun cliente MCP tiene la entrada `hikvision`.',
      'Ejecuta: pnpm setup-clients --only claude,cursor,opencode --profile operator --yes');
  } else {
    add('ok', `${result.clients.configured}/${result.clients.total} cliente(s) con la entrada hikvision.`);
    if (result.clients.legacy || result.clients.shadows) {
      add('warn', `Clientes con entradas viejas o sombras: ${result.clients.legacy} legacy, ${result.clients.shadows} sombra(s).`,
        'Ejecuta: pnpm audit-clients');
    }
    if (result.clients.shadowedEnv) {
      add('warn', `${result.clients.shadowedEnv} variable(s) del .env estan sombreadas por el entorno real.`,
        'Revisa: pnpm audit-clients (el entorno gana sobre el .env).');
    }
  }

  if (result.selfcheck) {
    const s = result.selfcheck;
    if (s.errors === 0) {
      add('ok', `Selfcheck: ${s.checks ?? '?'} checks, 0 errores, ${s.warnings ?? '?'} warning(s).`);
    } else {
      add('error', `Selfcheck: ${s.errors} error(s) y ${s.warnings ?? '?'} warning(s).`,
        'Ejecuta: pnpm selfcheck (la salida no contiene secretos).');
    }
  } else {
    add('warn', 'No se pudo ejecutar el selfcheck.', 'Ejecuta: pnpm selfcheck');
  }

  if (result.health) {
    if (result.health.ran && result.health.ok) add('ok', 'Primera foto de salud guardada en .cache/health/.');
    else if (result.health.ran) add('warn', 'La foto de salud fallo (configuracion o red).', 'Revisa la salida de: pnpm health --save');
    else add('info', 'Salud no ejecutada.', 'Cuando tengas credenciales: pnpm health --save');
  }

  lines.push('');
  const errors = result.errors ?? 0;
  const warns = result.warnings ?? 0;
  lines.push(`${errors} error(s), ${warns} warning(s).`);
  if (errors === 0) {
    lines.push('Listo. Abre tu cliente MCP y pide `hik_doctor` para confirmar que responde.');
    if (c.configured) lines.push('Primer informe: pnpm evidence --pdf');
  } else {
    lines.push('Corrige los errores de arriba y vuelve a ejecutar: pnpm onboard');
  }
  lines.push('');
  return lines.join('\n');
}

function runNode(script, args = [], timeout = 30000) {
  return spawnSync(process.execPath, [join(ROOT, script), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
}

function pnpm(args, timeout = 15 * 60 * 1000) {
  const bin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const line = [bin, ...args].map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
  return spawnSync(line, [], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    shell: process.platform === 'win32',
  });
}

function pnpmVersion() {
  const r = pnpm(['--version'], 20000);
  return r.status === 0 ? String(r.stdout).trim().split(/\r?\n/)[0] : null;
}

/** Solo arreglos seguros: .env vacio/ausente y dist viejo o ausente. */
function applyFixes(result) {
  if (!result.config.hasEnv && existsSync(join(ROOT, '.env.example'))) {
    copyFileSync(join(ROOT, '.env.example'), join(ROOT, '.env'));
    result.fixes.push('Creado .env desde .env.example (sin credenciales).');
    result.config = readConfigSummary();
  }
  if (!result.build.ok) {
    const r = pnpm(['-r', '--if-present', 'build']);
    result.fixes.push(r.status === 0 ? 'Build completado.' : 'El build fallo; revisa la salida de pnpm.');
    result.build = { ok: missingBuilds().length === 0, missing: missingBuilds() };
  }
}

export function buildOnboardResult({ root = ROOT } = {}) {
  const version = process.versions.node;
  const result = {
    node: { ok: nodeOk(version), version, required: MIN_NODE.join('.') },
    pnpm: { ok: false, version: null },
    deps: { ok: existsSync(join(root, 'node_modules')) },
    build: { ok: false, missing: [] },
    config: readConfigSummary({ root }),
    clients: null,
    selfcheck: null,
    health: null,
    fixes: [],
    errors: 0,
    warnings: 0,
  };

  const pv = pnpmVersion();
  result.pnpm = { ok: Boolean(pv), version: pv };

  result.build.missing = missingBuilds(root);
  result.build.ok = result.build.missing.length === 0;

  return result;
}

function countFindings(result) {
  result.errors = 0;
  result.warnings = 0;
  if (!result.node.ok) result.errors++;
  if (!result.deps.ok) result.errors++;
  if (!result.build.ok) result.errors++;
  if (!result.pnpm.ok) result.warnings++;
  if (!result.config.hasEnv) result.warnings++;
  else if (!result.config.configured) result.warnings++;
  if (result.config.devices > 1 && result.config.profiles.length === 0) result.warnings++;
  if (!result.clients) result.warnings++;
  else {
    if (result.clients.configured === 0) result.warnings++;
    if (result.clients.legacy || result.clients.shadows || result.clients.shadowedEnv) result.warnings++;
  }
  if (result.selfcheck?.errors) result.errors++;
  if (result.health?.ran && !result.health.ok) result.warnings++;
  return result;
}

async function main() {
  const fix = has('--fix');
  const noHealth = has('--no-health');
  const json = has('--json');

  const result = buildOnboardResult();
  if (fix) applyFixes(result);

  const audit = runNode('scripts/audit-clients.mjs', ['--json'], 30000);
  if (audit.status === 0) {
    try { result.clients = auditSummary(JSON.parse(audit.stdout)); } catch { result.clients = null; }
  }

  const check = runNode('scripts/doctor.mjs', [], 60000);
  result.selfcheck = parseSelfcheck(check.stdout);
  if (check.status !== 0 && result.selfcheck.errors == null) result.selfcheck.errors = 1;

  if (!noHealth && result.config.configured) {
    const health = runNode('scripts/health.mjs', ['--save'], 180000);
    result.health = { ran: true, ok: health.status === 0 };
    if (!result.health.ok) {
      const err = String(health.stderr || health.stdout || '').trim().split(/\r?\n/).filter(Boolean).slice(-1)[0];
      if (err) result.health.detail = err.replace(/\s+/g, ' ').slice(0, 200);
    }
  }

  countFindings(result);
  if (json) console.log(JSON.stringify(result, null, 1));
  else process.stdout.write(renderOnboard(result));
  process.exitCode = result.errors ? 1 : 0;
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  main().catch((err) => {
    console.error(`onboard: ${err.message}`);
    process.exitCode = 1;
  });
}
