import { describe, expect, it, vi } from 'vitest';
import { TOOL_DEFS, WRITE_TOOL_NAMES, runTool, visibleTools } from '../src/tools.js';

// Gate: TOOL_DEFS is the single source of truth. Adding a tool without
// listing it here (with its write flag) fails CI.
describe('tool gate', () => {
  it('exposes exactly the 6 Fase-1 tools', () => {
    expect(TOOL_DEFS.map((t) => t.name)).toEqual([
      'hc_version',
      'hc_camera_list',
      'hc_preview_urls',
      'hc_preset_list',
      'hc_snapshot',
      'hc_ptz_control',
    ]);
  });
  it('flags only ptz as write (name heuristic cross-check)', () => {
    const heuristic = TOOL_DEFS.filter((t) => /(^|_)(control|door|alarm|download|trigger|subscribe)(_|$)/.test(t.name)).map((t) => t.name);
    expect([...WRITE_TOOL_NAMES].sort()).toEqual([...heuristic].sort());
  });
  it('readonly hides write tools, keeps reads', () => {
    expect(visibleTools({ host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).toEqual([
      'hc_version',
      'hc_camera_list',
      'hc_preview_urls',
      'hc_preset_list',
      'hc_snapshot',
    ]);
    expect(visibleTools({ host: 'h', appKey: 'k', appSecret: 's' })).toHaveLength(6);
  });
  it('runTool refuses writes in readonly without touching the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', direction: 'left', confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
