import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost } from '@hikmcp/shared';

describe('hc_ptz_control', () => {
  it('rejects without confirmed:true and makes no HTTP call', async () => {
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', action: 'left' }, '*')).rejects.toThrow(/confirmed/i);
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
  it('dry_run returns the would-be request without sending', async () => {
    const res = await runTool('hc_ptz_control', { cameraId: 'c1', action: 'left', speed: 60, confirmed: true, dry_run: true }, '*');
    expect(res).toMatchObject({ dry_run: true, path: '/api/video/v1/ptzs/controlling' });
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
  it('confirmed call posts to the verified PTZ path', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ code: '0' });
    await runTool('hc_ptz_control', { cameraId: 'c1', action: 'stop', confirmed: true }, '*');
    expect(vi.mocked(hcPost).mock.calls[0][1]).toBe('/api/video/v1/ptzs/controlling');
  });
  it('rejects bad action and out-of-range speed before network', async () => {
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', action: 'spin', confirmed: true }, '*')).rejects.toThrow();
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', action: 'left', speed: 999, confirmed: true }, '*')).rejects.toThrow();
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
});
