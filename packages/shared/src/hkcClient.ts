import { describeError } from './know/errors.js';
import { capPayload } from './catalog/index.js';

/**
 * Hik-Connect for Teams (HCT) client.
 *
 * Different from HPP on purpose: HCT authenticates with an AK/SK pair
 * (appKey/secretKey) and a `Token` header, NOT with a bearer token, and the
 * token response carries the areaDomain that every later call must use
 * ("do not hardcode the domain"). The guide states it plainly, so this client
 * follows it: the configured host only bootstraps the token call, and after
 * that the platform decides which host answers.
 */
export const HKC_PREFIX = '/api/hccgw';
export const HKC_TIMEOUT_MS = 15_000;
export const HKC_REFRESH_MARGIN_MS = 24 * 60 * 60 * 1000;
// The guide caps the platform at 5 requests/second. An agent that loops over
// a device list would hit that wall and get throttled, so the client spaces
// its own calls instead of letting the platform answer with an error.
export const HKC_MIN_INTERVAL_MS = 200;
// Named HKC_* on purpose: `signer.ts` already exports a `CONTENT_TYPE`, and
// `index.ts` re-exports both modules with `export *`.
export const HKC_CONTENT_TYPE = 'application/json;charset=UTF-8';

/** Regional hosts published in chapter 2 ("Getting Started") of the guide. */
export const HKC_REGION_HOSTS: Readonly<Record<string, string>> = {
  singapore: 'https://isgp-team.hikcentralconnect.com',
  europe: 'https://ieu-team.hikcentralconnect.com',
  north_america: 'https://ius-team.hikcentralconnect.com',
  south_america: 'https://isa-team.hikcentralconnect.com',
  india: 'https://iind-team.hikcentralconnect.com',
  russia: 'https://team.hikcentralconnectru.com',
};

export interface HkcConfig {
  appKey: string;
  secretKey: string;
  /** Host used to BOOTSTRAP the token call. The platform returns its own
   *  areaDomain and that one is used from then on. */
  areaDomain: string;
}

export class HkcError extends Error {
  constructor(public code: string, message: string) { super(message); this.name = 'HkcError'; }
}

export function readHkcConfig(env: NodeJS.ProcessEnv): HkcConfig {
  const missing = ['HIKCONNECT_APP_KEY', 'HIKCONNECT_SECRET_KEY', 'HIKCONNECT_AREA_DOMAIN']
    .filter((k) => !env[k]);
  if (missing.length) throw new HkcError('AUTH', `Missing env (values hidden): ${missing.join(', ')}`);
  return {
    appKey: env.HIKCONNECT_APP_KEY!,
    secretKey: env.HIKCONNECT_SECRET_KEY!,
    areaDomain: env.HIKCONNECT_AREA_DOMAIN!.replace(/\/+$/, ''),
  };
}

export interface HkcAuth {
  accessToken: string;
  /** Host the platform says to use for the rest of the calls. */
  areaDomain: string;
  /** Epoch MILLIS (the guide returns epoch seconds; the client converts). */
  expireTime: number;
  userId?: string;
  /** The configured bootstrap host, kept apart from the platform one. */
  bootstrapDomain: string;
}

export type HkcMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface HkcClient {
  /** POST to a documented route. The path may or may not carry /api/hccgw. */
  hkcPost(path: string, body?: unknown): Promise<unknown>;
  /** GET to a documented route (the platform has three of them). */
  hkcGet(path: string): Promise<unknown>;
  /** ISAPI transparent pass-through to a device behind the cloud. */
  hkcIsapiPass(opts: HkcIsapiPassOpts): Promise<HkcIsapiPassResult>;
  currentAuth(): HkcAuth;
  /** Fetch the token if we do not have a live one yet. */
  ensureAuth(): Promise<HkcAuth>;
}

export interface HkcIsapiPassOpts {
  /** Device id (or serial) that receives the ISAPI call. */
  id: string;
  /** ISAPI uri, e.g. /ISAPI/PTZCtrl/channels/2/presets/1 */
  url: string;
  method?: HkcMethod;
  contentType?: 'application/xml' | 'application/json' | 'application/x-www-form-urlencoded';
  /** Raw body, forwarded untouched (ISAPI speaks XML). */
  body?: string;
}

export interface HkcIsapiPassResult {
  status: number;
  /** The platform body: the device answer, usually an ISAPI XML/JSON string. */
  data: unknown;
  raw: boolean;
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

interface HkcEnvelope { errorCode?: string; message?: string; data?: unknown }

/** Normalizes to the documented full path: /api/hccgw/<service>/v1/... */
function fullPath(path: string): string {
  const clean = path.trim().split('?')[0].replace(/\/+$/, '');
  return /^\/api\/hccgw(\/|$)/i.test(clean) ? clean : `${HKC_PREFIX}${clean.startsWith('/') ? '' : '/'}${clean}`;
}

async function parseEnvelope(res: Response, path: string): Promise<HkcEnvelope> {
  if (!res.ok) throw new HkcError(`HTTP_${res.status}`, `Hik-Connect HTTP ${res.status} on ${path} Know: ${describeError('hkc', `HTTP_${res.status}`)}`);
  try {
    return await res.json() as HkcEnvelope;
  } catch {
    throw new HkcError('BAD_JSON', `Non-JSON response from Hik-Connect on ${path}`);
  }
}

/** A token problem looks like this, whatever the vendor code is: we do not
 *  invent error codes, we look at the shape of the answer. */
function looksLikeTokenProblem(code: string, message: string, status: number): boolean {
  if (status === 401 || status === 403) return true;
  return /token|expire|unauthor|not\s*log\s*in/i.test(`${code} ${message}`);
}

export function createHkcClient(
  cfg: HkcConfig,
  fetchFn: FetchFn = fetch,
  now: () => number = Date.now,
  minIntervalMs: number = HKC_MIN_INTERVAL_MS,
): HkcClient {
  let auth: HkcAuth | null = null;
  // Single-flight: concurrent callers share one in-flight token request.
  let inflight: Promise<HkcAuth> | null = null;
  // Spacing between calls (the platform caps at 5 requests/second).
  let lastCallAt = 0;

  const needsRefresh = (): boolean => !auth || now() >= auth.expireTime - HKC_REFRESH_MARGIN_MS;

  async function waitForSlot(): Promise<void> {
    if (minIntervalMs <= 0) { lastCallAt = now(); return; }
    const wait = minIntervalMs - (now() - lastCallAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCallAt = now();
  }

  async function fetchAuth(): Promise<HkcAuth> {
    let res: Response;
    try {
      await waitForSlot();
      res = await fetchFn(`${cfg.areaDomain}${HKC_PREFIX}/platform/v1/token/get`, {
        method: 'POST',
        headers: { 'Content-Type': HKC_CONTENT_TYPE, Accept: 'application/json' },
        body: JSON.stringify({ appKey: cfg.appKey, secretKey: cfg.secretKey }),
        signal: AbortSignal.timeout(HKC_TIMEOUT_MS),
      });
    } catch (e) {
      throw new HkcError('NETWORK', `Hik-Connect token host unreachable (${cfg.areaDomain}): ${(e as Error).message}`);
    }
    const env = await parseEnvelope(res, '/platform/v1/token/get');
    if (env.errorCode !== '0') {
      throw new HkcError(String(env.errorCode ?? 'UNKNOWN'), `Hik-Connect token/get ${env.errorCode}: ${env.message} Know: ${describeError('hkc', env.errorCode ?? 'UNKNOWN')}`);
    }
    const d = env.data as { accessToken?: string; areaDomain?: string; expireTime?: number | string; userId?: string } | null;
    if (!d?.accessToken) throw new HkcError('AUTH', 'Hik-Connect token/get returned no accessToken');
    // The guide returns expireTime in epoch SECONDS (HPP returns millis).
    const exp = typeof d.expireTime === 'string' ? Number(d.expireTime) : d.expireTime;
    if (!exp || Number.isNaN(exp)) throw new HkcError('AUTH', 'Hik-Connect token/get returned no usable expireTime');
    auth = {
      accessToken: d.accessToken,
      // "Do not hardcode the domain": the platform says which host to use.
      areaDomain: (d.areaDomain ?? cfg.areaDomain).replace(/\/+$/, ''),
      expireTime: exp * 1000,
      userId: d.userId,
      bootstrapDomain: cfg.areaDomain,
    };
    return auth;
  }

  async function ensureAuth(): Promise<HkcAuth> {
    if (!needsRefresh()) return auth!;
    if (!inflight) inflight = fetchAuth().finally(() => { inflight = null; });
    return inflight;
  }

  async function rawRequest(method: HkcMethod, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<{ status: number; env: HkcEnvelope }> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      // The guide calls it "Token", not "Authorization".
      Token: auth!.accessToken,
      ...(extraHeaders ?? {}),
    };
    const hasBody = method !== 'GET' && body !== undefined;
    if (hasBody) headers['Content-Type'] = HKC_CONTENT_TYPE;
    let res: Response;
    try {
      await waitForSlot();
      res = await fetchFn(`${auth!.areaDomain}${fullPath(path)}`, {
        method,
        headers,
        ...(hasBody ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(HKC_TIMEOUT_MS),
      });
    } catch (e) {
      throw new HkcError('NETWORK', `Hik-Connect unreachable at ${auth!.areaDomain}: ${(e as Error).message}`);
    }
    let env: HkcEnvelope;
    try {
      env = await res.json() as HkcEnvelope;
    } catch {
      throw new HkcError('BAD_JSON', `Non-JSON response from Hik-Connect on ${path}`);
    }
    return { status: res.status, env };
  }

  async function request(method: HkcMethod, path: string, body?: unknown): Promise<unknown> {
    await ensureAuth();
    let { status, env } = await rawRequest(method, path, body);
    if (env.errorCode !== '0' && looksLikeTokenProblem(String(env.errorCode ?? ''), String(env.message ?? ''), status)) {
      // Token rejected although it looked fresh: force exactly one retry.
      auth = null;
      await ensureAuth();
      ({ status, env } = await rawRequest(method, path, body));
    }
    if (env.errorCode !== '0') {
      const hint = looksLikeTokenProblem(String(env.errorCode ?? ''), String(env.message ?? ''), status)
        ? ' Hint: the Hik-Connect token lasts 7 days; check HIKCONNECT_APP_KEY/HIKCONNECT_SECRET_KEY.'
        : '';
      throw new HkcError(String(env.errorCode ?? 'UNKNOWN'), `Hik-Connect ${env.errorCode}: ${env.message}.${hint} Know: ${describeError('hkc', env.errorCode ?? 'UNKNOWN')}`);
    }
    return env.data;
  }

  async function hkcIsapiPass(opts: HkcIsapiPassOpts): Promise<HkcIsapiPassResult> {
    const method = opts.method ?? 'GET';
    const url = opts.url.trim();
    if (!/^\/?ISAPI\//i.test(url)) throw new HkcError('BAD_URI', `The ISAPI uri must start with 'ISAPI/' (got '${opts.url}').`);
    if (url.includes('..')) throw new HkcError('BAD_URI', 'The ISAPI uri must not contain ..');
    if (!opts.id) throw new HkcError('BAD_ARG', 'The ISAPI pass-through needs the device id (or serial) that receives the call.');
    const contentType = opts.contentType ?? 'application/xml';
    const body = {
      method,
      url: url.startsWith('/') ? url : `/${url}`,
      id: opts.id,
      contentType,
      ...(method !== 'GET' && opts.body !== undefined ? { body: opts.body } : {}),
    };
    const data = await request('POST', '/proxy/v1/isapi/proxypass', body);
    // The platform answers with the device payload inside the envelope: an
    // ISAPI XML/JSON string most of the time, an object when the device said
    // so. It is the device that decides, not the platform.
    return { status: 200, data: capPayload(data), raw: typeof data === 'string' };
  }

  return {
    hkcPost: (path: string, body: unknown = {}) => request('POST', path, body),
    hkcGet: (path: string) => request('GET', path),
    hkcIsapiPass,
    ensureAuth,
    currentAuth: () => {
      if (!auth) throw new HkcError('AUTH', 'Hik-Connect token not fetched yet (call ensureAuth() first)');
      return { ...auth };
    },
  };
}
