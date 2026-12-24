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
//   pnpm setup-clients --profile operator     diagnostic catalog + read-only
//   pnpm setup-clients --with-ui | --no-ui    include/skip the hikui fallback
//   pnpm setup-clients --yes                  assume defaults, no questions
// Exit 2 = bad args or no TTY without --only.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hikuiInstalled, resolveHikuiPaths } from './hikui-paths.mjs';
import { onlyIds } from './client-ids.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const DIST = join(ROOT, 'servers', 'hik-router-mcp', 'dist', 'index.js');
const DOTENV = join(ROOT, '.env');
const SERVER_NAME = 'hikvision';

// The hikui (Python/Playwright) fallback lives in the other repo. Offer it
// only when both paths exist on THIS machine. Resolution is scripts/hikui-paths.mjs.
const { py: HIKUI_PY, srv: HIKUI_SERVER } = resolveHikuiPaths(ROOT);
const uiAvailable = hikuiInstalled({ py: HIKUI_PY, srv: HIKUI_SERVER });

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

/** Files that exist for a client but are NOT the one we write to.
 *
 *  A shadow is not a bug by itself, but it is the usual reason "I installed it
 *  and the client still does not see it": the client reads the shadow, not the
 *  file we wrote. Three real cases:
 *   - Claude Desktop: a Store build virtualizes %APPDATA% into
 *     %LOCALAPPDATA%\Packages\...\LocalCache\Roaming\Claude\, so the classic
 *     %APPDATA%\Claude\ file is never opened by the app.
 *   - Cursor: a project-level .cursor/mcp.json beats the global one, so inside
 *     the repo the global entry is the one that goes unread.
 *   - Gemini CLI on Windows: ~/.gemini is not read at all. */
function shadowPaths(c) {
  const out = [];
  const chosen = c.file();
  const add = (p, why) => { if (p && p !== chosen && existsSync(p)) out.push({ path: p, why }); };
  if (c.id === 'claude') {
    add(join(winAppData(), 'Claude', 'claude_desktop_config.json'), 'una app instalada desde la Store NUNCA lee este archivo');
  }
  if (c.id === 'cursor') {
    // The effective project file is written too (see main); not a shadow.
  }
  if (c.id === 'gemini-cli' && process.platform === 'win32') {
    add(home('.gemini', 'settings.json'), 'en Windows Gemini CLI lee %APPDATA%\\gemini, no este');
  }
  return out;
}

/** The env every entry gets: timeouts + absolute .env paths (so no client
 *  needs a `cwd`), the read-only gates on request, and the hikui child. */
export function normalizeProfile(value) {
  if (value == null || value === '' || value === 'full') return 'full';
  if (value === 'operator') return 'operator';
  throw new Error(`unknown profile ${value} (use operator or full)`);
}

function baseEnv({ readonly, withUi, webhook, profile }) {
  const operator = profile === 'operator';
  const env = {
    HIKCENTRAL_TIMEOUT_MS: '60000',
    HIKDEVICE_TIMEOUT_MS: '10000',
    HIKCENTRAL_ENV_FILE: DOTENV,
    HPP_ENV_FILE: DOTENV,
    HIKDEVICE_ENV_FILE: DOTENV,
  };
  // Con HIKMCP_WEBHOOK_PORT el umbrella levanta el receptor HTTP al arrancar,
  // asi que un callback de HikCentral/HKC sobrevive a los reinicios del MCP.
  // Sigue siendo loopback por defecto: para exponerlo hace falta token o HMAC.
  if (webhook) env.HIKMCP_WEBHOOK_PORT = '8787';
  // operator is read-only by definition. The router flag is the one gate
  // that covers every child, including Hik-Connect, even if a child forgets
  // its own *_READONLY.
  if (readonly || operator) {
    env.HIKCENTRAL_READONLY = '1';
    env.HIKDEVICE_READONLY = '1';
    env.HPP_READONLY = '1';
    env.HIKCONNECT_READONLY = '1';
    env.HIKROUTER_READONLY = '1';
  }
  if (operator) env.HIKROUTER_PROFILE = 'operator';
  if (withUi) {
    env.HIKROUTER_HIKUI_PYTHON = HIKUI_PY;
    env.HIKROUTER_HIKUI_SERVER = HIKUI_SERVER;
  }
  return env;
}

// --- entry shapes -----------------------------------------------------------
// Most clients: {command, args, env} (+ optional cwd). A few want a different
// shape, so each client carries a `render` that returns the exact object.
export function renderClient(id, opts) {
  const c = CLIENTS.find((x) => x.id === id);
  if (!c) throw new Error(`unknown client ${id}`);
  return c.render(opts);
}

export const stdio = (o, extra = {}) => ({ command: process.execPath, args: [DIST], env: baseEnv(o), ...extra });
export const localArray = (o, extra = {}) => ({ type: 'local', command: [process.execPath, DIST], enabled: true, environment: baseEnv(o), ...extra });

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
    id: 'opencode', tier: 'Core', label: 'OpenCode (global)', kind: 'json',
    key: ['mcp', 'servers'],
    file: () => join(home('.config', 'opencode'), 'opencode.json'),
    render: (o) => localArray(o, { cwd: ROOT }),
    restart: 'Restart OpenCode (the service re-reads the global config).',
  },
  {
    id: 'hermes', tier: 'Core', label: 'Hermes', kind: 'yaml',
    key: ['mcp_servers'],
  // Hermes on Windows keeps its home in %LOCALAPPDATA%\hermes (not ~/.hermes);
  // the 128 KB config.yaml, its .env and the sessions all live there.
  file: () => process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA ?? home('AppData', 'Local'), 'hermes', 'config.yaml')
    : home('.hermes', 'config.yaml'),
    // timeout and connect_timeout are seconds (Hermes MCP reference). A
    // HikCentral call can outlive the 120s default; four children can outlive
    // a 60s connect on a cold start.
    render: (o) => stdio(o, { cwd: ROOT, timeout: 180, connect_timeout: 90 }),
    restart: 'Restart Hermes, then: hermes mcp list. OpenRouter stays a separate mcp_servers entry.',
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
    key: ['mcpServers'],
    // Gemini CLI reads %APPDATA%\gemini\settings.json on Windows and
    // ~/.gemini/settings.json elsewhere (google-gemini/gemini-cli, "MCP servers
    // with the Gemini CLI"). Writing the Unix path on Windows creates a file
    // the CLI never opens - the entry lands nowhere and the tool looks broken.
    file: () => process.platform === 'win32'
      ? join(process.env.APPDATA ?? home('AppData', 'Roaming'), 'gemini', 'settings.json')
      : home('.gemini', 'settings.json'),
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
    id: 'antigravity', tier: 'More', label: 'Antigravity (IDE)', kind: 'json',
    key: ['mcpServers'], file: () => home('.gemini', 'config', 'mcp_config.json'),
    render: (o) => stdio(o),
    restart: 'Restart Antigravity.',
  },
  {
    // The Antigravity CLI does NOT read the IDE's file: its own config lives
    // in ~/.gemini/antigravity-cli/mcp_config.json (google-antigravity/
    // antigravity-cli#60), and a workspace can override it with
    // .antigravitycli/mcp_config.json.
    id: 'antigravity-cli', tier: 'More', label: 'Antigravity CLI', kind: 'json',
    key: ['mcpServers'], file: () => home('.gemini', 'antigravity-cli', 'mcp_config.json'),
    render: (o) => stdio(o),
    restart: 'Restart Antigravity CLI.',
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

/** JSONC -> JSON: quita comentarios y comas finales sin tocar los strings. */
export function parseJsonc(text) {
  text = String(text ?? '').replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && next === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (ch === '/' && next === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function writeJson(c, entry) {
  const file = c.file();
  mkdirSync(dirname(file), { recursive: true });
  let cfg = {};
  if (existsSync(file)) {
    try {
      cfg = file.toLowerCase().endsWith('.jsonc')
        ? JSON.parse(parseJsonc(readFileSync(file, 'utf8')))
        : JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      return { ok: false, note: `exists but is not valid JSON (${e.message}); left untouched.` };
    }
    if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) {
      return { ok: false, note: 'exists but is not a JSON object; left untouched.' };
    }
  } else if (file.toLowerCase().endsWith('.json')) {
    // OpenCode's canonical global config is opencode.json, but this machine may
    // already have opencode.jsonc. Merge it so the existing hikui child is not
    // lost when the .json file is created.
    const sibling = `${file.slice(0, -5)}.jsonc`;
    if (existsSync(sibling)) {
      try { cfg = JSON.parse(parseJsonc(readFileSync(sibling, 'utf8'))); }
      catch (e) { return { ok: false, note: `${sibling} is not valid JSONC (${e.message}); left untouched.` }; }
    }
  }
  backup(file);
  descend(cfg, c.key)[SERVER_NAME] = entry;
  writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
  return { ok: true, note: file };
}

/** Quita [section] y [section.env] del TOML; deja el resto intacto. */
export function stripTomlSection(text, section) {
  const out = [];
  let skip = false;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (m) {
      const name = m[1].trim();
      skip = name === section || name === `${section}.env`;
    }
    if (!skip) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '\n');
}

function writeToml(c, entry) {
  const file = c.file();
  mkdirSync(dirname(file), { recursive: true });
  const cur = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const section = [...c.key, SERVER_NAME].join('.');
  backup(file);
  const lines = [`[${section}]`, `command = ${JSON.stringify(entry.command)}`, `args = ${JSON.stringify(entry.args)}`];
  if (entry.cwd) lines.push(`cwd = ${JSON.stringify(entry.cwd)}`);
  lines.push('', `[${section}.env]`);
  for (const [k, v] of Object.entries(entry.env)) lines.push(`${k} = ${JSON.stringify(v)}`);
  const block = `${lines.join('\n')}\n`;
  // Reemplazar, no rendirse: un primer intento fallido no debe ser permanente.
  const kept = cur === null ? '' : stripTomlSection(cur, section);
  const prefix = kept.trim() === ''
    ? '# MCP servers. Managed partly by hikmcp setup-clients.\n\n'
    : (kept.endsWith('\n') ? '' : '\n');
  writeFileSync(file, `${kept}${prefix}${block}`);
  return { ok: true, note: file };
}

async function writeYaml(c, entry) {
  const yaml = await loadYaml();
  if (!yaml) return { ok: false, note: 'YAML support needs the `yaml` devDependency: run `pnpm install`.' };
  const file = c.file();
  mkdirSync(dirname(file), { recursive: true });
  // parseDocument (not parse) so comments and layout survive: Hermes' config is
  // ~128 KB of hand-written YAML, and stringify(parse(...)) would strip it bare.
  let doc = new yaml.Document({});
  if (existsSync(file)) {
    try {
      doc = yaml.parseDocument(readFileSync(file, 'utf8'));
    } catch (e) {
      return { ok: false, note: `exists but is not valid YAML (${e.message}); left untouched.` };
    }
    if (doc.errors?.length) {
      return { ok: false, note: `exists but is not valid YAML (${doc.errors[0].message}); left untouched.` };
    }
    const root = doc.toJS();
    if (root === null || root === undefined) doc = new yaml.Document({});
    else if (typeof root !== 'object' || Array.isArray(root)) {
      return { ok: false, note: 'exists but is not a YAML mapping; left untouched.' };
    }
  }
  backup(file);
  doc.setIn(c.key.concat(SERVER_NAME), entry);
  writeFileSync(file, doc.toString({ lineWidth: 0 }));
  return { ok: true, note: file };
}

const WRITERS = { json: writeJson, toml: writeToml, yaml: writeYaml };

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------
function help() {
  return `setup-clients — install the hikvision umbrella into your MCP clients.

Usage:
  pnpm setup-clients [--only claude,cursor] [--profile operator|full]
                     [--readonly] [--with-ui|--no-ui]
                     [--webhook|--no-webhook] [--yes] [--no-verify]

  --only IDS     non-interactive: client ids (comma or space separated; pnpm
                turns "a,b" into "a b", so both are accepted)
                use --only=ids to keep the list in one argument
  --profile P    operator = diagnostic tools + read-only (Hermes, OpenRouter).
                full = the whole catalog (default).
  --readonly     write clients with *_READONLY=1 and HIKROUTER_READONLY=1
  --with-ui      include the hikui (Python/UI) fallback child
  --no-ui        skip it (default unless --yes with --with-ui)
  --webhook      set HIKMCP_WEBHOOK_PORT=8787 so the local callback receiver
                starts with the MCP (loopback only; needs token/HMAC to expose)
  --no-webhook   leave it off (default with --yes)
  --yes          assume defaults, skip questions (needs --only without a TTY)
  --no-verify    skip the real startup check (writes the file only)
Client ids: ${CLIENTS.map((c) => c.id).join(', ')}.
Config shapes from clients.dev (verified 2026-07-12) + vendor docs. Every file
touched gets a .bak.`;
}

// pnpm rewrites a comma list into ONE argument with spaces ("claude cursor
// codex"), while a plain shell keeps the commas. `client-ids.mjs` splits on
// both so the same command works under pnpm, cmd, PowerShell and bash.
/** Arranca el server con la entrada exacta y comprueba tools/list. */
function verifyEntry(entry, timeoutMs = 15000) {
  const cmd = Array.isArray(entry.command) ? entry.command[0] : entry.command;
  const args = Array.isArray(entry.command) ? entry.command.slice(1) : (entry.args ?? []);
  const env = { ...process.env, ...(entry.env ?? entry.environment ?? {}) };
  const cwd = entry.cwd ?? ROOT;
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    let err = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ya cerro */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `timeout ${timeoutMs} ms` }), timeoutMs);
    child.on('error', (e) => finish({ ok: false, error: e.message }));
    child.on('exit', (code) => { if (!done) finish({ ok: false, error: `exit ${code}. ${err.split(/\r?\n/).filter(Boolean).slice(-2).join(' ')}` }); });
    child.stderr.on('data', (d) => { err = `${err}${d}`.slice(-2000); });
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
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
        } else if (msg.id === 2) {
          if (msg.error) finish({ ok: false, error: msg.error.message ?? JSON.stringify(msg.error) });
          else finish({ ok: true, tools: msg.result?.tools?.length ?? 0 });
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'setup-clients', version: '0' } } })}\n`);
  });
}

function parseArgs(argv) {
  const o = { only: null, readonly: false, profile: null, withUi: null, webhook: null, yes: false, verify: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { console.log(help()); process.exit(0); }
    else if (a === '--only') { o.only = onlyIds(argv.slice(i)); i++; }
    else if (a.startsWith('--only=')) o.only = onlyIds(a);
    else if (a === '--profile') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) { console.error('setup-clients: --profile needs operator or full'); process.exit(2); }
      o.profile = v;
    }
    else if (a.startsWith('--profile=')) o.profile = a.slice('--profile='.length);
    else if (a === '--readonly') o.readonly = true;
    else if (a === '--with-ui') o.withUi = true;
    else if (a === '--no-ui') o.withUi = false;
    else if (a === '--webhook') o.webhook = true;
    else if (a === '--no-webhook') o.webhook = false;
    else if (a === '--yes') o.yes = true;
    else if (a === '--no-verify') o.verify = false;
    else if (a === '--verify') o.verify = true;
    else { console.error(`setup-clients: unknown arg ${a}\n${help()}`); process.exit(2); }
  }
  if (o.only) {
    const known = new Set(CLIENTS.map((c) => c.id));
    const bad = o.only.filter((id) => !known.has(id));
    if (bad.length) { console.error(`setup-clients: unknown client(s): ${bad.join(', ')} (known: ${[...known].join(', ')})`); process.exit(2); }
  }
  if (o.profile != null) {
    try { o.profile = normalizeProfile(o.profile); }
    catch (e) { console.error(`setup-clients: ${e.message}`); process.exit(2); }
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
  let profile = opts.profile;
  if (profile == null) {
    profile = (!opts.yes && await yesNo('Use the operator profile (diagnostic tools only, read-only)? Recommended for Hermes and OpenRouter.', false))
      ? 'operator'
      : 'full';
  }
  let readonly = opts.readonly || profile === 'operator';
  if (!readonly && !opts.yes && ids.some((id) => id !== 'opencode')) {
    readonly = await yesNo('Install read-only (*_READONLY=1 and HIKROUTER_READONLY=1)? Recommended for agents that act on their own.', false);
  }
  // El receptor de webhook es local (127.0.0.1:8787) y solo arranca si el
  // puerto esta definido. En modo interactivo se ofrece; con --yes se deja
  // apagado para no abrir puertos sin que nadie lo haya pedido.
  let webhook = opts.webhook;
  if (webhook === null) {
    webhook = opts.yes ? false : await yesNo('Enable the local webhook receiver (HIKMCP_WEBHOOK_PORT=8787) for HikCentral/Hik-Connect callbacks?', true);
  }

  const buildOpts = { readonly, withUi, webhook, profile };
  let verifyFailed = false;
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
    const entry = c.render(buildOpts);
    const res = await WRITERS[c.kind](c, entry);
    console.log(`${res.ok ? 'ok  ' : 'SKIP'} ${c.label}: ${res.note}`);
    if (res.ok && c.id === 'cursor') {
      // Cursor reads the project-level file first. If it exists, the global
      // entry above is dead weight; write the same absolute entry there.
      const projectFile = join(ROOT, '.cursor', 'mcp.json');
      if (existsSync(projectFile)) {
        const project = { ...c, file: () => projectFile };
        const fixed = writeJson(project, entry);
        console.log(`${fixed.ok ? 'ok  ' : 'SKIP'} Cursor (config de proyecto): ${fixed.note}`);
      }
    }
    if (res.ok && opts.verify) {
      const v = await verifyEntry(entry);
      if (v.ok) console.log(`      verify ok: ${v.tools} tools`);
      else { console.error(`      VERIFY FAIL: ${v.error}`); verifyFailed = true; }
    }
    if (res.ok) console.log(`      ${c.restart}`);
  }
  // Files that hold an MCP config the client will not read. They are the
  // classic source of "I installed it and nothing shows up", so say it out
  // loud instead of leaving the user to guess.
  const shadows = [];
  for (const id of ids) {
    const c = CLIENTS.find((x) => x.id === id);
    if (!c || c.kind === 'verify' || c.kind === 'snippet') continue;
    for (const s of shadowPaths(c)) shadows.push({ label: c.label, ...s });
  }
  if (shadows.length) {
    console.log('\nWARN hay configs de MCP que ese cliente NO va a leer:');
    for (const s of shadows) console.log(`     ${s.label}: ${s.path}\n       ${s.why}`);
    console.log('     (pnpm audit-clients revisa todos los clientes y todas sus rutas)');
  }
  if (verifyFailed) {
    console.error('\nsetup-clients: one or more entries failed the real startup check; fix them before using the client.');
    process.exitCode = 1;
  }
  console.log('Done. Moving this repo requires re-running setup-clients (paths are absolute).');
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) await main();
