import { describe, expect, it } from 'vitest';
import { guideSalud, readBaseline, type Guide, type GuideReader } from '../src/guide.js';

// The baseline is the file `pnpm health baseline` writes: an NVR with nothing
// plugged into its PoE ports reports every channel offline, and that is not a
// fault. The gateway cannot map its cameras to recorder channels, so the guide
// says "probably the same, confirm it" instead of crying wolf.

const health = (offline: number, online = 1) => ({
  status: 'warning',
  platform: { product: 'HikCentral Professional', version: 'V3.1.0.0' },
  recorders: { total: 1, online: 1, offline: 0, unknown: 0, detail: [] },
  cameras: { total: offline + online, online, offline, unknown: 0, pageSize: 200, offline_cameras: [] },
  storage: {
    disk_telemetry: 'unavailable_on_this_gateway',
    record_servers: 0,
    local_disk_recorders: ['192.168.10.164'],
    see_also: 'hd_storage_checks (hikdevice server) for local disk space',
  },
  findings: [],
  degraded: [],
});

const reader = (data: unknown): GuideReader => async () => ({ data });
const byId = (g: Guide, id: string) => g.checks.find((c) => c.id === id)!;
const baseline = (channels: number) => () => ({ devices: [{ name: 'nvr', channels }], total: channels });

describe('guide salud: expected-offline baseline', () => {
  it('downgrades the cameras check when the baseline covers the offline ones', async () => {
    const g = await guideSalud(reader(health(14)), baseline(15));

    expect(byId(g, 'cameras').state).toBe('warn');
    expect(byId(g, 'cameras').now).toContain('15 canal(es) marcados como esperados offline');
    expect(byId(g, 'expected_offline_baseline').state).toBe('ok');
    expect(byId(g, 'expected_offline_baseline').now).toContain('nvr (15)');
    expect(g.verdict).toBe('incompleto');
    expect(g.canDo).toEqual([]);
  });

  it('keeps the failure when more cameras are down than the baseline expects', async () => {
    const g = await guideSalud(reader(health(14)), baseline(5));

    expect(byId(g, 'cameras').state).toBe('fail');
    expect(g.verdict).toBe('bloqueado');
  });

  it('says the baseline cannot be read when there is none', async () => {
    const g = await guideSalud(reader(health(14)), () => null);

    expect(byId(g, 'expected_offline_baseline').state).toBe('unknown');
    expect(byId(g, 'cameras').state).toBe('fail');
  });

  it('never prints an address', async () => {
    const g = await guideSalud(reader(health(14)), baseline(15));

    expect(JSON.stringify(g)).not.toContain('192.168.10.164');
  });

  it('reads the real baseline file without throwing', () => {
    const b = readBaseline();

    expect(b === null || b.total >= 0).toBe(true);
  });
});
