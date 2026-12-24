import { describe, expect, it, vi } from 'vitest';
import { HcError, hcPost, hcPostPaged, normalizeHost, readConfig, redact, redactForAudit } from '../src/hcClient.js';

const cfg = { host: 'hcp.demo.local:443', appKey: 'k', appSecret: 's' };

function okJson(data: unknown) {
  return new Response(JSON.stringify({ code: '0', msg: 'success', data }), { status: 200 });
}

describe('hcClient', () => {
  it('normalizes host with scheme and trailing slash', () => {
    expect(normalizeHost('https://hcp.demo.local:443/')).toBe('hcp.demo.local:443');
    expect(normalizeHost('hcp.demo.local')).toBe('hcp.demo.local');
    expect(normalizeHost('https://hcp.demo.local/base')).toBe('hcp.demo.local');
  });
  it('readConfig parses hardening env (defaults off)', () => {
    const base = { HIKCENTRAL_HOST: 'h', HIKCENTRAL_APPKEY: 'k', HIKCENTRAL_APPSECRET: 's' };
    expect(readConfig(base)).toMatchObject({ readOnly: false, caFile: undefined, timeoutMs: 10_000 });
    expect(readConfig({ ...base, HIKCENTRAL_READONLY: '1', HIKCENTRAL_CA_FILE: '/x/ca.pem', HIKCENTRAL_TIMEOUT_MS: '45000' }))
      .toMatchObject({ readOnly: true, caFile: '/x/ca.pem', timeoutMs: 45_000 });
    expect(readConfig({ ...base, HIKCENTRAL_READONLY: 'true' }).readOnly).toBe(true);
  });
  it('posts with signed headers and unwraps data', async () => {
    const fetchFn = vi.fn(async () => okJson({ version: 'V3.1.1' }));
    const data = await hcPost(cfg, '/api/common/v1/version', {}, fetchFn as never);
    expect(data).toEqual({ version: 'V3.1.1' });
    const calls = fetchFn.mock.calls as unknown as Array<[string, RequestInit]>;
    const [, opts] = calls[0];
    const h = opts.headers as Record<string, string>;
    expect(h['x-ca-key']).toBe('k');
    expect(h['x-ca-nonce']).toMatch(/^[0-9a-f-]{36}$/);
    expect(h['x-ca-signature-headers']).toBe('x-ca-key,x-ca-nonce,x-ca-timestamp');
    expect(typeof h['x-ca-signature']).toBe('string');
    expect(h).not.toHaveProperty('userId');
    expect(calls[0][0]).toBe('https://hcp.demo.local:443/artemis/api/common/v1/version');
  });
  it('throws HcError with hora hint on auth failures', async () => {
    const errFetch = async () => new Response(JSON.stringify({ code: '1001', msg: 'signature invalid' }), { status: 200 });
    await expect(hcPost(cfg, '/x', {}, errFetch as never)).rejects.toMatchObject({ code: '1001' });
    try {
      await hcPost(cfg, '/x', {}, errFetch as never);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(HcError);
      expect((e as Error).message).toMatch(/hora|appKey/i);
    }
  });
  it('appends know/ meaning next to the raw gateway code', async () => {
    const f129 = async () => new Response(JSON.stringify({ code: '129', msg: 'The resource is offline.' }), { status: 200 });
    await expect(hcPost(cfg, '/x', {}, f129 as never)).rejects.toThrow(/Know: 129:/);
    try {
      await hcPost(cfg, '/x', {}, f129 as never);
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toContain('HikCentral 129');
      expect((e as Error).message).toContain('Know: 129:');
    }
  });
  it('throws typed error on non-JSON responses', async () => {
    const fetchFn = async () => new Response('<html>proxy error</html>', { status: 502 });
    await expect(hcPost(cfg, '/x', {}, fetchFn as never)).rejects.toMatchObject({ code: 'HTTP_502' });
  });
  it('paginates until total is covered', async () => {
    const fetchFn = vi.fn(async (url: string, opts: RequestInit) => {
      const body = JSON.parse(opts.body as string);
      const all = [1, 2, 3];
      const slice = all.slice((body.pageNo - 1) * body.pageSize, body.pageNo * body.pageSize);
      return okJson({ total: 3, pageNo: body.pageNo, pageSize: body.pageSize, list: slice });
    });
    const list = await hcPostPaged(cfg, '/api/resource/v1/cameras', { pageNo: 1, pageSize: 2 }, fetchFn as never);
    expect(list).toEqual([1, 2, 3]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
  it('treats null data as an empty page', async () => {
    const fetchFn = vi.fn(async () => okJson(null));
    const list = await hcPostPaged(cfg, '/api/resource/v1/cameras', { pageNo: 1, pageSize: 100 }, fetchFn as never);
    expect(list).toEqual([]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it('stops after MAX_PAGES on inflated totals', async () => {
    const fetchFn = vi.fn(async (url: string, opts: RequestInit) => {
      const body = JSON.parse(opts.body as string);
      return okJson({ total: 99999, pageNo: body.pageNo, pageSize: body.pageSize, list: [body.pageNo] });
    });
    const list = await hcPostPaged(cfg, '/api/resource/v1/cameras', { pageNo: 1, pageSize: 1 }, fetchFn as never);
    expect(fetchFn).toHaveBeenCalledTimes(50);
    expect(list).toHaveLength(50);
  });
  it('readConfig lists missing vars without values and works without USERID', () => {
    expect(() => readConfig({})).toThrow(/HIKCENTRAL_HOST.*HIKCENTRAL_APPKEY/s);
    expect(() => readConfig({})).not.toThrow(/HIKCENTRAL_USERID/);
    expect(readConfig({ HIKCENTRAL_HOST: 'h', HIKCENTRAL_APPKEY: 'k', HIKCENTRAL_APPSECRET: 's' }))
      .toMatchObject({ host: 'h', appKey: 'k' });
  });
  it('redacts secret keys and caps depth', () => {
    expect(redact({ appSecret: 's3cr3t', nested: { secretKey: 'k', ok: 1 } }))
      .toEqual({ appSecret: '***', nested: { secretKey: '***', ok: 1 } });
    expect(redact({ list: [{ password: 'p' }] })).toEqual({ list: [{ password: '***' }] });
    expect(redact({ token: 'cb-token', nested: { eventDest: 'https://h/ev', ok: 1 } }))
      .toEqual({ token: '***', nested: { eventDest: 'https://h/ev', ok: 1 } });
    // Hik-Connect device add: the Ezviz verify code is a secret too.
    expect(redact({ ezvizVerifyCode: 'v' })).toEqual({ ezvizVerifyCode: '***' });
    // Raw ISAPI /System/Network/EZVIZ uses `verificationCode`.
    expect(redact({ verificationCode: 'v', enabled: 'true' })).toEqual({ verificationCode: '***', enabled: 'true' });
    expect(redactForAudit({ verifyCodeRef: 'vcr_x' })).toEqual({ verifyCodeRef: '***' });
    // The ref must reach the caller so hkc_device_manage can use it.
    expect(redact({ verifyCodeRef: 'vcr_x' })).toEqual({ verifyCodeRef: 'vcr_x' });
    expect(redact({ session: 's3ss', ok: 1 })).toEqual({ session: '***', ok: 1 });
    expect(redact({ cookie: 'c', 'set-cookie': 's', webSession: 'w', sessionId: 'i', session_id: 'j', sid: 'x' }))
      .toEqual({ cookie: '***', 'set-cookie': '***', webSession: '***', sessionId: '***', session_id: '***', sid: '***' });
    expect(redactForAudit({ session: 'audit-id-1' })).toEqual({ session: 'audit-id-1' });
    expect(redactForAudit({ cookie: 'c', sessionId: 'i', webSession: 'w' }))
      .toEqual({ cookie: '***', sessionId: '***', webSession: '***' });
    expect(redact('plain')).toBe('plain');
  });
  it('lets stream credentials through to the caller', () => {
    expect(redact({ url: 'rtsp://x', authentication: 'qeweqweq' }))
      .toEqual({ url: 'rtsp://x', authentication: 'qeweqweq' });
  });
  it('caps depth with a placeholder instead of leaking raw values', () => {
    const deep: Record<string, unknown> = { appSecret: 's' };
    let cur = deep;
    for (let i = 0; i < 8; i++) { const next: Record<string, unknown> = {}; cur.n = next; cur = next; }
    cur.appSecret = 'deep-secret';
    expect(JSON.stringify(redact(deep))).not.toContain('deep-secret');
  });
});

describe('hcPost network errors', () => {
  it('surfaces the hidden TLS cause and the fix', async () => {
    const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } });
    const fetchFn = vi.fn(async () => { throw err; });
    await expect(hcPost({ host: 'gw', appKey: 'k', appSecret: 's' }, '/api/common/v1/version', {}, fetchFn)).rejects.toThrow(/UNABLE_TO_VERIFY_LEAF_SIGNATURE.*HIKCENTRAL_CA_FILE/);
  });
  it('names a non-TLS cause without the TLS advice', async () => {
    const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const fetchFn = vi.fn(async () => { throw err; });
    await expect(hcPost({ host: 'gw', appKey: 'k', appSecret: 's' }, '/x', {}, fetchFn)).rejects.toThrow(/\(ECONNREFUSED\)$/);
  });
});
