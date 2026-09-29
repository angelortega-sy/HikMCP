import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';
import type { HcConfig } from '@hikmcp/shared';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost, hcPostPaged } from '@hikmcp/shared';

const dummyCfg: HcConfig = { host: 'dummy', appKey: 'k', appSecret: 's' };

// hcPostPaged is the path every read tool in this file takes; read the most
// recent call because the shared mock accumulates across tests.
function lastPagedCall(): [string, Record<string, unknown>] {
  const calls = vi.mocked(hcPostPaged).mock.calls;
  const call = calls[calls.length - 1] as unknown as [unknown, string, Record<string, unknown>];
  return [call[1], call[2]];
}

describe('hc_region_list (resource/v1/regions)', () => {
  it('posts the regions endpoint with paging', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([{ indexCode: '3', name: 'Chihuahua' }]);
    const out = await runTool('hc_region_list', { pageNo: 1, pageSize: 50 }, dummyCfg);
    const [path, body] = lastPagedCall();
    expect(path).toBe('/api/resource/v1/regions');
    expect(body).toEqual({ pageNo: 1, pageSize: 50 });
    expect(out).toHaveLength(1);
  });

  it('omits siteIndexCode when absent instead of sending an empty string', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([]);
    await runTool('hc_region_list', {}, dummyCfg);
    const [, body] = lastPagedCall();
    expect(body).not.toHaveProperty('siteIndexCode');
    expect(body.pageNo).toBe(1);
    expect(body.pageSize).toBe(100);
  });

  it('passes siteIndexCode through when given', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([]);
    await runTool('hc_region_list', { siteIndexCode: '0' }, dummyCfg);
    const [, body] = lastPagedCall();
    expect(body.siteIndexCode).toBe('0');
  });
});

describe('hc_region_cameras (regions/regionIndexCode/cameras)', () => {
  it('maps regionId to regionIndexCode and forwards optional filters', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([{ cameraIndexCode: '193' }]);
    await runTool('hc_region_cameras', { regionId: '3', deviceType: 'encodeDevice', siteIndexCode: '0' }, dummyCfg);
    const [path, body] = lastPagedCall();
    expect(path).toBe('/api/resource/v1/regions/regionIndexCode/cameras');
    expect(body.regionIndexCode).toBe('3');
    expect(body.deviceType).toBe('encodeDevice');
    expect(body.siteIndexCode).toBe('0');
  });

  it('rejects an empty regionId before touching the network', async () => {
    await expect(runTool('hc_region_cameras', { regionId: '' }, dummyCfg)).rejects.toThrow();
    expect(vi.mocked(hcPostPaged)).not.toHaveBeenCalled();
  });
});

describe('hc_site_list + hc_record_server_list', () => {
  it('hc_site_list posts siteList with paging', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([{ siteIndexCode: '0', siteName: 'HikCentral Professional' }]);
    const out = await runTool('hc_site_list', { pageSize: 10 }, dummyCfg);
    const [path, body] = lastPagedCall();
    expect(path).toBe('/api/resource/v1/site/siteList');
    expect(body).toEqual({ pageNo: 1, pageSize: 10 });
    expect(out).toHaveLength(1);
  });

  it('hc_record_server_list posts recordServerList with paging', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([]);
    const out = await runTool('hc_record_server_list', { pageSize: 10 }, dummyCfg);
    const [path, body] = lastPagedCall();
    expect(path).toBe('/api/resource/v1/recordServer/recordServerList');
    expect(body).toEqual({ pageNo: 1, pageSize: 10 });
    // Live: returns [] on an NVR whose disks are local, not [] because of a bug.
    expect(out).toEqual([]);
  });
});
