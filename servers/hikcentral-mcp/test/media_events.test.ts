import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';
import type { HcConfig } from '@hikmcp/shared';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost, hcPostPaged } from '@hikmcp/shared';

const dummyCfg: HcConfig = { host: 'dummy', appKey: 'k', appSecret: 's' };

// The shared mock accumulates calls across tests in this file, so read the most
// recent one instead of calls[0].
function lastCall(): [string, Record<string, unknown>] {
  const calls = vi.mocked(hcPost).mock.calls;
  const call = calls[calls.length - 1] as unknown as [unknown, string, Record<string, unknown>];
  return [call[1], call[2]];
}

describe('hc_event_search (eventRecords/page)', () => {
  it('posts the endpoint and normalizes both timestamps to the strict gateway format', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ total: 0, list: [] });
    await runTool('hc_event_search', { eventTypes: '131329', srcType: 'camera', startTime: '2026-09-28T10:00:00', endTime: '2026-09-29T10:00:00Z' }, dummyCfg);
    const [path, body] = lastCall();
    expect(path).toBe('/api/eventService/v1/eventRecords/page');
    expect(body.eventTypes).toBe('131329');
    expect(body.srcType).toBe('camera');
    expect(body.startTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(body.endTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(body.sortField).toBe('TriggeringTime');
    expect(body.orderType).toBe(1);
  });
  it('omits optional keys entirely so the gateway does not reject empty strings', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ total: 0, list: [] });
    await runTool('hc_event_search', { eventTypes: '131329', srcType: 'camera', srcIndexs: '193', startTime: '2026-09-28T10:00:00', endTime: '2026-09-29T10:00:00' }, dummyCfg);
    const [, body] = lastCall();
    expect(body.srcIndexs).toBe('193');
    expect('subSrcType' in body).toBe(false);
    expect('subSrcIndexs' in body).toBe(false);
  });
  it('refuses an inverted window before any gateway traffic', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(runTool('hc_event_search', { eventTypes: '131329', srcType: 'camera', startTime: '2026-09-29T10:00:00', endTime: '2026-09-28T10:00:00' }, dummyCfg)).rejects.toThrow(/before endTime/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('rejects an unknown srcType (gateway enum is region|acsDevice|door|encodeDevice|camera)', async () => {
    await expect(runTool('hc_event_search', { eventTypes: '131329', srcType: 'nope', startTime: '2026-09-28T10:00:00', endTime: '2026-09-29T10:00:00' }, dummyCfg)).rejects.toThrow();
  });
  it('rejects an impossible date instead of silently rolling over into another month', async () => {
    await expect(runTool('hc_event_search', { eventTypes: '131329', srcType: 'camera', startTime: '2026-02-31T00:00:00', endTime: '2026-09-29T10:00:00' }, dummyCfg)).rejects.toThrow();
  });
});

describe('device inventory', () => {
  it('hc_device_list hits the encodeDevice endpoint (physical NVRs, not cameras)', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([]);
    await runTool('hc_device_list', { pageNo: 1, pageSize: 100 }, dummyCfg);
    const calls = vi.mocked(hcPostPaged).mock.calls;
    expect(calls[0][1]).toBe('/api/resource/v1/encodeDevice/encodeDeviceList');
    expect(calls[0][2]).toEqual({ pageNo: 1, pageSize: 100 });
  });
});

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
  it('hc_video_playback_urls posts defaults, omits uuid on first search, and normalizes times', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ url: 'rtsp://x' });
    await runTool('hc_video_playback_urls', {
      cameraIndexCode: 'c1', beginTime: '2026-09-29T13:51:20', endTime: '2026-09-29T14:51:20',
    }, dummyCfg);
    const calls = vi.mocked(hcPost).mock.calls;
    expect(calls[0][1]).toBe('/api/video/v1/cameras/playbackURLs');
    expect(calls[0][2]).toMatchObject({ cameraIndexCode: 'c1', recordType: '0', protocol: 'rtsp', transmode: '1' });
    expect(calls[0][2]).not.toHaveProperty('uuid');
    // Gateway only accepts yyyy-MM-ddTHH:mm:ss±HH:mm, no milliseconds.
    const body = calls[0][2] as Record<string, unknown>;
    expect(body.beginTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(body.endTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  });

  it('hc_video_playback_urls rejects an inverted window before hitting the gateway', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(runTool('hc_video_playback_urls', {
      cameraIndexCode: 'c1', beginTime: '2026-09-29T14:00:00', endTime: '2026-09-29T13:00:00',
    }, dummyCfg)).rejects.toThrow(/after endTime/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('hc_video_playback_urls accepts a non-rtsp protocol', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ url: 'ws://x' });
    await runTool('hc_video_playback_urls', {
      cameraIndexCode: 'c1', beginTime: '2026-09-29T13:00:00', endTime: '2026-09-29T14:00:00', protocol: 'hls',
    }, dummyCfg);
    expect(vi.mocked(hcPost).mock.calls[0][2]).toMatchObject({ protocol: 'hls' });
  });

  it('hc_preview_urls forwards protocol, streamType and transmode per camera', async () => {
    vi.mocked(hcPost).mockResolvedValue({ url: 'ws://x' });
    const out = await runTool('hc_preview_urls', { cameraIds: ['c1', 'c2'], protocol: 'websocket', streamType: 1, transmode: 0 }, dummyCfg) as unknown[];
    expect(out).toHaveLength(2);
    for (const call of vi.mocked(hcPost).mock.calls) {
      expect(call[1]).toBe('/api/video/v1/cameras/previewURLs');
      expect(call[2]).toMatchObject({ protocol: 'websocket', streamType: 1, transmode: 0 });
    }
  });

  it('hc_preview_urls defaults to rtsp streamType 0', async () => {
    vi.mocked(hcPost).mockResolvedValue({ url: 'rtsp://x' });
    await runTool('hc_preview_urls', { cameraIds: ['c1'] }, dummyCfg);
    expect(vi.mocked(hcPost).mock.calls[0][2]).toMatchObject({ protocol: 'rtsp', streamType: 0, transmode: 1 });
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

  it('hc_video_download refuses a window longer than 1 minute, without traffic', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(runTool('hc_video_download', {
      ...dl, beginTime: '2026-09-29T14:00:00', endTime: '2026-09-29T14:05:00', confirmed: true, dry_run: false,
    }, dummyCfg)).rejects.toThrow(/at most 1 minute/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('hc_video_download rejects an inverted window, without traffic', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(runTool('hc_video_download', {
      ...dl, beginTime: '2026-09-29T14:05:00', endTime: '2026-09-29T14:00:00', confirmed: true, dry_run: false,
    }, dummyCfg)).rejects.toThrow(/after endTime/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('hc_video_download dry_run reports the normalized window for a 1 minute request', async () => {
    const out = await runTool('hc_video_download', {
      ...dl, beginTime: '2026-09-29T14:00:00', endTime: '2026-09-29T14:01:00', confirmed: true, dry_run: true,
    }, dummyCfg) as { dry_run: boolean; body: { beginTime: string; endTime: string } };
    expect(out.dry_run).toBe(true);
    expect(out.body.beginTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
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
