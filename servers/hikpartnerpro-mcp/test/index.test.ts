import { describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '../src/toolNames.js';

describe('tool registry', () => {
  it('exposes exactly the 8 read-only tools, no writes', () => {
    expect(TOOL_NAMES).toEqual([
      'hpp_whoami', 'hpp_site_list', 'hpp_device_list', 'hpp_camera_list',
      'hpp_device_info', 'hpp_upgrade_state', 'hpp_events_poll', 'hpp_alarm_picture',
    ]);
  });
  it('has no tool whose name implies a write', () => {
    // Anchored to name segments: an unanchored /arm/ also matches "alarm",
    // so the read-only hpp_alarm_picture would be a false positive.
    expect(TOOL_NAMES.filter((n) => /(^|_)(add|delete|update|set|arm|disarm|upload|send|control)(_|$)/.test(n))).toEqual([]);
  });
});
