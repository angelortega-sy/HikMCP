import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { runTool } from '../src/tools.js';
import type { HcConfig } from '@hikmcp/shared';

const cfg: HcConfig = { host: 'h', appKey: 'k', appSecret: 's' };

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

afterEach(() => vi.restoreAllMocks());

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
    const bodies = fetchSpy.mock.calls.map((c) => JSON.parse(String((c[1] as RequestInit).body)));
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
    expect(String(out.hint)).toMatch(/ffmpeg/);
    expect(readFileSync(String(out.playerFile), 'utf8')).toContain('ffmpeg');
    spy.mockRestore();
  });

  it('sanitises the camera id before using it as a filename', async () => {
    const spy = stubGateway((path) => (path.includes('previewURLs') ? { url: 'http://x/live.m3u8' } : { list: [] }));
    const out = await runTool('hc_view_camera', { cameraId: '../../evil' }, cfg) as Record<string, unknown>;
    expect(String(out.playerFile)).not.toContain('..');
    spy.mockRestore();
  });
});
