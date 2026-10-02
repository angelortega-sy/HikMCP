import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTool, VIDEO_SAVE_MAX_BYTES } from '../src/tools.js';
import type { HcConfig } from '@hikmcp/shared';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn() }));
import { hcPost } from '@hikmcp/shared';

const cfg: HcConfig = { host: '10.0.0.5:443', appKey: 'k', appSecret: 's' };
let dir: string;
type Saved = { saved?: boolean; file: string; bytes: number };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hc-video-'));
  process.env.HIKCENTRAL_VIDEO_DIR = dir;
});
afterEach(() => {
  delete process.env.HIKCENTRAL_VIDEO_DIR;
  vi.unstubAllGlobals();
});

describe('hc_video_download_status save:true', () => {
  it('without save only polls, no fetch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://10.0.0.5/download/x.mp4' });
    const out = await runTool('hc_video_download_status', { downloadID: 7 }, cfg) as Saved;
    expect(out.saved).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('not finished yet: does not fetch, says to retry', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '40', url: '' });
    const out = await runTool('hc_video_download_status', { downloadID: 7, save: true }, cfg) as Saved;
    expect(out.saved).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('writes the clip from the gateway into the video dir with a sanitised name', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })));
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://10.0.0.5/download/20261002_ABC.mp4' });
    const out = await runTool('hc_video_download_status', { downloadID: '12/../34', save: true }, cfg) as Saved;
    expect(out.saved).toBe(true);
    expect(out.bytes).toBe(4);
    expect(out.file).toBe(join(dir, '1234.mp4'));
    expect([...readFileSync(out.file)]).toEqual([1, 2, 3, 4]);
  });

  it('refuses a url that does not point at the gateway', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://169.254.169.254/latest/meta-data' });
    await expect(runTool('hc_video_download_status', { downloadID: 9, save: true }, cfg)).rejects.toThrow(/not the gateway/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('aborts above the size cap and leaves no partial file', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x', { status: 200, headers: { 'content-length': String(VIDEO_SAVE_MAX_BYTES + 1) } })));
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://10.0.0.5/download/big.mp4' });
    await expect(runTool('hc_video_download_status', { downloadID: 11, save: true }, cfg)).rejects.toThrow(/cap/);
    expect(existsSync(join(dir, '11.mp4'))).toBe(false);
    expect(existsSync(join(dir, '11.mp4.part'))).toBe(false);
  });
});
