import { describe, expect, it } from 'vitest';
import { isapiStream, type DeviceConfig } from '../src/isapi.js';

const cfg: DeviceConfig = { host: '10.0.0.1', user: 'u', pass: 'p' };

/**
 * Emulate the real NVR: a 401 Digest challenge first, then a stream that emits
 * parts and never closes. `chunks` is what arrives; silence after that models
 * the ~10s heartbeat being slower than the caller's budget.
 *
 * The signal handling is not optional decoration: real `fetch` tears down the
 * response body when the request's signal aborts, and that is the only thing
 * that can end a `reader.read()` on a stream the device never closes. A fake
 * that ignores the signal reproduces the hang for the wrong reason.
 */
function fakeDevice(chunks: string[], opts: { close?: boolean } = {}) {
  return (async (_url: string, init: RequestInit) => {
    if (!(init.headers as Record<string, string> | undefined)?.Authorization) {
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': 'Digest realm="IP Camera(C1)", nonce="n1", qop="auth"' },
      });
    }
    let stream: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        stream = c;
        for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk));
        if (opts.close) c.close();
        // otherwise: left open on purpose, like the device.
      },
    });
    init.signal?.addEventListener('abort', () => {
      // Mirrors undici: aborting the request errors the body, so the pending
      // read() rejects with an AbortError instead of waiting forever.
      try { stream.error(new DOMException('The operation was aborted.', 'AbortError')); } catch { /* already closed */ }
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'multipart/mixed;boundary=boundary' },
    });
  });
}

const part = (t: string) =>
  `--boundary\r\nContent-Type: application/xml\r\n\r\n<EventNotificationAlert><eventType>${t}</eventType></EventNotificationAlert>\r\n`;

describe('isapiStream (bounded read of a never-ending multipart stream)', () => {
  it('returns within the budget even when the device goes silent', async () => {
    // The regression: the AbortController was created after the fetch and never
    // passed as its signal, so abort() did nothing and reader.read() hung.
    const t0 = Date.now();
    const res = await isapiStream(cfg, '/Event/notification/alertStream', {
      budgetMs: 300,
      maxParts: 5,
      fetchFn: fakeDevice([part('videoloss')]),
    });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(res.parts).toHaveLength(1);
    expect(res.parts[0]!.xml).toMatchObject({ eventType: 'videoloss' });
  });

  it('marks a budget-exhausted stream as truncated, not as a failure', async () => {
    const res = await isapiStream(cfg, '/Event/notification/alertStream', {
      budgetMs: 300,
      fetchFn: fakeDevice([part('VMD')]),
    });
    expect(res.truncated).toBe(true);
    expect(res.elapsedMs).toBeGreaterThanOrEqual(250);
  });

  it('is not truncated when the device closes the stream itself', async () => {
    const res = await isapiStream(cfg, '/Event/notification/alertStream', {
      budgetMs: 5000,
      fetchFn: fakeDevice([part('VMD'), '--boundary--\r\n'], { close: true }),
    });
    expect(res.truncated).toBe(false);
    expect(res.parts).toHaveLength(1);
  });

  it('stops early on maxParts without waiting out the whole budget', async () => {
    const t0 = Date.now();
    const res = await isapiStream(cfg, '/Event/notification/alertStream', {
      budgetMs: 30_000,
      maxParts: 2,
      fetchFn: fakeDevice([part('a'), part('b'), part('c'), part('d'), part('e')]),
    });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(res.parts.length).toBeLessThanOrEqual(2);
  });

  it('returns an empty part list rather than throwing on a quiet device', async () => {
    const res = await isapiStream(cfg, '/Event/notification/alertStream', {
      budgetMs: 300,
      fetchFn: fakeDevice([]),
    });
    expect(res.parts).toEqual([]);
    expect(res.truncated).toBe(true);
  });

  it('performs the Digest handshake before opening the stream', async () => {
    const seen: RequestInit[] = [];
    await isapiStream(cfg, '/Event/notification/alertStream', {
      budgetMs: 300,
      fetchFn: async (url, init) => {
        seen.push(init);
        return (fakeDevice([])(url, init)) as Promise<Response>;
      },
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]!.headers ?? {}).not.toHaveProperty('Authorization');
    expect((seen[1]!.headers as Record<string, string>).Authorization).toMatch(/^Digest username="u"/);
  });

  it('passes an AbortSignal on the stream request, not only the probe', async () => {
    // The bug in one assertion: without a signal here, abort() is a no-op.
    const seen: RequestInit[] = [];
    await isapiStream(cfg, '/Event/notification/alertStream', {
      budgetMs: 300,
      fetchFn: async (url, init) => {
        seen.push(init);
        return (fakeDevice([])(url, init)) as Promise<Response>;
      },
    });
    expect(seen[1]!.signal).toBeInstanceOf(AbortSignal);
    expect(seen[1]!.signal!.aborted).toBe(true);
  });

  it('reports a device that refuses the stream instead of hanging', async () => {
    await expect(isapiStream(cfg, '/Event/notification/alertStream', {
      budgetMs: 5000,
      fetchFn: async (_url, init) =>
        (init.headers as Record<string, string>)?.Authorization
          ? new Response('nope', { status: 403 })
          : new Response(null, { status: 401, headers: { 'www-authenticate': 'Digest realm="r", nonce="n"' } }),
    })).rejects.toThrow(/403/);
  });

  it('rejects a stream that is not multipart', async () => {
    await expect(isapiStream(cfg, '/Event/notification/alertStream', {
      budgetMs: 5000,
      fetchFn: async (_url, init) =>
        (init.headers as Record<string, string>)?.Authorization
          ? new Response('<a/>', { status: 200, headers: { 'content-type': 'application/xml' } })
          : new Response(null, { status: 401, headers: { 'www-authenticate': 'Digest realm="r", nonce="n"' } }),
    })).rejects.toThrow(/multipart/);
  });

  it('refuses to treat a 200 on the probe as a completed handshake', async () => {
    await expect(isapiStream(cfg, '/Event/notification/alertStream', {
      fetchFn: async () => new Response('x', { status: 200 }),
    })).rejects.toThrow(/challenge/);
  });
});
