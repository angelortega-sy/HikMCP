#!/usr/bin/env node
/**
 * hikui-check — is the optional Python/Playwright child usable on this machine?
 *
 * Hikui is opt-in: HikMCP works without it. But when it IS installed, the most
 * common failures are silent and boring (wrong venv, Playwright without a
 * browser, a server.py path that moved). This command checks the real runtime,
 * not just the paths, and prints the exact environment the router needs.
 *
 * It never reads a secret and never contacts HikCentral: `playwright` is
 * launched headless against about:blank only.
 *
 * Exit codes: 0 = usable or not installed (optional); 1 = installed but broken,
 * or `--require` and missing. `--json` is for scripts/CI.
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hikuiInstalled, resolveHikuiPaths } from './hikui-paths.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const SEVERITY_ICON = { error: 'ERROR', warn: 'WARN ', info: 'INFO ', ok: '  ok ' };

function runCmd(command, args, timeout = 20000) {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout, windowsHide: true });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const detail = `${r.stderr ?? ''}\n${r.stdout ?? ''}`.trim().split(/\r?\n/).filter(Boolean).pop();
    throw new Error(detail || `exit ${r.status}`);
  }
  return `${r.stdout ?? ''}`.trim();
}

/**
 * Pure-ish core: paths and process execution are injectable so the tests do
 * not need a Python/Playwright install.
 */
export function checkHikui({
  root = ROOT,
  env = process.env,
  exists = existsSync,
  run = runCmd,
  require: required = false,
} = {}) {
  const checks = [];
  const add = (severity, code, message, fix) => checks.push({ severity, code, message, ...(fix ? { fix } : {}) });
  const { py, srv } = resolveHikuiPaths(root, env, exists);
  const envPy = env.HIKROUTER_HIKUI_PYTHON;
  const envSrv = env.HIKROUTER_HIKUI_SERVER;
  const envSet = Boolean(envPy || envSrv);
  const envComplete = Boolean(envPy && envSrv);

  if (envSet && !envComplete) {
    add(
      'error',
      'HIKUI_ENV_PARTIAL',
      'HIKROUTER_HIKUI_PYTHON y HIKROUTER_HIKUI_SERVER deben definirse juntas (o ninguna).',
      'Define las dos variables, o quita la que sobra para usar la deteccion automatica del repo vecino.',
    );
  }

  const installed = hikuiInstalled({ py, srv }, exists);

  if (!installed) {
    if (envSet) {
      add(
        'error',
        'HIKUI_PATHS',
        'Las variables de Hikui apuntan a rutas que no existen en este equipo.',
        `Revisa HIKROUTER_HIKUI_PYTHON (${py}) y HIKROUTER_HIKUI_SERVER (${srv}); o ejecuta pnpm hikui-check sin variables para usar el repo vecino.`,
      );
    } else if (required) {
      add(
        'error',
        'HIKUI_REQUIRED',
        'Hikui no esta instalado y se pidio --require.',
        'Clona Hikui-mcp al lado de este repo (../Hikui-mcp) o define las dos variables y vuelve a ejecutar.',
      );
    } else {
      add(
        'info',
        'HIKUI_ABSENT',
        'Hikui no esta instalado; es opcional y HikMCP funciona sin el.',
        'Si lo quieres para UI/evidencia: clona Hikui-mcp en ../Hikui-mcp, crea su venv con Playwright y ejecuta pnpm setup-clients --with-ui.',
      );
    }
    return { installed: false, required, ok: !checks.some((c) => c.severity === 'error'), paths: { py, srv }, checks };
  }

  add('ok', 'HIKUI_PATHS', 'Python y server.py de Hikui encontrados.');

  let pythonVersion = '';
  try {
    pythonVersion = run(py, ['--version']).replace(/^Python\s+/i, '');
    add('ok', 'HIKUI_PYTHON', `Python responde (${pythonVersion}).`);
  } catch (e) {
    add('error', 'HIKUI_PYTHON_BROKEN', `El Python de Hikui no se puede ejecutar: ${e.message}`, 'Borra y recrea el venv de Hikui, o apunta HIKROUTER_HIKUI_PYTHON al python correcto.');
  }

  let deps = '';
  try {
    deps = run(py, ['-c', 'import playwright, mcp; print("ok")']);
    add('ok', 'HIKUI_DEPS', 'Los modulos playwright y mcp se importan.');
  } catch (e) {
    add(
      'error',
      'HIKUI_DEPS_MISSING',
      `Faltan dependencias de Python en el venv de Hikui: ${e.message}`,
      'Activa el venv de Hikui e instala sus dependencias (pip install -r requirements.txt o el gestor que use el repo).',
    );
  }

  try {
    run(
      py,
      ['-c', 'from playwright.sync_api import sync_playwright; p=sync_playwright().start(); p.chromium.launch(headless=True).close(); p.stop(); print("ok")'],
      30000,
    );
    add('ok', 'HIKUI_CHROMIUM', 'Chromium de Playwright arranca en headless.');
  } catch (e) {
    add(
      'error',
      'HIKUI_CHROMIUM_MISSING',
      `Playwright no puede arrancar Chromium: ${e.message}`,
      `Ejecuta "${py} -m playwright install chromium" (y las dependencias del sistema si hace falta).`,
    );
  }

  const readonly = String(env.HIKUI_READONLY ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(readonly)) {
    add('info', 'HIKUI_READONLY', 'HIKUI_READONLY esta activo: las escrituras de alto nivel de Hikui quedan bloqueadas.');
  } else {
    add(
      'info',
      'HIKUI_WRITABLE',
      'HIKUI_READONLY no esta definido; Hikui puede escribir si el agente lo pide.',
      'Para uso de solo lectura, define HIKUI_READONLY=1 en la entrada del cliente. El driver UI de bajo nivel no esta cubierto por este gate.',
    );
  }

  return {
    installed: true,
    required,
    ok: !checks.some((c) => c.severity === 'error'),
    paths: { py, srv },
    pythonVersion,
    checks,
  };
}

export function renderHikui(report) {
  const lines = ['', 'Hikui check', '==========='];
  for (const c of report.checks) {
    lines.push('');
    lines.push(`[${SEVERITY_ICON[c.severity] ?? c.severity}] ${c.code}`);
    lines.push(`  ${c.message}`);
    if (c.fix) lines.push(`  -> ${c.fix}`);
  }
  lines.push('');
  lines.push('-'.repeat(50));
  const errors = report.checks.filter((c) => c.severity === 'error').length;
  lines.push(`${report.checks.length} checks - ${errors} error(s)`);
  if (report.installed) {
    lines.push('');
    lines.push('Para conectar el router:');
    lines.push(`  HIKROUTER_HIKUI_PYTHON="${report.paths.py}"`);
    lines.push(`  HIKROUTER_HIKUI_SERVER="${report.paths.srv}"`);
    lines.push('  HIKUI_READONLY=1');
    lines.push('');
    lines.push('Luego: pnpm setup-clients --with-ui --only <cliente>');
  }
  lines.push('');
  lines.push('Sin secretos: este informe se puede pegar en un ticket.');
  lines.push('');
  return lines.join('\n');
}

function parseArgs(argv) {
  const out = { json: false, require: false, help: false };
  for (const a of argv) {
    if (a === '--json') out.json = true;
    else if (a === '--require') out.require = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Opcion desconocida: ${a}`);
  }
  return out;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`hikui-check: ${e.message}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(`hikui-check - comprueba el hijo opcional Hikui (Python/Playwright)

Uso: pnpm hikui-check [--json] [--require]

  --json     salida JSON (para scripts/CI)
  --require  falla si Hikui no esta instalado (por defecto es opcional)
  --help     esta ayuda

Comprueba rutas, Python, los modulos playwright/mcp y que Chromium arranque.
No lee secretos ni contacta HikCentral.`);
    return;
  }
  const report = checkHikui({ require: opts.require });
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderHikui(report));
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
