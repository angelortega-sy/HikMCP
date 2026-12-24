import { describe, expect, it, vi } from 'vitest';
import { createHppClient, HppError, readHppConfig, HPP_REFRESH_MARGIN_MS } from '../src/hppClient.js';

const TOKEN_URL = 'https://api.hik-partner.com/api/hpcgw/v1/token/get';

const ok = (data: unknown) => new Response(JSON.stringify({ errorCode: '0', message: 'OK', data }), {
  status: 200, headers: { 'content-type': 'application/json' },
});
const err = (errorCode: string, message: string) => new Response(
  JSON.stringify({ errorCode, message, data: null }), { status: 200, headers: { 'content-type': 'application/json' } });
const http404 = () => new Response('not found', { status: 404 });

const cfg = { appKey: 'ak', secretKey: 'sk' };
// Base time: 2026-01-01T00:00:00Z
const BASE = Date.parse('2026-01-01T00:00:00Z');

describe('readHppConfig', () => {
  it('throws listing missing env NAMES only, never values', () => {
    const env = { HPP_APP_KEY: 'ak' } as NodeJS.ProcessEnv;
    let caught: unknown;
    try { readHppConfig(env); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(HppError);
    expect((caught as HppError).code).toBe('AUTH');
    expect((caught as Error).message).toContain('HPP_APP_SECRET');
    expect((caught as Error).message).not.toContain('ak');
  });
  it('returns config when both present', () => {
    expect(readHppConfig({ HPP_APP_KEY: 'ak', HPP_APP_SECRET: 'sk' } as NodeJS.ProcessEnv)).toEqual(cfg);
  });
});

describe('createHppClient auth', () => {
  it('ensureAuth() fetches the token, so the first tool call can work', async () => {
    // Regression: hpp_whoami is what anyone calls first, and it used to answer
    // "HPP token not fetched yet" because currentAuth() is synchronous and
    // never asked for a token. ensureAuth() is the way out.
    const fetchFn = vi.fn()
      .mockResolvedValue(ok({ accessToken: 'tok', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://apiius.hik-partner.com' }));
    const c = createHppClient(cfg, fetchFn, () => BASE);

    const a = await c.ensureAuth();

    expect(a.accessToken).toBe('tok');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    // And now the sync accessor works, because there IS a token.
    expect(c.currentAuth().areaDomain).toBe('https://apiius.hik-partner.com');
  });

  it('ensureAuth() reuses the cached token instead of fetching again', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValue(ok({ accessToken: 'tok', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://apiius.hik-partner.com' }));
    const c = createHppClient(cfg, fetchFn, () => BASE);

    await c.ensureAuth();
    await c.ensureAuth();

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('fetches token from the fixed token host and uses areaDomain for data', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 'tok', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://apiius.hik-partner.com' }))
      .mockResolvedValueOnce(ok({ rows: [] }));
    const c = createHppClient(cfg, fetchFn, () => BASE);

    await c.hppPost('/v1/site/search', { pageNo: 1, pageSize: 10 });

    expect(fetchFn.mock.calls[0][0]).toBe(TOKEN_URL);
    expect(JSON.parse(String(fetchFn.mock.calls[0][1].body))).toEqual({ appKey: 'ak', secretKey: 'sk' });
    // Data call MUST go to the areaDomain from the token response, not the token host.
    expect(fetchFn.mock.calls[1][0]).toBe('https://apiius.hik-partner.com/api/hpcgw/v1/site/search');
    expect((fetchFn.mock.calls[1][1].headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('caches the token across calls', async () => {
    // Fresh Response per call: a Response body is single-use, so a shared
    // instance would throw BAD_JSON on the second read.
    const fetchFn = vi.fn().mockImplementation(async () =>
      ok({ accessToken: 'tok', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await c.hppPost('/v1/a');
    await c.hppPost('/v1/b');
    const tokenCalls = fetchFn.mock.calls.filter((x) => x[0] === TOKEN_URL);
    expect(tokenCalls).toHaveLength(1);
  });

  it('refreshes when less than 24h remain, and NOT before that', async () => {
    const soon = BASE + HPP_REFRESH_MARGIN_MS + 1000; // 24h + 1s left: still fresh
    const fetchFn = vi.fn().mockImplementation(async () =>
      ok({ accessToken: 't', expireTime: soon, areaDomain: 'https://d.hik-partner.com' }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await c.hppPost('/v1/a');
    await c.hppPost('/v1/b');
    expect(fetchFn.mock.calls.filter((x) => x[0] === TOKEN_URL)).toHaveLength(1);

    const late = BASE + HPP_REFRESH_MARGIN_MS - 1000; // 24h - 1s left: refresh
    const f2 = vi.fn().mockImplementation(async () =>
      ok({ accessToken: 't2', expireTime: late, areaDomain: 'https://d.hik-partner.com' }));
    const c2 = createHppClient(cfg, f2, () => BASE);
    await c2.hppPost('/v1/a');
    await c2.hppPost('/v1/b');
    expect(f2.mock.calls.filter((x) => x[0] === TOKEN_URL)).toHaveLength(2);
  });

  it('single-flight: 5 concurrent calls on an expired token produce ONE token request', async () => {
    // The seeded token is ALREADY stale (expireTime in the past), so every one
    // of the 5 concurrent callers needs a fresh token. A naive implementation
    // that just re-fetches on each miss issues 5 POSTs to token/get, burning
    // the user's API quota and tripping rate limits.
    let tokenCalls = 0;
    const fetchFn = vi.fn().mockImplementation(async (url: string) => {
      if (url === TOKEN_URL) {
        tokenCalls += 1;
        return ok({ accessToken: `tok${tokenCalls}`, expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' });
      }
      return ok({ rows: [] });
    });
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await Promise.all(Array.from({ length: 5 }, () => c.hppPost('/v1/site/search')));
    expect(tokenCalls).toBe(1);
  });

  it('throws the gateway errorCode when the credentials are rejected', async () => {
    const fetchFn = vi.fn().mockResolvedValue(err('LAP400001', 'invalid appKey'));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppPost('/v1/site/search')).rejects.toMatchObject({ code: 'LAP400001' });
  });

  it('appends know/ meaning next to the raw HPP errorCode', async () => {
    const fetchFn = vi.fn().mockResolvedValue(err('LAP006009', 'no permission'));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppPost('/v1/site/search')).rejects.toThrow(/Know: LAP006009:/);
  });

  it('never leaks the secretKey or a bearer token into the error message', async () => {
    const fetchFn = vi.fn().mockResolvedValue(err('LAP500002', 'Token is Empty'));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    let caught: Error | undefined;
    try { await c.hppPost('/v1/site/search'); } catch (e) { caught = e as Error; }
    expect(caught?.message).not.toContain('sk');
    expect(caught?.message).not.toMatch(/Bearer\s+\S/);
  });
});

describe('hppPost error mapping', () => {
  it('maps non-2xx to HTTP_<status>', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(new Response('nope', { status: 502 }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppPost('/v1/a')).rejects.toMatchObject({ code: 'HTTP_502' });
  });

  it('appends know/ meaning to raw HTTP errors too, not just LAP envelopes', async () => {
    // Live 2026-10-01: a nonexistent serial answers HTTP 404 with no
    // envelope, and the message went out bare. parseEnvelope is the
    // choke point, so this covers every path at once.
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(http404());
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppPost('/v1/device/info')).rejects.toThrow(/Know: HTTP_404:/);
  });

  it('maps unparseable body to BAD_JSON', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(new Response('<html>', { status: 200 }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppPost('/v1/a')).rejects.toMatchObject({ code: 'BAD_JSON' });
  });

  it('maps a thrown fetch to NETWORK', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppPost('/v1/a')).rejects.toMatchObject({ code: 'NETWORK' });
  });

  it('treats LAP500002 as a token problem worth one refresh, then retry', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 'stale', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(err('LAP500002', 'Token is Empty'))
      .mockResolvedValueOnce(ok({ accessToken: 'fresh', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(ok({ rows: [] }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    expect(await c.hppPost('/v1/a')).toEqual({ rows: [] });
    expect(fetchFn.mock.calls.filter((x) => x[0] === TOKEN_URL)).toHaveLength(2);
  });
});

describe('hppPostPaged', () => {
  it('walks data.rows until total is reached', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(ok({ rows: [{ id: 1 }, { id: 2 }], total: 3 }))
      .mockResolvedValueOnce(ok({ rows: [{ id: 3 }], total: 3 }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    expect(await c.hppPostPaged('/v1/site/search', { pageSize: 2 })).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it('stops at 50 pages when total is inflated, never looping forever', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockImplementation(async () => ok({ rows: [{ id: 1 }], total: 999_999 }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    const rows = await c.hppPostPaged('/v1/site/search', { pageSize: 1 });
    expect(rows).toHaveLength(50);
  });

  it('returns what it has when data is null', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(ok(null));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    expect(await c.hppPostPaged('/v1/site/search', {})).toEqual([]);
  });
});

describe('hppTransparent', () => {
  const tok = () => ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' });
  const rawXml = (status = 200) => new Response('<NTPServer><id>1</id></NTPServer>', {
    status, headers: { 'content-type': 'application/xml', 'X-EZO-Code': '0', 'X-DeviceCode': '1' },
  });

  it('GETs the transparent path with the serial in X-Devserial, not the body', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(tok())
      .mockResolvedValueOnce(rawXml());
    const c = createHppClient(cfg, fetchFn, () => BASE);
    const out = await c.hppTransparent('ISAPI/System/time', { deviceSerial: 'GR7399999' });
    const [url, init] = fetchFn.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('https://d.hik-partner.com/api/hpcgw/v1/device/transparent/ISAPI/System/time');
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['X-Devserial']).toBe('GR7399999');
    expect(init.body).toBeUndefined();
    expect(out.raw).toBe(true);
    expect(out.data).toContain('<NTPServer>');
    expect(out.gatewayCode).toBe('0');
  });

  it('PUTs the raw body with the matching content type', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(tok())
      .mockResolvedValueOnce(rawXml());
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await c.hppTransparent('/ISAPI/System/time/ntpServers/1', {
      deviceSerial: 'GR7399999', method: 'PUT', body: '<NTPServer/>', contentType: 'xml',
    });
    const [url, init] = fetchFn.mock.calls[1] as [string, RequestInit];
    expect(url).toContain('/transparent/ISAPI/System/time/ntpServers/1');
    expect(init.method).toBe('PUT');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/xml');
    expect(init.body).toBe('<NTPServer/>');
  });

  it('returns raw device errors (non-2xx ResponseStatus) instead of throwing them away', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(tok())
      .mockResolvedValueOnce(new Response('<ResponseStatus><statusCode>4</statusCode></ResponseStatus>', { status: 400 }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    const out = await c.hppTransparent('ISAPI/Bad/path', { deviceSerial: 'GR7399999' });
    expect(out.status).toBe(400);
    expect(out.raw).toBe(true);
    expect(out.data).toContain('statusCode');
  });

  it('unwraps the HPP envelope when the cloud answers with one', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(tok())
      .mockResolvedValueOnce(ok({ ok: true }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    const out = await c.hppTransparent('ISAPI/System/time', { deviceSerial: 'GR7399999' });
    expect(out.raw).toBe(false);
    expect(out.data).toEqual({ ok: true });
  });

  it('throws the envelope error when the cloud rejects the call', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(tok())
      .mockResolvedValueOnce(err('EVZ20007', 'device offline'));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppTransparent('ISAPI/System/time', { deviceSerial: 'K52996719' })).rejects.toMatchObject({ code: 'EVZ20007' });
  });

  it('rejects a non-ISAPI uri and traversal before any network call', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(tok());
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppTransparent('System/time', { deviceSerial: 'GR7399999' })).rejects.toMatchObject({ code: 'BAD_URI' });
    await expect(c.hppTransparent('ISAPI/../System/time', { deviceSerial: 'GR7399999' })).rejects.toMatchObject({ code: 'BAD_URI' });
    // La validacion va ANTES del token: un rechazo barato no gasta ni un fetch.
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects GET with a body before any transparent call', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(tok());
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppTransparent('ISAPI/System/time', { deviceSerial: 'GR7399999', body: '<x/>' })).rejects.toMatchObject({ code: 'BAD_ARG' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('caps a giant raw device answer instead of flooding the model context', async () => {
    // hpp_isapi_passthrough is the only HPP read without a size cap: a raw
    // ISAPI dump goes straight to the model. Past 60k chars the caller gets
    // the truncated envelope (same shape as hpp_api_call), not the raw XML.
    const big = `<root>${'x'.repeat(70_000)}</root>`;
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(tok())
      .mockResolvedValueOnce(new Response(big, { status: 200 }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    const out = await c.hppTransparent('ISAPI/System/deviceInfo', { deviceSerial: 'GR7399999' });
    expect(out.raw).toBe(true);
    expect(out.data).toMatchObject({ truncated: true, total_chars: big.length });
  });

  it('passes a small raw device answer through untouched', async () => {
    const small = '<DeviceInfo><ok/></DeviceInfo>';
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(tok())
      .mockResolvedValueOnce(new Response(small, { status: 200 }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    const out = await c.hppTransparent('ISAPI/System/deviceInfo', { deviceSerial: 'GR7399999' });
    expect(out.raw).toBe(true);
    expect(out.data).toBe(small);
  });
});
