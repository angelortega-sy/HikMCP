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
//   pnpm setup-clients                       interactive checkbox (needs a TTY)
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
// Checkbox prompt (raw-mode terminal, zero dependencies).
// ---------------------------------------------------------------------------
async function checkbox(question, options, initial = []) {
  if (!process.stdin.isTTY) throw new Error('no TTY: use --only a,b instead.');
  const selected = new Set(initial);
  let idx = 0;
  const lines = options.length + 1; // question (1) + one row per option
  process.stdout.write(`${question} (space to toggle, enter to confirm)\n`);
  const draw = (first) => {
    if (!first) process.stdout.write(`\x1B[${lines}A`);
    process.stdout.write(`\x1B[J`);
    options.forEach((o, i) => {
      const box = selected.has(o.id) ? '[x]' : '[ ]';
      const cur = i === idx ? '>' : ' ';
      process.stdout.write(`${cur} ${box} ${o.label}${o.hint ? ` — ${o.hint}` : ''}\n`);
    });
    process.stdout.write(`\x1B[?25l`);
  };
  const cleanup = () => {
    process.stdout.write(`\x1B[?25h`);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
  };
  return new Promise((resolvePromise, rejectPromise) => {
    draw(true);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const onData = (d) => {
      if (d === '\x03') { cleanup(); process.stdout.write('\n'); rejectPromise(new Error('aborted')); return; }
      if (d === '\x1b[A') idx = (idx + options.length - 1) % options.length;
      else if (d === '\x1b[B') idx = (idx + 1) % options.length;
      else if (d === ' ') { const id = options[idx].id; if (selected.has(id)) selected.delete(id); else selected.add(id); }
      else if (d === 'a') { for (const o of options) selected.add(o.id); }
      else if (d === 'n') selected.clear();
      else if (d === '\r' || d === '\n') {
        cleanup();
        process.stdout.write('\n');
        process.stdin.removeListener('data', onData);
        resolvePromise([...selected]);
        return;
      } else return;
      draw(false);
    };
    process.stdin.on('data', onData);
  });
}

async function yesNo(question, def) {
  if (!process.stdin.isTTY) return def;
  process.stdout.write(`${question} [${def ? 'Y/n' : 'y/N'}] `);
  return new Promise((resolvePromise) => {
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (d) => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      if (d === '\r' || d === '\n') resolvePromise(def);
      else resolvePromise(/^(y|Y)$/.test(d.trim()));
    };
    stdin.on('data', onData);
  });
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
  const eligible = CLIENTS;
  let ids;
  if (opts.only) {
    ids = opts.only;
  } else {
    try {
      ids = await checkbox('Where do you want the hikvision MCP?', eligible.map((c) => ({
        id: c.id,
        label: c.label,
        hint: c.kind === 'verify' ? 'already in repo, just checks' : c.kind === 'snippet' ? 'prints a snippet' : c.file(),
      })), ['cursor']);
    } catch (e) {
      console.error(`setup-clients: ${e.message}`);
      process.exit(2);
    }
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
  if (!readonly && !opts.yes && process.stdin.isTTY && ids.some((id) => id !== 'opencode')) {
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
