import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';
import type { HcConfig } from '@hikmcp/shared';

// Client is mocked; config is never used for real I/O.
const dummyCfg: HcConfig = { host: 'dummy', appKey: 'k', appSecret: 's' };

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost, hcPostPaged } from '@hikmcp/shared';

describe('read tools', () => {
  it('hc_version returns platform version', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ version: 'V3.1.1' });
    expect(await runTool('hc_version', {}, dummyCfg)).toEqual({ version: 'V3.1.1' });
    expect(vi.mocked(hcPost).mock.calls[0][1]).toBe('/api/common/v1/version');
  });
  it('hc_camera_list delegates to paged client', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([{ id: 1 }]);
    expect(await runTool('hc_camera_list', { pageNo: 1, pageSize: 10 }, dummyCfg)).toEqual([{ id: 1 }]);
  });
  it('hc_preview_urls posts one single-camera body per id (YAML contract)', async () => {
    await expect(runTool('hc_preview_urls', { cameraIds: [] }, dummyCfg)).rejects.toThrow(/cameraIds/i);
    vi.mocked(hcPost).mockResolvedValue({ url: 'rtsp://x', authentication: 'qeweqweq' });
    const out = await runTool('hc_preview_urls', { cameraIds: ['c1', 'c2', 'c3'] }, dummyCfg) as unknown[];
    expect(vi.mocked(hcPost)).toHaveBeenCalledTimes(3);
    const bodies = vi.mocked(hcPost).mock.calls.map(c => c[2]);
    expect(bodies).toEqual([
      { cameraIndexCode: 'c1', streamType: 0, protocol: 'rtsp', transmode: 1 },
      { cameraIndexCode: 'c2', streamType: 0, protocol: 'rtsp', transmode: 1 },
      { cameraIndexCode: 'c3', streamType: 0, protocol: 'rtsp', transmode: 1 },
    ]);
    expect(out).toHaveLength(3);
  });
  it('hc_preview_urls says what opens the url instead of handing a bare rtsp', async () => {
    vi.mocked(hcPost).mockResolvedValue({ url: 'rtsp://x', authentication: 'q' });
    const out = await runTool('hc_preview_urls', { cameraIds: ['c1'] }, dummyCfg) as Record<string, unknown>[];
    // The gateway payload survives untouched; the translation rides alongside.
    expect(out[0].url).toBe('rtsp://x');
    expect(out[0].protocol).toBe('rtsp');
    expect(out[0].browser).toBe(false);
    expect((out[0].opens_with as string[]).join(' ')).toMatch(/VLC/);
    expect(String(out[0].advice)).toMatch(/hls/);
  });
  it('hc_preset_list and hc_snapshot send cameraIndexCode (YAML contract)', async () => {
    vi.mocked(hcPost).mockResolvedValue({});
    await runTool('hc_preset_list', { cameraId: 'c1' }, dummyCfg);
    await runTool('hc_snapshot', { cameraId: 'c1' }, dummyCfg);
    const calls = vi.mocked(hcPost).mock.calls;
    expect(calls[0][1]).toBe('/api/video/v1/presets/searches');
    expect(calls[0][2]).toEqual({ cameraIndexCode: 'c1' });
    expect(calls[1][1]).toBe('/api/video/v1/camera/capture');
    expect(calls[1][2]).toEqual({ cameraIndexCode: 'c1' });
  });
  it('runTool audits every call to stderr', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.mocked(hcPost).mockResolvedValueOnce({ version: 'V9' });
    await runTool('hc_version', {}, dummyCfg);
    const entry = JSON.parse(String(write.mock.calls[0][0]));
    expect(entry.tool).toBe('hc_version');
    expect(entry.ok).toBe(true);
    write.mockRestore();
  });
});
