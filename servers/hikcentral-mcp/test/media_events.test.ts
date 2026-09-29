import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';
import type { HcConfig } from '@hikmcp/shared';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost, hcPostPaged } from '@hikmcp/shared';

const dummyCfg: HcConfig = { host: 'dummy', appKey: 'k', appSecret: 's' };

describe('person/vehicle search', () => {
  it('hc_person_search pages /api/resource/v1/person/personList', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([]);
    await runTool('hc_person_search', { pageNo: 1, pageSize: 5 }, dummyCfg);
    const calls = vi.mocked(hcPostPaged).mock.calls;
    expect(calls[0][1]).toBe('/api/resource/v1/person/personList');
    expect(calls[0][2]).toEqual({ pageNo: 1, pageSize: 5 });
  });
  it('hc_vehicle_search requires the group code (gateway rejects without it)', async () => {
    await expect(runTool('hc_vehicle_search', { pageNo: 1, pageSize: 10 }, dummyCfg)).rejects.toThrow();
    vi.mocked(hcPostPaged).mockResolvedValueOnce([]);
    await runTool('hc_vehicle_search', { pageNo: 1, pageSize: 10, vehicleGroupIndexCode: 'g1' }, dummyCfg);
    expect(vi.mocked(hcPostPaged).mock.calls[0][1]).toBe('/api/resource/v1/vehicle/vehicleList');
    expect(vi.mocked(hcPostPaged).mock.calls[0][2]).toEqual({ pageNo: 1, pageSize: 10, vehicleGroupIndexCode: 'g1' });
  });
  it('hc_vehicle_group_list pages /api/resource/v1/vehicleGroup/vehicleGroupList', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([]);
    await runTool('hc_vehicle_group_list', { pageNo: 1, pageSize: 10 }, dummyCfg);
    expect(vi.mocked(hcPostPaged).mock.calls[0][1]).toBe('/api/resource/v1/vehicleGroup/vehicleGroupList');
  });
  it('search rejects pageSize over 500', async () => {
    await expect(runTool('hc_person_search', { pageSize: 501 }, dummyCfg)).rejects.toThrow();
  });
});

describe('video download', () => {
  const dl = { url: 'rtsp://x', authentication: 'a', beginTime: '2026-01-01T00:00:00+08:00', endTime: '2026-01-01T00:01:00+08:00', confirmed: true, dry_run: true };
  it('hc_video_playback_urls posts defaults and omits uuid on first search', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ url: 'rtsp://x' });
    await runTool('hc_video_playback_urls', { cameraIndexCode: 'c1', beginTime: 'b', endTime: 'e' }, dummyCfg);
    const calls = vi.mocked(hcPost).mock.calls;
    expect(calls[0][1]).toBe('/api/video/v1/cameras/playbackURLs');
    expect(calls[0][2]).toMatchObject({ cameraIndexCode: 'c1', recordType: '0', protocol: 'rtsp', transmode: '1' });
    expect(calls[0][2]).not.toHaveProperty('uuid');
  });
  it('hc_video_download dry_run returns path+body with zero traffic', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const out = await runTool('hc_video_download', dl, dummyCfg) as { dry_run: boolean; path: string };
    expect(out.dry_run).toBe(true);
    expect(out.path).toBe('/api/video/v1/download');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('hc_video_download refuses without confirmed', async () => {
    await expect(runTool('hc_video_download', { ...dl, confirmed: false }, dummyCfg)).rejects.toThrow(/confirmed/);
  });
  it('hc_video_download_status polls /api/video/v1/downloadURL', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://x/f.avi' });
    await runTool('hc_video_download_status', { downloadID: '7' }, dummyCfg);
    const calls = vi.mocked(hcPost).mock.calls;
    expect(calls[0][1]).toBe('/api/video/v1/downloadURL');
    expect(calls[0][2]).toEqual({ downloadID: '7' });
  });
});

describe('event subscriptions', () => {
  const sub = { eventTypes: [131331], eventDest: 'https://host:8443/eventRcv', token: 'cb-secret', confirmed: true, dry_run: true };
  it('hc_event_subscribe dry_run returns path+body with zero traffic', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const out = await runTool('hc_event_subscribe', sub, dummyCfg) as { dry_run: boolean; path: string; body: unknown };
    expect(out).toEqual({ dry_run: true, path: '/api/eventService/v1/eventSubscriptionByEventTypes', body: { eventTypes: [131331], eventDest: 'https://host:8443/eventRcv', token: 'cb-secret', passBack: 0 } });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('hc_event_subscribe validates range, count, dest and confirmed', async () => {
    await expect(runTool('hc_event_subscribe', { ...sub, eventTypes: [999] }, dummyCfg)).rejects.toThrow();
    await expect(runTool('hc_event_subscribe', { ...sub, eventTypes: [] }, dummyCfg)).rejects.toThrow();
    await expect(runTool('hc_event_subscribe', { ...sub, eventDest: 'not-a-url' }, dummyCfg)).rejects.toThrow();
    await expect(runTool('hc_event_subscribe', { ...sub, confirmed: false }, dummyCfg)).rejects.toThrow(/confirmed/);
  });
  it('hc_event_unsubscribe dry_run posts eventTypes only', async () => {
    const out = await runTool('hc_event_unsubscribe', { eventTypes: [131331], confirmed: true, dry_run: true }, dummyCfg) as { path: string; body: unknown };
    expect(out).toEqual({ dry_run: true, path: '/api/eventService/v1/eventUnSubscriptionByEventTypes', body: { eventTypes: [131331] } });
    await expect(runTool('hc_event_unsubscribe', { eventTypes: [131331], confirmed: false }, dummyCfg)).rejects.toThrow(/confirmed/);
  });
});
