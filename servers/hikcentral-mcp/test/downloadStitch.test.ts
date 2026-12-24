// hc_video_download_stitch: la ventana del gateway es de 60 s maximo por llamada
// (medido en vivo 2026-09-29), asi que un tramo largo se parte en trozos
// consecutivos y se lanza una descarga por trozo. Estos tests pinean el
// partido (matematica pura, sin red) y el doble gate, igual que los del
// download simple en media_events.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { hcPost } from '@hikmcp/shared';
import type { HcConfig } from '@hikmcp/shared';
import { downloadStitchBody, extractDownloadId, runTool, splitDownloadWindow } from '../src/tools.js';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));

const dummyCfg: HcConfig = { host: 'dummy', appKey: 'k', appSecret: 's' };

const GW = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;
const base = {
  url: 'rtsp://x', authentication: 'a',
  beginTime: '2026-01-01T00:00:00+08:00', endTime: '2026-01-01T00:03:00+08:00',
  confirmed: true,
};

describe('splitDownloadWindow', () => {
  it('60 s exactos son un solo trozo', () => {
    expect(splitDownloadWindow(0, 60_000, 60_000)).toEqual([{ beginMs: 0, endMs: 60_000 }]);
  });
  it('61 s son 60+1, sin hueco ni solape', () => {
    expect(splitDownloadWindow(0, 61_000, 60_000)).toEqual([
      { beginMs: 0, endMs: 60_000 }, { beginMs: 60_000, endMs: 61_000 },
    ]);
  });
  it('150 s son 60+60+30 y el ultimo borde es el fin pedido', () => {
    const parts = splitDownloadWindow(1_000, 151_000, 60_000);
    expect(parts).toHaveLength(3);
    expect(parts[2]).toEqual({ beginMs: 121_000, endMs: 151_000 });
    for (let i = 1; i < parts.length; i++) expect(parts[i].beginMs).toBe(parts[i - 1].endMs);
  });
  it('respeta chunkSeconds chicos (90 s en trozos de 30)', () => {
    expect(splitDownloadWindow(0, 90_000, 30_000)).toHaveLength(3);
  });
});

describe('extractDownloadId', () => {
  it('plano, bajo data, o null sin inventar', () => {
    expect(extractDownloadId({ downloadID: '7' })).toBe('7');
    expect(extractDownloadId({ data: { downloadID: 9 } })).toBe(9);
    expect(extractDownloadId({ code: '0', msg: 'ok' })).toBeNull();
    expect(extractDownloadId(null)).toBeNull();
  });
});

describe('hc_video_download_stitch', () => {
  it('dry_run devuelve el plan en formato gateway sin trafico', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const out = await runTool('hc_video_download_stitch', { ...base, dry_run: true }, dummyCfg) as {
      dry_run: boolean; chunk_count: number; total_seconds: number;
      chunks: Array<{ index: number; beginTime: string; endTime: string }>;
    };
    expect(out.dry_run).toBe(true);
    expect(out.chunk_count).toBe(3);
    expect(out.total_seconds).toBe(180);
    expect(out.chunks).toHaveLength(3);
    for (let i = 1; i < out.chunks.length; i++) expect(out.chunks[i].beginTime).toBe(out.chunks[i - 1].endTime);
    for (const c of out.chunks) {
      expect(c.beginTime).toMatch(GW);
      expect(c.endTime).toMatch(GW);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('una ventana de <=60 s es un solo trozo (pasa por el stitch sin partir)', async () => {
    const out = await runTool('hc_video_download_stitch', {
      ...base, endTime: '2026-01-01T00:00:45+08:00', dry_run: true,
    }, dummyCfg) as { chunk_count: number };
    expect(out.chunk_count).toBe(1);
  });
  it('rechaza sin confirmed, sin trafico', async () => {
    await expect(runTool('hc_video_download_stitch', { ...base, confirmed: false, dry_run: true }, dummyCfg))
      .rejects.toThrow(/confirmed/);
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
  it('rechaza ventana invertida antes de partir, sin trafico', async () => {
    await expect(runTool('hc_video_download_stitch', {
      ...base, beginTime: '2026-01-01T00:05:00+08:00', endTime: '2026-01-01T00:00:00+08:00', dry_run: false,
    }, dummyCfg)).rejects.toThrow(/after endTime/);
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
  it('maxChunks frena ventanas enormes con mensaje accionable, sin trafico', async () => {
    await expect(runTool('hc_video_download_stitch', { ...base, dry_run: false, maxChunks: 2 }, dummyCfg))
      .rejects.toThrow(/needs 3.*maxChunks is 2/);
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
  it('real: un POST por trozo, cada cuerpo <=60 s, downloadID extraido', async () => {
    vi.mocked(hcPost)
      .mockResolvedValueOnce({ downloadID: 'a1' })
      .mockResolvedValueOnce({ data: { downloadID: 'a2' } })
      .mockResolvedValueOnce({ code: '0' });
    const out = await runTool('hc_video_download_stitch', { ...base, dry_run: false }, dummyCfg) as {
      chunk_count: number;
      chunks: Array<{ index: number; beginTime: string; endTime: string; downloadID: unknown }>;
    };
    expect(out.chunk_count).toBe(3);
    const calls = vi.mocked(hcPost).mock.calls;
    expect(calls).toHaveLength(3);
    for (const [, path, body] of calls) {
      expect(path).toBe('/api/video/v1/download');
      const b = body as { beginTime: string; endTime: string };
      expect(new Date(b.endTime).getTime() - new Date(b.beginTime).getTime()).toBeLessThanOrEqual(60_000);
    }
    expect(out.chunks.map((c) => c.downloadID)).toEqual(['a1', 'a2', null]);
  });
  it('el schema acota chunkSeconds y maxChunks', () => {
    expect(() => downloadStitchBody.parse({ ...base, chunkSeconds: 61 })).toThrow();
    expect(() => downloadStitchBody.parse({ ...base, chunkSeconds: 9 })).toThrow();
    expect(() => downloadStitchBody.parse({ ...base, maxChunks: 0 })).toThrow();
    expect(() => downloadStitchBody.parse({ ...base, maxChunks: 31 })).toThrow();
  });
});
