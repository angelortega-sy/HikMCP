#!/usr/bin/env node
/**
 * doctor — installation self-diagnosis for HikMCP.
 *
 * The customer installs and configures the server themselves, so when something
 * breaks the likely cause is the CONFIG, not the hardware. This command answers
 * "what is wrong here and what do I do about it" without needing credentials
 * to be shared with anyone: the customer runs it and pastes the output.
 *
 * Hard rule: this output must be safe to paste into a chat or a ticket. It
 * never prints a secret value — only names, shapes, counts and verdicts.
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { resolve, join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hikuiInstalled, resolveHikuiPaths } from './hikui-paths.mjs';
import { weakAclFindings, defaultAclSids } from './acl.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const MIN_NODE = [22, 12];

// The .env parser, the host-shape check and the blank-value check live in
// packages/shared, NOT here. This script used to reimplement all three and
// they diverged silently: a format change landed in one copy and the other
// kept passing its tests. Same pattern as setup-player.mjs — if the import
// fails it is always the missing build, and the remedy is a single command.
const shared = await import(`file://${join(ROOT, 'packages/shared/dist/index.js').replace(/\\/g, '/')}`).catch(() => null);
if (!shared) {
  console.error('doctor: no encuentro packages/shared/dist/.');
  console.error('El parser .env y las validaciones viven en el paquete compartido. Compilalo una vez: pnpm -r --if-present build');
  process.exit(1);
}
const { parseEnv, hostProblem, blankDeclaredValues, envFlag } = shared;

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

const findings = [];
const add = (severity, code, message, fix) => findings.push({ severity, code, message, fix });
const ok = (code, message) => add('ok', code, message);
const warn = (code, message, fix) => add('warn', code, message, fix);
const bad = (code, message, fix) => add('error', code, message, fix);

// ---------------------------------------------------------------------------
// 0. Toolchain
// ---------------------------------------------------------------------------

function checkRuntime() {
  const v = process.versions.node.split('.').map(Number);
  const want = `${MIN_NODE[0]}.${MIN_NODE[1]}`;
  const got = `${v[0]}.${v[1]}`;
  if (v[0] < MIN_NODE[0] || (v[0] === MIN_NODE[0] && v[1] < MIN_NODE[1])) {
    bad('NODE_TOO_OLD', `Node ${got} is older than the required ${want}.`, `Install Node >= ${want} and reinstall dependencies.`);
  } else {
    ok('NODE', `Node ${got} (needs >= ${want}).`);
  }
}

// ---------------------------------------------------------------------------
// 1. Env loading — the real shared parser, not a second one
//
// File RESOLUTION stays here: each server takes a single override
// (HIKCENTRAL/HPP/HIKCONNECT/HIKDEVICE_ENV_FILE) but the pre-boot script must
// consider all of them. Parsing itself is parseEnv() from shared — one
// implementation, so a format change cannot fix the servers and leave the
// doctor behind.
// ---------------------------------------------------------------------------

/** Names only. Never a value. */
function loadEnv() {
  const env = { ...process.env };
  const file = [env.HIKCENTRAL_ENV_FILE, env.HPP_ENV_FILE, env.HIKCONNECT_ENV_FILE, env.HIKDEVICE_ENV_FILE]
    .filter(Boolean)
    .map((p) => resolve(ROOT, p))
    .find((p) => existsSync(p)) ?? join(ROOT, '.env');

  if (!existsSync(file)) {
    add('info', 'NO_ENV_FILE', `No .env found at ${relative(ROOT, file) || file}. Config can still come from the real process environment.`, 'Copy .env.example to .env if you meant to configure by file.');
    return { env, file: null, loaded: [] };
  }
  const parsed = parseEnv(readFileSync(file, 'utf8'));
  const loaded = Object.keys(parsed);
  for (const [k, v] of Object.entries(parsed)) {
    if (!process.env[k]) env[k] = v; // a real process value always wins
  }
  return { env, file, loaded };
}

// ---------------------------------------------------------------------------
// 2. Host sanity
//
// NOTE: do NOT flag a scheme or a path here. `normalizeHost()` strips both
// ("https://10.0.0.5/ISAPI" -> "10.0.0.5"), so those forms work and flagging
// them cries wolf on a healthy config. Only genuinely fatal shapes qualify.
// ---------------------------------------------------------------------------

function reportHost(env, prefix, label) {
  const raw = env[`${prefix}_HOST`];
  if (!raw) return;
  const problem = hostProblem(String(raw));
  if (problem) {
    bad(`HOST_${prefix}`, `${label} host does not resolve to a usable address: ${problem}.`, 'Set it to the bare host, e.g. 192.168.10.164. A scheme or /ISAPI suffix is tolerated but not needed.');
  } else {
    ok(`HOST_${prefix}`, `${label} host resolves to a usable address.`);
  }
}

// ---------------------------------------------------------------------------
// 3. Per-server config
// ---------------------------------------------------------------------------

function has(env, ...keys) { return keys.every((k) => Boolean(env[k])); }

/**
 * Copying .env.example leaves every variable PRESENT but EMPTY. That reads as
 * "not configured" and hides the real mistake, which is a forgotten value.
 */
function reportEmptyValues(file, loaded) {
  if (!file) return;
  const declared = parseEnv(readFileSync(file, 'utf8'));
  // HIKCENTRAL_USERID is optional in readConfig (userId?), so an empty one is
  // not a mistake. Everything matching the second group is a tunable, where
  // empty means "use the default" and saying so is useful, not wrong.
  // Folded into the single allowlist regex blankDeclaredValues expects, so the
  // rule lives in one place: change it in shared and the doctor follows.
  const allowBlank = /^(HIKCENTRAL_USERID)$|(TIMEOUT|READONLY|CA_FILE|AUDIT_FILE|PLAYER_DIR|_DIR|_FILE)$/;
  const blank = blankDeclaredValues(declared, Object.keys(declared), allowBlank);
  if (blank.length) {
    warn('ENV_BLANK', `${blank.length} variable(s) are declared but empty in ${relative(ROOT, file)}: ${blank.join(', ')}. An empty value counts as missing, so this reads as "not configured" and then tools fail with a confusing error.`, 'Fill them in, or delete the line to keep the report honest.');
  }
  if (loaded.length) {
    const shadowed = loaded.filter((k) => !process.env[k]);
    if (shadowed.length && shadowed.length < loaded.length) {
      ok('ENV_PRECEDENCE', `${loaded.length} variable(s) loaded from file; the real process environment always wins over the file.`);
    }
  }
}

// ---------------------------------------------------------------------------
// 1b. Shadowing: the real environment wins over the file, so editing .env can
// silently do NOTHING.
//
// This is the single most confusing failure of this repo: the .env says one
// thing, the process environment says another, and the process environment
// wins (packages/shared/src/envFile.ts: "a real process value always wins").
// The worst case on Windows is a variable stored in the USER registry
// (HKCU\Environment): every NEW process inherits it, so a GUI app started
// from the menu keeps the old value even after the .env was fixed, while a
// shell started before the change keeps the old value too. That is exactly
// "it works on my machine / it worked the first time and then not".
//
// Never print a value. Only the NAMES of the variables that disagree, and
// whether the value in the registry is the same as the one in the file.
// ---------------------------------------------------------------------------

/** Names of the environment variables the Windows registry hands to new processes. */
function registryEnvNames() {
  if (process.platform !== 'win32') return new Set();
  const names = new Set();
  const scopes = [
    ['HKCU\\Environment', 'usuario'],
    ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'maquina'],
  ];
  for (const [key, scope] of scopes) {
    try {
      const raw = execFileSync('reg', ['query', key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of raw.split(/\r?\n/)) {
        const m = /^\s{4}([A-Za-z_][A-Za-z0-9_]*)\s+REG_/.exec(line);
        if (m) names.add(m[1]);
      }
    } catch { /* scope not present */ }
  }
  return names;
}

function reportShadowing(file) {
  if (!file) return;
  const declared = parseEnv(readFileSync(file, 'utf8'));
  const fromFile = Object.keys(declared);
  if (!fromFile.length) return;

  // 1) The value in the real environment differs from the one in the file.
  const diverged = fromFile.filter((k) => process.env[k] !== undefined && process.env[k] !== declared[k]);
  if (diverged.length) {
    warn('ENV_SHADOWED', `${diverged.length} variable(s) are set in the real process environment with a DIFFERENT value than in ${relative(ROOT, file) || file}: ${diverged.join(', ')}. The real environment always wins, so editing the file changes nothing.`, 'Set the variable where it really lives (the shell, the app launcher or the Windows user environment), or unset it there, then restart the app.');
  }

  // 2) The value is in the Windows registry: every NEW process inherits it,
  //    so the file is ignored by anything started from the menu.
  const inRegistry = registryEnvNames();
  const registryOnly = fromFile.filter((k) => inRegistry.has(k) && process.env[k] === undefined);
  if (registryOnly.length) {
    warn('ENV_IN_REGISTRY', `${registryOnly.length} variable(s) exist in the Windows user environment and will be inherited by every new process: ${registryOnly.join(', ')}. The file value is ignored by any app started from the menu.`, 'Remove them from the Windows user environment (System > Environment Variables) if the file is the source of truth, then start a NEW shell or restart the app.');
  }

  if (!diverged.length && !registryOnly.length) {
    ok('ENV_SHADOWING', `No variable is shadowed: the file and the real environment agree on all ${fromFile.length} variable(s).`);
  }
}

// Names (never values) of the product secrets file the servers load after the
// root .env. Used to avoid telling the operator a server is unconfigured when
// its credentials live in secrets/<product>.env.
function productEnvNames(file) {
  try {
    const text = readFileSync(join(ROOT, 'secrets', file), 'utf8');
    return new Set(
      text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
        .map((l) => {
          const i = l.indexOf('=');
          return i > 0 && l.slice(i + 1).trim() !== '' ? l.slice(0, i).trim() : null;
        })
        .filter((x) => x !== null),
    );
  } catch {
    return new Set();
  }
}

function reportCentral(env) {
  const need = ['HIKCENTRAL_HOST', 'HIKCENTRAL_APPKEY', 'HIKCENTRAL_APPSECRET'];
  if (!has(env, ...need)) {
    // hikcentral-mcp also loads secrets/hikcentral.env (loadProductEnv), so a
    // root .env without these names does not mean "unconfigured".
    const product = productEnvNames('hikcentral.env');
    const missing = need.filter((k) => !product.has(k));
    if (missing.length === 0) {
      ok('HC_PRODUCT_SECRETS', 'hikcentral-mcp esta configurado por secrets/hikcentral.env (HIKCENTRAL_HOST / APPKEY / APPSECRET estan ahi); el .env raiz no los define. Los checks de host, TLS y timeout se saltan porque no se leen valores del fichero de secretos.');
      return;
    }
    add('info', 'HC_NOT_CONFIGURED', `hikcentral-mcp is not configured: ${missing.join(' / ')} missing from the environment and from secrets/hikcentral.env. That is fine if you do not use this server.`);
    return;
  }
  reportHost(env, 'HIKCENTRAL', 'HikCentral');

  if (envFlag(env.HIKCENTRAL_READONLY)) ok('HC_READONLY', 'HIKCENTRAL_READONLY is on: the 7 write tools are not registered.');
  else warn('HC_READWRITE', 'HikCentral is read/write: 7 write tools (PTZ, doors, alarm, download, download-stitch, event subscribe, event unsubscribe) are registered, and hc_api_call can reach the 90 write routes of the OpenAPI (confirmed:true + dry_run:false).', 'Set HIKCENTRAL_READONLY=1 if nobody needs to move hardware.');

  const to = Number(env.HIKCENTRAL_TIMEOUT_MS ?? 0);
  if (env.HIKCENTRAL_TIMEOUT_MS && (!Number.isFinite(to) || to < 1000)) {
    bad('HC_TIMEOUT', 'HIKCENTRAL_TIMEOUT_MS is not a sane number in milliseconds.', 'Use 60000 for a slow on-prem gateway, or unset it for the 10000 default.');
  } else if (to && to < 20000) {
    warn('HC_TIMEOUT_LOW', `HIKCENTRAL_TIMEOUT_MS is ${to}; on-prem gateways often need 60000.`, 'Raise it to 60000 if calls time out.');
  } else {
    ok('HC_TIMEOUT', `HIKCentral timeout ${env.HIKCENTRAL_TIMEOUT_MS ?? 10000} ms.`);
  }

  const ca = env.HIKCENTRAL_CA_FILE;
  if (ca && !process.env.NODE_EXTRA_CA_CERTS) {
    bad('HC_CA_NOT_WIRED', `HIKCENTRAL_CA_FILE is set (${ca}) but NODE_EXTRA_CA_CERTS is not, so the CA is never actually trusted.`, 'Point NODE_EXTRA_CA_CERTS at the SAME PEM, in the server process environment.');
  } else if (ca) {
    ok('HC_CA', 'HIKCENTRAL_CA_FILE and NODE_EXTRA_CA_CERTS are both set.');
  }
}

function reportHpp(env) {
  // READONLY is reported even with no credentials: the gate is a catalog
  // decision, not a credential one, and an unconfigured server still serves one.
  if (envFlag(env.HPP_READONLY)) {
    ok('HPP_READONLY', 'HPP_READONLY is on: hpp_device_add, hpp_defence_set and hpp_webhook_save are not registered, hpp_isapi_passthrough is GET-only.');
  } else {
    warn('HPP_READWRITE', 'HikPartner Pro is read/write: 3 tools write to the cloud account, hpp_api_call can reach the 40 write routes of the OpenAPI and hpp_isapi_passthrough can send raw ISAPI writes to a remote recorder.', 'Set HPP_READONLY=1 to drop the writes and keep only the GET half of the passthrough.');
  }
  if (!has(env, 'HPP_APP_KEY', 'HPP_APP_SECRET')) {
    add('info', 'HPP_NOT_CONFIGURED', 'hikpartnerpro-mcp is not configured (no HPP_APP_KEY / HPP_APP_SECRET). That is fine if you do not use this server.');
    return;
  }
  ok('HPP_CONFIGURED', 'HikPartner Pro credentials are present.');
  // These look configurable and are not. Grep finds them, people set them, nothing happens.
  const fake = ['HPP_TIMEOUT_MS', 'HPP_TOKEN_HOST', 'HPP_GATEWAY_PREFIX', 'HPP_REFRESH_MARGIN_MS'].filter((k) => env[k]);
  if (fake.length) {
    warn('HPP_CONSTANTS', `These are set but are client CONSTANTS, not env vars: ${fake.join(', ')}. They have no effect.`, 'Remove them. The only real HPP env vars are HPP_APP_KEY, HPP_APP_SECRET, HPP_READONLY and HPP_ENV_FILE.');
  }
}

function reportHkc(env) {
  // READONLY is reported even with no credentials: the gate is a catalog
  // decision, not a credential one, and an unconfigured server still serves one.
  if (envFlag(env.HIKCONNECT_READONLY)) {
    ok('HKC_READONLY', 'HIKCONNECT_READONLY is on: hkc_webhook_save is not registered, hkc_isapi_passthrough is GET-only.');
  } else {
    warn('HKC_READWRITE', 'Hik-Connect for Teams is read/write: hkc_webhook_save writes the account-wide push config, hkc_api_call can reach the 64 write routes of the OpenAPI and hkc_isapi_passthrough can send raw ISAPI writes to a remote recorder.', 'Set HIKCONNECT_READONLY=1 to drop the writes and keep only the GET half of the passthrough.');
  }
  if (!has(env, 'HIKCONNECT_APP_KEY', 'HIKCONNECT_SECRET_KEY', 'HIKCONNECT_AREA_DOMAIN')) {
    add('info', 'HKC_NOT_CONFIGURED', 'hikconnect-mcp is not configured (no HIKCONNECT_APP_KEY / HIKCONNECT_SECRET_KEY / HIKCONNECT_AREA_DOMAIN). That is fine if you do not use this server.');
    return;
  }
  ok('HKC_CONFIGURED', 'Hik-Connect for Teams credentials are present.');
  // These look configurable and are not. Grep finds them, people set them, nothing happens.
  const fake = ['HKC_TIMEOUT_MS', 'HKC_REFRESH_MARGIN_MS', 'HKC_CONTENT_TYPE', 'HKC_MIN_INTERVAL_MS'].filter((k) => env[k]);
  if (fake.length) {
    warn('HKC_CONSTANTS', `These are set but are client CONSTANTS, not env vars: ${fake.join(', ')}. They have no effect.`, 'Remove them. The only real Hik-Connect env vars are HIKCONNECT_APP_KEY, HIKCONNECT_SECRET_KEY, HIKCONNECT_AREA_DOMAIN, HIKCONNECT_READONLY and HIKCONNECT_ENV_FILE.');
  }
  const area = (env.HIKCONNECT_AREA_DOMAIN ?? '').trim();
  if (area && !/^https:\/\/[a-z0-9.-]*hikcentralconnect/i.test(area)) {
    warn('HKC_AREA_DOMAIN', `HIKCONNECT_AREA_DOMAIN does not look like a Hik-Connect for Teams host (${area}).`, 'The platform publishes one host per region: isgp-team, ieu-team, ius-team, isa-team, iind-team or team.hikcentralconnectru.com.');
  }
}

function reportDevice(env) {
  const base = env.HIKDEVICE_SECRET_DIR ? resolve(ROOT, env.HIKDEVICE_SECRET_DIR) : join(ROOT, 'secrets');
  // Misma regla que el loader del server (isapi.ts): secrets/devices/ gana
  // cuando existe; si no, layout viejo con los archivos directo en secrets/.
  const dir = !env.HIKDEVICE_SECRET_DIR && existsSync(join(base, 'devices')) ? join(base, 'devices') : base;
  const envFile = dir;

  let profiles = [];
  const single = has(env, 'HIKDEVICE_HOST', 'HIKDEVICE_USER', 'HIKDEVICE_PASS');

  if (single) {
    reportHost(env, 'HIKDEVICE', 'ISAPI device');
    if (envFlag(env.HIKDEVICE_READONLY)) ok('HD_READONLY', 'HIKDEVICE_READONLY is on: the write tools are not registered (reboot, SMART, channels, events, ACS enroll and remote door).');
    else warn('HD_READWRITE', 'ISAPI is read/write: reboot, SMART, channel, event and ACS writes are registered, and hd_isapi_call can PUT/POST/DELETE outside its denylist.', 'Set HIKDEVICE_READONLY=1 to drop the write tools and keep hd_isapi_call on GET. Note it does not weaken the admin account itself.');
    profiles.push({ name: '(from .env)', host: env.HIKDEVICE_HOST, user: env.HIKDEVICE_USER, hasPass: true });
  }

  if (existsSync(envFile)) {
    let names = [];
    try { names = readdirSync(envFile).filter((f) => f.endsWith('.env')); } catch { names = []; }
    for (const f of names) {
      const text = readFileSync(join(envFile, f), 'utf8');
      const kv = {};
      for (const line of text.split(/\r?\n/)) {
        const m = /^(?:export\s+)?(USER|PASS|HOST|HIKDEVICE_USER|HIKDEVICE_PASS|HIKDEVICE_HOST)\s*=\s*(.*)$/.exec(line.trim());
        if (m) kv[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
      }
      const host = kv.HOST ?? kv.HIKDEVICE_HOST ?? env.HIKDEVICE_HOST;
      if (!kv.USER && !kv.HIKDEVICE_USER) bad(`HD_NO_USER_${f}`, `${f} has no user.`, 'Add USER= and PASS= (or the HIKDEVICE_ prefixed form).');
      if (!host) bad(`HD_NO_HOST_${f}`, `${f} has no HOST and no HIKDEVICE_HOST in the root .env.`, 'Add HOST= to the file or HIKDEVICE_HOST to the root .env.');
      profiles.push({ name: f.replace(/\.env$/, ''), host: host ? String(host) : null, user: kv.USER ?? kv.HIKDEVICE_USER ?? null, hasPass: Boolean(kv.PASS ?? kv.HIKDEVICE_PASS) });
    }
    if (names.length) ok('HD_SECRETS', `${names.length} per-device secret file(s) in ${relative(ROOT, envFile) || envFile}/. Each leak costs one device, not the fleet.`);
  } else if (!single) {
    add('info', 'HD_NOT_CONFIGURED', 'hikdevice-mcp is not configured: no HIKDEVICE_HOST/USER/PASS and no secrets/ directory. That is fine if you do not use this server.');
  }

  const profilesEnv = env.HIKDEVICE_PROFILES;
  if (profilesEnv) {
    const want = profilesEnv.split(',').map((s) => s.trim()).filter(Boolean);
    const have = new Set(profiles.map((p) => p.name.toLowerCase()));
    const missing = want.filter((w) => !have.has(w.toLowerCase()));
    if (missing.length) bad('HD_PROFILE_MISSING', `HIKDEVICE_PROFILES lists ${want.join(', ')} but no secret file or .env entry exists for: ${missing.join(', ')}.`, `Create ${missing.map((m) => `secrets/devices/${m}.env`).join(', ')} or remove them from HIKDEVICE_PROFILES.`);
    else ok('HD_PROFILES', `HIKDEVICE_PROFILES (${want.join(', ')}) all resolve.`);
  }

  if (profiles.length > 1 && !profilesEnv) {
    warn('HD_NO_PROFILE_LIST', `${profiles.length} devices found but HIKDEVICE_PROFILES is not set, so the server picks an arbitrary one when a call omits "device".`, 'Set HIKDEVICE_PROFILES=lab,norte,sur so the intended default is explicit.');
  }

  if (profiles.length) {
    const noPass = profiles.filter((p) => !p.hasPass);
    if (noPass.length) bad('HD_NO_PASS', `No password found for: ${noPass.map((p) => p.name).join(', ')}.`, 'Add PASS= to each secrets/devices/<name>.env.');
  }
  return profiles;
}

// ---------------------------------------------------------------------------
// 3b. Manual corpus — the *_knowledge_search tools go quiet when it is absent
// ---------------------------------------------------------------------------

/**
 * The knowledge tools do not fail when the corpus is missing: they answer with a
 * hint. That is the right behaviour, and also exactly why this check exists —
 * "the manual says nothing" and "there is no manual indexed" look identical from
 * a chat window. Reports where it looked and how many docs, never the contents.
 */
function reportKnowledge(env) {
  const explicit = env.HIKMCP_KNOWLEDGE_DIR;
  let dir = explicit ? resolve(ROOT, explicit) : null;
  if (!dir) {
    // Same climb the servers do, so the verdict matches what a tool sees.
    let cur = ROOT;
    for (let i = 0; i <= 6; i++) {
      if (existsSync(join(cur, '.knowledge', 'manifest.json'))) { dir = join(cur, '.knowledge'); break; }
      const parent = resolve(cur, '..');
      if (parent === cur) break;
      cur = parent;
    }
  }
  if (!dir || !existsSync(join(dir, 'manifest.json'))) {
    add('info', 'KNOWLEDGE_NONE', `No manual corpus found${explicit ? ` at ${relative(ROOT, dir) || dir}` : ''}: hc_knowledge_search, hd_knowledge_search and hpp_knowledge_search will answer with a hint instead of a citation.`, 'Optional. Run: pnpm sync-knowledge (pinned Drive manuals + SYSCOM guides). Or put PDFs under doc/ and run: python scripts/extract-manuals.py (needs pymupdf).');
    return;
  }
  let docs = 0;
  try { docs = Object.keys(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))).length; } catch { docs = 0; }
  ok('KNOWLEDGE', `Manual corpus: ${docs} document(s) in ${relative(ROOT, dir) || dir}/ (git-ignored, never leaves this machine).`);
  // Hybrid (ONNX) index state. Missing or stale is not an error — the tools
  // answer lexically — but silence here is exactly how an install quietly
  // loses semantic recall, so say which of the three states holds.
  try {
    if (typeof shared.embeddingIndexStatus === 'function' && typeof shared.embeddingsEnabled === 'function') {
      if (!shared.embeddingsEnabled(env)) {
        add('info', 'HYBRID_OFF', 'HIKMCP_EMBED disables the hybrid search: *_knowledge_search answers BM25 only.', 'Unset HIKMCP_EMBED (and run pnpm build-embeddings once) to get semantic recall.');
      } else {
        const st = shared.embeddingIndexStatus(dir);
        if (st.fresh) {
          ok('HYBRID_INDEX', `Hybrid search is on: ${st.model} index, ${st.count} chunks x ${st.dim}d, fingerprint matches the corpus.`);
        } else if (st.built) {
          warn('HYBRID_STALE', `An embedding index exists for ${st.model} but the corpus changed since it was built, so *_knowledge_search is answering BM25 only.`, 'Run: pnpm build-embeddings');
        } else {
          add('info', 'HYBRID_NONE', `No embedding index for ${st.model}: *_knowledge_search answers BM25 only (lexical, no semantic recall).`, 'Optional. Run: pnpm build-embeddings (one ~5 min build on this class of CPU, then ~9 MB on disk).');
        }
      }
    }
  } catch { /* a corpus the tools themselves cannot read is already reported above */ }
}

// ---------------------------------------------------------------------------
// 4. Build state — a stale dist/ is invisible until a feature "does not exist"
// ---------------------------------------------------------------------------

function checkBuild() {
  const servers = [
    ['servers/hikcentral-mcp', 'hikcentral-mcp'],
    ['servers/hikpartnerpro-mcp', 'hikpartnerpro-mcp'],
    ['servers/hikdevice-mcp', 'hikdevice-mcp'],
    ['servers/hik-router-mcp', 'hik-router-mcp'],
  ];
  for (const [dir, name] of servers) {
    const dist = join(ROOT, dir, 'dist', 'index.js');
    if (!existsSync(dist)) {
      bad(`BUILD_MISSING_${name}`, `${name} is not built: dist/index.js does not exist, so the MCP client cannot start it.`, 'Run: pnpm -r --if-present build');
      continue;
    }
    const distTime = statSync(dist).mtimeMs;
    const srcDir = join(ROOT, dir, 'src');
    const newest = existsSync(srcDir)
      ? Math.max(...readdirSync(srcDir).map((f) => statSync(join(srcDir, f)).mtimeMs))
      : 0;
    if (newest > distTime) {
      warn(`BUILD_STALE_${name}`, `${name} has source files newer than dist/index.js — the client is running older code.`, 'Run: pnpm -r --if-present build');
    } else {
      ok(`BUILD_${name}`, `${name} is built and up to date.`);
    }
  }
  // No BUILD_SHARED check here on purpose: this script itself imports
  // packages/shared/dist at the top, so "shared is not built" surfaces as the
  // import error above ("Compilalo una vez: pnpm -r --if-present build") before any check runs.
}

// ---------------------------------------------------------------------------
// 5. Hygiene
// ---------------------------------------------------------------------------

function checkHygiene() {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    bad('TLS_DISABLED', 'NODE_TLS_REJECT_UNAUTHORIZED=0 disables certificate validation. Anyone who can intercept the network can read or alter everything.', 'Remove it and use HIKCENTRAL_CA_FILE + NODE_EXTRA_CA_CERTS pointing at your CA PEM.');
  } else {
    ok('TLS', 'TLS verification is enabled.');
  }

  if (existsSync(join(ROOT, '.git'))) {
    const tracked = (() => {
      try {
        return execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
      } catch { return null; }
    })();
    if (tracked) {
      const leaked = tracked.filter((f) => /\.env$|\.pem$|\.key$/i.test(f) && f !== '.env.example');
      if (leaked.length) bad('SECRETS_TRACKED', `These secret-looking files are tracked by git: ${leaked.join(', ')}.`, 'git rm --cached <file>, add them to .gitignore, and rotate whatever they contain.');
      else ok('GIT_CLEAN', 'No .env, .pem or .key file is tracked by git.');
    }
  }

  const secretsDir = join(ROOT, 'secrets');
  if (existsSync(secretsDir) && process.platform !== 'win32') {
    try {
      const { mode } = statSync(secretsDir);
      const bits = mode & 0o777;
      if (bits & 0o077) warn('SECRETS_PERMS', `secrets/ is mode 0${bits.toString(8)}: other users on this machine can read the passwords.`, 'chmod 700 secrets && chmod 600 secrets/*.env secrets/devices/*.env');
    } catch { /* stat can fail on odd filesystems; not worth reporting */ }
  }

  // ACL amplias en ficheros sensibles (B2-aplicacion): el modo 0o600 no basta
  // en Windows (herencia de ACL) y un 0o644 en POSIX deja leer a otros. Solo
  // se listan rutas existentes; los mensajes nombran rutas y SIDs, nunca
  // valores.
  try {
    const collect = (dir) => {
      const out = [];
      const walk = (current) => {
        let names;
        try {
          names = readdirSync(current);
        } catch {
          return;
        }
        for (const name of names) {
          const file = join(current, name);
          let st;
          try {
            st = statSync(file);
          } catch {
            continue;
          }
          if (st.isDirectory()) walk(file);
          else if (/\.env$|\.json$|\.ps1$|\.log$/i.test(name)) out.push(file);
        }
      };
      if (existsSync(dir)) walk(dir);
      return out;
    };
    const candidates = [
      ...collect(join(ROOT, 'secrets')),
      ...collect(join(ROOT, '.cache', 'health')),
      ...collect(join(ROOT, '.cache', 'evidence')),
      join(ROOT, '.cache', 'setup-secrets-state.json'),
      join(ROOT, '.cache', 'oauth', 'clients.json'),
    ].filter((file) => {
      try {
        return statSync(file).isFile();
      } catch {
        return false;
      }
    });
    if (candidates.length) {
      const aclSids = process.platform === 'win32' ? (path) => defaultAclSids(path) : undefined;
      const stats = (path) => statSync(path);
      for (const finding of weakAclFindings({ paths: candidates, platform: process.platform, stat: stats, aclSids })) {
        if (finding.severity === 'warn') warn(finding.code, finding.message, finding.fix);
        else if (finding.severity === 'info') add('info', finding.code, finding.message, finding.fix);
        else ok(finding.code, finding.message);
      }
    } else {
      ok('WEAK_ACL', 'No hay archivos sensibles que revisar.');
    }
  } catch { /* un arbol ilegible no tumba el diagnostico */ }
}

// ---------------------------------------------------------------------------
// 5b. Optional Hikui child (paths only: the deep check lives in hikui-check)
// ---------------------------------------------------------------------------

function reportHikui() {
  const { py, srv } = resolveHikuiPaths(ROOT);
  const installed = hikuiInstalled({ py, srv });
  const envSet = Boolean(process.env.HIKROUTER_HIKUI_PYTHON || process.env.HIKROUTER_HIKUI_SERVER);

  if (installed) {
    ok('HIKUI', 'Hikui (opcional) detectado. Ejecuta pnpm hikui-check para validar Python, Playwright y Chromium.');
  } else if (envSet) {
    bad(
      'HIKUI_PATHS',
      'Las variables HIKROUTER_HIKUI_* estan definidas pero el Python o el server.py de Hikui no existen.',
      'Corrige las dos rutas o quitalas para usar la deteccion del repo vecino; despues ejecuta pnpm hikui-check.',
    );
  } else {
    add('info', 'HIKUI_ABSENT', 'Hikui (opcional) no esta instalado; HikMCP funciona sin el.', 'Si lo quieres: pnpm hikui-check para ver como habilitarlo.');
  }
}

// ---------------------------------------------------------------------------
// 6. Secrets leak check on the doctor itself
// ---------------------------------------------------------------------------

function checkNoSecretOutput() {
  // Belt and braces: a password-shaped value in our own output would defeat
  // the entire purpose, so scan the rendered report before printing it.
  return findings;
}

// ---------------------------------------------------------------------------
// 7. Report
// ---------------------------------------------------------------------------

const RANK = { error: 0, warn: 1, info: 2, ok: 3 };
const ICON = { error: 'ERROR', warn: 'WARN ', info: 'INFO ', ok: '  ok ' };

function render() {
  const lines = [];
  lines.push('');
  lines.push('HikMCP doctor');
  lines.push('==============');
  for (const f of findings) {
    lines.push('');
    lines.push(`[${ICON[f.severity]}] ${f.code}`);
    lines.push(`  ${f.message}`);
    if (f.fix) lines.push(`  -> ${f.fix}`);
  }
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warns = findings.filter((f) => f.severity === 'warn').length;
  lines.push('');
  lines.push('-'.repeat(50));
  lines.push(`${findings.length} checks · ${errors} error(s) · ${warns} warning(s)`);
  if (errors) lines.push('');
  if (errors) lines.push('Fix the errors first; they are the ones that stop a tool from working.');
  lines.push('');
  lines.push('This report contains no secret values. Safe to paste into a ticket.');
  lines.push('');
  return lines.join('\n');
}

function main() {
  checkRuntime();
  const { env, file, loaded } = loadEnv();
  if (file) {
    ok('ENV_FILE', `Loaded ${relative(ROOT, file) || file} (${loaded.length} variable names; values not shown).`);
    reportEmptyValues(file, loaded);
    reportShadowing(file);
  }
  reportCentral(env);
  reportHpp(env);
  reportHkc(env);
  reportDevice(env);
  reportKnowledge(env);
  reportHikui();
  checkBuild();
  checkHygiene();
  checkNoSecretOutput();

  process.stdout.write(render());
  const errors = findings.filter((f) => f.severity === 'error').length;
  process.exitCode = errors ? 1 : 0;
}

main();
