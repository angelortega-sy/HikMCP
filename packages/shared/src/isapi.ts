import { createHash, randomBytes } from 'node:crypto';
import { HcError, normalizeHost } from './hcClient.js';

// ISAPI is the native REST API every Hikvision device speaks (NVR, camera, ACS,
// display). It is NOT the HikCentral "artemis" gateway: different auth (HTTP
// Digest, no HMAC signature), different transport, and it works even when the
// management platform is down. Verified live on the operator's NVR:
//   GET http://<host>/ISAPI/System/deviceInfo -> 401
//   WWW-Authenticate: Digest realm="...", algorithm=MD5, qop="auth"
export interface DeviceConfig {
  host: string;
  user: string;
  pass: string;
  /** Device-level access can wipe disks, so this gate is independent of HIKCENTRAL_READONLY. */
  readOnly?: boolean;
  timeoutMs?: number;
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
    readOnly: env.HIKDEVICE_READONLY === '1',
    timeoutMs: Number(env.HIKDEVICE_TIMEOUT_MS ?? 10_000) || 10_000,
  };
}

const md5 = (s: string): string => createHash('md5').update(s, 'utf8').digest('hex');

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

/**
 * Two-legged request: devices always answer 401 with a fresh challenge first,
 * so we probe, build the Digest header, then replay. `body` must be an object
 * (ISAPI speaks JSON when asked with Content-Type: application/json).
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
  const send = (headers: Record<string, string>): Promise<Response> =>
    fetchFn(base, {
      method,
      headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000),
    });

  let res: Response;
  try {
    res = await send({});
  } catch (e) {
    throw new HcError('NETWORK', `Device unreachable at http://${cfg.host}${uri}: ${(e as Error).message}`);
  }
  if (res.status === 401) {
    const challenge = parseDigestChallenge(res.headers.get('www-authenticate'));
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
  if (res.status === 401) {
    // Never echo credentials: the server message is the only diagnostic.
    throw new HcError('AUTH', `Device rejected the credentials for HIKDEVICE_USER (check the device user, its password and whether it is allowed to use ISAPI).`);
  }
  if (res.status === 403) {
    throw new HcError('FORBIDDEN', `Device denied this operation (HTTP 403). The user exists but lacks the permission, or ISAPI is disabled.`);
  }
  if (!res.ok) throw new HcError(`HTTP_${res.status}`, `Device HTTP ${res.status} on ${method} ${uri}`);
  const text = await res.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new HcError('BAD_JSON', `Non-JSON response from device on ${method} ${uri}`);
  }
}

export const isapiGet = (cfg: DeviceConfig, path: string, fetchFn?: FetchFn): Promise<unknown> =>
  isapiRequest(cfg, 'GET', path, undefined, fetchFn);
export const isapiPut = (cfg: DeviceConfig, path: string, body: unknown, fetchFn?: FetchFn): Promise<unknown> =>
  isapiRequest(cfg, 'PUT', path, body, fetchFn);
export const isapiPost = (cfg: DeviceConfig, path: string, body: unknown, fetchFn?: FetchFn): Promise<unknown> =>
  isapiRequest(cfg, 'POST', path, body, fetchFn);

export interface DeviceProfile extends DeviceConfig { name: string; }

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
      readOnly: env.HIKDEVICE_READONLY === '1',
      timeoutMs: Number(env.HIKDEVICE_TIMEOUT_MS ?? 10_000) || 10_000,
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
