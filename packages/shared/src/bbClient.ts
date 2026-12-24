// Bumblebee: the internal API the HikCentral web client itself calls.
//
// Why this exists: the documented Artemis OpenAPI (hcClient.ts) covers 234
// routes and almost none of the administration surface (adding devices, areas
// CRUD, recording plans, storage/disk telemetry, users, system configuration).
// The web client talks to `/ISAPI/Bumblebee/<Module>/<V>/<path>` with a method
// override in the query and a session cookie, and that is where the whole admin
// surface lives (535 endpoints extracted from the V3.1.0.0 web bundles).
//
// Posture: READ-ONLY BY DEFAULT. The read entry points only issue `MT=GET`.
// Writes go through a separate, explicitly gated path (bbWriteEnvelope) that
// needs `confirmed: true` AND `dryRun: false`, only accepts a curated
// allowlist of routes (fail closed) and audits every decision. A hard denylist
// rejects state-changing and secret-bearing routes even when the verb is GET,
// and every payload goes through redactBb() before it can reach a tool (device
// lists answer with `Password` and `StreamSecretKey`, logins with `AesSourceKey`).
//
// Measured contract (HikCentral Professional V3.1.0.0):
//   - always HTTP POST, the real verb travels in the query
//     (`?MT=GET|PUT|POST|DELETE`, some routes add `&CT=0`);
//   - always HTTP 200: the real status is `ResponseStatus.ErrorCode`
//     (0 ok, 1 route not supported by that plugin, 2 invalid body,
//      216 no session/permission, 217 wrong method, 10004 server protocol error);
//   - login = `Platform/V1/Security/Crypto` (salt + challenge) then
//     `Platform/V1/Login` with SHA-256 iterated `Iterations1`/`Iterations2`
//     times, base64 of the hex digest; the answer sets `SID` + `CRYPTO`.
import { createHash } from 'node:crypto';
import { auditLog } from './audit.js';
import { networkCauseHint, normalizeHost } from './hcClient.js';

export const BUMBLEBEE_PREFIX = '/ISAPI/Bumblebee';

export interface BbConfig {
  /** host[:port] of the web portal, no scheme. */
  host: string;
  user: string;
  pass: string;
  timeoutMs: number;
  caFile?: string;
  /** Value the server expects in LoginRequest.LoginAddress (portal hostname). */
  loginAddress: string;
}

export interface BbEnvelope<T = unknown> {
  code: number;
  errorModule?: number;
  data?: T;
  /** Any other ResponseStatus field (debug strings, unknown codes' context). */
  extra?: Record<string, unknown>;
  /** Server-side timings, only when the caller asks for them. */
  timings?: Record<string, number>;
}

export class BbError extends Error {
  constructor(public code: string, message: string, public detail?: Record<string, unknown>) {
    super(message);
    this.name = 'BbError';
  }
}

export const isBbError = (e: unknown): e is BbError => e instanceof BbError;

/** Error codes seen in the lab. The raw code is always kept next to the meaning. */
export const BB_ERROR_CODES: Record<string, string> = {
  '0': 'ok',
  '1': 'route not supported by this plugin (the path exists in another module, or the plugin builds it dynamically)',
  '2': 'invalid request body: the wrapper object this operation expects is missing or wrong',
  '216': 'not authenticated or no permission: the web session is missing/expired (this client re-logins once) or the account lacks the permission for this section',
  '217': 'wrong method for this route: the MT override does not match what the server expects (some routes need &CT=0 or a different verb)',
  '10004': 'internal protocol error on the server; the detail is only in the server log',
};

export function describeBbCode(code: number | string): string {
  return BB_ERROR_CODES[String(code)] ?? 'unknown Bumblebee error code (the server log has the detail)';
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

// Substring match on the key name, like hcClient.redact: any key that smells
// like a credential disappears. `value` is deliberately NOT here: the audit
// lesson from Hikui is that a generic key must never be able to carry a secret
// by accident, so callers pass secrets in keys that are named like secrets.
const BB_SUBSTRING_KEYS = [
  'password', 'passwd', 'secret', 'token', 'authorization', 'appkey',
  'signature', 'cookie', 'aeskey', 'encryinfo', 'privatekey', 'credential',
];
// Exact keys (case-insensitive): short names that would false-positive as a
// substring (`sid` matches "inside"/"resident", `salt` matches nothing useful).
const BB_EXACT_KEYS = ['sid', 'crypto', 'salt', 'challenge', 'aessourcekey', 'urltoken', 'logintoken'];

export function redactBb(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return '[max-depth]';
  if (Array.isArray(value)) return value.map((v) => redactBb(v, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => {
    const low = k.toLowerCase();
    const secret = BB_EXACT_KEYS.includes(low) || BB_SUBSTRING_KEYS.some((s) => low.includes(s));
    return [k, secret ? '***' : redactBb(v, depth + 1)];
  }));
}

// ---------------------------------------------------------------------------
// Route gate: shape + hard denylist. The catalogue is augmentation, never gate.
// ---------------------------------------------------------------------------

const PATH_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_\-./]*$/;

/**
 * Routes that must never be reachable through this client, not even with
 * MT=GET. Two families: state-changing routes (upgrade, restore, reset) and
 * secret/PII-bearing ones (user accounts, credentials, photos, SSH settings).
 * Keep it as a denylist of families, not of single paths: the web client
 * versions these routes between releases.
 */
const DENY_PATTERNS: readonly RegExp[] = [
  /maintenance\//i,                       // Upgrade, UpgradeState, DatabaseRestore, BackupUploadCheck
  /firmware/i,
  /(serverinforeset|factoryreset|\/reset)/i,
  /(secretkey|dbpassword|changepassword|\/password|\/crypto|\/login|\/logout)/i,
  /permission\/security\/(users|usergroup|locked|unlock)/i,
  /permission\/users/i,
  /personcredential/i,                    // photos + credentials (PII)
  /\/storage\/picture(\/|$)/i,             // image bytes by URL token (Platform/V0/Storage/Picture?URL=...)
  /\/photo(\/|$)/i,                        // person/visitor photos
  /sshsetting/i,
  /(regeditinfo|developlog|\/debug)/i,
  /license\/active/i,
];

export interface BbRouteCheck { ok: boolean; reason?: string; }

export function checkBbRoute(path: string): BbRouteCheck {
  const clean = path.trim().replace(/^\/+/, '');
  if (!clean) return { ok: false, reason: 'empty path' };
  if (clean.length > 200) return { ok: false, reason: 'path too long' };
  if (clean.includes('..') || clean.includes('//')) return { ok: false, reason: 'path traversal or empty segment' };
  if (!PATH_SHAPE.test(clean)) {
    return { ok: false, reason: 'path may only contain letters, digits, and _ - . / (the query is built by the client)' };
  }
  const denied = DENY_PATTERNS.find((re) => re.test(clean));
  if (denied) {
    return { ok: false, reason: `route denied by policy (${denied.source}): this family is state-changing or secret-bearing and stays out of the read-only client` };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Host of the web portal, or undefined. The portal usually lives on the gateway host. */
export function readBbHost(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.HIKCENTRAL_WEB_HOST || env.HIKCENTRAL_HOST;
  return raw ? normalizeHost(raw) : undefined;
}

export interface BbEnvStatus {
  host: boolean;
  user: boolean;
  pass: boolean;
  /** NODE_TLS_REJECT_UNAUTHORIZED=0: lab only, the doctor reports it as an error. */
  tlsDisabled: boolean;
  caFile?: string;
}

export function bbEnvStatus(env: NodeJS.ProcessEnv): BbEnvStatus {
  return {
    host: Boolean(readBbHost(env)),
    user: Boolean(env.HIKCENTRAL_WEB_USER),
    pass: Boolean(env.HIKCENTRAL_WEB_PASS),
    tlsDisabled: /^(0|false)$/i.test(env.NODE_TLS_REJECT_UNAUTHORIZED ?? ''),
    caFile: env.HIKCENTRAL_CA_FILE || undefined,
  };
}

/** Values are never surfaced: only the names of the variables that are missing. */
export function readBbConfig(env: NodeJS.ProcessEnv): BbConfig {
  const host = readBbHost(env);
  const user = env.HIKCENTRAL_WEB_USER;
  const pass = env.HIKCENTRAL_WEB_PASS;
  const missing: string[] = [];
  if (!host) missing.push('HIKCENTRAL_WEB_HOST (or HIKCENTRAL_HOST)');
  if (!user) missing.push('HIKCENTRAL_WEB_USER');
  if (!pass) missing.push('HIKCENTRAL_WEB_PASS');
  if (missing.length) throw new BbError('CONFIG', `Missing env (values hidden): ${missing.join(', ')}`);
  return {
    host: host!,
    user: user!,
    pass: pass!,
    timeoutMs: Number(env.HIKCENTRAL_WEB_TIMEOUT_MS ?? 15_000) || 15_000,
    caFile: env.HIKCENTRAL_CA_FILE || undefined,
    loginAddress: host!.split(':')[0],
  };
}

// ---------------------------------------------------------------------------
// Login (internal: the only place that issues a verb other than GET)
// ---------------------------------------------------------------------------

function sha256hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/**
 * The web client's `n(s, k)`: SHA-256 (hex) applied k times, then base64 of the
 * ASCII hex string (64 chars -> 88). Verified end to end against V3.1.0.0.
 */
export function bbIterateB64(input: string, iterations: number): string {
  const k = Math.max(1, Math.floor(iterations) || 1);
  let cur = input;
  for (let i = 1; i < k; i++) cur = sha256hex(cur);
  return Buffer.from(sha256hex(cur), 'utf8').toString('base64');
}

/** 1 = plain account, 3 = domain\\user or domain/user, 4 = non-admin, 5 = Azure. */
export function bbLoginModel(user: string, isAdmin = true): number {
  if (/[\\/]/.test(user)) return 3;
  return isAdmin ? 1 : 4;
}

export interface BbLoginInfo {
  userName?: string;
  displayName?: string;
  userType?: number;
  softVersion?: string;
  displayVersion?: string;
  protocolVersion?: string;
  haveInnerSuperPermission?: boolean;
  isUserFirstLogin?: boolean;
  /** Raw value from the server: seconds until the password expires reminder, if any. */
  passwordExpiryRemind?: number;
  webSessionValidityTime?: number;
  installClusterType?: number;
  permissionCount?: number;
  supportClientVersion?: string[];
}

interface BbSession {
  key: string;
  cookies: Map<string, string>;
  login: BbLoginInfo;
  expiresAt: number;
}

const sessions = new Map<string, BbSession>();
const inflight = new Map<string, Promise<BbSession>>();
const sessionKey = (cfg: BbConfig): string => `${cfg.host}|${cfg.user}`;

interface RawOptions {
  jar: Map<string, string>;
  sendCookies: boolean;
  ct?: boolean;
  /** Skips the route gate. Only the login handshake uses it. */
  internal?: boolean;
  timings?: boolean;
}

function absorbCookies(jar: Map<string, string>, res: Response): void {
  const raw = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') ?? ''].filter(Boolean);
  for (const sc of raw) {
    const pair = sc.split(';')[0] ?? '';
    const idx = pair.indexOf('=');
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
}

async function bbRequest<T = unknown>(
  cfg: BbConfig,
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  body: unknown,
  opts: RawOptions,
): Promise<BbEnvelope<T>> {
  const clean = path.trim().replace(/^\/+/, '');
  if (!opts.internal) {
    const gate = checkBbRoute(clean);
    if (!gate.ok) throw new BbError('DENIED', `Bumblebee ${clean}: ${gate.reason}`);
  }
  const url = `https://${cfg.host}${BUMBLEBEE_PREFIX}/${clean}?MT=${method}${opts.ct ? '&CT=0' : ''}`;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/xml, text/xml, */*',
  };
  if (opts.sendCookies && opts.jar.size) {
    headers.cookie = [...opts.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (e) {
    throw new BbError('NETWORK', `Bumblebee unreachable at https://${cfg.host}${BUMBLEBEE_PREFIX}/${clean}: ${(e as Error).message}${networkCauseHint(e)}`);
  }
  absorbCookies(opts.jar, res);
  if (!res.ok) throw new BbError(`HTTP_${res.status}`, `Bumblebee HTTP ${res.status} on ${clean}`);
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new BbError('BAD_JSON', `Non-JSON Bumblebee response on ${clean} (${text.length} chars)`);
  }
  const rs = (json as { ResponseStatus?: Record<string, unknown> })?.ResponseStatus;
  if (!rs || typeof rs !== 'object') throw new BbError('BAD_ENVELOPE', `Bumblebee response without ResponseStatus on ${clean}`);
  const code = Number(rs.ErrorCode ?? Number.NaN);
  const env: BbEnvelope<T> = { code };
  if (typeof rs.ErrorModule === 'number') env.errorModule = rs.ErrorModule;
  if (rs.Data !== undefined) env.data = rs.Data as T;
  const extra: Record<string, unknown> = {};
  const timings: Record<string, number> = {};
  for (const [k, v] of Object.entries(rs)) {
    if (k === 'ErrorCode' || k === 'ErrorModule' || k === 'Data') continue;
    if (opts.timings && /^Exec|^Rsp/.test(k) && typeof v === 'number') timings[k] = v;
    else extra[k] = v;
  }
  if (Object.keys(extra).length) env.extra = redactBb(extra) as Record<string, unknown>;
  if (Object.keys(timings).length) env.timings = timings;
  return env;
}

function sanitizeLogin(login: Record<string, unknown> | undefined): BbLoginInfo {
  const l = login ?? {};
  const perm = l.Permission as Record<string, unknown> | undefined;
  return {
    userName: typeof l.UserName === 'string' ? l.UserName : undefined,
    displayName: typeof l.DisplayName === 'string' ? l.DisplayName : undefined,
    userType: typeof l.UserType === 'number' ? l.UserType : undefined,
    softVersion: typeof l.SoftVersion === 'string' ? l.SoftVersion : undefined,
    displayVersion: typeof l.DisplayVersion === 'string' ? l.DisplayVersion : undefined,
    protocolVersion: typeof l.ProtocolVersion === 'string' ? l.ProtocolVersion : undefined,
    haveInnerSuperPermission: typeof l.HaveInnerSuperPermission === 'boolean' ? l.HaveInnerSuperPermission : undefined,
    isUserFirstLogin: typeof l.IsUserFirstLogin === 'boolean' ? l.IsUserFirstLogin : undefined,
    passwordExpiryRemind: typeof l.PasswordExpiryRemind === 'number' ? l.PasswordExpiryRemind : undefined,
    webSessionValidityTime: typeof l.WebSessionValidityTime === 'number' ? l.WebSessionValidityTime : undefined,
    installClusterType: typeof l.InstallClusterType === 'number' ? l.InstallClusterType : undefined,
    permissionCount: perm ? Object.keys(perm).length : undefined,
    supportClientVersion: Array.isArray(l.SupportClientVersion) ? (l.SupportClientVersion as unknown[]).map(String) : undefined,
  };
}

function businessError(path: string, env: BbEnvelope): BbError {
  const extra = env.extra && Object.keys(env.extra).length ? ` Server context: ${JSON.stringify(env.extra).slice(0, 300)}` : '';
  return new BbError(`BB_${env.code}`, `Bumblebee ${path} failed with code ${env.code}: ${describeBbCode(env.code)}.${extra}`, { code: env.code, extra: env.extra });
}

async function bbLogin(cfg: BbConfig): Promise<BbSession> {
  const jar = new Map<string, string>();
  const cryptoEnv = await bbRequest<{ CryptoResponse?: Record<string, unknown> }>(
    cfg,
    'Platform/V1/Security/Crypto',
    'GET',
    { CryptoRequest: { UserName: cfg.user, PasswordType: 0, LoginModel: bbLoginModel(cfg.user) } },
    { jar, sendCookies: false, internal: true },
  );
  if (cryptoEnv.code !== 0) throw businessError('Platform/V1/Security/Crypto', cryptoEnv);
  const cr = cryptoEnv.data?.CryptoResponse;
  const salt = typeof cr?.Salt === 'string' ? cr.Salt : '';
  const challenge = typeof cr?.Challenge === 'string' ? cr.Challenge : '';
  if (!salt || !challenge) {
    throw new BbError('AUTH', 'Bumblebee Crypto answer without Salt/Challenge: the login handshake changed, or the account does not exist. No credential was sent.');
  }
  const h1 = bbIterateB64(cfg.pass + salt, Number(cr?.Iterations1 ?? 10_000));
  const h2 = bbIterateB64(h1 + challenge, Number(cr?.Iterations2 ?? 10_000));
  const loginEnv = await bbRequest<{ Login?: Record<string, unknown> }>(
    cfg,
    'Platform/V1/Login',
    'POST',
    { LoginRequest: { UserName: cfg.user, Password: h2, LoginAddress: cfg.loginAddress, LoginModel: bbLoginModel(cfg.user), IsRSMWebLogin: 0 } },
    // The Crypto answer sets the `CRYPTO` cookie and Login only succeeds with it:
    // without that cookie the server answers code 2 ("new CCmdTask can not in
    // protocal"), which looks like a wrong password but is a missing context.
    { jar, sendCookies: true, ct: true, internal: true },
  );
  if (loginEnv.code !== 0) {
    throw new BbError('AUTH', `Bumblebee login refused (code ${loginEnv.code}: ${describeBbCode(loginEnv.code)}). Check HIKCENTRAL_WEB_USER/HIKCENTRAL_WEB_PASS and whether the account is locked.`);
  }
  const info = sanitizeLogin(loginEnv.data?.Login);
  if (!jar.size) throw new BbError('AUTH', 'Bumblebee login succeeded without a session cookie: the handshake changed.');
  const validityMin = Math.max(5, (info.webSessionValidityTime ?? 30) - 1);
  return { key: sessionKey(cfg), cookies: jar, login: info, expiresAt: Date.now() + validityMin * 60_000 };
}

async function ensureSession(cfg: BbConfig): Promise<BbSession> {
  const key = sessionKey(cfg);
  const cur = sessions.get(key);
  if (cur && cur.expiresAt > Date.now()) return cur;
  const pending = inflight.get(key);
  if (pending) return pending;
  const p = (async () => {
    try {
      const s = await bbLogin(cfg);
      sessions.set(key, s);
      return s;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

// ---------------------------------------------------------------------------
// Public read-only API
// ---------------------------------------------------------------------------

export interface BbGetOptions {
  /** Append `&CT=0` (some routes only answer with it). */
  ct?: boolean;
  /** Include the server-side timings of ResponseStatus. */
  timings?: boolean;
  /** Do not log in: for the public routes (PreLogin, SecuritySetting). */
  anonymous?: boolean;
}

/**
 * GET a Bumblebee route and return the full envelope (code + data + context).
 * Never throws on a business error: the caller decides how to report it.
 * Throws on config, network, gate and envelope-shape problems.
 */
export async function bbGetEnvelope<T = unknown>(
  cfg: BbConfig,
  path: string,
  body?: unknown,
  opts: BbGetOptions = {},
): Promise<BbEnvelope<T>> {
  if (opts.anonymous) {
    return bbRequest<T>(cfg, path, 'GET', body, { jar: new Map(), sendCookies: false, ct: opts.ct, timings: opts.timings });
  }
  let session = await ensureSession(cfg);
  let env = await bbRequest<T>(cfg, path, 'GET', body, { jar: session.cookies, sendCookies: true, ct: opts.ct, timings: opts.timings });
  if (env.code === 216) {
    // Session expired or the server dropped it: one transparent re-login, then
    // the caller sees the real answer (a genuine permission error stays 216).
    sessions.delete(session.key);
    session = await ensureSession(cfg);
    env = await bbRequest<T>(cfg, path, 'GET', body, { jar: session.cookies, sendCookies: true, ct: opts.ct, timings: opts.timings });
  }
  return env;
}

/** Same as bbGetEnvelope but throws BbError on any non-zero code. */
export async function bbGet<T = unknown>(cfg: BbConfig, path: string, body?: unknown, opts: BbGetOptions = {}): Promise<T> {
  const env = await bbGetEnvelope<T>(cfg, path, body, opts);
  if (env.code !== 0) throw businessError(path.replace(/^\/+/, ''), env);
  return env.data as T;
}

/** Sanitized login facts of the current session (no cookie, no key material). */
export async function bbSessionInfo(cfg: BbConfig): Promise<{ login: BbLoginInfo; cookieNames: string[]; expiresInSeconds: number }> {
  const s = await ensureSession(cfg);
  return { login: s.login, cookieNames: [...s.cookies.keys()], expiresInSeconds: Math.max(0, Math.round((s.expiresAt - Date.now()) / 1000)) };
}

/** Best-effort logout: drops the local session and tells the server. Never throws. */
export async function bbLogout(cfg: BbConfig): Promise<boolean> {
  const s = sessions.get(sessionKey(cfg));
  sessions.delete(sessionKey(cfg));
  if (!s) return false;
  try {
    await bbRequest(cfg, 'Platform/V0/Logout', 'GET', {}, { jar: s.cookies, sendCookies: true, internal: true });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Public write API: curated allowlist + double gate + audit
// ---------------------------------------------------------------------------

export type BbWriteMethod = 'PUT' | 'POST' | 'DELETE';

export interface BbWriteRouteCheck {
  ok: boolean;
  reason?: string;
  /** Human label of the allowed operation (only when ok). */
  what?: string;
}

/**
 * Curated allowlist of write routes (fail closed). The read gate only proves a
 * path is safe to look at; changing something needs an explicit entry here,
 * with the exact verb. Measured contracts (HikCentral V3.1.0.0):
 *   - POST   DeviceResource/V1/LogicalResource/Areas        body {AreaList:{Area:[{Name,ParentAreaID,SiteID}]}}
 *   - PUT    DeviceResource/V1/LogicalResource/Areas/{id}    body {Area:{...full record, GUID included}}
 *   - DELETE DeviceResource/V1/LogicalResource/Areas/{id}    body {}
 *   - PUT    DeviceResource/V1/LogicalResource/Elements/{id} body {Element:{...full record, AreaID changed}}
 * The area update and the element move are read-modify-write: the server
 * validates the whole record, so the caller must read it, patch one field and
 * send it back (a partial body answers code 2, `AreaList.Area[]` answers 55).
 */
const WRITE_ALLOWLIST: ReadonlyArray<{ method: BbWriteMethod; re: RegExp; what: string }> = [
  { method: 'POST', re: /^DeviceResource\/V1\/LogicalResource\/Areas$/, what: 'create area' },
  { method: 'PUT', re: /^DeviceResource\/V1\/LogicalResource\/Areas\/\d+$/, what: 'update area' },
  { method: 'DELETE', re: /^DeviceResource\/V1\/LogicalResource\/Areas\/\d+$/, what: 'delete area' },
  { method: 'PUT', re: /^DeviceResource\/V1\/LogicalResource\/Elements\/\d+$/, what: 'move element to an area' },
  // System configuration follows the same read-modify-write shape: the GET
  // returns Data.NTPSettings and the PUT must send the whole record back
  // wrapped in the same key. Measured: PUT + {"NTPSettings": record} -> code 0.
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/NTPSettings$/, what: 'update NTP settings' },
  // Alarm acknowledgement is read-modify-write as well: the body is
  // {"AlarmAffirm": {..., "AlarmLogList": {"AlarmLog": [<whole alarm record>]}}}
  // and a partial body (or `Guid` instead of `AlarmGUID`) answers code 2.
  // Captured from the web client: PUT + that body -> HTTP 200.
  { method: 'PUT', re: /^AlarmPlugin\/V1\/Alarm\/AlarmLog\/Affirm$/, what: 'acknowledge alarms' },
  // Curated settings, all read-modify-write with the same shape: the GET returns
  // `Data.<Wrapper>` and the write sends the whole record back under that key.
  // Measured on 2026-12-11 (V3.1.0.0): every route below answers code 0 to
  // `MT=GET` with the documented record, and the verb is the one the web client
  // bundle uses (the client sends HTTP POST + `?MT=<VERB>` for everything).
  // No live write was sent to verify these bodies, so a dry run is the only
  // honest preview. Routes that answer 217 to MT=GET are NOT here: without a
  // readable record a read-modify-write cannot be built.
  { method: 'PUT', re: /^Platform\/V1\/SystemConfig\/MultiLogin$/, what: 'multi-login policy' },
  { method: 'PUT', re: /^Platform\/V1\/SystemConfig\/SceneConfig$/, what: 'platform scene' },
  { method: 'PUT', re: /^Platform\/V1\/SystemConfig\/SelfTransferDevice$/, what: 'device self-transfer' },
  { method: 'PUT', re: /^Platform\/V1\/SystemConfig\/ReceiveHPCEvent$/, what: 'receive HPC events' },
  { method: 'PUT', re: /^Platform\/V1\/SystemConfig\/HPCConfig$/, what: 'HPC connection' },
  { method: 'PUT', re: /^Platform\/V1\/SystemConfig\/WanAccess$/, what: 'WAN access' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/MaskConfig$/, what: 'mask sensitive information' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/NetworkPerformance$/, what: 'network performance level' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/CalendarConfig$/, what: 'calendar type' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/TemperatureUnitConfig$/, what: 'temperature unit' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/WeekSchedule$/, what: 'first day of the week' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/ISUPAccessType$/, what: 'ISUP access type' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/AccessTypeConfig$/, what: 'portal access type' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/HotSpareConfig$/, what: 'hot spare cluster' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/SystemProperties$/, what: 'system name' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/SSPConfig$/, what: 'SSP email notification' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/SUPConfig$/, what: 'SUP email notification' },
  { method: 'PUT', re: /^Platform\/V0\/SystemConfig\/Open\/OpenAPISettings$/, what: 'OpenAPI settings' },
  { method: 'POST', re: /^Platform\/V0\/SystemConfig\/DeviceAccessWay$/, what: 'device access way' },
  { method: 'POST', re: /^Platform\/V1\/SystemConfig\/Storage\/ObjectDiskConfig$/, what: 'object disk config' },
  { method: 'POST', re: /^Platform\/V0\/SystemConfig\/Storage\/PictureDiskConfig$/, what: 'picture disk config' },
  { method: 'POST', re: /^Platform\/V1\/SystemConfig\/Storage\/LocalCloudStorageStatus$/, what: 'local cloud storage' },
  // Captured from the web client ("Get Recording Schedule" in Area > Camera):
  // POST + {"SyncDeviceRecordingRequest":{"CameraElementIDs":"<id,id>"}} — the id
  // list is a STRING, and the answer carries one ErrorCode per camera.
  { method: 'POST', re: /^BaseVideo\/V0\/RecordSetting\/Rule\/SyncDeviceRecordings$/, what: 'push recording plan to devices' },
];

/** Posture for hca_doctor: which writes this client is allowed to send. */
export function bbWritePosture(): Array<{ method: BbWriteMethod; route: string; what: string }> {
  return WRITE_ALLOWLIST.map((r) => ({ method: r.method, route: r.re.source, what: r.what }));
}

/**
 * Gate for a write: the hard denylist/shape check first (so a denied route can
 * never be reached, whatever the verb), then the curated allowlist.
 */
export function checkBbWriteRoute(path: string, method: BbWriteMethod): BbWriteRouteCheck {
  const clean = (path ?? '').trim().replace(/^\/+/, '');
  const read = checkBbRoute(clean);
  if (!read.ok) return { ok: false, reason: `route denied by policy (${read.reason ?? 'invalid path'})` };
  const hit = WRITE_ALLOWLIST.find((r) => r.method === method && r.re.test(clean));
  if (!hit) return { ok: false, reason: `route not in the write allowlist for ${method}` };
  return { ok: true, what: hit.what };
}

export interface BbWriteOptions {
  /** Must be exactly true, otherwise nothing is sent. */
  confirmed: boolean;
  /** Default true: nothing is sent, only the preview is returned. */
  dryRun?: boolean;
  ct?: boolean;
  /** Tool name for the audit trail. */
  tool?: string;
}

export interface BbWriteResult<T = unknown> {
  sent: boolean;
  blocked?: 'not_confirmed' | 'dry_run';
  method: BbWriteMethod;
  path: string;
  what: string;
  /** What was (or would be) sent, already redacted. */
  request: { url: string; body: unknown };
  envelope?: BbEnvelope<T>;
  ms: number;
}

/**
 * Send a write, but only when the caller confirms it AND asks for the real
 * thing: `confirmed === true && dryRun === false`. Otherwise it returns the
 * preview (nothing touches the network) and the reason it was blocked.
 * Never throws on a business error: the envelope carries the code.
 * Throws BbError('DENIED') when the route is not allowed at all.
 */
export async function bbWriteEnvelope<T = unknown>(
  cfg: BbConfig,
  path: string,
  method: BbWriteMethod,
  body: unknown,
  opts: BbWriteOptions,
): Promise<BbWriteResult<T>> {
  const started = Date.now();
  const clean = (path ?? '').trim().replace(/^\/+/, '');
  const tool = opts.tool ?? 'bb_write';
  const gate = checkBbWriteRoute(clean, method);
  if (!gate.ok) {
    auditLog({ tool, ok: false, ms: Date.now() - started, args: { method, path: clean }, error: gate.reason });
    throw new BbError('DENIED', `Bumblebee write ${method} ${clean}: ${gate.reason}`);
  }
  const what = gate.what as string;
  const preview = {
    url: `https://${cfg.host}${BUMBLEBEE_PREFIX}/${clean}?MT=${method}${opts.ct ? '&CT=0' : ''}`,
    body: redactBb(body ?? {}),
  };
  if (opts.confirmed !== true) {
    auditLog({ tool, ok: false, ms: Date.now() - started, args: { method, path: clean, what, confirmed: false }, error: 'confirmation required' });
    return { sent: false, blocked: 'not_confirmed', method, path: clean, what, request: preview, ms: Date.now() - started };
  }
  if (opts.dryRun !== false) {
    auditLog({ tool, ok: true, ms: Date.now() - started, args: { method, path: clean, what, dryRun: true, body: preview.body } });
    return { sent: false, blocked: 'dry_run', method, path: clean, what, request: preview, ms: Date.now() - started };
  }
  let session = await ensureSession(cfg);
  let env = await bbRequest<T>(cfg, clean, method, body, { jar: session.cookies, sendCookies: true, ct: opts.ct, internal: true });
  if (env.code === 216) {
    // Same transparent re-login as the read path; a genuine permission error
    // stays 216 and reaches the caller.
    sessions.delete(session.key);
    session = await ensureSession(cfg);
    env = await bbRequest<T>(cfg, clean, method, body, { jar: session.cookies, sendCookies: true, ct: opts.ct, internal: true });
  }
  const ok = env.code === 0;
  auditLog({
    tool,
    ok,
    ms: Date.now() - started,
    args: { method, path: clean, what, dryRun: false, code: env.code },
    ...(ok ? {} : { error: `Bumblebee code ${env.code}: ${describeBbCode(env.code)}` }),
  });
  return { sent: true, method, path: clean, what, request: preview, envelope: env, ms: Date.now() - started };
}
