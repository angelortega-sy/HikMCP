import { describeError } from './know/errors.js';
import { capPayload } from './catalog/index.js';

export const HPP_GATEWAY_PREFIX = '/api/hpcgw';
export const HPP_TOKEN_HOST = 'https://api.hik-partner.com';
export const HPP_REFRESH_MARGIN_MS = 24 * 60 * 60 * 1000;
export const HPP_TIMEOUT_MS = 10_000;
// /v1/mq/messages is a long poll: the guide says it blocks ~20 s when the
// queue is empty. A 10 s socket timeout made every healthy empty poll look
// like an outage. Other endpoints still use the short timeout.
export const HPP_MQ_TIMEOUT_MS = 30_000;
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
  /** ISAPI transparente a un equipo remoto (GET/PUT/POST/DELETE + X-Devserial).
   *  La respuesta del equipo viene FUERA del envelope HPP (XML/JSON crudo), asi
   *  que esto devuelve cuerpo+headers en vez de solo `data`. */
  hppTransparent(isapiUri: string, opts: HppTransparentOpts): Promise<HppTransparentResult>;
  currentAuth(): HppAuth;
  /** Fetch the token if we do not have a live one yet. `hpp_whoami` uses this:
   *  it is the first tool anyone calls, and currentAuth() is synchronous so it
   *  used to answer "HPP token not fetched yet" on a perfectly healthy client. */
  ensureAuth(): Promise<HppAuth>;
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

interface HppEnvelope { errorCode?: string; message?: string; data?: unknown }

export type HppTransparentMethod = 'GET' | 'PUT' | 'POST' | 'DELETE';
export interface HppTransparentOpts {
  deviceSerial: string;
  method?: HppTransparentMethod;
  /** Cuerpo crudo tal cual (XML o JSON ISAPI). Solo se envia con PUT/POST. */
  body?: string;
  contentType?: 'xml' | 'json';
}
// Nombres sin 'token'/'secret' a proposito: redact() enmascara cualquier clave
// que contenga esos substrings, y estos headers/codigos no son secretos.
export interface HppTransparentResult {
  status: number;
  gatewayCode: string | null;
  errorCode: string | null;
  deviceCode: string | null;
  /** true = el equipo respondio fuera del envelope HPP (XML/JSON ISAPI crudo,
   *  incluidos los ResponseStatus de error con HTTP no-2xx: se devuelven, no se tiran). */
  raw: boolean;
  data: unknown;
}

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
        signal: AbortSignal.timeout(path.startsWith('/v1/mq/messages') ? HPP_MQ_TIMEOUT_MS : HPP_TIMEOUT_MS),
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

  // Transparent (guia §3.7.1): el metodo viaja tal cual (GET/PUT/POST/DELETE), el
  // serial va en el header X-Devserial (NO en el body), y el cuerpo ISAPI va
  // crudo. Sin X-Username/X-Password a proposito: operaciones con usuario
  // AX Pro pedirian password por chat, y los secretos no van por chat.
  async function hppTransparent(isapiUri: string, opts: HppTransparentOpts): Promise<HppTransparentResult> {
    const method = opts.method ?? 'GET';
    const clean = isapiUri.replace(/^\/+/, '');
    if (!/^ISAPI\//.test(clean)) {
      throw new HppError('BAD_URI', `hpp transparent needs an ISAPI uri starting with 'ISAPI/' (got '${isapiUri}'). Cloud path: /v1/device/transparent/<isapi uri>.`);
    }
    if (clean.includes('..')) throw new HppError('BAD_URI', 'hpp transparent uri must not contain ..');
    if (!opts.deviceSerial) throw new HppError('BAD_ARG', 'hpp transparent needs the target device serial for the X-Devserial header.');
    if (method === 'GET' && opts.body !== undefined) throw new HppError('BAD_ARG', 'hpp transparent GET takes no body; use PUT/POST for writes.');
    const mime = opts.contentType === 'json' ? 'application/json' : 'application/xml';
    await ensureAuth();
    const send = async (): Promise<Response> => {
      try {
        return await fetchFn(`${auth!.areaDomain}${HPP_GATEWAY_PREFIX}/v1/device/transparent/${clean}`, {
          method,
          headers: {
            Accept: mime,
            ...(method === 'PUT' || method === 'POST' ? { 'Content-Type': mime } : {}),
            Authorization: `Bearer ${auth!.accessToken}`,
            'X-Devserial': opts.deviceSerial,
          },
          ...(method === 'PUT' || method === 'POST' ? { body: opts.body ?? '' } : {}),
          signal: AbortSignal.timeout(HPP_TIMEOUT_MS),
        });
      } catch (e) {
        throw new HppError('NETWORK', `HPP transparent unreachable: ${(e as Error).message}`);
      }
    };
    const shape = (res: Response, text: string, data: unknown, raw: boolean): HppTransparentResult => ({
      status: res.status,
      gatewayCode: res.headers.get('X-EZO-Code'),
      errorCode: res.headers.get('X-ErrorCode'),
      deviceCode: res.headers.get('X-DeviceCode'),
      raw,
      data,
    });
    const parse = (text: string): HppEnvelope | null => {
      try {
        const o = JSON.parse(text) as HppEnvelope;
        return o && typeof o === 'object' ? o : null;
      } catch { return null; }
    };
    const fail = (env: HppEnvelope): HppError => {
      const hint = /LAP500002|token|auth|expire/i.test(`${env.errorCode} ${env.message}`)
        ? ' Hint: el token HPP caduca a los 7 dias; revisar HPP_APP_KEY/HPP_APP_SECRET.'
        : '';
      return new HppError(String(env.errorCode ?? 'UNKNOWN'), `HPP ${env.errorCode}: ${env.message}.${hint} Know: ${describeError('hpp', env.errorCode ?? 'UNKNOWN')}`);
    };
    let res = await send();
    let text = await res.text();
    let env = parse(text);
    if (env && typeof env.errorCode === 'string') {
      if (env.errorCode === 'LAP500002') {
        // Token rechazado aunque parecia fresco: exactamente un reintento.
        auth = null;
        await ensureAuth();
        res = await send();
        text = await res.text();
        env = parse(text);
      }
      if (env && typeof env.errorCode === 'string') {
        if (env.errorCode !== '0') throw fail(env);
        return shape(res, text, env.data ?? null, false);
      }
    }
    // Respuesta cruda del equipo (XML/JSON ISAPI, incluso ResponseStatus con
    // HTTP no-2xx): es el diagnostico, se devuelve tal cual, no se tira...
    // ...pero acotada: un GET gigante no puede inundar el contexto del modelo.
    return shape(res, text, capPayload(text), true);
  }

  return {
    hppPost,
    hppPostPaged,
    hppTransparent,
    ensureAuth,
    currentAuth: () => {
      if (!auth) throw new HppError('AUTH', 'HPP token not fetched yet (call ensureAuth() first)');
      return { ...auth };
    },
  };
}
