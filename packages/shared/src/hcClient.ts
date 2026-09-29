import { signRequest } from './signer.js';

export interface HcConfig { host: string; appKey: string; appSecret: string; userId: string; }
export class HcError extends Error { constructor(public code: string, message: string) { super(message); this.name = 'HcError'; } }

export function normalizeHost(host: string): string {
  return host.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

export function readConfig(env: NodeJS.ProcessEnv): HcConfig {
  const missing = ['HIKCENTRAL_HOST', 'HIKCENTRAL_APPKEY', 'HIKCENTRAL_APPSECRET', 'HIKCENTRAL_USERID']
    .filter(k => !env[k]);
  if (missing.length) throw new HcError('CONFIG', `Missing env (values hidden): ${missing.join(', ')}`);
  return { host: normalizeHost(env.HIKCENTRAL_HOST!), appKey: env.HIKCENTRAL_APPKEY!, appSecret: env.HIKCENTRAL_APPSECRET!, userId: env.HIKCENTRAL_USERID! };
}

const SECRET_KEYS = ['appsecret', 'appkey', 'password', 'token', 'authentication'];
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => redact(v, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .map(([k, v]) => [k, SECRET_KEYS.includes(k.toLowerCase()) ? '***' : redact(v, depth + 1)]));
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export async function hcPost(cfg: HcConfig, path: string, body: unknown, fetchFn: FetchFn = fetch): Promise<unknown> {
  const { timestamp, signature } = signRequest({ method: 'POST', path, appKey: cfg.appKey, appSecret: cfg.appSecret });
  let res: Response;
  try {
    res = await fetchFn(`https://${cfg.host}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CA-Key': cfg.appKey, 'X-CA-Timestamp': timestamp, 'X-CA-Signature': signature, userId: cfg.userId },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new HcError('NETWORK', `Gateway unreachable at https://${cfg.host}: ${(e as Error).message}`);
  }
  if (!res.ok) throw new HcError(`HTTP_${res.status}`, `Gateway HTTP ${res.status} on ${path}`);
  let json: { code?: string; msg?: string; data?: unknown };
  try { json = await res.json(); } catch { throw new HcError('BAD_JSON', `Non-JSON response from Gateway on ${path}`); }
  if (json.code !== '0') {
    const hint = /sign|auth|key|timestamp/i.test(`${json.code} ${json.msg}`) ? ' Hint: revisar HIKCENTRAL_APPKEY/APPSECRET y la hora del host vs Gateway.' : '';
    throw new HcError(String(json.code ?? 'UNKNOWN'), `HikCentral ${json.code}: ${json.msg}.${hint}`);
  }
  return json.data;
}

export async function hcPostPaged(cfg: HcConfig, path: string, body: Record<string, unknown>, fetchFn?: FetchFn): Promise<unknown[]> {
  const pageSize = Number(body.pageSize ?? 100);
  let pageNo = Number(body.pageNo ?? 1);
  const out: unknown[] = [];
  for (;;) {
    const data = await hcPost(cfg, path, { ...body, pageNo, pageSize }, fetchFn) as { total: number; list: unknown[] };
    out.push(...(data.list ?? []));
    if (out.length >= (data.total ?? out.length) || !(data.list ?? []).length) break;
    pageNo += 1;
  }
  return out;
}
