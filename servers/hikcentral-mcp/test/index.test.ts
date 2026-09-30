import { describe, expect, it, vi } from 'vitest';
import { TOOL_DEFS, WRITE_TOOL_NAMES, runTool, visibleTools } from '../src/tools.js';

// Gate: TOOL_DEFS is the single source of truth. Adding a tool without
// listing it here (with its write flag) fails CI.
describe('tool gate', () => {
  it('exposes exactly the 25 Fase A+B tools', () => {
    expect(TOOL_DEFS.map((t) => t.name)).toEqual([
      'hc_version',
      'hc_device_list',
      'hc_camera_list',
      'hc_site_health',
      'hc_preview_urls',
      'hc_view_camera',
      'hc_preset_list',
      'hc_snapshot',
      'hc_door_list',
      'hc_ptz_control',
      'hc_door_control',
      'hc_alarm_trigger',
      'hc_person_search',
      'hc_vehicle_group_list',
      'hc_vehicle_search',
      'hc_video_playback_urls',
      'hc_video_download_status',
      'hc_video_download',
      'hc_region_list',
      'hc_region_cameras',
      'hc_site_list',
      'hc_record_server_list',
      'hc_event_search',
      'hc_event_subscribe',
      'hc_event_unsubscribe',
    ]);
  });
  it('flags write tools (name heuristic cross-check; *_list/*_search/*_urls/*_status never write)', () => {
    const heuristic = TOOL_DEFS.filter((t) => !/(_list|_search|_urls|_status)$/.test(t.name) && /(control|trigger|download|subscribe)/.test(t.name)).map((t) => t.name);
    expect([...WRITE_TOOL_NAMES].sort()).toEqual([...heuristic].sort());
  });
  it('readonly hides write tools, keeps reads', () => {
    expect(visibleTools({ host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).toEqual([
      'hc_version',
      'hc_device_list',
      'hc_camera_list',
      'hc_site_health',
      'hc_preview_urls',
      'hc_view_camera',
      'hc_preset_list',
      'hc_snapshot',
      'hc_door_list',
      'hc_person_search',
      'hc_vehicle_group_list',
      'hc_vehicle_search',
      'hc_video_playback_urls',
      'hc_video_download_status',
      'hc_region_list',
      'hc_region_cameras',
      'hc_site_list',
      'hc_record_server_list',
      'hc_event_search',
    ]);
    expect(visibleTools({ host: 'h', appKey: 'k', appSecret: 's' })).toHaveLength(25);
  });
  it('runTool refuses writes in readonly without touching the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', direction: 'left', confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_door_control', { doorIndexCodes: ['d1'], controlType: 2, confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_alarm_trigger', { ruleIndexCodes: '1', description: 'x', alarmPriority: 1, triggerPopupWindows: 0, confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_video_download', { url: 'u', authentication: 'a', beginTime: 'b', endTime: 'e', confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_event_subscribe', { eventTypes: [131331], eventDest: 'https://h/e', token: 't', confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_event_unsubscribe', { eventTypes: [131331], confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
