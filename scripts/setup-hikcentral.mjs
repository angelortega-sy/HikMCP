#!/usr/bin/env node
// setup-hikcentral — instalador guiado de HikMCP para quien no programa.
//
// Un solo comando: `pnpm setup-hikcentral`. El guion va preguntando paso a paso
// que se quiere configurar y lanza las herramientas que YA existen
// (add-device.mjs, setup-clients.mjs) como subproceso, asi que la logica de
// credenciales no se duplica aqui ni se toca ningun script existente.
//
// En CADA paso, ENTER = saltar. El que no usa Hik-Partner Pro, o no tiene un
// equipo ISAPI, o no quiere tocar los clientes ahora: pulsa ENTER y sigue.
//
// Uso:
//   pnpm setup-hikcentral                      guiado (interactivo)
//   pnpm setup-hikcentral --steps central,clients   solo esos pasos, sin preguntar
//   pnpm setup-hikcentral --yes                todos los pasos, sin preguntar
//   pnpm setup-hikcentral --dry                no ejecuta nada: solo enseña el guion
//
// Exit 0 = todo bien. Exit 1 = un paso fallo. Exit 2 = no hay TTY y no se
// pasaron flags (no se puede preguntar nada).
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const DIST = join(ROOT, 'servers', 'hik-router-mcp', 'dist', 'index.js');
const DOTENV = join(ROOT, '.env');
const SECRETS = join(ROOT, 'secrets');

/** Los pasos, en orden. `envKeys` dice que tiene que existir el .env para darlo por hecho. */
export const STEPS = [
  {
    id: 'central',
    label: 'HikCentral Professional',
    what: 'El servidor de video: sin esto no hay camaras, ni playback, ni downloading.',
    args: ['scripts/add-device.mjs', '--central', '--alias', 'default'],
    envKeys: ['HIKCENTRAL_HOST', 'HIKCENTRAL_APPKEY', 'HIKCENTRAL_APPSECRET'],
  },
  {
    id: 'hpp',
    label: 'Hik-Partner Pro',
    what: 'La nube de partners Hikvision. Solo si tienes una cuenta de partner.',
    args: ['scripts/add-device.mjs', '--hpp'],
    envKeys: ['HPP_APP_KEY', 'HPP_APP_SECRET'],
  },
  {
    id: 'hkc',
    label: 'Hik-Connect for Teams',
    what: 'Areas y control de acceso. Solo si lo usas.',
    args: ['scripts/add-device.mjs', '--hkc'],
    envKeys: ['HIKCONNECT_APP_KEY', 'HIKCONNECT_SECRET_KEY'],
  },
  {
    id: 'device',
    label: 'Un equipo (NVR o camara)',
    what: 'Acceso directo al grabador por ISAPI: disco, firmware, canales.',
    args: ['scripts/add-device.mjs'],
    envKeys: null, // se mira secrets/
  },
  {
    id: 'clients',
    label: 'Los clientes MCP',
    what: 'Claude, Cursor, OpenCode, Hermes... La guia es docs/INSTALACION.md. En el paso interactivo puedes elegir el perfil operador.',
    args: ['scripts/setup-clients.mjs'],
    envKeys: null,
  },
  {
    id: 'manuales',
    label: 'Los manuales (corpus de busqueda)',
    what: 'Descarga los PDF de Drive (~470 MB) y los convierte en el indice de busqueda. Tarda varios minutos; sin esto no hay citas ni catalogos.',
    args: ['scripts/sync-knowledge.mjs'],
    envKeys: null, // se mira .knowledge/manifest.json
  },
];

/**
 * Que quiere decir la respuesta del usuario. ENTER = saltar, que es lo que
 * hace el que no usa esa tecnologia. Cualquier cosa que no sea un si claro
 * tambien cuenta como saltar: ante la duda, no se configura nada.
 */
export function parseAnswer(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '') return 'skip';
  if (['s', 'si', 'sí', 'y', 'yes', '1'].includes(s)) return 'yes';
  if (['n', 'no', '0'].includes(s)) return 'no';
  return 'skip';
}

/** Claves definidas en el .env (nombres, nunca valores). */
export function envKeys(file = DOTENV) {
  if (!existsSync(file)) return new Set();
  const out = new Set();
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m) out.add(m[1]);
  }
  return out;
}

/** Alias de equipo ya guardados en secrets/. */
export function deviceProfiles(dir = SECRETS) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.env'));
}

/** Si ya hay corpus ingestato (.knowledge/manifest.json existe). */
export function hasCorpus(dir = join(ROOT, '.knowledge')) {
  return existsSync(join(dir, 'manifest.json'));
}

/** Peso en bytes de un directorio (0 si no existe). */
export function dirSizeBytes(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    try {
      total += e.isDirectory() ? dirSizeBytes(p) : statSync(p).size;
    } catch { /* carrera con otro proceso: se ignora */ }
  }
  return total;
}

/** 466_000_000 -> "466 MB". */
export function formatSize(bytes) {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

/** Si un paso ya tiene credenciales, para no preguntar por algo que ya esta. */
export function isConfigured(step, { keys = envKeys(), profiles = deviceProfiles(), corpus = hasCorpus() } = {}) {
  if (step.id === 'device') return profiles.length > 0;
  if (step.id === 'manuales') return corpus;
  if (step.id === 'clients') return false; // no hay forma fiable de saberlo
  if (!step.envKeys) return false;
  return step.envKeys.every((k) => keys.has(k));
}

/**
 * El guion: pregunta, y lanza lo que el usuario acepto. `ask` y `run` se
 * inyectan para poder probarlo sin spawnar nada.
 *
 * ask(step) -> 'yes' | 'no' | 'skip'
 * run(step) -> { ok: boolean, code: number }
 */
export async function runWizard({
  steps = STEPS,
  ask,
  run,
  onMenu,
  onQuestion,
  onResult,
  onSkip,
} = {}) {
  const results = [];
  for (const [i, step] of steps.entries()) {
    const n = i + 1;
    onQuestion?.(step, n, steps.length);
    const answer = await ask(step);
    if (answer !== 'yes') {
      results.push({ id: step.id, label: step.label, status: 'skipped' });
      onSkip?.(step, answer);
      continue;
    }
    const r = (await run(step)) ?? { ok: false, code: 1 };
    results.push({ id: step.id, label: step.label, status: r.ok ? 'done' : 'failed', code: r.code });
    onResult?.(step, r);
  }
  return results;
}

/** Una linea de resumen por paso. */
export function summarize(results) {
  const mark = { done: '[ ok ]', skipped: '[ -- ]', failed: '[FALLO]' };
  return results.map((r) => `${mark[r.status] ?? '[ ?? ]'} ${r.label}`).join('\n');
}

// ---------------------------------------------------------------- interactivo

function askQuestion(text) {
  return new Promise((res) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      rl.close();
      res(v);
    };
    rl.on('close', () => finish(''));
    rl.question(text, (a) => finish(a));
  });
}

function runNode(args, { capture = false } = {}) {
  process.stdin.pause();
  const r = spawnSync(process.execPath, args, {
    stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  });
  process.stdin.resume();
  return r;
}

function line(char = '─', n = 58) {
  return char.repeat(n);
}

function banner() {
  console.log('');
  console.log(line('═'));
  console.log('  HikMCP · instalador guiado');
  console.log(line('═'));
  console.log('');
  console.log('  Vamos a configurarlo paso a paso.');
  console.log('  En cada paso puedes pulsar ENTER para saltarlo, si no lo usas');
  console.log('  o no lo tienes. No pasa nada por saltarlos.');
  console.log('');
  console.log('  Lo que hay para configurar:');
  for (const [i, s] of STEPS.entries()) {
    const done = isConfigured(s);
    console.log(`    ${i + 1}. ${s.label}${done ? '  (ya configurado)' : ''}`);
    console.log(`       ${s.what}`);
  }
  console.log('');
}

function preflight(log) {
  if (existsSync(DIST)) {
    log('  [ ok ] El servidor MCP ya esta compilado.');
    return true;
  }
  log('  [!! ] Falta compilar el servidor MCP. Intentando...');
  const r = spawnSync('pnpm -r --if-present build', { stdio: 'inherit', shell: true });
  if (r.status === 0 && existsSync(DIST)) {
    log('  [ ok ] Compilado.');
    return true;
  }
  log('  [FALLO] No se pudo compilar. Revisa que node y pnpm esten instalados.');
  return false;
}

/**
 * Despues de la ingesta: los PDF de doc/ ya estan convertidos a texto en
 * .knowledge/ y pineados en knowledge.lock.json, asi que son regenerables
 * con `pnpm sync-knowledge`. Se pregunta si se conservan, diciendo cuanto
 * se liberaria. Solo borra con un "no" explicito; ante la duda se conserva.
 * Devuelve 'kept' | 'deleted' | 'skipped'.
 */
export function maybePrunePdfs({ docDir = join(ROOT, 'doc'), ask, dry = false } = {}) {
  const bytes = dirSizeBytes(docDir);
  if (!bytes) return Promise.resolve('skipped');
  if (dry) {
    console.log(`  -> (ensayo) preguntaria: conservar los PDF de doc/ (${formatSize(bytes)})?`);
    return Promise.resolve('skipped');
  }
  return ask().then((answer) => {
    if (parseAnswer(answer) !== 'no') {
      console.log(`  -> PDF conservados en doc/ (${formatSize(bytes)}).`);
      return 'kept';
    }
    rmSync(docDir, { recursive: true, force: true });
    console.log(`  -> PDF borrados: ${formatSize(bytes)} liberados. Se regeneran con pnpm sync-knowledge.`);
    return 'deleted';
  });
}

function verification(log) {
  const r = runNode([join('scripts', 'doctor.mjs')], { capture: true });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  process.stdout.write(out);
  const errors = (out.match(/\[error\]/g) ?? []).length;
  const warns = (out.match(/\[warn\]/g) ?? []).length;
  log('');
  log(`  Verificacion: ${errors} error(es), ${warns} aviso(s).`);
  return errors === 0;
}

function nextSteps(log, results) {
  const failed = results.filter((r) => r.status === 'failed');
  const done = results.filter((r) => r.status === 'done');
  log(line('═'));
  log('  Resumen');
  log(line('═'));
  log(summarize(results));
  log('');
  if (!done.length) {
    log('  No se configuro nada. Cuando quieras, otra vez:');
    log('    pnpm setup-hikcentral');
    log('');
    return;
  }
  log('  Ahora, en este orden:');
  log('');
  log('    1. Cierra las apps de escritorio (Claude, Cursor, OpenCode, Codex, Hermes)');
  log('       y vuelve a abrirlas: leen la configuracion al arrancar.');
  log('    2. Reinicia el servicio MCP:');
  log('         opencode service restart');
  log('    3. Comprueba que todo esta bien:');
  log('         pnpm selfcheck');
  log('');
  if (failed.length) {
    log(`  Fallaron: ${failed.map((f) => f.label).join(', ')}.`);
    log('  Repite solo ese paso con:');
    for (const f of failed) {
      const step = STEPS.find((s) => s.id === f.id);
      if (step) log(`    pnpm add-device ${step.args.slice(1).join(' ')}`.trim());
    }
    log('');
  }
}

function parseArgs(argv) {
  const o = { steps: null, yes: false, dry: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes' || a === '-y') o.yes = true;
    else if (a === '--dry') o.dry = true;
    else if (a === '--steps') o.steps = String(argv[++i] ?? '').split(/[,\s]+/).filter(Boolean);
    else if (a.startsWith('--steps=')) o.steps = a.slice('--steps='.length).split(/[,\s]+/).filter(Boolean);
  }
  return o;
}

async function main() {
  const argv = process.argv.slice(2);
  const o = parseArgs(argv);
  const known = new Set(STEPS.map((s) => s.id));
  if (o.steps) {
    const bad = o.steps.filter((s) => !known.has(s));
    if (bad.length) {
      console.error(`setup-hikcentral: paso(s) desconocido(s): ${bad.join(' ')} (conocidos: ${[...known].join(', ')})`);
      process.exit(2);
    }
  }
  if (!o.steps && !o.yes && !o.dry && !process.stdin.isTTY) {
    console.error('setup-hikcentral: hace falta una terminal para preguntar. Usa --yes o --steps central,clients.');
    process.exit(2);
  }

  banner();
  if (!preflight((m) => console.log(m))) process.exit(1);

  const selected = o.steps ? STEPS.filter((s) => o.steps.includes(s.id)) : STEPS;

  const results = await runWizard({
    steps: selected,
    ask: async (step) => {
      if (o.yes || o.steps) return 'yes';
      const done = isConfigured(step);
      console.log('');
      console.log(line());
      console.log(`  ${step.label}`);
      console.log(`  ${step.what}`);
      if (done) console.log('  Ya hay credenciales guardadas; si entras, las va a volver a pedir.');
      console.log(line());
      const answer = await askQuestion('  ¿Lo configuramos ahora? [s/N] ');
      return parseAnswer(answer);
    },
    run: async (step) => {
      if (o.dry) {
        console.log(`  -> (ensayo) haria: node ${step.args.join(' ')}`);
        return { ok: true, code: 0 };
      }
      const r = runNode(step.args);
      return { ok: r.status === 0, code: r.status ?? 1 };
    },
    onSkip: (step, answer) => {
      console.log(`  -> Saltado${answer === 'no' ? ' (dijiste que no)' : ''}.`);
    },
    onResult: (step, r) => {
      console.log(r.ok ? `  -> ${step.label}: listo.` : `  -> ${step.label}: fallo (codigo ${r.code}).`);
    },
  });

  console.log('');
  verification((m) => console.log(m));
  if (o.dry) {
    await maybePrunePdfs({ dry: true });
  } else if (process.stdin.isTTY && !o.yes) {
    console.log('');
    console.log(line());
    console.log('  Los PDF de doc/ ya estan ingestados en .knowledge/.');
    await maybePrunePdfs({
      ask: () => askQuestion('  ¿Los conservo en disco? [s/N] '),
    });
  } else if (!o.yes) {
    console.log('');
    console.log('  (Sin terminal: los PDF de doc/ se conservan. Borrarlos es seguro tras la ingesta: pnpm sync-knowledge los regenera.)');
  }
  nextSteps((m) => console.log(m), results);
  process.exit(results.some((r) => r.status === 'failed') ? 1 : 0);
}

// El entry point solo cuando se ejecuta este fichero; importado desde un test
// no debe arrancar nada.
const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  main().catch((e) => {
    console.error(`setup-hikcentral: ${e?.message ?? e}`);
    process.exit(1);
  });
}
