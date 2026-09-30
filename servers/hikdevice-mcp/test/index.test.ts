import { afterEach, describe, expect, it, vi } from 'vitest';
import { isapiGet, isapiPut, isapiStream, type DeviceConfig } from '@hikmcp/shared';
import { TOOL_DEFS, runTool, visibleTools } from '../src/tools.js';

vi.mock('@hikmcp/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hikmcp/shared')>();
  return { ...actual, isapiGet: vi.fn(), isapiPut: vi.fn(), isapiStream: vi.fn() };
});

const cfg: DeviceConfig = { host: '1.2.3.4', user: 'u', pass: 'p' };

/** Mocks are shared across the file, so read the LAST call, never [0]. */
const lastGet = () => {
  const calls = vi.mocked(isapiGet).mock.calls;
  return calls[calls.length - 1];
};

afterEach(() => {
  vi.mocked(isapiGet).mockReset();
  vi.mocked(isapiPut).mockReset();
  vi.mocked(isapiStream).mockReset();
});

describe('TOOL_DEFS gate', () => {
  it('exposes exactly the 13 hd_* tools', () => {
    expect(TOOL_DEFS.map((t) => t.name)).toHaveLength(13);
  });

  it('lists the same tool names an integrator would expect', () => {
    expect(TOOL_DEFS.map((t) => t.name)).toEqual([
      'hd_device_info', 'hd_system_info', 'hd_storage_checks',
      'hd_input_channels', 'hd_channel_status', 'hd_network_interfaces',
      'hd_storage_mounts', 'hd_record_tracks',
      'hd_event_capabilities', 'hd_event_stream', 'hd_event_subscribe',
      'hd_smart_test', 'hd_reboot',
    ]);
  });

  it('prefixes every tool with hd_ so it cannot collide with the other servers', () => {
    for (const t of TOOL_DEFS) expect(t.name.startsWith('hd_')).toBe(true);
  });

  it('marks only the state-changing tools as writes', () => {
    // Cross-check: anything that looks destructive must be declared a write.
    for (const t of TOOL_DEFS) {
      if (/(reboot|delete|remove|restore|shutdown|format|config|start|subscrib)/i.test(t.name)) {
        expect(t.write, `${t.name} looks destructive but is not marked write`).toBe(true);
      }
    }
    expect(TOOL_DEFS.filter((t) => t.write).map((t) => t.name)).toEqual(['hd_event_subscribe', 'hd_smart_test', 'hd_reboot']);
  });
});

describe('readonly enforcement', () => {
  it('hides the write tools when the device config is readonly', () => {
    expect(visibleTools({ ...cfg, readOnly: true })).toEqual([
      'hd_device_info', 'hd_system_info', 'hd_storage_checks',
      'hd_input_channels', 'hd_channel_status', 'hd_network_interfaces',
      'hd_storage_mounts', 'hd_record_tracks',
      'hd_event_capabilities', 'hd_event_stream',
    ]);
  });

  it('shows every tool when not readonly', () => {
    expect(visibleTools(cfg)).toHaveLength(13);
  });

  it('refuses to run hd_reboot in readonly mode even if called directly', async () => {
    await expect(runTool('hd_reboot', { confirmed: true }, { ...cfg, readOnly: true }))
      .rejects.toThrow(/READONLY/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('refuses to run hd_event_subscribe in readonly mode even if called directly', async () => {
    await expect(runTool('hd_event_subscribe', { eventTypes: ['VMD'], confirmed: true }, { ...cfg, readOnly: true }))
      .rejects.toThrow(/READONLY/);
    expect(isapiPut).not.toHaveBeenCalled();
  });
});

describe('read tools hit the right ISAPI path', () => {
  it('hd_device_info -> /System/deviceInfo', async () => {
    await runTool('hd_device_info', {}, cfg);
    const call = lastGet()!;
    expect(call[0]).toMatchObject({ host: '1.2.3.4' });
    expect(call[1]).toBe('/System/deviceInfo');
  });

  it('hd_storage_checks -> /ContentMgmt/Storage/hdd', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ hdd: { id: 1, capacity: 100, freeSpace: 50 } });
    await runTool('hd_storage_checks', {}, cfg);
    expect(lastGet()![1]).toBe('/ContentMgmt/Storage/hdd');
  });

  it('hd_input_channels -> /ContentMgmt/InputProxy/channels', async () => {
    await runTool('hd_input_channels', {}, cfg);
    expect(lastGet()![1]).toBe('/ContentMgmt/InputProxy/channels');
  });

  it('hd_channel_status -> /ContentMgmt/InputProxy/channels/status', async () => {
    // `online` only exists on the /status resource, not on /channels.
    await runTool('hd_channel_status', {}, cfg);
    expect(lastGet()![1]).toBe('/ContentMgmt/InputProxy/channels/status');
  });

  it('hd_network_interfaces -> /System/Network/interfaces', async () => {
    await runTool('hd_network_interfaces', {}, cfg);
    expect(lastGet()![1]).toBe('/System/Network/interfaces');
  });

  it('returns whatever the device said, without reshaping it', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ deviceName: 'NVR', deviceID: 'x' });
    await expect(runTool('hd_device_info', {}, cfg)).resolves.toEqual({ deviceName: 'NVR', deviceID: 'x' });
  });
});

// Verified live on the operator's NVR (V4.90.310, admin account): the OLD path
// /ISAPI/Storage/checks answers 403, but the documented one
// /ISAPI/ContentMgmt/Storage/hdd (ISAPI guide, ch. 11) returns 200 with real
// disk data. The 403 case here is a device that really denies it.
describe('storage', () => {
  const forbidden = () => Object.assign(new Error('Device denied this operation (HTTP 403).'), { code: 'FORBIDDEN' });

  it('uses the documented ContentMgmt path, not the 403 one', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ hdd: { id: 1, capacity: 3815447, freeSpace: 1400832 } });
    await runTool('hd_storage_checks', {}, cfg);
    const last = vi.mocked(isapiGet).mock.calls.at(-1) as unknown as [unknown, string, unknown?];
    expect(last[1]).toBe('/ContentMgmt/Storage/hdd');
  });

  it('derives GB and used percent from the MB figures the device reports', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ hdd: { id: 1, hddName: 'hdd2', status: 'ok', capacity: 3815447, freeSpace: 1400832 } });
    const out = await runTool('hd_storage_checks', {}, cfg) as { disks: Record<string, unknown>[]; total: number };
    expect(out.total).toBe(1);
    expect(out.disks[0].capacityMB).toBe(3815447);
    expect(out.disks[0].capacityGB).toBe(3726);
    expect(out.disks[0].freeGB).toBe(1368);
    expect(out.disks[0].usedPercent).toBe(63);
  });

  it('handles several disks reported as a repeated tag', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ hdd: [{ id: 1, capacity: 100, freeSpace: 50 }, { id: 2, capacity: 200, freeSpace: 200 }] });
    const out = await runTool('hd_storage_checks', {}, cfg) as { total: number };
    expect(out.total).toBe(2);
  });

  it('says so plainly when the device reports no disk at all', async () => {
    vi.mocked(isapiGet).mockResolvedValue({});
    const err = await runTool('hd_storage_checks', {}, cfg).catch((e) => e as Error);
    expect((err as Error).message).toContain('no HDD');
  });

  it('rethrows a 403 instead of reporting zero disks', async () => {
    vi.mocked(isapiGet).mockRejectedValue(forbidden());
    const err = await runTool('hd_storage_checks', {}, cfg).catch((e) => e as Error);
    expect((err as Error).message).toContain('403');
  });
});

describe('record locations', () => {
  it('hd_storage_mounts reads where recordings are written', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ Mount: [] });
    await runTool('hd_storage_mounts', {}, cfg);
    const last = vi.mocked(isapiGet).mock.calls.at(-1) as unknown as [unknown, string, unknown?];
    expect(last[1]).toBe('/ContentMgmt/record/storageMounts');
  });

  it('hd_record_tracks asks for the JSON flavour the firmware honours', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ Track: [] });
    await runTool('hd_record_tracks', {}, cfg);
    const last = vi.mocked(isapiGet).mock.calls.at(-1) as unknown as [unknown, string, unknown?];
    expect(last[1]).toBe('/ContentMgmt/record/tracks?format=json');
  });
});

describe('hd_smart_test is gated per action', () => {
  it('reads status without needing confirmation', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ progress: 10 });
    await runTool('hd_smart_test', { hddId: 2, action: 'status' }, cfg);
    const last = vi.mocked(isapiGet).mock.calls.at(-1) as unknown as [unknown, string, unknown?];
    expect(last[1]).toBe('/ContentMgmt/Storage/hdd/2/SMARTTest/status');
  });

  it('refuses to start a self-test without confirmed', async () => {
    await expect(runTool('hd_smart_test', { hddId: 2, action: 'start' }, cfg)).rejects.toThrow(/Refused/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('start is a dry run by default, even with confirmed', async () => {
    const out = await runTool('hd_smart_test', { hddId: 2, action: 'start', confirmed: true }, cfg) as { dry_run: boolean; path: string; method: string };
    expect(out.dry_run).toBe(true);
    expect(out.path).toBe('/ContentMgmt/Storage/hdd/2/SMARTTest/start');
    expect(out.method).toBe('PUT');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('really starts the test when confirmed and dry_run are both off', async () => {
    vi.mocked(isapiPut).mockResolvedValue(null);
    await runTool('hd_smart_test', { hddId: 2, action: 'start', confirmed: true, dry_run: false }, cfg);
    expect(isapiPut).toHaveBeenCalledTimes(1);
  });
});

describe('permission-gated endpoints', () => {
  const forbidden = () => Object.assign(new Error('Device denied this operation (HTTP 403).'), { code: 'FORBIDDEN' });

  it('hd_system_info falls back to other endpoints when SystemInfo is 403', async () => {
    vi.mocked(isapiGet).mockImplementation(async (_c: DeviceConfig, path: string) => {
      if (path === '/System/SystemInfo') throw forbidden();
      if (path === '/System/time') throw forbidden();
      return { deviceName: 'NVR', model: 'DS-7616' };
    });
    const out = await runTool('hd_system_info', {}, cfg) as { _fallback: string; deviceInfo: unknown };
    expect(out._fallback).toContain('403');
    expect(out.deviceInfo).toEqual({ deviceName: 'NVR', model: 'DS-7616' });
  });

  it('hd_system_info still returns the direct payload when SystemInfo works', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ deviceName: 'NVR', memoryUsage: 30 });
    const out = await runTool('hd_system_info', {}, cfg);
    expect(out).toEqual({ deviceName: 'NVR', memoryUsage: 30 });
  });
});

describe('hd_reboot is double-gated', () => {
  it('refuses without confirmed:true', async () => {
    await expect(runTool('hd_reboot', { confirmed: false }, cfg)).rejects.toThrow(/confirmed/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('warns that it interrupts video and recording when not confirmed', async () => {
    await expect(runTool('hd_reboot', { confirmed: false }, cfg)).rejects.toThrow(/interrupts/);
  });

  it('sends nothing to the device on dry_run and reports the method', async () => {
    const out = await runTool('hd_reboot', { confirmed: true, dry_run: true }, cfg);
    expect(out).toEqual({ dry_run: true, path: '/System/reboot', method: 'PUT' });
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('reboot really is a PUT once confirmed', async () => {
    vi.mocked(isapiPut).mockResolvedValue({});
    await runTool('hd_reboot', { confirmed: true }, cfg);
    const calls = vi.mocked(isapiPut).mock.calls;
    const call = calls[calls.length - 1]!;
    expect(call[1]).toBe('/System/reboot');
    expect(call[2]).toEqual({});
  });
});

describe('device alias routing', () => {
  const profiles = [
    { ...cfg, name: 'default' },
    { ...cfg, name: 'lab', host: '10.0.0.1' },
  ];

  it('routes to the selected profile host', async () => {
    await runTool('hd_device_info', { device: 'lab' }, profiles);
    expect(lastGet()![0]).toMatchObject({ host: '10.0.0.1' });
  });

  it('defaults to the first profile', async () => {
    await runTool('hd_device_info', {}, profiles);
    expect(lastGet()![0]).toMatchObject({ host: '1.2.3.4' });
  });

  it('lists the available aliases and touches no device on a bad alias', async () => {
    await expect(runTool('hd_device_info', { device: 'nope' }, profiles)).rejects.toThrow(/default, lab/);
    expect(isapiGet).not.toHaveBeenCalled();
  });
});

describe('unknown tools', () => {
  it('names the available tools instead of failing opaquely', async () => {
    await expect(runTool('hd_not_a_tool', {}, cfg)).rejects.toThrow(/hd_device_info/);
  });
});

describe('alarm events (ISAPI chapter 12, arming mode)', () => {
  it('hd_event_capabilities asks the device which event types it can report', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ EventList: { Event: [{ type: 'VMD' }] } });
    await runTool('hd_event_capabilities', {}, cfg);
    expect(lastGet()![1]).toBe('/Event/notification/subscribeEventCap');
  });

  it('hd_event_stream reads the multipart stream and returns parsed events', async () => {
    vi.mocked(isapiStream).mockResolvedValue({
      parts: [
        { headers: 'Content-Type: application/xml', body: '<a/>', xml: { eventType: 'videoloss' } },
        { headers: 'Content-Type: application/xml', body: '<b/>', xml: { eventType: 'VMD' } },
      ],
      truncated: true,
      elapsedMs: 5000,
    });
    const out = (await runTool('hd_event_stream', {}, cfg)) as { events: unknown[]; returned: number; truncated: boolean };
    expect(out.returned).toBe(2);
    expect(out.truncated).toBe(true);
    expect(out.events[0]).toEqual({ eventType: 'videoloss' });
  });

  it('reports a truncated stream as expected, not as a failure', async () => {
    // The device never closes this connection, so `truncated: true` is the
    // normal outcome and the tool must not throw.
    vi.mocked(isapiStream).mockResolvedValue({ parts: [], truncated: true, elapsedMs: 5000 });
    const out = (await runTool('hd_event_stream', {}, cfg)) as { returned: number; truncated: boolean; hint: string };
    expect(out.returned).toBe(0);
    expect(out.truncated).toBe(true);
    expect(out.hint).toMatch(/interval/);
  });

  it('always passes a bounded budget so the call cannot hang the client', async () => {
    vi.mocked(isapiStream).mockResolvedValue({ parts: [], truncated: true, elapsedMs: 500 });
    await runTool('hd_event_stream', {}, cfg);
    const call = vi.mocked(isapiStream).mock.calls.at(-1)!;
    expect(call[1]).toBe('/Event/notification/alertStream');
    expect(call[2]).toMatchObject({ budgetMs: 5000, maxParts: 20 });
  });

  it('rejects a budget above the ceiling before opening a socket', async () => {
    await expect(runTool('hd_event_stream', { budgetMs: 600_000 }, cfg)).rejects.toThrow();
    expect(isapiStream).not.toHaveBeenCalled();
  });

  it('rejects a budget below the floor so the stream is not useless', async () => {
    await expect(runTool('hd_event_stream', { budgetMs: 10 }, cfg)).rejects.toThrow();
    expect(isapiStream).not.toHaveBeenCalled();
  });

  it('hd_event_subscribe refuses without confirmation and never touches the device', async () => {
    await expect(runTool('hd_event_subscribe', { eventTypes: ['VMD'] }, cfg)).rejects.toThrow(/confirmed/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('hd_event_subscribe defaults to dry_run and prints the body it would send', async () => {
    const out = (await runTool('hd_event_subscribe', { eventTypes: ['VMD', 'diskfull'], confirmed: true }, cfg)) as
      { dry_run: boolean; path: string; method: string; body: { eventList: { event: { type: string }[] } } };
    expect(out.dry_run).toBe(true);
    expect(out.path).toBe('/Event/notification/subscribeEvent');
    expect(out.method).toBe('PUT');
    expect(out.body.eventList.event.map((e) => e.type)).toEqual(['VMD', 'diskfull']);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('hd_event_subscribe sends the ISAPI XML shape when dry_run is off', async () => {
    vi.mocked(isapiPut).mockResolvedValue({});
    await runTool('hd_event_subscribe', { eventTypes: ['VMD'], confirmed: true, dry_run: false }, cfg);
    const call = vi.mocked(isapiPut).mock.calls.at(-1)!;
    expect(call[1]).toBe('/Event/notification/subscribeEvent');
    expect(call[2]).toEqual({ eventList: { event: [{ type: 'VMD' }] } });
  });

  it('rejects an empty event type list', async () => {
    await expect(runTool('hd_event_subscribe', { eventTypes: [], confirmed: true }, cfg)).rejects.toThrow();
    expect(isapiPut).not.toHaveBeenCalled();
  });
});
