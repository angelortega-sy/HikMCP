#!/usr/bin/env node
// audit-clients - find out where each MCP client ACTUALLY keeps its config.
//
// setup-clients.mjs knows one canonical path per client and writes there. That
// is enough to install, but not enough to explain "I installed it and the
// client still does not see it": a client can read its config from a different
// place than the one we wrote to (a Microsoft Store build virtualizes %APPDATA%,
// a project-level file beats the global one, an app migrated to %APPDATA%\vendor),
// and the file we wrote can sit there forever without ever being read.
//
// This script does not assume anything: for every client it enumerates the
// candidate locations, checks which ones exist, which one the app would prefer,
// whether the hikvision entry is in it, and whether some OTHER file for the same
// client also holds an MCP config (a shadow). It also reports which credentials
// are being shadowed by real environment variables, because a process value
// always wins over the .env (see packages/shared/src/envFile.ts) and that is
// the classic "the first time it never works".
//
// Read-only: it never writes to a client config and never prints a secret.
//
// Usage:
//   pnpm audit-clients            human-readable report
//   pnpm audit-clients --json     machine-readable report
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const SERVER_NAME = 'hikvision';
const LEGACY = ['hikcentral', 'hikdevice', 'hikpartnerpro', 'hikconnect'];

const home = (...p) => join(homedir(), ...p);
const appData = () => process.env.APPDATA ?? home('AppData', 'Roaming');
const localAppData = () => process.env.LOCALAPPDATA ?? home('AppData', 'Local');
const isWin = process.platform === 'win32';

/** Store/MSIX installs virtualize %APPDATA% under
 *  %LOCALAPPDATA%\Packages\<Family>\LocalCache\Roaming\<Vendor>\. The family
 *  name is "<Name>_<publisherhash>" and the hash is stable, so globbing
 *  "<Name>_*" beats hardcoding an id. */
function storePaths(vendor, fileName) {
  const out = [];
  const pkgRoot = join(localAppData(), 'Packages');
  if (!existsSync(pkgRoot)) return out;
  let names = [];
  try { names = readdirSync(pkgRoot); } catch { return out; }
  for (const name of names) {
    if (!name.startsWith(`${vendor}_`)) continue;
    const dir = join(pkgRoot, name, 'LocalCache', 'Roaming', vendor);
    out.push({ path: join(dir, fileName), note: `instalacion de la Store (${name})` });
  }
  return out;
}

/** Every location a client may keep its config in, in preference order.
 *  The FIRST entry is the one the app reads; the rest are shadows that look
 *  right but are never read (or only read by a different build). */
function candidates() {
  const c = [];

  const claude = [
    ...storePaths('Claude', 'claude_desktop_config.json'),
    { path: join(appData(), 'Claude', 'claude_desktop_config.json'), note: 'instalacion clasica (.exe)' },
  ];
  c.push({ id: 'claude', label: 'Claude Desktop', kind: 'json', root: 'mcpServers', paths: claude });

  c.push({
    id: 'cursor', label: 'Cursor', kind: 'json', root: 'mcpServers',
    paths: [
      { path: join(ROOT, '.cursor', 'mcp.json'), note: 'NIVEL PROYECTO: tiene precedencia sobre el global' },
      { path: home('.cursor', 'mcp.json'), note: 'global' },
    ],
  });

  c.push({
    id: 'codex', label: 'Codex CLI', kind: 'toml', root: 'mcp_servers',
    paths: [{ path: home('.codex', 'config.toml'), note: 'config.toml' }],
  });

  const hermes = [];
  if (isWin) hermes.push({ path: join(localAppData(), 'hermes', 'config.yaml'), note: 'Windows: el home de Hermes es %LOCALAPPDATA%\\hermes' });
  hermes.push({ path: home('.hermes', 'config.yaml'), note: 'Unix' });
  c.push({ id: 'hermes', label: 'Hermes', kind: 'yaml', root: 'mcp_servers', paths: hermes });

  c.push({
    id: 'claude-code', label: 'Claude Code', kind: 'json', root: 'mcpServers',
    paths: [
      { path: home('.claude.json'), note: 'config global' },
      { path: home('.claude', 'settings.json'), note: 'settings del usuario' },
    ],
  });

  const gemini = [];
  if (isWin) gemini.push({ path: join(appData(), 'gemini', 'settings.json'), note: 'Windows: %APPDATA%\\gemini' });
  gemini.push({ path: home('.gemini', 'settings.json'), note: 'Unix: ~/.gemini' });
  c.push({ id: 'gemini-cli', label: 'Gemini CLI', kind: 'json', root: 'mcpServers', paths: gemini });

  c.push({
    id: 'windsurf', label: 'Windsurf', kind: 'json', root: 'mcpServers',
    paths: [{ path: home('.codeium', 'windsurf', 'mcp_config.json'), note: 'config del editor' }],
  });
  c.push({
    id: 'cline', label: 'Cline', kind: 'json', root: 'mcpServers',
    paths: [{ path: home('.cline', 'data', 'settings', 'cline_mcp_settings.json'), note: 'config de la extension' }],
  });
  c.push({
    id: 'roo', label: 'Roo Code', kind: 'json', root: 'mcpServers',
    paths: [{ path: home('.roo', 'mcp.json'), note: 'config global' }],
  });
  c.push({
    id: 'droid', label: 'Droid', kind: 'json', root: 'mcpServers',
    paths: [{ path: home('.factory', 'mcp.json'), note: 'config global' }],
  });
  c.push({
    id: 'warp', label: 'Warp', kind: 'json', root: 'mcpServers',
    paths: [{ path: home('.warp', '.mcp.json'), note: 'config global' }],
  });
  c.push({
    id: 'qwen-code', label: 'Qwen Code', kind: 'json', root: 'mcpServers',
    paths: [{ path: home('.qwen', 'settings.json'), note: 'config global' }],
  });
  c.push({
    id: 'kimi-code-cli', label: 'Kimi Code CLI', kind: 'json', root: 'mcpServers',
    paths: [{ path: home('.kimi-code', 'mcp.json'), note: 'config global' }],
  });
  c.push({
    id: 'kiro-cli', label: 'Kiro', kind: 'json', root: 'mcpServers',
    paths: [{ path: home('.kiro', 'settings', 'mcp.json'), note: 'config global' }],
  });
  c.push({
    id: 'mcporter', label: 'MCPorter', kind: 'json', root: 'mcpServers',
    paths: [{ path: home('.mcporter', 'mcporter.json'), note: 'config global' }],
  });
  c.push({
    id: 'antigravity', label: 'Antigravity', kind: 'json', root: 'mcpServers',
    paths: [
      { path: home('.gemini', 'config', 'mcp_config.json'), note: 'bajo ~/.gemini' },
      { path: home('.codeium', 'antigravity', 'mcp_config.json'), note: 'bajo ~/.codeium' },
    ],
  });
  c.push({
    id: 'copilot-cli', label: 'GitHub Copilot CLI', kind: 'json', root: 'mcpServers',
    paths: [{ path: home('.copilot', 'mcp-config.json'), note: 'config global' }],
  });
  c.push({
    id: 'vscode', label: 'VS Code (este repo)', kind: 'json', root: 'servers',
    paths: [{ path: join(ROOT, '.vscode', 'mcp.json'), note: 'nivel proyecto' }],
  });
  c.push({
    id: 'zed', label: 'Zed', kind: 'json', root: 'context_servers',
    paths: [
      ...storePaths('Zed', 'settings.json'),
      { path: join(appData(), 'Zed', 'settings.json'), note: 'instalacion clasica' },
    ],
  });
  c.push({
    id: 'amp', label: 'Amp', kind: 'json', root: 'amp.mcpServers',
    paths: [{ path: home('.config', 'amp', 'settings.json'), note: 'config global' }],
  });
  c.push({
    id: 'crush', label: 'Crush', kind: 'json', root: 'mcp',
    paths: [{ path: home('.config', 'crush', 'crush.json'), note: 'config global' }],
  });
  c.push({
    id: 'kilo', label: 'Kilo Code', kind: 'json', root: 'mcp',
    paths: [{ path: home('.config', 'kilo', 'kilo.json'), note: 'config global' }],
  });
  c.push({
    id: 'fx', label: 'fx', kind: 'json', root: 'mcp',
    paths: [{ path: home('.fx', 'mcp.json'), note: 'config global' }],
  });
  c.push({
    id: 'grok-build', label: 'Grok Build', kind: 'toml', root: 'mcp_servers',
    paths: [{ path: home('.grok', 'config.toml'), note: 'config global' }],
  });
  c.push({
    id: 'goose', label: 'Goose', kind: 'yaml', root: 'extensions',
    paths: [{ path: home('.config', 'goose', 'config.yaml'), note: 'config global' }],
  });
  c.push({
    id: 'opencode', label: 'OpenCode (este repo)', kind: 'json', root: 'mcp',
    paths: [{ path: join(ROOT, 'opencode.jsonc'), note: 'config del repo' }],
  });

  return c;
}

/** Text scan: enough to tell "does this file mention the umbrella / the old
 *  per-server entries" without pulling in a parser per format. */
function scan(text) {
  const mentions = (n) => text.includes(n);
  const legacy = LEGACY.filter((n) => mentions(`"${n}"`) || mentions(`[${n}]`) || new RegExp(`^\\s*${n}\\s*=`, 'm').test(text));
  return {
    mentionsUmbrella: mentions(SERVER_NAME),
    umbrellaEntry: mentions(SERVER_NAME) && mentions('hik-router-mcp'),
    legacy,
  };
}

function shortPath(p) {
  const r = relative(ROOT, p);
  if (!r.startsWith('..')) return r || p;
  const h = relative(homedir(), p);
  return h && !h.startsWith('..') ? `~/${h}` : p;
}

/** The first candidate that exists is the one the app reads; when none exists
 *  the first candidate is where a new install would land. */
function pick(paths) {
  const existing = paths.filter((p) => existsSync(p.path));
  if (existing.length) return { effective: existing[0], others: existing.slice(1), all: existing };
  return { effective: paths[0], others: [], all: [] };
}

function auditClient(client) {
  const { effective, others } = pick(client.paths);
  const found = [];
  for (const p of client.paths) {
    if (!existsSync(p.path)) continue;
    let text = '';
    try { text = readFileSync(p.path, 'utf8'); } catch { /* unreadable */ }
    found.push({ ...p, size: statSync(p.path).size, ...scan(text) });
  }
  const eff = found.find((f) => f.path === effective.path) ?? null;
  let status;
  if (!eff) status = 'SIN ARCHIVO';
  else if (eff.umbrellaEntry) status = 'OK';
  else if (eff.mentionsUmbrella) status = 'PARCIAL';
  else if (eff.legacy.length) status = 'LEGACY';
  else status = 'VACIO';
  return { id: client.id, label: client.label, status, effective: eff, found, shadows: others.map((o) => found.find((f) => f.path === o.path) ?? o) };
}

/** Which environment variables are shadowing the .env. A real process value
 *  always wins (packages/shared/src/envFile.ts), so a .env that disagrees is
 *  silently ignored - the reason "the first time it never works". */
function auditEnv() {
  const envFile = join(ROOT, '.env');
  const out = { envFile, exists: existsSync(envFile), shadowed: [], registry: [], onlyInRegistry: [] };
  const parse = (text) => {
    const o = {};
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (m) o[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
    return o;
  };
  const fromFile = out.exists ? parse(readFileSync(envFile, 'utf8')) : {};
  // HPP_* and HIKCONNECT_* are credentials too, they just do not start with
  // HIK. NODE_TLS_REJECT_UNAUTHORIZED is not a secret but it is shadowed the
  // same way, and it decides whether the self-signed lab certs verify.
  const RELEVANT = /^(HIK|HPP|NODE_TLS)/;
  const fileKeys = Object.keys(fromFile).filter((k) => RELEVANT.test(k));

  const reg = new Set();
  if (isWin) {
    for (const scope of [['HKCU\\Environment', 'Usuario'], ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'Maquina']]) {
      try {
        const raw = execFileSync('reg', ['query', scope[0]], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        for (const line of raw.split(/\r?\n/)) {
          const m = /^\s{4}([A-Za-z_][A-Za-z0-9_]*)\s+REG_/.exec(line);
          if (m) { reg.add(m[1]); out.registry.push({ key: m[1], scope: scope[1] }); }
        }
      } catch { /* scope not present */ }
    }
  }
  for (const k of fileKeys) {
    const real = process.env[k];
    if (real === undefined) continue;
    const same = real === fromFile[k];
    out.shadowed.push({ key: k, same, inRegistry: reg.has(k) });
  }
  for (const k of reg) {
    if (!RELEVANT.test(k)) continue;
    if (!(k in fromFile)) out.onlyInRegistry.push(k);
  }
  out.onlyInRegistry.sort();
  out.shadowed.sort((a, b) => a.key.localeCompare(b.key));
  return out;
}

function main() {
  const asJson = process.argv.includes('--json');
  const clients = candidates().map(auditClient);
  const env = auditEnv();

  const report = {
    root: ROOT,
    clients: clients.map((c) => ({
      id: c.id, label: c.label, status: c.status,
      effective: c.effective ? { path: shortPath(c.effective.path), note: c.effective.note, size: c.effective.size } : null,
      legacy: c.effective ? c.effective.legacy : [],
      shadows: c.shadows.map((s) => ({ path: shortPath(s.path), note: s.note, size: s.size, hasUmbrella: s.umbrellaEntry, legacy: s.legacy })),
    })),
    env: {
      envFile: shortPath(env.envFile),
      exists: env.exists,
      shadowed: env.shadowed,
      onlyInRegistry: env.onlyInRegistry,
    },
  };

  if (asJson) { console.log(JSON.stringify(report, null, 1)); return; }

  console.log('audit-clients - donde lee cada cliente su config de MCP\n');
  const pad = Math.max(...clients.map((c) => c.label.length));
  for (const c of clients) {
    const mark = { OK: 'ok  ', PARCIAL: 'WARN', LEGACY: 'WARN', VACIO: 'WARN', 'SIN ARCHIVO': '--  ' }[c.status] ?? '    ';
    const where = c.effective ? shortPath(c.effective.path) : '(no existe)';
    console.log(`${mark} ${c.label.padEnd(pad)}  ${c.status.padEnd(12)} ${where}`);
    if (c.status === 'LEGACY' && c.effective?.legacy?.length) {
      console.log(`       └ tiene entradas viejas: ${c.effective.legacy.join(', ')} (sin "${SERVER_NAME}")`);
    }
    for (const s of c.shadows) {
      const why = s.umbrellaEntry ? 'TAMBIEN tiene la entrada' : `tiene ${s.legacy.length ? s.legacy.join('/') : 'nada'}`;
      console.log(`       └ SOMBRA (${s.note}): ${shortPath(s.path)} - ${why}`);
    }
  }

  console.log('\nEntorno (una variable real siempre gana sobre el .env):');
  if (!env.exists) {
    console.log('  --  no hay .env en la raiz del repo');
  } else {
    if (!env.shadowed.length) console.log('  ok  ninguna variable del .env esta sombreada por el entorno');
    for (const s of env.shadowed) {
      const note = s.same ? 'mismo valor' : 'VALOR DISTINTO -> el entorno gana, el .env no hace nada';
      console.log(`  ${s.same ? 'ok  ' : 'WARN'} ${s.key.padEnd(26)} ${note}${s.inRegistry ? ' [en el registro de Windows]' : ''}`);
    }
  }
  if (env.onlyInRegistry.length) {
    console.log(`  WARN variables HIK* en el registro y ausentes del .env: ${env.onlyInRegistry.join(', ')}`);
    console.log('       (asi el .env no puede cambiar nunca esos valores)');
  }
}

main();
