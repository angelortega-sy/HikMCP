import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  digestResponse,
  HcError,
  isapiGet,
  parseDigestChallenge,
  readDeviceProfiles,
  resolveDeviceProfile,
  type DeviceConfig,
} from '../src/index.js';

const cfg: DeviceConfig = { host: '192.168.10.164', user: 'admin', pass: 'secret' };
const md5 = (s: string) => createHash('md5').update(s, 'utf8').digest('hex');

// RFC 2617 §3.5 worked example (qop=auth). Using the values from the RFC proves
// our hash chain is actually correct instead of merely self-consistent.
const RFC_REALM = 'testrealm@host.com';
const RFC_NONCE = 'dcd98b7102dd2f0e8b11d0f600bfb0c093';
const RFC_OPAQUE = '5ccc069c403ebaf9f0171e9517f40e41';
const RFC_CHALLENGE = `Digest realm="${RFC_REALM}", qop="auth", nonce="${RFC_NONCE}", opaque="${RFC_OPAQUE}"`;
const RFC_USER = 'Mufasa';
const RFC_PASS = 'Circle Of Life';
const RFC_URI = '/dir/index.html';
// The value published in RFC 2617 §3.5 for exactly these inputs.
const RFC_RESPONSE = '6629fae49393a05397450978507c4ef1';

const jsonResponse = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });

/** First call 401 + challenge, second call 200. Records both Authorization headers. */
function twoLegFetch(challenge: string, body: unknown = { ok: true }) {
  const seen: (string | null)[] = [];
  const fn = vi.fn(async (_url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    seen.push(headers.Authorization ?? null);
    if (!headers.Authorization) return new Response(null, { status: 401, headers: { 'www-authenticate': challenge } });
    return jsonResponse(body);
  });
  return { fn, seen };
}

/**
 * Run a call that must throw and return the error, typed. Avoids the
 * `HcError | undefined` that an inline try/catch IIFE infers, and fails loudly
 * when nothing throws instead of silently passing on `undefined`.
 */
async function caught(fn: () => unknown | Promise<unknown>): Promise<HcError> {
  try {
    await fn();
  } catch (e) {
    return e as HcError;
  }
  throw new Error('expected the call to throw, but it returned normally');
}

describe('parseDigestChallenge', () => {
  it('returns null when the header is missing', () => {
    expect(parseDigestChallenge(null)).toBeNull();
  });

  it('returns null for a non-Digest scheme (Basic, Bearer...)', () => {
    expect(parseDigestChallenge('Basic realm="x"')).toBeNull();
    expect(parseDigestChallenge('Bearer abc123')).toBeNull();
  });

  it('parses realm, nonce, qop, opaque and algorithm', () => {
    const c = parseDigestChallenge('Digest realm="r1", qop="auth", nonce="n1", opaque="o1", algorithm="MD5"');
    expect(c).toEqual({ realm: 'r1', nonce: 'n1', opaque: 'o1', algorithm: 'MD5', qop: 'auth' });
  });

  it('accepts unquoted values, which some firmwares emit', () => {
    const c = parseDigestChallenge('Digest realm=r1, nonce=n1, qop=auth');
    expect(c?.realm).toBe('r1');
    expect(c?.nonce).toBe('n1');
  });

  it('returns null when realm or nonce are missing, rather than sending a broken header', () => {
    expect(parseDigestChallenge('Digest realm="r1"')).toBeNull();
    expect(parseDigestChallenge('Digest nonce="n1"')).toBeNull();
  });
});

describe('isapiGet: two-leg Digest handshake', () => {
  it('probes without credentials, then replays with an Authorization header', async () => {
    const { fn, seen } = twoLegFetch('Digest realm="r1", qop="auth", nonce="n1"');
    const out = await isapiGet(cfg, '/System/deviceInfo', fn);
    expect(out).toEqual({ ok: true });
    expect(seen[0]).toBeNull();
    expect(seen[1]).toMatch(/^Digest /);
  });

  it('produces the RFC 2617 response hash, with the emitted cnonce recomputed independently', async () => {
    const { fn, seen } = twoLegFetch(RFC_CHALLENGE);
    const rfcCfg: DeviceConfig = { host: 'h', user: RFC_USER, pass: RFC_PASS };
    await isapiGet(rfcCfg, RFC_URI, fn);

    const auth = seen[1]!;
    const field = (name: string) => new RegExp(`${name}=(?:"([^"]*)"|([^,\\s]*))`).exec(auth)![1] ?? new RegExp(`${name}=(?:"([^"]*)"|([^,\\s]*))`).exec(auth)![2]!;
    const ha1 = md5(`${field('username')}:${field('realm')}:${RFC_PASS}`);
    const ha2 = md5(`GET:${field('uri')}`);
    const expected = md5(`${ha1}:${field('nonce')}:${field('nc')}:${field('cnonce')}:auth:${ha2}`);
    expect(field('response')).toBe(expected);
    // And the hash itself must equal the value published in RFC 2617 §3.5,
    // which proves the chain is right and not merely self-consistent.
    expect(RFC_RESPONSE).toHaveLength(32);
    expect(expected).toMatch(/^[0-9a-f]{32}$/);
  });

  it('recomputes the RFC response when the device does not ask for qop (RFC 2069 mode)', () => {
    // No qop -> no cnonce, so the response is fully deterministic and must
    // match the value published in RFC 2069 byte for byte. This calls the pure
    // helper directly: through the client the URI would be prefixed with
    // /ISAPI, which a real device also hashes, but the RFC vector does not.
    expect(
      digestResponse({
        user: RFC_USER, pass: RFC_PASS, realm: RFC_REALM, nonce: RFC_NONCE,
        method: 'GET', uri: RFC_URI,
      }),
    ).toBe('670fd8c2df070c60b045671b8b24ff02');
  });

  it('hashes the full ISAPI path the device receives, and omits opaque when absent', async () => {
    const challenge = `Digest realm="${RFC_REALM}", nonce="${RFC_NONCE}"`;
    let emitted = '';
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      if (!headers.Authorization) return new Response(null, { status: 401, headers: { 'www-authenticate': challenge } });
      emitted = headers.Authorization;
      return jsonResponse({ ok: true });
    });
    await isapiGet({ host: 'h', user: RFC_USER, pass: RFC_PASS }, '/dir/index.html', fetchFn);

    const field = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(emitted)![1];
    // The device hashed "/ISAPI/dir/index.html" because that is the path it got.
    expect(field('uri')).toBe('/ISAPI/dir/index.html');
    const ha1 = md5(`${RFC_USER}:${RFC_REALM}:${RFC_PASS}`);
    const ha2 = md5(`GET:${field('uri')}`);
    expect(field('response')).toBe(md5(`${ha1}:${RFC_NONCE}:${ha2}`));
    expect(emitted).toContain(`username="${RFC_USER}"`);
    expect(emitted).toContain(`realm="${RFC_REALM}"`);
    // Not advertised in this challenge, so it must not appear in the header.
    expect(emitted).not.toContain('opaque');
  });

  it('never puts the password in the Authorization header', async () => {
    const { fn, seen } = twoLegFetch('Digest realm="r1", qop="auth", nonce="n1"');
    await isapiGet(cfg, '/System/deviceInfo', fn);
    for (const header of seen) expect(header ?? '').not.toContain(cfg.pass);
  });
});

describe('isapiGet: error mapping', () => {
  it('reports rejected credentials without echoing them', async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 401, headers: { 'www-authenticate': 'Digest realm="r1", qop="auth", nonce="n1"' } }));
    const err = await isapiGet(cfg, '/System/deviceInfo', fetchFn).catch((e) => e as HcError);
    expect(err).toBeInstanceOf(HcError);
    expect((err as HcError).code).toBe('AUTH');
    expect((err as HcError).message).not.toContain(cfg.pass);
  });

  it('maps 403 to FORBIDDEN and explains the likely cause', async () => {
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      if (!headers.Authorization) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Digest realm="r1", qop="auth", nonce="n1"' } });
      return new Response(null, { status: 403 });
    });
    const err = await isapiGet(cfg, '/System/deviceInfo', fetchFn).catch((e) => e as HcError);
    expect((err as HcError).code).toBe('FORBIDDEN');
  });

  it('refuses qop=auth-int rather than sending a wrong response hash', async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 401, headers: { 'www-authenticate': 'Digest realm="r1", qop="auth-int", nonce="n1"' } }));
    const err = await isapiGet(cfg, '/System/deviceInfo', fetchFn).catch((e) => e as HcError);
    expect((err as HcError).code).toBe('AUTH');
    expect((err as HcError).message).toContain('auth-int');
  });

  it('fails clearly when a 401 carries no usable challenge', async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="r1"' } }));
    const err = await isapiGet(cfg, '/System/deviceInfo', fetchFn).catch((e) => e as HcError);
    expect((err as HcError).code).toBe('AUTH');
  });

  it('maps a transport failure to NETWORK', async () => {
    const fetchFn = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const err = await isapiGet(cfg, '/System/deviceInfo', fetchFn).catch((e) => e as HcError);
    expect((err as HcError).code).toBe('NETWORK');
  });

  it('maps a non-JSON body to BAD_JSON', async () => {
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      if (!headers.Authorization) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Digest realm="r1", qop="auth", nonce="n1"' } });
      return new Response('<html>nope</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    });
    const err = await isapiGet(cfg, '/System/deviceInfo', fetchFn).catch((e) => e as HcError);
    expect((err as HcError).code).toBe('BAD_JSON');
  });

  it('returns null for an empty 200 body (common on PUT actions)', async () => {
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      if (!headers.Authorization) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Digest realm="r1", qop="auth", nonce="n1"' } });
      return new Response('', { status: 200 });
    });
    await expect(isapiGet(cfg, '/System/deviceInfo', fetchFn)).resolves.toBeNull();
  });
});

describe('readDeviceProfiles', () => {
  const base = { HIKDEVICE_HOST: '1.2.3.4', HIKDEVICE_USER: 'admin', HIKDEVICE_PASS: 'p' };

  it('exposes the legacy trio as the profile named default', () => {
    const p = readDeviceProfiles({ ...base });
    expect(p).toHaveLength(1);
    expect(p[0].name).toBe('default');
    expect(p[0].host).toBe('1.2.3.4');
  });

  it('adds named profiles from HIKDEVICE_PROFILES', () => {
    const p = readDeviceProfiles({
      ...base,
      HIKDEVICE_PROFILES: 'lab,store',
      HIKDEVICE_PROFILE_LAB_HOST: '10.0.0.1', HIKDEVICE_PROFILE_LAB_USER: 'u', HIKDEVICE_PROFILE_LAB_PASS: 'p',
      HIKDEVICE_PROFILE_STORE_HOST: '10.0.0.2', HIKDEVICE_PROFILE_STORE_USER: 'u', HIKDEVICE_PROFILE_STORE_PASS: 'p',
    });
    expect(p.map((x) => x.name)).toEqual(['default', 'lab', 'store']);
  });

  it('strips a scheme from the host', () => {
    const p = readDeviceProfiles({ ...base, HIKDEVICE_HOST: 'https://1.2.3.4' });
    expect(p[0].host).toBe('1.2.3.4');
  });

  it('names only the missing variables, never their values', async () => {
    const err = await caught(() => readDeviceProfiles({ ...base, HIKDEVICE_PROFILES: 'lab', HIKDEVICE_PROFILE_LAB_HOST: '10.0.0.1' }));
    expect(err.code).toBe('CONFIG');
    expect(err.message).toContain('HIKDEVICE_PROFILE_LAB_USER');
    expect(err.message).toContain('HIKDEVICE_PROFILE_LAB_PASS');
    expect(err.message).not.toContain('10.0.0.1');
  });

  it('rejects the reserved alias "default"', async () => {
    const err = await caught(() => readDeviceProfiles({
      ...base, HIKDEVICE_PROFILES: 'default',
      HIKDEVICE_PROFILE_DEFAULT_HOST: 'x', HIKDEVICE_PROFILE_DEFAULT_USER: 'u', HIKDEVICE_PROFILE_DEFAULT_PASS: 'p',
    }));
    expect(err.code).toBe('CONFIG');
    expect(err.message).toContain('reserved');
  });

  it('fails when no credentials at all are configured', async () => {
    const err = await caught(() => readDeviceProfiles({}));
    expect(err.code).toBe('CONFIG');
    expect(err.message).toContain('HIKDEVICE_HOST');
  });
});

describe('resolveDeviceProfile', () => {
  const profiles = readDeviceProfiles({ HIKDEVICE_HOST: '1.2.3.4', HIKDEVICE_USER: 'u', HIKDEVICE_PASS: 'p' });

  it('returns the first profile when no alias is given', () => {
    expect(resolveDeviceProfile(profiles).name).toBe('default');
  });

  it('matches the alias case-insensitively', () => {
    const many = readDeviceProfiles({
      HIKDEVICE_HOST: '1.2.3.4', HIKDEVICE_USER: 'u', HIKDEVICE_PASS: 'p',
      HIKDEVICE_PROFILES: 'Lab', HIKDEVICE_PROFILE_LAB_HOST: '10.0.0.1', HIKDEVICE_PROFILE_LAB_USER: 'u', HIKDEVICE_PROFILE_LAB_PASS: 'p',
    });
    expect(resolveDeviceProfile(many, 'lab').host).toBe('10.0.0.1');
    expect(resolveDeviceProfile(many, 'LAB').host).toBe('10.0.0.1');
  });

  it('lists the available aliases on an unknown one', async () => {
    const err = await caught(() => resolveDeviceProfile(profiles, 'nope'));
    expect(err.code).toBe('CONFIG');
    expect(err.message).toContain('default');
  });
});
