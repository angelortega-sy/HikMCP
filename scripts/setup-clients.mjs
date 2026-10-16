#!/usr/bin/env node
// setup-clients — install the hikvision umbrella into your MCP clients.
//
// The umbrella is one stdio server (`node servers/hik-router-mcp/dist/index.js`
// with cwd = repo root). Every MCP client launches it the same way; what
// differs is WHERE each client keeps its config file and in which format.
// This script asks (checkbox, space to toggle) and merges the entry in,
// backing up every file it touches (<file>.bak). It never writes secrets:
// credentials keep living in the repo root .env / secrets/<alias>.env, and
// the entry only points at them through explicit *_ENV_FILE paths (absolute,
// so clients without a `cwd` field — Claude Desktop — work too).
//
// Usage:
//   pnpm setup-clients                       interactive (numbered, pipe-friendly)
//   pnpm setup-clients --only claude,cursor   non-interactive
//   pnpm setup-clients --readonly             write clients with *_READONLY=1
//   pnpm setup-clients --with-ui | --no-ui    include/skip the hikui fallback
//   pnpm setup-clients --yes                  assume defaults, no questions
// Exit 2 = bad args or no TTY without --only.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const DIST = join(ROOT, 'servers', 'hik-router-mcp', 'dist', 'index.js');
const DOTENV = join(ROOT, '.env');

// The hikui (Python/Playwright) fallback lives in the other repo. Offer it
// only when both paths exist on this machine.
const HIKUI_PY = 'C:\\Users\\angel\\Documents\\Hikui-mcp\\backend\\venv\\Scripts\\python.exe';
const HIKUI_SERVER = 'C:\\Users\\angel\\Documents\\Hikui-mcp\\servers\\hikui\\server.py';
const uiAvailable = existsSync(HIKUI_PY) && existsSync(HIKUI_SERVER);

function home(...parts) {
  return join(homedir(), ...parts);
}

function claudeFile() {
  if (process.platform === 'win32') {
    const base = process.env.APPDATA ?? home('AppData', 'Roaming');
    return join(base, 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'darwin') {
    return home('Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  return home('.config', 'Claude', 'claude_desktop_config.json');
}

/** The entry every JSON client gets. Claude Desktop has no `cwd` field, so it
 *  is omitted there (args are absolute anyway); the *_ENV_FILE paths carry
 *  the repo location instead. */
function jsonEntry({ cwd, readonly, withUi }) {
  const env = {
    HIKCENTRAL_TIMEOUT_MS: '60000',
    HIKDEVICE_TIMEOUT_MS: '10000',
    HIKCENTRAL_ENV_FILE: DOTENV,
    HPP_ENV_FILE: DOTENV,
    HIKDEVICE_ENV_FILE: DOTENV,
  };
  if (readonly) {
    env.HIKCENTRAL_READONLY = '1';
    env.HPP_READONLY = '1';
    env.HIKDEVICE_READONLY = '1';
  }
  if (withUi) {
    env.HIKROUTER_HIKUI_PYTHON = HIKUI_PY;
    env.HIKROUTER_HIKUI_SERVER = HIKUI_SERVER;
  }
  const entry = { command: 'node', args: [DIST], env };
  if (cwd) entry.cwd = ROOT;
  return entry;
}

const CLIENTS = [
  {
    id: 'claude',
    label: 'Claude Desktop',
    file: () => claudeFile(),
    kind: 'json',
    restart: 'Quit and reopen Claude Desktop.',
    build: (o) => jsonEntry({ ...o, cwd: false }),
  },
  {
    id: 'cursor',
    label: 'Cursor',
    file: () => home('.cursor', 'mcp.json'),
    kind: 'json',
    restart: 'Settings → MCP → refresh (or restart Cursor).',
    build: (o) => jsonEntry({ ...o, cwd: true }),
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    file: () => home('.codex', 'config.toml'),
    kind: 'toml',
    restart: 'Restart the codex session.',
    build: (o) => {
      const e = jsonEntry({ ...o, cwd: true });
      const lines = ['[mcp_servers.hikvision]', `command = ${JSON.stringify(e.command)}`];
      lines.push(`args = ${JSON.stringify(e.args)}`, `cwd = ${JSON.stringify(e.cwd)}`, '', '[mcp_servers.hikvision.env]');
      for (const [k, v] of Object.entries(e.env)) lines.push(`${k} = ${JSON.stringify(v)}`);
      return lines.join('\n') + '\n';
    },
  },
  {
    id: 'opencode',
    label: 'OpenCode (this repo)',
    file: () => join(ROOT, 'opencode.jsonc'),
    kind: 'verify',
    restart: 'opencode service restart from the repo root after any pnpm build.',
  },
  {
    id: 'hermes',
    label: 'Hermes / other',
    file: () => null,
    kind: 'snippet',
    restart: 'Paste the snippet into your client and restart it.',
  },
];

// ---------------------------------------------------------------------------
// Prompts: two paths.
//
//  1. @clack/prompts — the arrow / space / enter UI, the same library `npx
//     skills` uses. It is a root devDependency, loaded lazily so the script
//     still runs when it is missing (a vendored copy, a stripped install).
//  2. Line-based numbered prompts — used when stdin is not a TTY (pipes, CI,
//     the tests) or when clack is absent. Zero dependencies, works everywhere.
//
// Both paths return the same thing, so nothing downstream cares which ran.
// ---------------------------------------------------------------------------
let clackPromise;
function loadClack() {
  clackPromise ??= import('@clack/prompts').catch(() => null);
  return clackPromise;
}

// The fallback's line reader: stdin arrives in arbitrary chunks, so leftover
// lines must survive for the next question (a fresh buffer per readLine would
// swallow piped answers meant for later prompts).
const lineState = { buf: '', queue: [], waiters: [], ended: false, attached: false };
function ensureStdin() {
  if (lineState.attached) return;
  lineState.attached = true;
  const stdin = process.stdin;
  stdin.setEncoding('utf8');
  stdin.resume();
  stdin.on('data', (d) => {
    lineState.buf += d;
    let i;
    while ((i = lineState.buf.indexOf('\n')) >= 0) {
      const line = lineState.buf.slice(0, i).replace(/\r$/, '');
      lineState.buf = lineState.buf.slice(i + 1);
      const w = lineState.waiters.shift();
      if (w) w(line);
      else lineState.queue.push(line);
    }
  });
  stdin.on('end', () => {
    lineState.ended = true;
    let w;
    while ((w = lineState.waiters.shift())) w(lineState.buf.replace(/\r$/, ''));
  });
}
function readLine(prompt) {
  return new Promise((resolvePromise) => {
    process.stdout.write(prompt);
    ensureStdin();
    if (lineState.queue.length) {
      resolvePromise(lineState.queue.shift());
      return;
    }
    if (lineState.ended) {
      const rest = lineState.buf.replace(/\r$/, '');
      lineState.buf = '';
      resolvePromise(rest);
      return;
    }
    lineState.waiters.push(resolvePromise);
  });
}

async function pickClientsLines() {
  console.log('Where do you want the hikvision MCP?');
  CLIENTS.forEach((c, i) => {
    const hint = c.kind === 'verify' ? 'already in repo, just checks'
      : c.kind === 'snippet' ? 'prints a snippet' : c.file();
    console.log(`  ${i + 1}) ${c.label} — ${hint}`);
  });
  const line = (await readLine(`elige [1-${CLIENTS.length}, coma, 'todas', enter=cursor] > `)).trim().toLowerCase();
  if (!line) return ['cursor'];
  if (['todas', 'todas', 'all', 'todo', '*'].includes(line)) return CLIENTS.map((c) => c.id);
  const ids = [];
  for (const part of line.split(/[,\s]+/).filter(Boolean)) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 1 || n > CLIENTS.length) {
      console.error(`setup-clients: ${part} is not between 1 and ${CLIENTS.length}.`);
      process.exit(2);
    }
    ids.push(CLIENTS[n - 1].id);
  }
  return [...new Set(ids)];
}

// The pretty selector. Space toggles, arrows move, enter submits.
async function pickClients() {
  const clack = process.stdin.isTTY ? await loadClack() : null;
  if (!clack) return pickClientsLines();
  clack.intro('hikvision MCP installer');
  const chosen = await clack.multiselect({
    message: 'Where do you want the hikvision MCP?',
    options: CLIENTS.map((c) => ({
      value: c.id,
      label: c.label,
      hint: c.kind === 'verify' ? 'already in repo, just checks'
        : c.kind === 'snippet' ? 'prints a snippet' : c.file(),
    })),
    initialValues: ['cursor'],
    required: false,
  });
  if (clack.isCancel(chosen)) { clack.cancel('setup-clients: aborted.'); process.exit(2); }
  return chosen;
}

async function yesNoLines(question, def) {
  const line = (await readLine(`${question} [${def ? 'Y/n' : 'y/N'}] `)).trim().toLowerCase();
  if (!line) return def;
  return ['y', 's', 'si', 'sí', 'yes'].includes(line);
}

async function yesNo(question, def) {
  const clack = process.stdin.isTTY ? await loadClack() : null;
  if (!clack) return yesNoLines(question, def);
  const v = await clack.confirm({ message: question, initialValue: def });
  if (clack.isCancel(v)) { clack.cancel('setup-clients: aborted.'); process.exit(2); }
  return v === true;
}

// ---------------------------------------------------------------------------
// Writers: merge, never overwrite; .bak before touching anything.
// ---------------------------------------------------------------------------
function backup(file) {
  if (existsSync(file)) writeFileSync(`${file}.bak`, readFileSync(file));
}

function installJson(client, entry) {
  const file = client.file();
  mkdirSync(dirname(file), { recursive: true });
  let cfg = {};
  if (existsSync(file)) {
    try {
      cfg = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      return { ok: false, note: `exists but is not valid JSON (${e.message}); left untouched.` };
    }
    if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) {
      return { ok: false, note: 'exists but is not a JSON object; left untouched.' };
    }
  }
  backup(file);
  cfg.mcpServers = { ...(cfg.mcpServers ?? {}), hikvision: entry };
  writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
  return { ok: true, note: file };
}

function installToml(client, block) {
  const file = client.file();
  mkdirSync(dirname(file), { recursive: true });
  const cur = existsSync(file) ? readFileSync(file, 'utf8') : null;
  if (cur !== null && cur.includes('[mcp_servers.hikvision]')) {
    return { ok: false, note: 'already has [mcp_servers.hikvision]; left untouched.' };
  }
  backup(file);
  const prefix = cur === null
    ? '# Codex MCP servers. Managed partly by hikmcp setup-clients.\n\n'
    : (cur.endsWith('\n') ? '' : '\n');
  writeFileSync(file, `${cur ?? ''}${prefix}${block}`);
  return { ok: true, note: file };
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------
function help() {
  return `setup-clients — install the hikvision umbrella into your MCP clients.

Usage:
  pnpm setup-clients [--only claude,cursor] [--readonly] [--with-ui|--no-ui] [--yes]

  --only IDS     non-interactive: comma-separated client ids
  --readonly     write clients with *_READONLY=1 (agents that act on their own)
  --with-ui      include the hikui (Python/UI) fallback child
  --no-ui        skip it (default unless --yes with --with-ui)
  --yes          assume defaults, skip questions (needs --only without a TTY)
Clients: ${CLIENTS.map((c) => c.id).join(', ')}. Every file touched gets a .bak.`;
}

function parseArgs(argv) {
  const o = { only: null, readonly: false, withUi: null, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { console.log(help()); process.exit(0); }
    else if (a === '--only') o.only = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--readonly') o.readonly = true;
    else if (a === '--with-ui') o.withUi = true;
    else if (a === '--no-ui') o.withUi = false;
    else if (a === '--yes') o.yes = true;
    else { console.error(`setup-clients: unknown arg ${a}\n${help()}`); process.exit(2); }
  }
  if (o.only) {
    const known = new Set(CLIENTS.map((c) => c.id));
    const bad = o.only.filter((id) => !known.has(id));
    if (bad.length) { console.error(`setup-clients: unknown client(s): ${bad.join(', ')} (known: ${[...known].join(', ')})`); process.exit(2); }
  }
  return o;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(DIST)) {
    console.error(`setup-clients: router dist missing (${DIST}): run \`pnpm -r --if-present build\` first.`);
    process.exit(1);
  }
  let ids;
  if (opts.only) {
    ids = opts.only;
  } else {
    ids = await pickClients();
  }
  if (!ids.length) { console.log('setup-clients: nothing selected.'); return; }

  let withUi = opts.withUi;
  if (withUi === null) {
    if (!uiAvailable) {
      withUi = false;
    } else if (opts.yes) {
      withUi = false;
    } else {
      withUi = await yesNo('Include the hikui (Python/UI) fallback child?', false);
    }
  }
  if (withUi && !uiAvailable) {
    console.error('setup-clients: --with-ui but the hikui venv/server was not found on this machine; continuing without it.');
    withUi = false;
  }
  let readonly = opts.readonly;
  if (!readonly && !opts.yes && ids.some((id) => id !== 'opencode')) {
    readonly = await yesNo('Install read-only (*_READONLY=1)? Recommended for agents that act on their own.', false);
  }

  const buildOpts = { readonly, withUi };
  for (const id of ids) {
    const c = CLIENTS.find((x) => x.id === id);
    if (c.kind === 'verify') {
      const text = existsSync(c.file()) ? readFileSync(c.file(), 'utf8') : '';
      console.log(text.includes('"hikvision"') ? `ok   ${c.label}: entry present in the repo config.` : `WARN ${c.label}: no hikvision entry in ${c.file()}.`);
      continue;
    }
    if (c.kind === 'snippet') {
      console.log(`--- ${c.label} snippet (command + args + cwd + env) ---`);
      console.log(JSON.stringify(jsonEntry({ ...buildOpts, cwd: true }), null, 2));
      console.log(`--- ${c.restart}`);
      continue;
    }
    const res = c.kind === 'toml' ? installToml(c, c.build(buildOpts)) : installJson(c, c.build(buildOpts));
    console.log(`${res.ok ? 'ok  ' : 'SKIP'} ${c.label}: ${res.note}`);
    if (res.ok) console.log(`      ${c.restart}`);
  }
  console.log('Done. Moving this repo requires re-running setup-clients (paths are absolute).');
}

await main();
