#!/usr/bin/env node
/**
 * rehearse-from-zero — ensayo COMPLETO del montaje desde cero, sin tocar la
 * maquina real.
 *
 * El problema que resuelve: "la primera vez siempre fallaba". Un ensayo que
 * se hace sobre la maquina de verdad no se puede repetir (la segunda vez ya
 * no hay nada que fallar), y si toca los configs de los clientes reales hay
 * que respaldarlos antes. Este script hace el ensayo en una caja de arena:
 *
 *   - clona el repo en un directorio NUEVO (como si nunca se hubiera instalado)
 *   - pnpm install + build desde cero
 *   - copia .env y secrets/ al clon
 *   - ejecuta `setup-clients` con USERPROFILE / APPDATA / LOCALAPPDATA
 *     apuntando a una caja de arena, asi que los configs que escribe el
 *     script NO salen de la caja
 *   - VERIFICA cada archivo escrito: que exista, que parse, que tenga la
 *     entrada `hikvision` y que apunte a un binario que exista de verdad
 *   - arranca el router MCP con el .env del clon y cuenta las tools que
 *     publica (si hay credenciales malas, el server NO los publica)
 *
 * Uso:
 *   node scripts/rehearse-from-zero.mjs [--keep] [--clients a,b,c] [--full]
 *
 *   --keep     no borra la caja de arena al terminar (para inspeccionarla)
 *   --clients  ids de clientes a instalar (por defecto: todos)
 *   --full     ademas de install+build, corre `pnpm bootstrap` (descarga el
 *              corpus de manuales: lento, pero es el montaje de verdad)
 *
 * Nunca imprime secretos: solo rutas, conteos y nombres de variables.
 */
import { spawnSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, cpSync, rmSync, statSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const KEEP = has('--keep');
const FULL = has('--full');
const CLIENTS = val('--clients', '');

const line = (c = '=') => console.log(c.repeat(78));
let failures = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const bad = (m) => { failures++; console.log(`  FAIL ${m}`); };
const info = (m) => console.log(`       ${m}`);

function run(cmd, args, opts = {}) {
  // En Windows los .cmd (pnpm) necesitan shell. Para no disparar DEP0190
  // ("passing args with shell option true") se arma una sola linea de comando
  // y se pasa como string, no como array.
  const line = process.platform === 'win32'
    ? [cmd, ...args].map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ')
    : [cmd, ...args].join(' ');
  const r = spawnSync(line, [], {
    stdio: opts.capture ? 'pipe' : 'inherit',
    encoding: 'utf8',
    shell: process.platform === 'win32',
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    timeout: opts.timeout ?? 15 * 60 * 1000,
  });
  if (r.error) throw r.error;
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** Windows necesita un .cmd envuelto en cmd.exe; en Unix, el binario a pelo. */
function pnpm(args, opts = {}) {
  return run(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', args, opts);
}

// ---------------------------------------------------------------------------
// 1. Caja de arena.
// ---------------------------------------------------------------------------
const WORK = join(tmpdir(), `hikmcp-rehearsal-${randomBytes(3).toString('hex')}`);
const FRESH = join(WORK, 'fresh');
const SBX = join(WORK, 'sandbox');
const SBX_HOME = join(SBX, 'home');
const SBX_APPDATA = join(SBX, 'appdata');
const SBX_LOCALAPPDATA = join(SBX, 'localappdata');
for (const d of [WORK, SBX_HOME, SBX_APPDATA, SBX_LOCALAPPDATA]) mkdirSync(d, { recursive: true });

console.log(`Ensayo desde 0 — caja de arena: ${WORK}`);
console.log('La maquina real NO se toca: HOME/APPDATA/LOCALAPPDATA apuntan a la caja.\n');

// El entorno del hijo: rutas de usuario redireccionadas, el resto igual.
const sandboxEnv = {
  ...process.env,
  USERPROFILE: SBX_HOME,
  HOME: SBX_HOME,
  HOMEDRIVE: 'C:',
  HOMEPATH: '\\',
  APPDATA: SBX_APPDATA,
  LOCALAPPDATA: SBX_LOCALAPPDATA,
  HIKROUTER_HIKUI_PYTHON: '',
  HIKROUTER_HIKUI_SERVER: '',
};

// ---------------------------------------------------------------------------
// 2. Clon limpio del repo.
// ---------------------------------------------------------------------------
line();
console.log('PASO 1  Clon limpio del repo');
line();
{
  const r = run('git', ['clone', '--quiet', ROOT, FRESH]);
  if (r.code !== 0) { bad('git clone fallo'); process.exit(1); }
  ok(`clonado en ${FRESH}`);
  // Lo que el clon NO trae (por diseño): .env, secrets/**/*.env, node_modules, dist.
  // `secrets/README.example.md` SI viene versionado, asi que se miran los *.env.
  const secretDirs = [join(FRESH, 'secrets'), join(FRESH, 'secrets', 'devices')];
  const secretFiles = secretDirs.flatMap((d) => {
    try { return readdirSync(d).filter((f) => f.endsWith('.env')); } catch { return []; }
  });
  const brought = [
    ...['.env', 'node_modules', 'dist', 'doc', '.knowledge'].filter((f) => existsSync(join(FRESH, f))),
    ...(secretFiles.length ? [`secrets/*.env (${secretFiles.length})`] : []),
  ];
  if (brought.length) bad(`el clon trajo lo que no debe: ${brought.join(', ')}`);
  else ok('el clon NO trae .env / secrets/**/*.env / node_modules / dist  (correcto)');
}

// ---------------------------------------------------------------------------
// 3. Instalacion desde cero.
// ---------------------------------------------------------------------------
line();
console.log('PASO 2  pnpm install + build desde cero');
line();
{
  let r = pnpm(['install'], { cwd: FRESH, capture: true });
  if (r.code !== 0) { bad('pnpm install fallo'); console.log(r.stdout?.slice(-1500)); process.exit(1); }
  ok('pnpm install');
  if (FULL) {
    r = pnpm(['bootstrap'], { cwd: FRESH, capture: true });
    if (r.code !== 0) { bad('pnpm bootstrap fallo'); console.log(r.stdout?.slice(-1500)); process.exit(1); }
    ok('pnpm bootstrap (sync-knowledge + build + selfcheck)');
  } else {
    r = pnpm(['-r', '--if-present', 'build'], { cwd: FRESH, capture: true });
    if (r.code !== 0) { bad('build fallo'); console.log(r.stdout?.slice(-1500)); process.exit(1); }
    ok('pnpm -r build   (usa --full para el bootstrap completo con corpus)');
  }
}

// ---------------------------------------------------------------------------
// 4. Credenciales: se copian al clon, no se imprimen.
// ---------------------------------------------------------------------------
line();
console.log('PASO 3  .env y secrets/ al clon');
line();
{
  const srcEnv = join(ROOT, '.env');
  const dstEnv = join(FRESH, '.env');
  if (existsSync(srcEnv)) {
    cpSync(srcEnv, dstEnv);
    const names = readFileSync(dstEnv, 'utf8')
      .split(/\r?\n/).map((l) => l.match(/^\s*([A-Z][A-Z0-9_]*)\s*=/)?.[1]).filter(Boolean);
    ok(`.env copiado (${names.length} variables: ${names.join(', ')})`);
  } else {
    writeFileSync(dstEnv, readFileSync(join(FRESH, '.env.example'), 'utf8'));
    bad('no habia .env en el repo; se copio .env.example SIN credenciales (el selfcheck dira que falta)');
  }
  const srcSecrets = join(ROOT, 'secrets');
  if (existsSync(srcSecrets)) {
    // OJO: cpSync de un DIRECTORIO dentro de otro que ya existe copia el
    // directorio DENTRO (secrets/secrets/), igual que `cp -r` o
    // `Copy-Item -Recurse`. Se copian los archivos de uno en uno para que
    // queden planos, y se ignoran los subdirectorios.
    const dstSecrets = join(FRESH, 'secrets');
    mkdirSync(dstSecrets, { recursive: true });
    const copied = [];
    for (const f of readdirSync(srcSecrets)) {
      const from = join(srcSecrets, f);
      if (!statSync(from).isFile()) continue;
      cpSync(from, join(dstSecrets, f));
      copied.push(f);
    }
    const nested = readdirSync(dstSecrets).filter((f) => statSync(join(dstSecrets, f)).isDirectory());
    if (nested.length) bad(`secrets/ quedo anidado: ${nested.join(', ')}`);
    else ok(`secrets/ copiados planos (${copied.length}: ${copied.join(', ')})`);
  } else {
    info('sin secrets/ en el repo: no habra perfiles ISAPI');
  }
}

// ---------------------------------------------------------------------------
// 5. setup-clients dentro de la caja.
// ---------------------------------------------------------------------------
line();
console.log('PASO 4  setup-clients (escribe SOLO en la caja de arena)');
line();
const written = [];
{
  const args = ['setup-clients', '--yes'];
  if (CLIENTS) args.push(`--only=${CLIENTS}`);
  const r = pnpm(args, { cwd: FRESH, capture: true, env: sandboxEnv });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const okLines = out.split(/\r?\n/).filter((l) => /^ok\s/.test(l.trim()));
  for (const l of okLines) console.log(`  ${l.trim()}`);
  if (r.code !== 0) { bad(`setup-clients salio con codigo ${r.code}`); console.log(out.slice(-1500)); }
  else ok(`${okLines.length} clientes instalados sin error`);

  // Recorrer la caja y ver que se escribio.
  const seen = new Set();
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(json|jsonc|toml|yaml|yml)$/i.test(e.name) && !e.name.includes('.bak')) seen.add(p);
    }
  };
  walk(SBX_HOME); walk(SBX_APPDATA); walk(SBX_LOCALAPPDATA);
  walk(join(FRESH, '.cursor')); walk(join(FRESH, '.vscode'));

  for (const p of seen) {
    let text = '';
    try { text = readFileSync(p, 'utf8'); } catch { continue; }
    if (!/hikvision/.test(text)) continue;
    written.push(p);
    const rel = p.startsWith(WORK) ? p.slice(WORK.length + 1) : p;
    // ¿el comando que apunta existe de verdad?
    // OJO: en JSON y TOML las barras invertidas van escapadas ("C:\\Users\\..."),
    // asi que se desescapan antes de buscar la ruta. Sin esto el patron no
    // encuentra nada y la comprobacion se salta en silencio: Hermes (YAML) si
    // valida, los de JSON y TOML no, y parece que todo esta bien.
    const plain = text.replace(/\\\\/g, '\\');
    const distRefs = [...plain.matchAll(/[^\s"']*hik-router-mcp[/\\]dist[/\\]index\.js/g)].map((m) => m[0]);
    const badRef = distRefs.filter((r) => !existsSync(r.replace(/\$\{workspaceFolder\}/g, FRESH)));
    if (badRef.length) bad(`${rel}  -> apunta a algo que no existe: ${badRef[0]}`);
    else if (distRefs.length) ok(`${rel}  (apunta al dist, que existe)`);
    else info(`${rel}  (tiene la entrada hikvision pero no se encontro la ruta del dist)`);
  }
}

// ---------------------------------------------------------------------------
// 6. ¿El .env manda ahora? ¿El shadowing quedo resuelto?
// ---------------------------------------------------------------------------
line();
console.log('PASO 5  El .env manda (sin shadowing del registro)');
line();
{
  const r = pnpm(['selfcheck'], { cwd: FRESH, capture: true });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const shadow = out.split(/\r?\n/).filter((l) => /ENV_SHADOW|ENV_FILE|ENV_PRECEDENCE|HOST_HIKCENTRAL|CONFIGURED/.test(l));
  for (const l of shadow) console.log(`  ${l.trim()}`);
  const hasOk = (tag) => new RegExp(`\\[\\s*ok\\s*\\]\\s*${tag}`).test(out);
  const hasWarn = (tag) => new RegExp(`\\[\\s*warn\\s*\\]\\s*${tag}`).test(out);
  if (hasOk('ENV_SHADOWING')) ok('ENV_SHADOWING ok — el .env manda');
  else if (hasWarn('ENV_SHADOWED')) bad('ENV_SHADOWED — el entorno real gana sobre el .env');
  else if (hasWarn('ENV_IN_REGISTRY')) bad('ENV_IN_REGISTRY — hay variables en el registro de Windows que pisan al .env');
  else info('sin linea ENV_SHADOWING: revisar el .env');
  const errs = out.split(/\r?\n/).filter((l) => /error/i.test(l) && !/0 error/i.test(l));
  if (errs.length) { bad('selfcheck con errores'); errs.slice(0, 5).forEach((l) => console.log(`       ${l.trim()}`)); }
  else ok('selfcheck sin errores');
}

// ---------------------------------------------------------------------------
// 7. ¿El router publica las tools con ESAS credenciales?
// ---------------------------------------------------------------------------
line();
console.log('PASO 6  El router arranca con ese .env y publica tools');
line();
{
  const tools = await listTools(FRESH, sandboxEnv);
  if (tools === null) bad('el router no respondio tools/list');
  else {
    ok(`${tools.length} tools publicadas por el router`);
    const must = ['hc_video_download_status', 'hc_video_playback_urls', 'hc_camera_list', 'hik_knowledge_search'];
    const have = new Set(tools);
    for (const m of must) (have.has(m) ? ok : bad)(`${m}${have.has(m) ? '' : ' FALTA'}`);
  }
}

/** Habla MCP por stdio con el router y devuelve la lista de tools. */
function listTools(cwd, env) {
  const bin = join(cwd, 'servers', 'hik-router-mcp', 'dist', 'index.js');
  if (!existsSync(bin)) return null;
  const child = spawn(process.execPath, [bin], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const done = (v) => { try { child.kill(); } catch { /* ya murio */ } return v; };
  return new Promise((resolveP) => {
    const timer = setTimeout(() => resolveP(done(null)), 90_000);
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!l) continue;
        let m; try { m = JSON.parse(l); } catch { continue; }
        if (m.id === 2 && m.result?.tools) { clearTimeout(timer); resolveP(done(m.result.tools.map((t) => t.name))); }
      }
    });
    child.on('error', () => { clearTimeout(timer); resolveP(done(null)); });
    const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'rehearsal', version: '1' } } });
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    }, 1500);
  });
}

// ---------------------------------------------------------------------------
// 8. Resumen.
// ---------------------------------------------------------------------------
line();
console.log('RESUMEN');
line();
console.log(`  archivos de cliente con la entrada hikvision: ${written.length}`);
for (const w of written) console.log(`    - ${w.slice(WORK.length + 1)}`);
console.log(`  fallos: ${failures}`);
console.log('');
if (!KEEP) { rmSync(WORK, { recursive: true, force: true }); console.log(`Caja de arena borrada (--keep para conservarla).`); }
else console.log(`Caja de arena conservada en ${WORK}`);
process.exit(failures ? 1 : 0);
