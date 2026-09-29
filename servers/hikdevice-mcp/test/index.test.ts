import { afterEach, describe, expect, it, vi } from 'vitest';
import { isapiGet, isapiPut, type DeviceConfig } from '@hikmcp/shared';
import { TOOL_DEFS, runTool, visibleTools } from '../src/tools.js';

vi.mock('@hikmcp/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hikmcp/shared')>();
  return { ...actual, isapiGet: vi.fn(), isapiPut: vi.fn() };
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
});

describe('TOOL_DEFS gate', () => {
  it('exposes exactly the 7 hd_* tools', () => {
    expect(TOOL_DEFS.map((t) => t.name)).toHaveLength(7);
  });

  it('lists the same tool names an integrator would expect', () => {
    expect(TOOL_DEFS.map((t) => t.name)).toEqual([
      'hd_device_info', 'hd_system_info', 'hd_storage_checks',
      'hd_input_channels', 'hd_channel_status', 'hd_network_interfaces', 'hd_reboot',
    ]);
  });

  it('prefixes every tool with hd_ so it cannot collide with the other servers', () => {
    for (const t of TOOL_DEFS) expect(t.name.startsWith('hd_')).toBe(true);
  });

  it('marks only hd_reboot as a write, and the name says so', () => {
    // Cross-check: anything that looks destructive must be declared a write.
    for (const t of TOOL_DEFS) {
      if (/(reboot|delete|remove|restore|shutdown|format|config)/i.test(t.name)) {
        expect(t.write, `${t.name} looks destructive but is not marked write`).toBe(true);
      }
    }
    expect(TOOL_DEFS.filter((t) => t.write).map((t) => t.name)).toEqual(['hd_reboot']);
  });
});

describe('readonly enforcement', () => {
  it('hides hd_reboot when the device config is readonly', () => {
    expect(visibleTools({ ...cfg, readOnly: true })).toEqual([
      'hd_device_info', 'hd_system_info', 'hd_storage_checks',
      'hd_input_channels', 'hd_channel_status', 'hd_network_interfaces',
    ]);
  });

  it('shows hd_reboot when not readonly', () => {
    expect(visibleTools(cfg)).toHaveLength(7);
  });

  it('refuses to run hd_reboot in readonly mode even if called directly', async () => {
    await expect(runTool('hd_reboot', { confirmed: true }, { ...cfg, readOnly: true }))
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

  it('hd_storage_checks -> /Storage/checks', async () => {
    await runTool('hd_storage_checks', {}, cfg);
    expect(lastGet()![1]).toBe('/Storage/checks');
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

// Verified live on the operator's NVR (V4.90.310, admin account): both paths
// answer 403, which broke the tools. Documented as limitation 3.4.
describe('permission-gated endpoints', () => {
  const forbidden = () => Object.assign(new Error('Device denied this operation (HTTP 403).'), { code: 'FORBIDDEN' });

  it('hd_storage_checks explains that disk space is not readable', async () => {
    vi.mocked(isapiGet).mockRejectedValue(forbidden());
    const err = await runTool('hd_storage_checks', {}, cfg).catch((e) => e as Error);
    expect((err as Error).message).toContain('403');
    // Must not silently look like "there are no disks".
    expect((err as Error).message).toContain('NOT readable');
  });

  it('hd_storage_checks rethrows non-permission errors untouched', async () => {
    vi.mocked(isapiGet).mockRejectedValue(Object.assign(new Error('boom'), { code: 'NETWORK' }));
    const err = await runTool('hd_storage_checks', {}, cfg).catch((e) => e as Error);
    expect((err as Error).message).toBe('boom');
  });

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
