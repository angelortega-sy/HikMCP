import { ACCEPT, CONTENT_TYPE, signRequest } from './signer.js';
import { describeError } from './know/errors.js';

export interface HcConfig { host: string; appKey: string; appSecret: string; userId?: string; timeoutMs?: number; readOnly?: boolean; caFile?: string; }
export class HcError extends Error { constructor(public code: string, message: string) { super(message); this.name = 'HcError'; } }

export const ARTEMIS_PREFIX = '/artemis';

export function normalizeHost(host: string): string {
  return host.trim().replace(/^https?:\/\//i, '').split('/')[0].replace(/\/+$/, '');
}

export function readConfig(env: NodeJS.ProcessEnv): HcConfig {
  const missing = ['HIKCENTRAL_HOST', 'HIKCENTRAL_APPKEY', 'HIKCENTRAL_APPSECRET']
    .filter(k => !env[k]);
  if (missing.length) throw new HcError('CONFIG', `Missing env (values hidden): ${missing.join(', ')}`);
  return { host: normalizeHost(env.HIKCENTRAL_HOST!), appKey: env.HIKCENTRAL_APPKEY!, appSecret: env.HIKCENTRAL_APPSECRET!, userId: env.HIKCENTRAL_USERID, timeoutMs: Number(env.HIKCENTRAL_TIMEOUT_MS ?? 10_000) || 10_000, readOnly: /^(1|true|yes)$/i.test(env.HIKCENTRAL_READONLY ?? ''), caFile: env.HIKCENTRAL_CA_FILE || undefined };
}

// 'authorization' matters for the ISAPI client: a Digest header must never
// reach an audit line.
const SECRET_KEYS = ['appkey', 'secret', 'password', 'passwd', 'token', 'authorization'];
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 6) return '[max-depth]';
  if (Array.isArray(value)) return value.map(v => redact(v, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .map(([k, v]) => {
      const low = k.toLowerCase();
      return [k, SECRET_KEYS.some(s => low.includes(s)) ? '***' : redact(v, depth + 1)];
    }));
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export async function hcPost(cfg: HcConfig, path: string, body: unknown, fetchFn: FetchFn = fetch): Promise<unknown> {
  const fullPath = `${ARTEMIS_PREFIX}${path}`;
  const { timestamp, nonce, signature } = signRequest({ method: 'POST', path: fullPath, appKey: cfg.appKey, appSecret: cfg.appSecret });
  let res: Response;
  try {
    res = await fetchFn(`https://${cfg.host}${fullPath}`, {
      method: 'POST',
      headers: { 'Content-Type': CONTENT_TYPE, Accept: ACCEPT, 'x-ca-key': cfg.appKey, 'x-ca-nonce': nonce, 'x-ca-timestamp': timestamp, 'x-ca-signature-headers': 'x-ca-key,x-ca-nonce,x-ca-timestamp', 'x-ca-signature': signature },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000),
    });
  } catch (e) {
    throw new HcError('NETWORK', `Gateway unreachable at https://${cfg.host}: ${(e as Error).message}`);
  }
  if (!res.ok) throw new HcError(`HTTP_${res.status}`, `Gateway HTTP ${res.status} on ${path}`);
  let json: { code?: string; msg?: string; data?: unknown };
  try { json = await res.json(); } catch { throw new HcError('BAD_JSON', `Non-JSON response from Gateway on ${path}`); }
  if (json.code !== '0') {
    const hint = /sign|auth|key|timestamp/i.test(`${json.code} ${json.msg}`) ? ' Hint: revisar HIKCENTRAL_APPKEY/APPSECRET y la hora del host vs Gateway.' : '';
    // Piloto know/: el código crudo se conserva y la tabla le pone el significado al lado.
    throw new HcError(String(json.code ?? 'UNKNOWN'), `HikCentral ${json.code}: ${json.msg}.${hint} Know: ${describeError('hc', json.code ?? 'UNKNOWN')}`);
  }
  return json.data;
}

const MAX_PAGES = 50;
export async function hcPostPaged(cfg: HcConfig, path: string, body: Record<string, unknown>, fetchFn?: FetchFn): Promise<unknown[]> {
  const pageSize = Number(body.pageSize ?? 100);
  let pageNo = Number(body.pageNo ?? 1);
  const out: unknown[] = [];
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const data = await hcPost(cfg, path, { ...body, pageNo, pageSize }, fetchFn) as { total?: number; list?: unknown[] } | null;
    if (!data) return out;
    out.push(...(data.list ?? []));
    if (out.length >= (data.total ?? out.length) || !(data.list ?? []).length) break;
    pageNo += 1;
  }
  return out;
}
