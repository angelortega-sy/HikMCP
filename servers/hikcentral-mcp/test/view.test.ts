import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { runTool } from '../src/tools.js';
import { stopPlayerServer, type HcConfig } from '@hikmcp/shared';

const cfg: HcConfig = { host: 'h', appKey: 'k', appSecret: 's' };

// The tests below stub globalThis.fetch to fake the gateway; grabbing the real
// one here is the only way to hit the loopback player listener.
const realFetch = globalThis.fetch;

// previewURLs then the cosmetic camera-name lookup.
function stubGateway(over: (path: string, body: Record<string, unknown>) => unknown = () => ({})) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String((init as RequestInit).body));
    const path = String((_url as string)).split('?')[0];
    return new Response(JSON.stringify({ code: '0', msg: 'ok', data: over(path, body) }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  // The player listener binds a real loopback port: never leak it between tests.
  await stopPlayerServer();
});

describe('hc_view_camera', () => {
  it('writes a player page and returns its path', async () => {
    const spy = stubGateway((path) => (path.includes('previewURLs')
      ? { url: 'http://10.0.0.1:83/live.m3u8', authentication: 'secret' }
      : { total: 1, list: [{ cameraIndexCode: '193', cameraName: 'Conteo' }] }));
    const out = await runTool('hc_view_camera', { cameraId: '193' }, cfg) as Record<string, unknown>;
    expect(out.cameraId).toBe('193');
    expect(out.cameraName).toBe('Conteo');
    expect(out.opened).toBe(false);
    const file = String(out.playerFile);
    expect(existsSync(file)).toBe(true);
    const html = readFileSync(file, 'utf8');
    expect(html).toContain('http://10.0.0.1:83/live.m3u8');
    // The stream credential must never be written to disk.
    expect(html).not.toContain('secret');
    spy.mockRestore();
  });

  it('asks for HLS by default, not RTSP', async () => {
    const fetchSpy = stubGateway((path) => (path.includes('previewURLs') ? { url: 'http://x/live.m3u8' } : { list: [] }));
    await runTool('hc_view_camera', { cameraId: '193' }, cfg);
    const bodies = fetchSpy.mock.calls
      .map((c) => (c[1] as RequestInit | undefined)?.body)
      .filter((b): b is string => typeof b === 'string' && b.length > 0)
      .map((b) => JSON.parse(b));
    expect(bodies.find((b) => b.cameraIndexCode === '193')?.protocol).toBe('hls');
    fetchSpy.mockRestore();
  });

  it('refuses to open the browser without confirmed:true', async () => {
    const spy = stubGateway((path) => (path.includes('previewURLs') ? { url: 'http://x/live.m3u8' } : { list: [] }));
    const out = await runTool('hc_view_camera', { cameraId: '193', open: true }, cfg) as Record<string, unknown>;
    expect(out.opened).toBe(false);
    expect(String(out.note)).toMatch(/confirmed:true/);
    spy.mockRestore();
  });

  it('survives a failing name lookup (cosmetic) and still writes the player', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const path = String(url);
      if (!path.includes('previewURLs')) return new Response(JSON.stringify({ code: '99', msg: 'boom' }), { status: 200 });
      const body = JSON.parse(String((init as RequestInit).body));
      void body;
      return new Response(JSON.stringify({ code: '0', data: { url: 'http://x/live.m3u8' } }), { status: 200 });
    });
    const out = await runTool('hc_view_camera', { cameraId: '193' }, cfg) as Record<string, unknown>;
    expect(out.cameraName).toBeNull();
    expect(existsSync(String(out.playerFile))).toBe(true);
    spy.mockRestore();
  });

  it('fails clearly when the gateway returns no stream url', async () => {
    const spy = stubGateway((path) => (path.includes('previewURLs') ? null : { list: [] }));
    await expect(runTool('hc_view_camera', { cameraId: '193' }, cfg)).rejects.toThrow(/no stream URL/i);
    spy.mockRestore();
  });

  it('rtsp falls back to instructions, and the page says so', async () => {
    const spy = stubGateway((path) => (path.includes('previewURLs') ? { url: 'rtsp://10.0.0.1:554/x' } : { list: [] }));
    const out = await runTool('hc_view_camera', { cameraId: '193', protocol: 'rtsp' }, cfg) as Record<string, unknown>;
    expect(String(out.hint)).toMatch(/no se reproduce en el navegador/);
    expect(readFileSync(String(out.playerFile), 'utf8')).toContain('ffmpeg');
    spy.mockRestore();
  });

  it('also serves the page over loopback, so Chrome/Firefox can pull the playlist', async () => {
    const spy = stubGateway((path) => (path.includes('previewURLs') ? { url: 'http://10.0.0.1:83/live.m3u8' } : { list: [] }));
    const out = await runTool('hc_view_camera', { cameraId: '193' }, cfg) as Record<string, unknown>;
    // A file:// page cannot fetch an HLS playlist in Chrome/Firefox (hls.js
    // needs XHR), which is exactly why the page is served from 127.0.0.1 too.
    expect(String(out.playerUrl)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    expect(existsSync(String(out.playerFile))).toBe(true);
    const res = await realFetch(String(out.playerUrl));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('http://10.0.0.1:83/live.m3u8');
    spy.mockRestore();
  });

  it('tells the caller what opens a url a browser cannot play', async () => {
    const spy = stubGateway((path) => (path.includes('previewURLs') ? { url: 'rtsp://10.0.0.1:554/x' } : { list: [] }));
    const out = await runTool('hc_view_camera', { cameraId: '193', protocol: 'rtsp' }, cfg) as Record<string, unknown>;
    expect(out.browser).toBe(false);
    expect((out.opens_with as string[]).join(' ')).toMatch(/VSPlayer/);
    expect(String(out.advice)).toMatch(/hls/);
    spy.mockRestore();
  });

  it('sanitises the camera id before using it as a filename', async () => {
    const spy = stubGateway((path) => (path.includes('previewURLs') ? { url: 'http://x/live.m3u8' } : { list: [] }));
    const out = await runTool('hc_view_camera', { cameraId: '../../evil' }, cfg) as Record<string, unknown>;
    expect(String(out.playerFile)).not.toContain('..');
    spy.mockRestore();
  });

  it('an offline camera still gets a page, but carries state + warning (no blind URL)', async () => {
    const spy = stubGateway((path) => (path.includes('previewURLs')
      ? { url: 'http://x/live.m3u8' }
      : { total: 1, list: [{ cameraIndexCode: '193', cameraName: 'Caida', status: 2 }] }));
    const out = await runTool('hc_view_camera', { cameraId: '193' }, cfg) as Record<string, unknown>;
    expect(out.state).toBe('offline');
    expect(String(out.warning)).toMatch(/offline/);
    expect(existsSync(String(out.playerFile))).toBe(true);
    spy.mockRestore();
  });

  it('an online camera carries state and no warning', async () => {
    const spy = stubGateway((path) => (path.includes('previewURLs')
      ? { url: 'http://x/live.m3u8' }
      : { total: 1, list: [{ cameraIndexCode: '193', cameraName: 'Viva', status: 1 }] }));
    const out = await runTool('hc_view_camera', { cameraId: '193' }, cfg) as Record<string, unknown>;
    expect(out.state).toBe('online');
    expect(out).not.toHaveProperty('warning');
    spy.mockRestore();
  });

  function stubGatewayAndPlaylist(playlist: Response | Error) {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const u = String(url);
      if (u.includes('live.m3u8')) {
        if (playlist instanceof Error) throw playlist;
        return playlist;
      }
      const path = u.split('?')[0];
      const data = path.includes('previewURLs')
        ? { url: 'http://10.0.0.1:83/live.m3u8' }
        : { total: 1, list: [{ cameraIndexCode: '193', cameraName: 'Viva', status: 1 }] };
      void init;
      return new Response(JSON.stringify({ code: '0', msg: 'ok', data }), { status: 200 });
    });
  }

  it('warns when the HLS playlist advertises HEVC, and still returns the player', async () => {
    const spy = stubGatewayAndPlaylist(new Response(
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="hvc1.1.6.L153.B0"\nseg.m3u8\n',
      { status: 200 },
    ));
    const out = await runTool('hc_view_camera', { cameraId: '193' }, cfg) as Record<string, unknown>;
    expect(String(out.warning)).toMatch(/H\.265\/HEVC/);
    expect(String(out.warning)).toMatch(/streamType 1/);
    expect(existsSync(String(out.playerFile))).toBe(true);
    spy.mockRestore();
  });

  it('does not warn when the playlist is H.264', async () => {
    const spy = stubGatewayAndPlaylist(new Response(
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1.64001f"\nseg.m3u8\n',
      { status: 200 },
    ));
    const out = await runTool('hc_view_camera', { cameraId: '193' }, cfg) as Record<string, unknown>;
    expect(out).not.toHaveProperty('warning');
    spy.mockRestore();
  });

  it('keeps the player when the playlist probe fails', async () => {
    const spy = stubGatewayAndPlaylist(new Error('media down'));
    const out = await runTool('hc_view_camera', { cameraId: '193' }, cfg) as Record<string, unknown>;
    expect(out).not.toHaveProperty('warning');
    expect(existsSync(String(out.playerFile))).toBe(true);
    spy.mockRestore();
  });

  it('does not warn when the playlist request fails', async () => {
    const spy = stubGatewayAndPlaylist(new Response('hvc1', { status: 500 }));
    const out = await runTool('hc_view_camera', { cameraId: '193' }, cfg) as Record<string, unknown>;
    expect(out).not.toHaveProperty('warning');
    expect(existsSync(String(out.playerFile))).toBe(true);
    spy.mockRestore();
  });

  it('does not read past the playlist cap, so a late HEVC tag is invisible', async () => {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(new TextEncoder().encode('a'.repeat(64_000)));
        else {
          controller.enqueue(new TextEncoder().encode('hvc1'));
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    const spy = stubGatewayAndPlaylist(new Response(stream, { status: 200 }));
    const out = await runTool('hc_view_camera', { cameraId: '193' }, cfg) as Record<string, unknown>;
    // The stream may prefetch one extra chunk into its queue. That chunk must
    // not be decoded: hvc1 stays out of the probe, and the body is cancelled.
    expect(cancelled).toBe(true);
    expect(out).not.toHaveProperty('warning');
    spy.mockRestore();
  });

  it('does not warn when the playlist probe times out', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      const u = String(url);
      if (u.includes('live.m3u8')) {
        return new Promise((_resolve, reject) => {
          const signal = (init as RequestInit | undefined)?.signal;
          const fail = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
          if (signal?.aborted) fail();
          else signal?.addEventListener('abort', fail, { once: true });
        });
      }
      const path = u.split('?')[0];
      const data = path.includes('previewURLs')
        ? { url: 'http://10.0.0.1:83/live.m3u8' }
        : { total: 1, list: [{ cameraIndexCode: '193', cameraName: 'Viva', status: 1 }] };
      return Promise.resolve(new Response(JSON.stringify({ code: '0', msg: 'ok', data }), { status: 200 }));
    });
    const out = await runTool('hc_view_camera', { cameraId: '193' }, cfg) as Record<string, unknown>;
    expect(out).not.toHaveProperty('warning');
    expect(existsSync(String(out.playerFile))).toBe(true);
    spy.mockRestore();
  }, 10_000);

  it('does not probe the playlist for a non-HLS protocol', async () => {
    const spy = stubGateway((path) => (path.includes('previewURLs') ? { url: 'rtsp://10.0.0.1:554/x' } : { list: [] }));
    await runTool('hc_view_camera', { cameraId: '193', protocol: 'rtsp' }, cfg);
    const urls = spy.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.startsWith('rtsp:'))).toBe(false);
    spy.mockRestore();
  });
});
