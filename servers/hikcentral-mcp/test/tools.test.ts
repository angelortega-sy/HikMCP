import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost, hcPostPaged } from '@hikmcp/shared';

describe('read tools', () => {
  it('hc_version returns platform version', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ version: 'V3.1.1' });
    expect(await runTool('hc_version', {}, '*')).toEqual({ version: 'V3.1.1' });
    expect(vi.mocked(hcPost).mock.calls[0][1]).toBe('/api/common/v1/version');
  });
  it('hc_camera_list delegates to paged client', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([{ id: 1 }]);
    expect(await runTool('hc_camera_list', { pageNo: 1, pageSize: 10 }, '*')).toEqual([{ id: 1 }]);
  });
  it('hc_preview_urls rejects empty list and chunks at 50', async () => {
    await expect(runTool('hc_preview_urls', { cameraIds: [] }, '*')).rejects.toThrow(/cameraIds/i);
    vi.mocked(hcPost).mockResolvedValue({ url: 'rtsp://x', authentication: '***' });
    const ids = Array.from({ length: 55 }, (_, i) => `cam${i}`);
    await runTool('hc_preview_urls', { cameraIds: ids }, '*');
    expect(vi.mocked(hcPost)).toHaveBeenCalledTimes(2);
  });
  it('hc_preset_list and hc_snapshot hit verified YAML paths', async () => {
    vi.mocked(hcPost).mockResolvedValue({});
    await runTool('hc_preset_list', { cameraId: 'c1' }, '*');
    await runTool('hc_snapshot', { cameraId: 'c1' }, '*');
    const paths = vi.mocked(hcPost).mock.calls.map(c => c[1]);
    expect(paths).toContain('/api/video/v1/presets/searches');
    expect(paths).toContain('/api/video/v1/camera/capture');
  });
});
