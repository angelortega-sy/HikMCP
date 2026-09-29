import { describe, expect, it, vi } from 'vitest';
import { HcError, hcPost, hcPostPaged, normalizeHost, readConfig, redact } from '../src/hcClient.js';

const cfg = { host: 'hcp.demo.local:443', appKey: 'k', appSecret: 's', userId: 'u1' };

function okJson(data: unknown) {
  return new Response(JSON.stringify({ code: '0', msg: 'success', data }), { status: 200 });
}

describe('hcClient', () => {
  it('normalizes host with scheme and trailing slash', () => {
    expect(normalizeHost('https://hcp.demo.local:443/')).toBe('hcp.demo.local:443');
    expect(normalizeHost('hcp.demo.local')).toBe('hcp.demo.local');
  });
  it('posts with signed headers and unwraps data', async () => {
    const fetchFn = vi.fn(async () => okJson({ version: 'V3.1.1' }));
    const data = await hcPost(cfg, '/api/common/v1/version', {}, fetchFn as never);
    expect(data).toEqual({ version: 'V3.1.1' });
    const calls = fetchFn.mock.calls as unknown as Array<[string, RequestInit]>;
    const [, opts] = calls[0];
    const h = opts.headers as Record<string, string>;
    expect(h['X-CA-Key']).toBe('k');
    expect(h['userId']).toBe('u1');
    expect(typeof h['X-CA-Signature']).toBe('string');
    expect(calls[0][0]).toBe('https://hcp.demo.local:443/api/common/v1/version');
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
  it('readConfig lists missing vars without values', () => {
    expect(() => readConfig({})).toThrow(/HIKCENTRAL_HOST.*HIKCENTRAL_APPKEY/s);
  });
  it('redacts secret keys and caps depth', () => {
    expect(redact({ appSecret: 's3cr3t', nested: { token: 't', ok: 1 } }))
      .toEqual({ appSecret: '***', nested: { token: '***', ok: 1 } });
    expect(redact({ list: [{ password: 'p' }] })).toEqual({ list: [{ password: '***' }] });
    expect(redact('plain')).toBe('plain');
  });
});
