import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';
import type { HcConfig } from '@hikmcp/shared';

// Client is mocked; config is never used for real I/O.
const dummyCfg: HcConfig = { host: 'dummy', appKey: 'k', appSecret: 's' };

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost } from '@hikmcp/shared';

describe('hc_ptz_control', () => {
  it('rejects without confirmed:true and makes no HTTP call', async () => {
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', direction: 'left' }, dummyCfg)).rejects.toThrow(/confirmed/i);
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
  it('confirmed:true alone is still a dry_run: the default never moves the camera', async () => {
    const res = await runTool('hc_ptz_control', { cameraId: 'c1', direction: 'left', confirmed: true }, dummyCfg) as { dry_run: boolean };
    expect(res.dry_run).toBe(true);
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
  it('dry_run returns the would-be request without sending', async () => {
    const res = await runTool('hc_ptz_control', { cameraId: 'c1', direction: 'left', speed: 60, confirmed: true, dry_run: true }, dummyCfg);
    expect(res).toEqual({ dry_run: true, path: '/api/video/v1/ptzs/controlling', body: { cameraIndexCode: 'c1', command: 'LEFT', action: 0, speed: 60 } });
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
  it('confirmed call posts command/action/speed per YAML contract', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ code: '0' });
    await runTool('hc_ptz_control', { cameraId: 'c1', direction: 'zoomIn', confirmed: true, dry_run: false }, dummyCfg);
    const [, path, body] = vi.mocked(hcPost).mock.calls[0];
    expect(path).toBe('/api/video/v1/ptzs/controlling');
    expect(body).toEqual({ cameraIndexCode: 'c1', command: 'ZOOM_IN', action: 0, speed: 40 });
  });
  it('stop:true sends action 1', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ code: '0' });
    await runTool('hc_ptz_control', { cameraId: 'c1', direction: 'left', stop: true, confirmed: true, dry_run: false }, dummyCfg);
    expect(vi.mocked(hcPost).mock.calls[0][2]).toMatchObject({ command: 'LEFT', action: 1 });
  });
  it('rejects bad direction and out-of-range speed before network', async () => {
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', direction: 'spin', confirmed: true }, dummyCfg)).rejects.toThrow();
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', direction: 'left', speed: 999, confirmed: true }, dummyCfg)).rejects.toThrow();
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', direction: 'left', speed: 10, confirmed: true }, dummyCfg)).rejects.toThrow();
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
});
