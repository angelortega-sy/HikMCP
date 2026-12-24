import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { HcError, normalizeHost } from './hcClient.js';
import { envFlag } from './envFlag.js';
import { describeError } from './know/errors.js';
import { explainIsapiResponse } from './know/guides.js';

// ISAPI is the native REST API every Hikvision device speaks (NVR, camera, ACS,
// display). It is NOT the HikCentral "artemis" gateway: different auth (HTTP
// Digest, no HMAC signature), different transport, and it works even when the
// management platform is down. Verified live on the operator's NVR:
//   GET http://<host>/ISAPI/System/deviceInfo -> 401
//   WWW-Authenticate: Digest realm="...", algorithm=MD5, qop="auth"
/**
 * How `hd_*` authenticates against the device.
 *  - `auto`    (default) HTTP Digest, falling back to an ISAPI *web session*
 *              only when the device presents no usable Digest challenge. A
 *              device that speaks Digest keeps behaving exactly as before (zero
 *              extra requests); a device whose firmware dropped Digest is
 *              still reachable.
 *  - `digest`  Digest only (the historical behaviour), for a device that must
 *              not be sent a session login.
 *  - `session` ISAPI session cookie only, for firmware that has disabled the
 *              Digest challenge entirely.
 */
export type IsapiAuthMode = 'auto' | 'digest' | 'session';

/** Tolerate the spellings an operator reaches for; anything unknown means `auto`. */
export function normalizeAuthMode(raw: unknown): IsapiAuthMode {
  const t = String(raw ?? '').trim().toLowerCase();
  if (t === 'digest' || t === 'session' || t === 'auto') return t;
  if (t === 'md5' || t === 'basic') return 'digest';
  if (t === 'cookie' || t === 'web' || t === 'websession' || t === 'sessionlogin') return 'session';
  return 'auto';
}

export interface DeviceConfig {
  host: string;
  user: string;
  pass: string;
  /** Device-level access can wipe disks, so this gate is independent of HIKCENTRAL_READONLY. */
  readOnly?: boolean;
  timeoutMs?: number;
  /** Auth strategy; defaults to `auto`. See IsapiAuthMode. */
  auth?: IsapiAuthMode;
}

export const ISAPI_PREFIX = '/ISAPI';

export function readDeviceConfig(env: NodeJS.ProcessEnv): DeviceConfig {
  const missing = ['HIKDEVICE_HOST', 'HIKDEVICE_USER', 'HIKDEVICE_PASS']
    .filter((k) => !env[k]);
  if (missing.length) throw new HcError('CONFIG', `Missing env (values hidden): ${missing.join(', ')}`);
  return {
    host: normalizeHost(env.HIKDEVICE_HOST!),
    user: env.HIKDEVICE_USER!,
    pass: env.HIKDEVICE_PASS!,
    readOnly: envFlag(env.HIKDEVICE_READONLY),
    timeoutMs: Number(env.HIKDEVICE_TIMEOUT_MS ?? 10_000) || 10_000,
    auth: normalizeAuthMode(env.HIKDEVICE_AUTH),
  };
}

const md5 = (s: string): string => createHash('md5').update(s, 'utf8').digest('hex');
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * The RFC 2617 §3.5 response hash. Pure and exported so it can be checked
 * against the RFC's published vector: a Digest client that is merely
 * self-consistent still gets rejected by every real device.
 *
 * `uri` must be the full request path as sent on the wire, because the device
 * hashes the URI it actually received.
 */
export function digestResponse(input: {
  user: string; pass: string; realm: string; nonce: string;
  method: string; uri: string; qop?: string; nc?: string; cnonce?: string;
}): string {
  const ha1 = md5(`${input.user}:${input.realm}:${input.pass}`);
  const ha2 = md5(`${input.method.toUpperCase()}:${input.uri}`);
  return input.qop
    ? md5(`${ha1}:${input.nonce}:${input.nc}:${input.cnonce}:${input.qop}:${ha2}`)
    : md5(`${ha1}:${input.nonce}:${ha2}`);
}

export interface DigestChallenge {
  realm: string;
  nonce: string;
  opaque?: string;
  algorithm?: string;
  qop?: string;
}

/** Parse a `WWW-Authenticate: Digest ...` header. Returns null when absent. */
export function parseDigestChallenge(header: string | null): DigestChallenge | null {
  if (!header || !/^digest\s/i.test(header.trim())) return null;
  const out: Record<string, string> = {};
  // key=value pairs, values optionally quoted
  for (const m of header.trim().replace(/^digest\s+/i, '').matchAll(/([a-zA-Z]+)=("([^"]*)"|([^,\s]*))/g)) {
    out[m[1].toLowerCase()] = m[3] ?? m[4] ?? '';
  }
  if (!out.realm || !out.nonce) return null;
  return {
    realm: out.realm,
    nonce: out.nonce,
    opaque: out.opaque,
    algorithm: out.algorithm,
    qop: out.qop,
  };
}

function buildAuthorization(cfg: DeviceConfig, method: string, uri: string, c: DigestChallenge): string {
  // Only `auth` is implemented. Devices advertising qop=auth-int would need the
  // body hash; we reject that rather than silently sending a wrong response.
  const nc = '00000001';
  const cnonce = randomBytes(8).toString('hex');
  const response = digestResponse({
    user: cfg.user, pass: cfg.pass, realm: c.realm, nonce: c.nonce,
    method, uri, qop: c.qop ? 'auth' : undefined, nc, cnonce,
  });
  const parts = [
    `username="${cfg.user}"`,
    `realm="${c.realm}"`,
    `nonce="${c.nonce}"`,
    `uri="${uri}"`,
  ];
  if (c.qop) parts.push('qop=auth', `nc=${nc}`, `cnonce="${cnonce}"`);
  parts.push(`response="${response}"`);
  if (c.opaque) parts.push(`opaque="${c.opaque}"`);
  if (c.algorithm) parts.push(`algorithm=${c.algorithm}`);
  return `Digest ${parts.join(', ')}`;
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

// --- ISAPI web session: the second auth strategy ---------------------------
//
// Most devices accept HTTP Digest, but firmware that disables it (or exposes an
// endpoint whose Digest handshake never completes) only answers a
// challenge/salt/iterations login: ask for a capability, hash the password with
// SHA-256 `iterations` times, POST it, and carry the resulting `WebSession`
// cookie. Nothing here touches the network by itself; it is wired into
// isapiRequest/isapiStream below.

/** Escape the values we splice into the session login XML body. */
const xmlEscape = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The `sessionLogin` password digest (Hikvision's `sessionPasswordDigest`).
 *
 * Two firmware generations:
 *  - irreversible (modern, `isIrreversible=true`): `sha256(user + salt + pass)`,
 *    then `sha256(prev + challenge)`, then `iterations - 2` more `sha256(prev)`.
 *  - reversible (legacy, `isIrreversible=false`): `sha256(pass)` concatenated
 *    with the challenge, then hashed `iterations - 1` times.
 *
 * Both use the lowercase hex of the previous round, fed in as ASCII bytes.
 */
export function sessionPasswordDigest(input: {
  user: string;
  pass: string;
  challenge: string;
  salt: string;
  iterations: number;
  isIrreversible?: boolean;
}): string {
  const iterations = Math.floor(Number(input.iterations));
  if (!Number.isFinite(iterations) || iterations < 1 || iterations > 100_000) {
    throw new HcError('AUTH', `Device asked for an unusable sessionLogin iteration count (iterations=${String(input.iterations)}).`);
  }
  if (input.isIrreversible === false) {
    let h = sha256(input.pass) + input.challenge;
    for (let i = 1; i < iterations; i++) h = sha256(h);
    return h;
  }
  let h = sha256(input.user + input.salt + input.pass);
  h = sha256(h + input.challenge);
  for (let i = 2; i < iterations; i++) h = sha256(h);
  return h;
}

/** The parsed `<SessionLoginCap>` step-1 response. */
export interface SessionLoginCap {
  sessionID: string;
  challenge: string;
  salt: string;
  iterations: number;
  isIrreversible: boolean;
  sessionIDVersion?: number;
}

/** Pull a `<SessionLoginCap>` out of an already-parsed ISAPI body. */
export function parseSessionLoginCap(body: unknown): SessionLoginCap | null {
  const raw = body as Record<string, unknown> | null;
  // xmlToObject unwraps the root element, so the cap arrives flat; tolerate the
  // nested shape too (e.g. a caller passing the JSON form by hand).
  const nested = raw?.SessionLoginCap;
  const cap = (Array.isArray(nested) ? nested[0] : nested ?? raw) as Record<string, unknown> | undefined;
  if (!cap || typeof cap !== 'object') return null;
  const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v));
  const sessionID = str(cap.sessionID);
  const challenge = str(cap.challenge);
  if (!sessionID || !challenge) return null;
  const iterations = Math.floor(Number(str(cap.iterations)));
  const version = Math.floor(Number(str(cap.sessionIDVersion)));
  return {
    sessionID,
    challenge,
    salt: str(cap.salt),
    iterations: Number.isFinite(iterations) && iterations > 0 ? iterations : 1,
    // Field absent ⇒ assume modern firmware (the real-device reference does the
    // same); only an explicit `false` selects the legacy algorithm.
    isIrreversible: !/^(false|0)$/i.test(str(cap.isIrreversible)),
    ...(Number.isFinite(version) && version > 0 ? { sessionIDVersion: version } : {}),
  };
}

interface IsapiSession { cookie: string; createdAt: number; }
const SESSION_TTL_MS = 5 * 60 * 1000;
const sessions = new Map<string, IsapiSession>();
const sessionsInflight = new Map<string, Promise<string>>();

/** Tests only: forget every cached web session so each case starts clean. */
export function resetIsapiSessions(): void {
  sessions.clear();
  sessionsInflight.clear();
}

const sessionKey = (cfg: DeviceConfig): string => `${cfg.host}|${cfg.user}`;

/** The session cookie out of a login response (`WebSession=<id>`). */
function extractWebSession(headers: Headers): string | null {
  const h = headers as Headers & { getSetCookie?: () => string[] };
  const raw = typeof h.getSetCookie === 'function' ? h.getSetCookie() : [headers.get('set-cookie') ?? ''];
  const cookies = raw.map((line) => line.split(';')[0]!.trim()).filter(Boolean);
  return cookies.find((c) => /^websession=/i.test(c)) ?? cookies.find((c) => c.includes('=')) ?? null;
}

/**
 * Step 1: `GET /Security/sessionLogin/capabilities`. Some firmware protects
 * even this call with Digest, so sign it when a challenge is offered.
 */
async function fetchSessionCap(cfg: DeviceConfig, fetchFn: FetchFn): Promise<SessionLoginCap> {
  const random = 10_000_000 + Math.floor(Math.random() * 90_000_000);
  const uri = `${ISAPI_PREFIX}/Security/sessionLogin/capabilities?username=${encodeURIComponent(cfg.user)}&random=${random}`;
  const url = `http://${cfg.host}${uri}`;
  const send = (headers: Record<string, string>): Promise<Response> =>
    fetchFn(url, { method: 'GET', headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000) });

  let res: Response;
  try {
    res = await send({});
    if (res.status === 401) {
      const challenge = parseDigestChallenge(res.headers.get('www-authenticate'));
      if (challenge) {
        void res.body?.cancel().catch(() => {});
        res = await send({ Authorization: buildAuthorization(cfg, 'GET', uri, challenge) });
      }
    }
  } catch (e) {
    throw new HcError('NETWORK', `Device unreachable at ${url}: ${(e as Error).message}`);
  }
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new HcError('AUTH', `Device refused the session-login challenge (HTTP ${res.status}) on GET ${uri}; it does not offer ISAPI session login.`);
  }
  const text = await res.text();
  const cap = text.trim() ? parseSessionLoginCap(parseIsapiBody(text, `GET ${uri}`)) : null;
  if (!cap) throw new HcError('AUTH', `Device answered GET ${uri} without a usable sessionLogin challenge; it does not offer ISAPI session login.`);
  return cap;
}

/** Steps 2-3: hash the password, POST the login, return the session cookie. */
async function sessionLogin(cfg: DeviceConfig, fetchFn: FetchFn): Promise<string> {
  const cap = await fetchSessionCap(cfg, fetchFn);
  const password = sessionPasswordDigest({
    user: cfg.user, pass: cfg.pass, challenge: cap.challenge,
    salt: cap.salt, iterations: cap.iterations, isIrreversible: cap.isIrreversible,
  });
  const uri = `${ISAPI_PREFIX}/Security/sessionLogin?timeStamp=${Date.now()}`;
  const url = `http://${cfg.host}${uri}`;
  const body = '<SessionLogin>'
    + `<userName>${xmlEscape(cfg.user)}</userName>`
    + `<password>${password}</password>`
    + `<sessionID>${xmlEscape(cap.sessionID)}</sessionID>`
    + '<isSupportSessionTag>false</isSupportSessionTag>'
    + '<isSessionIDValidLongTerm>true</isSessionIDValidLongTerm>'
    + (cap.sessionIDVersion ? `<sessionIDVersion>${cap.sessionIDVersion}</sessionIDVersion>` : '')
    + '</SessionLogin>';

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/xml', Accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000),
    });
  } catch (e) {
    throw new HcError('NETWORK', `Device unreachable at ${url}: ${(e as Error).message}`);
  }
  if (res.status === 401) {
    void res.body?.cancel().catch(() => {});
    throw new HcError('AUTH', `Device rejected the credentials for HIKDEVICE_USER via ISAPI session login (HTTP 401).`);
  }
  if (!res.ok) {
    let detail = '';
    try {
      const text = await res.text();
      if (text.trim()) detail = `: ${text.trim().slice(0, 200)}`;
    } catch { /* a body we cannot read is not a reason to hide the status */ }
    throw new HcError(`HTTP_${res.status}`, `Device HTTP ${res.status} on POST ${uri}${detail}`);
  }
  const cookie = extractWebSession(res.headers);
  void res.body?.cancel().catch(() => {});
  if (!cookie) throw new HcError('AUTH', `Device accepted the ISAPI session login but returned no session cookie on POST ${uri}.`);
  return cookie;
}

/** Cached session cookie, or a fresh login (shared across parallel callers). */
async function sessionCookie(cfg: DeviceConfig, fetchFn: FetchFn, force: boolean): Promise<string> {
  const key = sessionKey(cfg);
  if (!force) {
    const hit = sessions.get(key);
    if (hit && Date.now() - hit.createdAt < SESSION_TTL_MS) return hit.cookie;
  } else {
    sessions.delete(key);
  }
  const inflight = sessionsInflight.get(key);
  if (inflight) return inflight;
  const p = sessionLogin(cfg, fetchFn)
    .then((cookie) => {
      sessions.set(key, { cookie, createdAt: Date.now() });
      return cookie;
    })
    .finally(() => { sessionsInflight.delete(key); });
  sessionsInflight.set(key, p);
  return p;
}

/**
 * Two-legged request: devices always answer 401 with a fresh challenge first,
 * so we probe, build the Digest header, then replay.
 *
 * `body` is normally an object and goes out as JSON (most endpoints accept it).
 * A string that starts with `<` is sent verbatim as XML instead: some POSTs
 * reject JSON outright with `statusCode 5 Invalid XML Format` (measured on
 * POST /ContentMgmt/InputProxy/sourceCapability, V4.90.310), and XML is the only
 * way in for them.
 */
export async function isapiRequest(
  cfg: DeviceConfig,
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
  fetchFn: FetchFn = fetch,
): Promise<unknown> {
  const uri = `${ISAPI_PREFIX}${path}`;
  const base = `http://${cfg.host}${uri}`;
  // A raw XML body goes out untouched; anything else is JSON. This firmware
  // parses by content type and answers `statusCode 5 Invalid XML Format` when a
  // POST that wants XML receives JSON.
  const rawXml = typeof body === 'string' && body.trimStart().startsWith('<');
  const sent = body === undefined ? {} : rawXml ? { body: body as string } : { body: JSON.stringify(body) };
  const contentType = rawXml ? 'application/xml' : 'application/json';
  const send = (headers: Record<string, string>): Promise<Response> =>
    fetchFn(base, {
      method,
      headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': contentType } : {}), ...headers },
      ...sent,
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000),
    });

  let res: Response;
  try {
    res = await send({});
  } catch (e) {
    throw new HcError('NETWORK', `Device unreachable at http://${cfg.host}${uri}: ${(e as Error).message}`);
  }

  const mode = cfg.auth ?? 'auto';
  if (res.status === 401) {
    const challenge = parseDigestChallenge(res.headers.get('www-authenticate'));
    // `auto` only falls back to a web session when the device offers no Digest
    // challenge at all, so a device that speaks Digest is untouched (no extra
    // request, same outcome, same errors).
    const useSession = mode === 'session' || (mode === 'auto' && !challenge);
    if (useSession) {
      void res.body?.cancel().catch(() => {});
      const retry = async (cookie: string): Promise<Response> => {
        try {
          return await send({ Cookie: cookie });
        } catch (e) {
          throw new HcError('NETWORK', `Device unreachable at http://${cfg.host}${uri}: ${(e as Error).message}`);
        }
      };
      res = await retry(await sessionCookie(cfg, fetchFn, false));
      if (res.status === 401) {
        // The cached cookie may simply have expired; log in once more and retry.
        void res.body?.cancel().catch(() => {});
        res = await retry(await sessionCookie(cfg, fetchFn, true));
      }
    } else {
      if (!challenge) throw new HcError('AUTH', `Device asked for credentials but sent no usable Digest challenge (${method} ${uri}).`);
      if (challenge.qop && challenge.qop !== 'auth') {
        throw new HcError('AUTH', `Device requires qop="${challenge.qop}"; this client only implements qop=auth (${method} ${uri}).`);
      }
      try {
        res = await send({ Authorization: buildAuthorization(cfg, method, uri, challenge) });
      } catch (e) {
        throw new HcError('NETWORK', `Device unreachable at http://${cfg.host}${uri}: ${(e as Error).message}`);
      }
    }
  }
  if (res.status === 401) {
    // Never echo credentials: the server message is the only diagnostic.
    throw new HcError('AUTH', `Device rejected the credentials for HIKDEVICE_USER (check the device user, its password and whether it is allowed to use ISAPI).`);
  }
  if (res.status === 403) {
    // Do NOT name a cause here. A 403 only proves the device accepted the
    // credentials and then refused THIS operation; it never says why. The old
    // wording asserted "the user lacks the permission", which sent an
    // administrator chasing a password that was perfectly fine. State what is
    // actually known (403, and therefore not a credential problem), then list
    // the candidates without picking one.
    throw new HcError('FORBIDDEN', `Device refused this operation (HTTP 403) on ${method} ${uri}. The credentials were accepted, otherwise this would have been a 401, so do not go looking at the password. The device did not say why: the account may be below Administrator, this firmware or its configuration may not expose this endpoint, or the feature may be disabled on this model. Check the account level first, then whether the capability exists at all. Know: ${describeError('isapi', '403')}. Guide: hd_guide id "http-403-route"`);
  }
  if (!res.ok) {
    // A 400/500 on a write carries the ONLY useful diagnostic in the body: ISAPI
    // answers <ResponseStatus><statusCode>4</statusCode><statusString>Invalid
    // XML Format</statusString></ResponseStatus>. Dropping it turned "your XML is
    // wrong" into "Device HTTP 400", which sends the caller hunting for a
    // permission that was never the problem.
    let detail = '';
    try {
      const text = await res.text();
      if (text.trim()) {
        const parsed = parseIsapiBody(text, `${method} ${uri}`) as Record<string, unknown> | null;
        const code = parsed?.statusCode ?? parsed?.subCode;
        const subCode = parsed?.subStatusCode;
        const str = parsed?.statusString ?? parsed?.statusDescription;
        if (typeof code === 'string' || typeof code === 'number') detail = ` statusCode ${String(code)}`;
        if (typeof subCode === 'string' || typeof subCode === 'number') detail += ` / subStatusCode ${String(subCode)}`;
        if (typeof str === 'string' && str.trim()) detail += `: ${str.trim()}`;
        const explained = explainIsapiResponse({
          httpStatus: res.status,
          statusCode: typeof code === 'string' || typeof code === 'number' ? code : undefined,
          subStatusCode: typeof subCode === 'string' || typeof subCode === 'number' ? subCode : undefined,
          statusString: typeof str === 'string' ? str : undefined,
        });
        if (explained) detail += `. ${explained}`;
        if (!detail) detail = `: ${text.trim().slice(0, 200)}`;
      } else {
        const explained = explainIsapiResponse({ httpStatus: res.status });
        if (explained) detail = `. ${explained}`;
      }
    } catch { /* a body we cannot read is not a reason to hide the status */ }
    throw new HcError(`HTTP_${res.status}`, `Device HTTP ${res.status} on ${method} ${uri}${detail}`);
  }
  const text = await res.text();
  if (!text.trim()) return null;
  return parseIsapiBody(text, `${method} ${uri}`);
}

/**
 * Bounded read of a long-lived ISAPI stream (`/Event/notification/alertStream`).
 *
 * The device never closes this connection: it emits a part per event and a
 * heartbeat part roughly every 10s. A plain isapiGet() would hang forever, so
 * this walks a fixed time budget instead and always aborts in `finally`.
 *
 * Verified live: the stream answers `content-type: multipart/mixed;boundary=boundary`
 * with parts shaped `<EventNotificationAlert version="1.0" ...><eventType>videoloss
 * </eventType><eventState>inactive</eventState>...`, and the firmware writes
 * the device's own timezone into dateTime (e.g. 2026-09-29T16:33:29-06:00).
 */
export interface StreamPart {
  headers: string;
  body: string;
  xml?: unknown;
  /** ACS terminals (e.g. DS-K1T342MFWX-E1, measured 2026-10-05) emit JSON parts on alertStream, not XML. */
  json?: unknown;
}

export interface StreamResult {
  parts: StreamPart[];
  /** True when the budget ran out with the stream still open (the normal case). */
  truncated: boolean;
  elapsedMs: number;
}

export function parseMultipart(buffer: string, boundary: string): StreamPart[] {
  const out: StreamPart[] = [];
  const sep = `--${boundary}`;
  for (const raw of buffer.split(sep)) {
    const chunk = raw.trim();
    if (!chunk || chunk === '--') continue;
    const nl = chunk.indexOf('\r\n\r\n') >= 0 ? '\r\n\r\n' : '\n\n';
    const cut = chunk.indexOf(nl);
    if (cut < 0) continue;
    const headers = chunk.slice(0, cut).trim();
    const body = chunk.slice(cut + nl.length).trim();
    const part: StreamPart = { headers, body };
    if (body.startsWith('<')) {
      try { part.xml = xmlToObject(body); } catch { part.xml = undefined; }
    } else if (body.startsWith('{')) {
      try { part.json = JSON.parse(body); } catch { part.json = undefined; }
    }
    out.push(part);
  }
  return out;
}

/** Digest handshake + bounded stream read. `budgetMs` is a hard wall-clock cap. */
export async function isapiStream(
  cfg: DeviceConfig,
  path: string,
  opts: { budgetMs?: number; maxParts?: number; fetchFn?: FetchFn } = {},
): Promise<StreamResult> {
  const budgetMs = opts.budgetMs ?? 5000;
  const maxParts = opts.maxParts ?? 20;
  const fetchFn = opts.fetchFn ?? fetch;
  const uri = `${ISAPI_PREFIX}${path}`;
  const base = `http://${cfg.host}${uri}`;

  // The handshake leg is bounded by the normal request timeout: it must come
  // back with the challenge or we have nothing to sign.
  const probe = await fetchFn(base, { method: 'GET', signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000) });
  // Nothing reads the 401 body, so drop the socket instead of leaking it.
  void probe.body?.cancel().catch(() => {});
  const mode = cfg.auth ?? 'auto';
  const challenge = probe.status === 401 ? parseDigestChallenge(probe.headers.get('www-authenticate')) : null;
  const useSession = mode === 'session' || (probe.status === 401 && mode === 'auto' && !challenge);
  let authHeaders: Record<string, string>;
  if (useSession) {
    authHeaders = { Cookie: await sessionCookie(cfg, fetchFn, false), Connection: 'keep-alive' };
  } else {
    if (probe.status !== 401) {
      if (probe.status === 200) {
        // Already authenticated (some firmwares allow it) but we must not leak it.
        throw new HcError('AUTH', `Device accepted the stream request without a challenge on ${uri}; the Digest handshake could not be completed.`);
      }
      throw new HcError(`HTTP_${probe.status}`, `Device HTTP ${probe.status} before the Digest challenge on ${uri}`);
    }
    if (!challenge) throw new HcError('AUTH', `Device sent no usable Digest challenge for ${uri}.`);
    if (challenge.qop && challenge.qop !== 'auth') {
      throw new HcError('AUTH', `Device requires qop="${challenge.qop}"; this client only implements qop=auth (${uri}).`);
    }
    authHeaders = { Authorization: buildAuthorization(cfg, 'GET', uri, challenge), Connection: 'keep-alive' };
  }

  // The controller must exist BEFORE the fetch and be passed as its `signal`:
  // an AbortController that is never wired to the request cannot interrupt the
  // pending `reader.read()`, which is exactly the hang this budget exists to
  // prevent. The device keeps this connection open forever.
  const controller = new AbortController();
  let res: Response;
  try {
    res = await fetchFn(base, {
      method: 'GET',
      headers: authHeaders,
      signal: controller.signal,
    });
  } catch (e) {
    throw new HcError('NETWORK', `Device did not open the stream on ${uri}: ${(e as Error).message}`);
  }
  if (res.status === 401) throw new HcError('AUTH', 'Device rejected the credentials for HIKDEVICE_USER.');
  if (!res.ok || !res.body) throw new HcError(`HTTP_${res.status}`, `Device HTTP ${res.status} on GET ${uri}`);

  const ctype = res.headers.get('content-type') ?? '';
  const bm = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ctype);
  if (!bm) throw new HcError('BAD_BODY', `Expected a multipart stream from ${uri} but content-type was "${ctype}".`);

  const boundary = (bm[1] ?? bm[2]).trim();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  const started = Date.now();
  let buffer = '';
  // False only if the device closed the connection itself, which the alert
  // stream does not do: reaching the end of the budget is the normal case.
  let truncated = true;
  try {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) { truncated = false; break; }
      buffer += decoder.decode(value, { stream: true });
      // Stop early once the caller has enough: the stream never ends on its own.
      // A boundary marker is only trustworthy as a terminator once the NEXT one
      // has arrived, so `maxParts` complete parts need `maxParts + 1` markers
      // (counting the leading one). The trailing partial part is discarded by
      // parseMultipart, which requires a terminator to close a part.
      if ((buffer.match(new RegExp(`--${boundary}`, 'g')) ?? []).length > maxParts) break;
    }
  } catch (e) {
    // Aborting mid-read is the intended way out of a never-ending stream.
    if (!controller.signal.aborted) {
      throw new HcError('NETWORK', `Stream on ${uri} failed: ${(e as Error).message}`);
    }
  } finally {
    clearTimeout(timer);
    // Always drop the socket: leaving it open holds a session on the device and
    // leaks the socket for the life of this process.
    controller.abort();
  }
  return { parts: parseMultipart(buffer, boundary).slice(0, maxParts), truncated, elapsedMs: Date.now() - started };
}

// ISAPI answers XML even when asked for JSON. Verified live against a
// DS-7616NXI-K2/16P/VPro, firmware V4.90.310:
//   Accept: application/json -> content-type: application/xml
// so the Accept header is not the switch. The device's XML is a flat document
// of leaf elements, which maps cleanly onto a plain object.
const NUMERIC = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/**
 * Text of a leaf element. Numbers are converted only when unambiguous: a value
 * like "004123" stays a string so serials and MACs keep their leading zeros.
 * Everything else is left exactly as the device sent it.
 */
function leafValue(raw: string): string | number {
  const text = raw.trim();
  return NUMERIC.test(text) ? Number(text) : text;
}

type XmlNode = Record<string, unknown>;

/** Repeated sibling elements collapse into an array instead of overwriting. */
function setChild(parent: XmlNode, name: string, value: unknown): void {
  const existing = parent[name];
  if (existing === undefined) parent[name] = value;
  else if (Array.isArray(existing)) existing.push(value);
  else parent[name] = [existing, value];
}

/** Text content of a leaf: CDATA already stripped by the scanner, entities decoded. */
const leafText = (t: string): string => decodeEntities(t).trim();

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
};

/** Decode the five predefined XML entities. Devices rarely send more. */
function decodeEntities(t: string): string {
  return t.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0) {
        try { return String.fromCodePoint(code); } catch { return whole; }
      }
      return whole;
    }
    const named = ENTITIES[body];
    return named ?? whole;
  });
}

interface Parsed { value: unknown; next: number; }

/** Parse one element starting at `start` (which must point at its '<'). */
function parseElement(s: string, start: number): Parsed {
  let i = start + 1;
  while (i < s.length && !/[\s/>]/.test(s[i])) i++; // element name
  const self = { name: s.slice(start + 1, i) };
  while (i < s.length && s[i] !== '>') i++; // attributes (ignored: ISAPI carries no data in them)
  const selfClosing = s[i - 1] === '/';
  i++; // consume '>'
  if (selfClosing) return { value: '', next: i };

  const children: XmlNode = {};
  let text = '';
  let closed = false;
  while (i < s.length) {
    if (s[i] === '<') {
      if (s.startsWith('</', i)) {
        const gt = s.indexOf('>', i);
        if (gt === -1) throw new HcError('BAD_BODY', 'Device returned XML with an unterminated closing tag.');
        const closeName = s.slice(i + 2, gt).trim();
        // A mismatched closing tag means we are not looking at XML any more
        // (typically an HTML error page), so refuse instead of guessing.
        if (closeName !== self.name) {
          throw new HcError('BAD_BODY', `Device returned mismatched XML: expected </${self.name}> but found </${closeName}>.`);
        }
        i = gt + 1;
        closed = true;
        break;
      }
      if (s.startsWith('<![CDATA[', i)) {
        // CDATA is text, not a comment: its terminator is ]]>, not the first '>'.
        const end = s.indexOf(']]>', i);
        if (end === -1) throw new HcError('BAD_BODY', 'Device returned XML with an unterminated CDATA section.');
        text += s.slice(i + '<![CDATA['.length, end);
        i = end + ']]>'.length;
        continue;
      }
      if (s.startsWith('<?', i) || s.startsWith('<!', i)) { // declaration, comment, DOCTYPE
        const gt = s.indexOf('>', i);
        i = gt === -1 ? s.length : gt + 1;
        continue;
      }
      const nameStart = i + 1;
      let nameEnd = nameStart;
      while (nameEnd < s.length && !/[\s/>]/.test(s[nameEnd])) nameEnd++;
      const child = parseElement(s, i);
      setChild(children, s.slice(nameStart, nameEnd), child.value);
      i = child.next;
      continue;
    }
    text += s[i];
    i++;
  }
  // Hitting the end of input without a matching close tag means the document is
  // truncated (typical for an HTML error page such as a 502 body).
  if (!closed) throw new HcError('BAD_BODY', `Device returned XML with an unterminated <${self.name}> element.`);
  // ISAPI leaves contain text; parents never mix text and children.
  return { value: Object.keys(children).length ? children : leafValue(leafText(text)), next: i };
}

/** Minimal XML -> object for ISAPI payloads. The xmlns is ignored. */
export function xmlToObject(xml: string): XmlNode {
  const open = xml.indexOf('<', xml.search(/<(?!\?|!)/));
  if (open === -1) throw new HcError('BAD_BODY', 'Device returned XML with no element to read.');
  const root = parseElement(xml, open);
  const value = root.value;
  // An empty container is legal and real: the NVR answers
  // `GET /ContentMgmt/InputProxy/search` with `<VideoSourceList ...></VideoSourceList>`
  // when it finds nothing (measured live on V4.90.310). Reading that as {} is
  // honest; refusing it would report a working endpoint as a broken one.
  if (value === '') return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HcError('BAD_BODY', 'Device returned an XML document whose root is not a container element.');
  }
  return value as XmlNode;
}

/** Parse either representation. JSON first because some newer devices do honour it. */
export function parseIsapiBody(text: string, where: string): unknown {
  const trimmed = text.trim();
  // A 200 with an empty body is legal ISAPI (e.g. PUT /System/reboot).
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new HcError('BAD_BODY', `Device returned malformed JSON on ${where}.`);
    }
  }
  if (trimmed.startsWith('<')) return xmlToObject(trimmed);
  throw new HcError('BAD_BODY', `Device returned neither JSON nor XML on ${where}.`);
}

export const isapiGet = (cfg: DeviceConfig, path: string, fetchFn?: FetchFn): Promise<unknown> =>
  isapiRequest(cfg, 'GET', path, undefined, fetchFn);
export const isapiPut = (cfg: DeviceConfig, path: string, body: unknown, fetchFn?: FetchFn): Promise<unknown> =>
  isapiRequest(cfg, 'PUT', path, body, fetchFn);
export const isapiPost = (cfg: DeviceConfig, path: string, body: unknown, fetchFn?: FetchFn): Promise<unknown> =>
  isapiRequest(cfg, 'POST', path, body, fetchFn);
// DELETE carries no body: ISAPI deletes what the path names (a channel, a rule).
export const isapiDelete = (cfg: DeviceConfig, path: string, fetchFn?: FetchFn): Promise<unknown> =>
  isapiRequest(cfg, 'DELETE', path, undefined, fetchFn);

export interface DeviceProfile extends DeviceConfig { name: string; /** Tipo de equipo: nvr|camera|acs|intercom|switch|other. Solo metadata para onboarding/diagnostico, no cambia auth. */ kind?: string; }

/** Tipos de equipo soportados en el alta. 'nvr' es el default historico (compat hacia atras). */
export const DEVICE_KINDS = ['nvr', 'camera', 'acs', 'intercom', 'switch', 'other'] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

const KIND_SYNONYMS: Record<string, string> = {
  camara: 'camera',
  cam: 'camera',
  acceso: 'acs',
  access: 'acs',
  videoportero: 'intercom',
  portero: 'intercom',
  otro: 'other',
  desconocido: 'other',
  unknown: 'other',
};

/** Normaliza el tipo sin reventar: vacio -> 'nvr', sinonimo -> canonico, resto en minusculas. */
export function normalizeDeviceKind(raw: unknown): string {
  const t = String(raw ?? '').trim().toLowerCase();
  if (!t) return 'nvr';
  if ((KIND_SYNONYMS as Record<string, string>)[t]) return KIND_SYNONYMS[t];
  if ((DEVICE_KINDS as readonly string[]).includes(t)) return t;
  return 'other';
}

/**
 * Multi-device discovery, mirroring the HikCentral profile convention so an
 * integrator sees one mental model. HIKDEVICE_PROFILES=lab,store plus
 * HIKDEVICE_PROFILE_LAB_HOST / _USER / _PASS. The legacy HIKDEVICE_* trio is
 * always the profile named 'default'; that alias cannot be reused.
 */
export function readDeviceProfiles(env: NodeJS.ProcessEnv): DeviceProfile[] {
  const out: DeviceProfile[] = [];
  if (env.HIKDEVICE_HOST && env.HIKDEVICE_USER && env.HIKDEVICE_PASS) {
    out.push({
      ...readDeviceConfig(env),
      name: 'default',
      kind: normalizeDeviceKind(env.HIKDEVICE_TYPE),
    });
  }
  const aliases = (env.HIKDEVICE_PROFILES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const alias of aliases) {
    const key = alias.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    if (key === 'DEFAULT') throw new HcError('CONFIG', "HIKDEVICE_PROFILES: 'default' is reserved (it names the HIKDEVICE_* credentials).");
    const host = env[`HIKDEVICE_PROFILE_${key}_HOST`];
    const user = env[`HIKDEVICE_PROFILE_${key}_USER`];
    const pass = env[`HIKDEVICE_PROFILE_${key}_PASS`];
    if (!host || !user || !pass) {
      // Names only, never values.
      const missing = [!host && 'HOST', !user && 'USER', !pass && 'PASS'].filter(Boolean).map((s) => `HIKDEVICE_PROFILE_${key}_${s}`);
      throw new HcError('CONFIG', `Missing env (values hidden): ${missing.join(', ')}`);
    }
    out.push({
      host: normalizeHost(host),
      user,
      pass,
      name: alias,
      kind: normalizeDeviceKind(env[`HIKDEVICE_PROFILE_${key}_TYPE`]),
      readOnly: envFlag(env.HIKDEVICE_READONLY),
      timeoutMs: Number(env.HIKDEVICE_TIMEOUT_MS ?? 10_000) || 10_000,
      auth: normalizeAuthMode(env[`HIKDEVICE_PROFILE_${key}_AUTH`] ?? env.HIKDEVICE_AUTH),
    });
  }
  if (!out.length) {
    throw new HcError('CONFIG', 'Missing env (values hidden): HIKDEVICE_HOST, HIKDEVICE_USER, HIKDEVICE_PASS');
  }
  return out;
}

/** Resolve a profile by alias, case-insensitive. Errors list aliases only. */
export function resolveDeviceProfile(profiles: DeviceProfile[], name?: string): DeviceProfile {
  if (!name) return profiles[0];
  const hit = profiles.find((p) => p.name.toLowerCase() === name.trim().toLowerCase());
  if (!hit) {
    throw new HcError('CONFIG', `Unknown device '${name}'. Available: ${profiles.map((p) => p.name).join(', ')}`);
  }
  return hit;
}

// ---------------------------------------------------------------------------
// Per-device secret files.
//
// A single .env holding every device means one leak = the whole fleet. Instead
// each device gets its own file: HIKDEVICE_SECRET_DIR points at a git-ignored
// directory of <alias>.env files, so compromising one file exposes one device
// and nothing else. Each file may carry just the credentials, or also the host
// to keep a device fully self-contained:
//
//   secrets/lab.env
//     HIKDEVICE_USER=admin
//     HIKDEVICE_PASS=...
//
// Non-secret facts (alias list, timeouts, readonly) stay in the root .env.
// ---------------------------------------------------------------------------

/** Parse one .env file. Same rules as parseEnv, but from text. */
function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const body = line.startsWith('export ') ? line.slice(7).trim() : line;
    const i = body.indexOf('=');
    if (i < 1) continue;
    const key = body.slice(0, i).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = body.slice(i + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"') && value.length > 1) || (value.startsWith("'") && value.endsWith("'") && value.length > 1)) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[key] = value;
  }
  return out;
}

const envKey = (alias: string): string => alias.toUpperCase().replace(/[^A-Z0-9]/g, '_');

export interface DeviceSecretEntry {
  alias: string;
  file: string;
  user: string;
  pass: string;
  /** Host from the file itself, when the file carries one. */
  host?: string;
  /** Raw device kind from the file (HIKDEVICE_TYPE), if present. Normalized on load. */
  kind?: string;
  /** Raw auth mode from the file (HIKDEVICE_AUTH), if present. Normalized on load. */
  auth?: string;
  mtimeMs: number;
}

export interface DeviceSecretDir {
  dir: string;
  entries: DeviceSecretEntry[];
  /** Total mtime of the directory, so add/remove of a device is also noticed. */
  stampMs: number;
}

/**
 * Read every `<alias>.env` in `dir`. Returns an empty list when the directory
 * does not exist: the caller then falls back to environment-only profiles.
 * Missing USER/PASS in a file is reported per alias, naming only the alias.
 */
export function readDeviceSecretDir(dir: string): DeviceSecretDir {
  let files: string[] = [];
  let stampMs = 0;
  try {
    stampMs = statSync(dir).mtimeMs;
    files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.env')).sort();
  } catch {
    return { dir, entries: [], stampMs: 0 };
  }
  const entries: DeviceSecretEntry[] = [];
  for (const file of files) {
    const alias = file.slice(0, -4);
    const full = join(dir, file);
    let parsed: Record<string, string>;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(full).mtimeMs;
      parsed = parseEnvText(readFileSync(full, 'utf8'));
    } catch {
      continue; // unreadable file: skip it rather than break the whole fleet
    }
    const user = parsed.HIKDEVICE_USER ?? parsed.USER ?? '';
    const pass = parsed.HIKDEVICE_PASS ?? parsed.PASS ?? '';
    if (!user || !pass) {
      throw new HcError('CONFIG', `Secret file ${full} must define HIKDEVICE_USER and HIKDEVICE_PASS (values hidden).`);
    }
    entries.push({ alias, file: full, user, pass, host: parsed.HIKDEVICE_HOST ?? parsed.HOST, kind: parsed.HIKDEVICE_TYPE ?? parsed.TYPE, auth: parsed.HIKDEVICE_AUTH ?? parsed.AUTH, mtimeMs });
  }
  return { dir, entries, stampMs };
}

export interface DeviceProfileLoader {
  /** Fresh profile list. Re-reads the secret dir only when something changed. */
  load(): DeviceProfile[];
  /** Human-readable summary for stderr. Never includes values. */
  describe(): string;
}

/**
 * Build a loader that merges:
 *   - the root env (aliases, timeouts, readonly, legacy trio)
 *   - one secret file per device from HIKDEVICE_SECRET_DIR
 * Devices in the secret dir take precedence over env-only profiles of the same
 * alias, and hot-reload: edit a file and the next tool call picks it up, with no
 * client restart.
 */
/**
 * Where a secrets/ dir may live, in the same upward order envFileCandidates()
 * uses for the .env. First one that exists wins; callers fall back to cwd.
 */
export function secretDirCandidates(cwd: string): string[] {
  return [resolve(cwd, 'secrets'), resolve(cwd, '../secrets'), resolve(cwd, '../../secrets')];
}

export function createDeviceProfileLoader(env: NodeJS.ProcessEnv, cwd: string = process.cwd()): DeviceProfileLoader {
  const dirEnv = env.HIKDEVICE_SECRET_DIR;
  // Default layout is <secrets>/devices (one .env per device; product files
  // like hikcentral.env live next to it and must NOT be read as devices).
  // Legacy layout (device files directly in secrets/) still works when there
  // is no devices/ subdir, so old installs keep booting after an upgrade.
  const base = dirEnv
    ? (isAbsolute(dirEnv) ? dirEnv : join(cwd, dirEnv))
    : (secretDirCandidates(cwd).find((p) => existsSync(p)) ?? join(cwd, 'secrets'));
  let dir = base;
  if (!dirEnv) {
    try {
      const sub = join(base, 'devices');
      if (statSync(sub).isDirectory()) dir = sub;
    } catch { /* no devices/ subdir: legacy layout */ }
  }
  const hasDirOverride = Boolean(dirEnv);
  let cache: { snapshot: DeviceSecretDir; profiles: DeviceProfile[] } | null = null;

  const build = (snapshot: DeviceSecretDir): DeviceProfile[] => {
    const readOnly = envFlag(env.HIKDEVICE_READONLY);
    const timeoutMs = Number(env.HIKDEVICE_TIMEOUT_MS ?? 10_000) || 10_000;
    const fromEnv = (() => {
      try {
        return readDeviceProfiles(env);
      } catch (e) {
        // A secret dir is the intended setup; an env-only CONFIG error must not
        // mask it. Surface it only when there is nothing else to offer.
        if (snapshot.entries.length) return [] as DeviceProfile[];
        throw e;
      }
    })();
    const byAlias = new Map(fromEnv.map((p) => [p.name.toLowerCase(), p]));
    for (const e of snapshot.entries) {
      const key = envKey(e.alias);
      const host = e.host ?? env[`HIKDEVICE_PROFILE_${key}_HOST`] ?? env.HIKDEVICE_HOST;
      if (!host) {
        throw new HcError('CONFIG', `Secret file ${e.file} has no host. Add HIKDEVICE_HOST= to the file, or set HIKDEVICE_PROFILE_${key}_HOST in the root .env.`);
      }
      byAlias.set(e.alias.toLowerCase(), {
        name: e.alias,
        host: normalizeHost(host),
        user: e.user,
        pass: e.pass,
        kind: normalizeDeviceKind(e.kind ?? env[`HIKDEVICE_PROFILE_${key}_TYPE`]),
        readOnly,
        timeoutMs,
        auth: normalizeAuthMode(e.auth ?? env.HIKDEVICE_AUTH),
      });
    }
    return [...byAlias.values()];
  };

  return {
    load(): DeviceProfile[] {
      const snapshot = readDeviceSecretDir(dir);
      if (cache && cache.snapshot.stampMs === snapshot.stampMs && cache.snapshot.entries.every((e, i) => snapshot.entries[i]?.mtimeMs === e.mtimeMs && snapshot.entries[i]?.file === e.file)) {
        return cache.profiles;
      }
      const profiles = build(snapshot);
      cache = { snapshot, profiles };
      return profiles;
    },
    describe(): string {
      const s = cache?.snapshot;
      if (!s) return `secret dir ${hasDirOverride ? dir : `${dir} (default)`}: not read yet`;
      return s.entries.length
        ? `secret dir ${dir}: ${s.entries.length} device file(s) [${s.entries.map((e) => `${e.alias} (${normalizeDeviceKind(e.kind)})`).join(', ')}] (values hidden)`
        : `secret dir ${dir}: empty${hasDirOverride ? '' : ' (set HIKDEVICE_SECRET_DIR to point elsewhere)'}`;
    },
  };
}
