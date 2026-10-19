#!/usr/bin/env node
// setup-clients — install the hikvision umbrella into your MCP clients.
//
// The umbrella is one stdio server (`node servers/hik-router-mcp/dist/index.js`
// with cwd = repo root). Every MCP client launches it the same way; what
// differs is WHERE each client keeps its config file, in which FORMAT, and
// under which ROOT KEY. This script is data-driven for that reason: one
// descriptor per client (see CLIENTS) plus one generic writer per format.
//
// The client list and the exact file/key/format for each one come from the
// community database https://clients.dev/api/mcp.json (surface "mcp", verified
// 2026-07-12) plus each vendor's docs. It is HARDCODED here on purpose — no
// network at install time: the script must work offline and deterministically.
// Adding a client is one entry in CLIENTS.
//
// Safety: it merges, never overwrites; every file it touches is backed up
// first (<file>.bak). It never writes secrets — credentials keep living in the
// repo root .env / secrets/<alias>.env, and the entry only points at them via
// absolute *_ENV_FILE paths (so clients without a `cwd` field still work).
//
// Usage:
//   pnpm setup-clients                        interactive (arrow/space/enter)
//   pnpm setup-clients --only claude,cursor   non-interactive
//   pnpm setup-clients --readonly             write clients with *_READONLY=1
//   pnpm setup-clients --with-ui | --no-ui    include/skip the hikui fallback
//   pnpm setup-clients --yes                  assume defaults, no questions
// Exit 2 = bad args or no TTY without --only.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const DIST = join(ROOT, 'servers', 'hik-router-mcp', 'dist', 'index.js');
const DOTENV = join(ROOT, '.env');
const SERVER_NAME = 'hikvision';

// The hikui (Python/Playwright) fallback lives in the other repo. Offer it
// only when both paths exist on THIS machine: env wins, otherwise a sibling
// clone ../Hikui-mcp (Windows venv or POSIX venv). Never a hardcoded home dir.
function hikuiPaths() {
  const fromEnv = process.env.HIKROUTER_HIKUI_PYTHON;
  const fromEnvSrv = process.env.HIKROUTER_HIKUI_SERVER;
  if (fromEnv && fromEnvSrv) return { py: fromEnv, srv: fromEnvSrv };
  const sibling = join(ROOT, '..', 'Hikui-mcp');
  const srv = join(sibling, 'servers', 'hikui', 'server.py');
  const pyWin = join(sibling, 'backend', 'venv', 'Scripts', 'python.exe');
  const pyPosix = join(sibling, 'backend', 'venv', 'bin', 'python');
  return { py: existsSync(pyWin) ? pyWin : pyPosix, srv };
}
const { py: HIKUI_PY, srv: HIKUI_SERVER } = hikuiPaths();
const uiAvailable = existsSync(HIKUI_PY) && existsSync(HIKUI_SERVER);

function home(...parts) {
  return join(homedir(), ...parts);
}
function winAppData() {
  return process.env.APPDATA ?? home('AppData', 'Roaming');
}

/** An app's config file under %APPDATA% on Windows, Store-install aware.
 *
 *  A Microsoft Store (packaged/MSIX) install virtualizes %APPDATA% into
 *  %LOCALAPPDATA%\Packages\<PackageFamilyName>\LocalCache\Roaming\, so the app
 *  never sees %APPDATA%\<Vendor>: writing the classic path looks correct and
 *  changes nothing in the app (found the hard way with Claude Desktop). The
 *  family name is "<Name>_<publisherhash>" and the hash is stable across
 *  versions, so globbing "<Name>_*" beats hardcoding an id — the same trick the
 *  Windows-MCP project uses. Prefer the packaged copy (the one the app reads),
 *  then the classic path (a plain .exe install does not virtualize). */
function winAppDataFile(vendor, fileName) {
  const local = process.env.LOCALAPPDATA ?? home('AppData', 'Local');
  let packaged = null;
  try {
    const root = join(local, 'Packages');
    if (existsSync(root)) {
      for (const name of readdirSync(root)) {
        if (!name.startsWith(`${vendor}_`)) continue;
        const dir = join(root, name, 'LocalCache', 'Roaming', vendor);
        if (existsSync(join(dir, fileName))) return join(dir, fileName);
        if (!packaged && existsSync(join(root, name, 'LocalCache'))) packaged = join(dir, fileName);
      }
    }
  } catch { /* no Packages dir: not a Store install */ }
  return packaged ?? join(winAppData(), vendor, fileName);
}

/** The env every entry gets: timeouts + absolute .env paths (so no client
 *  needs a `cwd`), the read-only gates on request, and the hikui child. */
function baseEnv({ readonly, withUi }) {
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
  return env;
}

// --- entry shapes -----------------------------------------------------------
// Most clients: {command, args, env} (+ optional cwd). A few want a different
// shape, so each client carries a `render` that returns the exact object.
const stdio = (o, extra = {}) => ({ command: 'node', args: [DIST], env: baseEnv(o), ...extra });
const localArray = (o, extra = {}) => ({ type: 'local', command: ['node', DIST], enabled: true, environment: baseEnv(o), ...extra });

// --- client descriptors -----------------------------------------------------
// id            stable key for --only
// tier          only groups the menu
// kind          'json' | 'toml' | 'yaml' | 'verify' | 'snippet'
// key           path to the servers map inside the file (array of keys)
// file()        absolute config path
// render(o)     the entry object to merge under key.hikvision
// restart       what the user must do for the client to pick it up
const CLIENTS = [
  // --- Core ---
  {
    id: 'claude', tier: 'Core', label: 'Claude Desktop', kind: 'json',
    key: ['mcpServers'],
    file: () => process.platform === 'win32'
      ? winAppDataFile('Claude', 'claude_desktop_config.json')
      : process.platform === 'darwin'
        ? home('Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
        : home('.config', 'Claude', 'claude_desktop_config.json'),
    render: (o) => stdio(o), // no cwd field in Claude Desktop
    restart: 'Quit and reopen Claude Desktop.',
  },
  {
    id: 'cursor', tier: 'Core', label: 'Cursor', kind: 'json',
    key: ['mcpServers'], file: () => home('.cursor', 'mcp.json'),
    render: (o) => stdio(o, { cwd: ROOT }),
    restart: 'Settings → MCP → refresh (or restart Cursor).',
  },
  {
    id: 'codex', tier: 'Core', label: 'Codex CLI', kind: 'toml',
    key: ['mcp_servers'], file: () => home('.codex', 'config.toml'),
    render: (o) => stdio(o, { cwd: ROOT }),
    restart: 'Restart the codex session (check with: codex mcp list).',
  },
  {
    id: 'opencode', tier: 'Core', label: 'OpenCode (this repo)', kind: 'verify',
    key: [], file: () => join(ROOT, 'opencode.jsonc'),
    restart: 'opencode service restart from the repo root after any pnpm build.',
  },
  {
    id: 'hermes', tier: 'Core', label: 'Hermes', kind: 'yaml',
    key: ['mcp_servers'], file: () => home('.hermes', 'config.yaml'),
    render: (o) => stdio(o),
    restart: 'Restart Hermes (editing config.yaml from a live session reloads it with a 30s timeout).',
  },
  // --- More editors / CLIs (plain mcpServers + command/args/env) ---
  {
    id: 'claude-code', tier: 'More', label: 'Claude Code', kind: 'json',
    key: ['mcpServers'], file: () => home('.claude.json'),
    render: (o) => stdio(o, { cwd: ROOT }),
    restart: 'Restart Claude Code (check with: claude mcp list).',
  },
  {
    id: 'windsurf', tier: 'More', label: 'Windsurf', kind: 'json',
    key: ['mcpServers'], file: () => home('.codeium', 'windsurf', 'mcp_config.json'),
    render: (o) => stdio(o),
    restart: 'Restart Windsurf.',
  },
  {
    id: 'cline', tier: 'More', label: 'Cline', kind: 'json',
    key: ['mcpServers'], file: () => home('.cline', 'data', 'settings', 'cline_mcp_settings.json'),
    render: (o) => stdio(o, { cwd: ROOT, disabled: false }),
    restart: 'Reload the Cline extension (or restart the CLI).',
  },
  {
    id: 'roo', tier: 'More', label: 'Roo Code', kind: 'json',
    key: ['mcpServers'], file: () => home('.roo', 'mcp.json'),
    render: (o) => stdio(o, { cwd: ROOT, disabled: false }),
    restart: 'Reload the Roo Code extension.',
  },
  {
    id: 'droid', tier: 'More', label: 'Droid', kind: 'json',
    key: ['mcpServers'], file: () => home('.factory', 'mcp.json'),
    render: (o) => stdio(o, { cwd: ROOT }),
    restart: 'Restart Droid.',
  },
  {
    id: 'warp', tier: 'More', label: 'Warp', kind: 'json',
    key: ['mcpServers'], file: () => home('.warp', '.mcp.json'),
    render: (o) => stdio(o),
    restart: 'Restart Warp.',
  },
  {
    id: 'gemini-cli', tier: 'More', label: 'Gemini CLI', kind: 'json',
    key: ['mcpServers'], file: () => home('.gemini', 'settings.json'),
    render: (o) => stdio(o, { cwd: ROOT, timeout: 60000 }),
    restart: 'Restart Gemini CLI (verify with: /mcp list).',
  },
  {
    id: 'qwen-code', tier: 'More', label: 'Qwen Code', kind: 'json',
    key: ['mcpServers'], file: () => home('.qwen', 'settings.json'),
    render: (o) => stdio(o, { cwd: ROOT, timeout: 60000 }),
    restart: 'Restart Qwen Code.',
  },
  {
    id: 'kimi-code-cli', tier: 'More', label: 'Kimi Code CLI', kind: 'json',
    key: ['mcpServers'], file: () => home('.kimi-code', 'mcp.json'),
    render: (o) => stdio(o),
    restart: 'Restart Kimi Code CLI.',
  },
  {
    id: 'kiro-cli', tier: 'More', label: 'Kiro', kind: 'json',
    key: ['mcpServers'], file: () => home('.kiro', 'settings', 'mcp.json'),
    render: (o) => stdio(o),
    restart: 'Reload Kiro.',
  },
  {
    id: 'mcporter', tier: 'More', label: 'MCPorter', kind: 'json',
    key: ['mcpServers'], file: () => home('.mcporter', 'mcporter.json'),
    render: (o) => stdio(o),
    restart: 'Run: mcporter list',
  },
  {
    id: 'antigravity', tier: 'More', label: 'Antigravity', kind: 'json',
    key: ['mcpServers'], file: () => home('.gemini', 'config', 'mcp_config.json'),
    render: (o) => stdio(o),
    restart: 'Restart Antigravity.',
  },
  {
    id: 'copilot-cli', tier: 'More', label: 'GitHub Copilot CLI', kind: 'json',
    key: ['mcpServers'], file: () => home('.copilot', 'mcp-config.json'),
    render: (o) => stdio(o, { type: 'local', tools: ['*'] }),
    restart: 'Restart GitHub Copilot CLI.',
  },
  // --- Different shape (other root keys / entry fields) ---
  {
    id: 'vscode', tier: 'Shape', label: 'VS Code (this repo)', kind: 'json',
    key: ['servers'], file: () => join(ROOT, '.vscode', 'mcp.json'),
    render: (o) => stdio(o, { cwd: ROOT }),
    restart: 'Reload the VS Code window, then start the server from the MCP view.',
  },
  {
    id: 'zed', tier: 'Shape', label: 'Zed', kind: 'json',
    key: ['context_servers'],
    file: () => process.platform === 'win32'
      ? winAppDataFile('Zed', 'settings.json')
      : home('.config', 'zed', 'settings.json'),
    render: (o) => stdio(o),
    restart: 'Restart Zed (or reload the window).',
  },
  {
    id: 'amp', tier: 'Shape', label: 'Amp', kind: 'json',
    key: ['amp.mcpServers'], file: () => home('.config', 'amp', 'settings.json'),
    render: (o) => stdio(o),
    restart: 'Restart Amp.',
  },
  {
    id: 'crush', tier: 'Shape', label: 'Crush', kind: 'json',
    key: ['mcp'], file: () => home('.config', 'crush', 'crush.json'),
    render: (o) => stdio(o, { type: 'stdio' }),
    restart: 'Restart Crush.',
  },
  {
    id: 'kilo', tier: 'Shape', label: 'Kilo Code', kind: 'json',
    key: ['mcp'], file: () => home('.config', 'kilo', 'kilo.json'),
    render: (o) => localArray(o),
    restart: 'Reload the Kilo Code extension.',
  },
  {
    id: 'fx', tier: 'Shape', label: 'fx', kind: 'json',
    key: ['mcp'], file: () => home('.fx', 'mcp.json'),
    render: (o) => stdio(o),
    restart: 'Restart fx.',
  },
  {
    id: 'grok-build', tier: 'Shape', label: 'Grok Build', kind: 'toml',
    key: ['mcp_servers'], file: () => home('.grok', 'config.toml'),
    render: (o) => stdio(o, { cwd: ROOT }),
    restart: 'Restart Grok Build.',
  },
  {
    id: 'goose', tier: 'Shape', label: 'Goose', kind: 'yaml',
    key: ['extensions'], file: () => home('.config', 'goose', 'config.yaml'),
    render: (o) => ({ name: 'Hikvision', cmd: 'node', args: [DIST], envs: baseEnv(o), type: 'stdio', enabled: true }),
    restart: 'Restart Goose.',
  },
  // --- Snippet only ---
  {
    id: 'copilot', tier: 'Snippet', label: 'GitHub Copilot (VS Code GUI)', kind: 'snippet',
    key: [], file: () => null,
    restart: 'Paste the snippet into the Copilot MCP settings and restart VS Code.',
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

function clientHint(c) {
  if (c.kind === 'verify') return 'already in repo, just checks';
  if (c.kind === 'snippet') return 'prints a snippet';
  return c.file();
}

async function pickClientsLines() {
  console.log('Where do you want the hikvision MCP?');
  let tier = '';
  CLIENTS.forEach((c, i) => {
    if (c.tier !== tier) { tier = c.tier; console.log(`  [${tier}]`); }
    console.log(`  ${i + 1}) ${c.label} — ${clientHint(c)}`);
  });
  const line = (await readLine(`elige [1-${CLIENTS.length}, coma, 'todas', enter=cursor] > `)).trim().toLowerCase();
  if (!line) return ['cursor'];
  if (['todas', 'all', 'todo', '*'].includes(line)) return CLIENTS.map((c) => c.id);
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

// The pretty selector. Space toggles, arrows move, enter submits. Grouped by
// tier so the list stays readable with ~20 clients.
async function pickClients() {
  const clack = process.stdin.isTTY ? await loadClack() : null;
  if (!clack) return pickClientsLines();
  clack.intro('hikvision MCP installer');
  const groups = {};
  for (const c of CLIENTS) (groups[c.tier] ??= []).push({ value: c.id, label: c.label, hint: clientHint(c) });
  const common = { message: 'Where do you want the hikvision MCP?', initialValues: ['cursor'], required: false };
  let chosen;
  if (typeof clack.groupMultiselect === 'function') {
    chosen = await clack.groupMultiselect({ ...common, options: groups });
  } else {
    chosen = await clack.multiselect({ ...common, options: Object.values(groups).flat() });
  }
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
// Writers: one per format. Merge, never overwrite; .bak before touching.
// ---------------------------------------------------------------------------
let yamlPromise;
function loadYaml() {
  yamlPromise ??= import('yaml').catch(() => null);
  return yamlPromise;
}

function backup(file) {
  if (existsSync(file)) writeFileSync(`${file}.bak`, readFileSync(file));
}

function descend(root, keys) {
  let node = root;
  for (const k of keys) {
    if (node[k] === null || typeof node[k] !== 'object' || Array.isArray(node[k])) node[k] = {};
    node = node[k];
  }
  return node;
}

function writeJson(c, entry) {
  const file = c.file();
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
  descend(cfg, c.key)[SERVER_NAME] = entry;
  writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
  return { ok: true, note: file };
}

function writeToml(c, entry) {
  const file = c.file();
  mkdirSync(dirname(file), { recursive: true });
  const cur = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const section = [...c.key, SERVER_NAME].join('.');
  if (cur !== null && cur.includes(`[${section}]`)) {
    return { ok: false, note: `already has [${section}]; left untouched.` };
  }
  backup(file);
  const lines = [`[${section}]`, `command = ${JSON.stringify(entry.command)}`, `args = ${JSON.stringify(entry.args)}`];
  if (entry.cwd) lines.push(`cwd = ${JSON.stringify(entry.cwd)}`);
  lines.push('', `[${section}.env]`);
  for (const [k, v] of Object.entries(entry.env)) lines.push(`${k} = ${JSON.stringify(v)}`);
  const block = `${lines.join('\n')}\n`;
  const prefix = cur === null
    ? '# MCP servers. Managed partly by hikmcp setup-clients.\n\n'
    : (cur.endsWith('\n') ? '' : '\n');
  writeFileSync(file, `${cur ?? ''}${prefix}${block}`);
  return { ok: true, note: file };
}

async function writeYaml(c, entry) {
  const yaml = await loadYaml();
  if (!yaml) return { ok: false, note: 'YAML support needs the `yaml` devDependency: run `pnpm install`.' };
  const file = c.file();
  mkdirSync(dirname(file), { recursive: true });
  let doc = {};
  if (existsSync(file)) {
    try {
      doc = yaml.parse(readFileSync(file, 'utf8')) ?? {};
    } catch (e) {
      return { ok: false, note: `exists but is not valid YAML (${e.message}); left untouched.` };
    }
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
      return { ok: false, note: 'exists but is not a YAML mapping; left untouched.' };
    }
  }
  backup(file);
  descend(doc, c.key)[SERVER_NAME] = entry;
  writeFileSync(file, yaml.stringify(doc, { lineWidth: 0 }));
  return { ok: true, note: file };
}

const WRITERS = { json: writeJson, toml: writeToml, yaml: writeYaml };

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
Client ids: ${CLIENTS.map((c) => c.id).join(', ')}.
Config shapes from clients.dev (verified 2026-07-12) + vendor docs. Every file
touched gets a .bak.`;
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
  const ids = opts.only ?? await pickClients();
  if (!ids.length) { console.log('setup-clients: nothing selected.'); return; }

  let withUi = opts.withUi;
  if (withUi === null) {
    if (!uiAvailable) withUi = false;
    else if (opts.yes) withUi = false;
    else withUi = await yesNo('Include the hikui (Python/UI) fallback child?', false);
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
      console.log(text.includes(`"${SERVER_NAME}"`) ? `ok   ${c.label}: entry present in the repo config.` : `WARN ${c.label}: no ${SERVER_NAME} entry in ${c.file()}.`);
      continue;
    }
    if (c.kind === 'snippet') {
      console.log(`--- ${c.label} snippet ---`);
      console.log(JSON.stringify(stdio(buildOpts, { cwd: ROOT }), null, 2));
      console.log(`--- ${c.restart}`);
      continue;
    }
    const res = await WRITERS[c.kind](c, c.render(buildOpts));
    console.log(`${res.ok ? 'ok  ' : 'SKIP'} ${c.label}: ${res.note}`);
    if (res.ok) console.log(`      ${c.restart}`);
  }
  console.log('Done. Moving this repo requires re-running setup-clients (paths are absolute).');
}

await main();
