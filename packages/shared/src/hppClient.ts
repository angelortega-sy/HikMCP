import { describeError } from './know/errors.js';

export const HPP_GATEWAY_PREFIX = '/api/hpcgw';
export const HPP_TOKEN_HOST = 'https://api.hik-partner.com';
export const HPP_REFRESH_MARGIN_MS = 24 * 60 * 60 * 1000;
export const HPP_TIMEOUT_MS = 10_000;
// Named HPP_* on purpose: `signer.ts` already exports a `CONTENT_TYPE`, and
// `index.ts` re-exports both modules with `export *`.
export const HPP_CONTENT_TYPE = 'application/json;charset=UTF-8';

export interface HppConfig { appKey: string; secretKey: string; }
export class HppError extends Error { constructor(public code: string, message: string) { super(message); this.name = 'HppError'; } }

export function readHppConfig(env: NodeJS.ProcessEnv): HppConfig {
  const missing = ['HPP_APP_KEY', 'HPP_APP_SECRET'].filter(k => !env[k]);
  if (missing.length) throw new HppError('AUTH', `Missing env (values hidden): ${missing.join(', ')}`);
  return { appKey: env.HPP_APP_KEY!, secretKey: env.HPP_APP_SECRET! };
}

export interface HppAuth { accessToken: string; areaDomain: string; expireTime: number; }
export interface HppClient {
  hppPost(path: string, body?: unknown): Promise<unknown>;
  hppPostPaged(path: string, body?: Record<string, unknown>): Promise<unknown[]>;
  currentAuth(): HppAuth;
  /** Fetch the token if we do not have a live one yet. `hpp_whoami` uses this:
   *  it is the first tool anyone calls, and currentAuth() is synchronous so it
   *  used to answer "HPP token not fetched yet" on a perfectly healthy client. */
  ensureAuth(): Promise<HppAuth>;
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

interface HppEnvelope { errorCode?: string; message?: string; data?: unknown }

async function parseEnvelope(res: Response, path: string): Promise<HppEnvelope> {
  if (!res.ok) throw new HppError(`HTTP_${res.status}`, `HPP HTTP ${res.status} on ${path} Know: ${describeError('hpp', `HTTP_${res.status}`)}`);
  try {
    return await res.json() as HppEnvelope;
  } catch {
    throw new HppError('BAD_JSON', `Non-JSON response from HPP on ${path}`);
  }
}

const MAX_PAGES = 50;

export function createHppClient(cfg: HppConfig, fetchFn: FetchFn = fetch, now: () => number = Date.now): HppClient {
  let auth: HppAuth | null = null;
  // Single-flight: concurrent callers share one in-flight token request.
  let inflight: Promise<HppAuth> | null = null;

  const needsRefresh = (): boolean => !auth || now() >= auth.expireTime - HPP_REFRESH_MARGIN_MS;

  async function fetchAuth(): Promise<HppAuth> {
    let res: Response;
    try {
      res = await fetchFn(`${HPP_TOKEN_HOST}${HPP_GATEWAY_PREFIX}/v1/token/get`, {
        method: 'POST',
        headers: { 'Content-Type': HPP_CONTENT_TYPE, Accept: 'application/json' },
        body: JSON.stringify({ appKey: cfg.appKey, secretKey: cfg.secretKey }),
        signal: AbortSignal.timeout(HPP_TIMEOUT_MS),
      });
    } catch (e) {
      throw new HppError('NETWORK', `HPP token host unreachable: ${(e as Error).message}`);
    }
    const env = await parseEnvelope(res, '/v1/token/get');
    if (env.errorCode !== '0') {
      throw new HppError(String(env.errorCode ?? 'UNKNOWN'), `HPP token/get ${env.errorCode}: ${env.message} Know: ${describeError('hpp', env.errorCode ?? 'UNKNOWN')}`);
    }
    const d = env.data as { accessToken?: string; areaDomain?: string; expireTime?: number | string } | null;
    if (!d?.accessToken || !d.areaDomain) throw new HppError('AUTH', 'HPP token/get returned no accessToken/areaDomain');
    // expireTime arrives as epoch millis; tolerate a string form.
    const exp = typeof d.expireTime === 'string' ? Number(d.expireTime) : d.expireTime;
    if (!exp || Number.isNaN(exp)) throw new HppError('AUTH', 'HPP token/get returned no usable expireTime');
    auth = { accessToken: d.accessToken, areaDomain: d.areaDomain.replace(/\/+$/, ''), expireTime: exp };
    return auth;
  }

  async function ensureAuth(): Promise<HppAuth> {
    if (!needsRefresh()) return auth!;
    if (!inflight) {
      inflight = fetchAuth().finally(() => { inflight = null; });
    }
    return inflight;
  }

  async function rawPost(base: string, path: string, body: unknown): Promise<HppEnvelope> {
    let res: Response;
    try {
      res = await fetchFn(`${base}${HPP_GATEWAY_PREFIX}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': HPP_CONTENT_TYPE, Accept: 'application/json', Authorization: `Bearer ${auth!.accessToken}` },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(HPP_TIMEOUT_MS),
      });
    } catch (e) {
      throw new HppError('NETWORK', `HPP unreachable at ${base}: ${(e as Error).message}`);
    }
    return parseEnvelope(res, path);
  }

  async function hppPost(path: string, body: unknown = {}): Promise<unknown> {
    await ensureAuth();
    let env = await rawPost(auth!.areaDomain, path, body);
    if (env.errorCode === 'LAP500002') {
      // Token rejected despite looking fresh: force exactly one retry.
      auth = null;
      await ensureAuth();
      env = await rawPost(auth!.areaDomain, path, body);
    }
    if (env.errorCode !== '0') {
      const hint = /LAP500002|token|auth|expire/i.test(`${env.errorCode} ${env.message}`)
        ? ' Hint: el token HPP caduca a los 7 dias; revisar HPP_APP_KEY/HPP_APP_SECRET.'
        : '';
      throw new HppError(String(env.errorCode ?? 'UNKNOWN'), `HPP ${env.errorCode}: ${env.message}.${hint} Know: ${describeError('hpp', env.errorCode ?? 'UNKNOWN')}`);
    }
    return env.data;
  }

  async function hppPostPaged(path: string, body: Record<string, unknown> = {}): Promise<unknown[]> {
    const pageSize = Number(body.pageSize ?? 50);
    let pageNo = Number(body.pageNo ?? 1);
    const out: unknown[] = [];
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const data = await hppPost(path, { ...body, pageNo, pageSize }) as { rows?: unknown[]; total?: number } | null;
      if (!data) return out;
      const rows = data.rows ?? [];
      out.push(...rows);
      if (!rows.length || out.length >= (data.total ?? out.length)) break;
      pageNo += 1;
    }
    return out;
  }

  return {
    hppPost,
    hppPostPaged,
    ensureAuth,
    currentAuth: () => {
      if (!auth) throw new HppError('AUTH', 'HPP token not fetched yet (call ensureAuth() first)');
      return { ...auth };
    },
  };
}
