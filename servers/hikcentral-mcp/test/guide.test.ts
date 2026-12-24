import { describe, expect, it } from 'vitest';
import { guide, guidePuerta, guideSalud, type Guide, type GuideReader } from '../src/guide.js';

// Fixtures are the records measured on the lab (2026-12-11). Three rules hold
// for both topics: nothing is invented (a tool that cannot be read or a value
// with no measured translation is reported as such), no action is ever offered
// that is not a call to a tool that already exists, and nothing that identifies
// the site (addresses) is printed.

const HEALTH = {
  status: 'warning',
  summary: '2/16 camaras en linea; 1 grabador(es); 14 caida(s)',
  platform: { product: 'HikCentral Professional', version: 'V3.1.0.0' },
  host: '127.0.0.1',
  profile: 'default',
  recorders: {
    total: 1,
    online: 1,
    offline: 0,
    unknown: 0,
    detail: [
      {
        indexCode: '47',
        name: '192.168.10.164',
        ip: '192.168.10.164',
        modelAndSerial: 'DS-7616NXI-K2/16P/VPro1620260314CCRRGR7399999WC',
        state: 'online',
      },
    ],
  },
  cameras: {
    total: 16,
    online: 2,
    offline: 14,
    unknown: 0,
    pageSize: 200,
    offline_cameras: [{ indexCode: '322', name: 'Camera 01', recorder: '47', region: '16', state: 'offline' }],
  },
  storage: {
    disk_telemetry: 'unavailable_on_this_gateway',
    record_servers: 0,
    local_disk_recorders: ['192.168.10.164'],
    see_also: 'hd_storage_checks (hikdevice server) for local disk space',
  },
  findings: [
    { severity: 'warning', code: 'CAMERAS_OFFLINE', message: '14 of 16 cameras offline.', drill_into: 'hc_camera_list' },
    { severity: 'info', code: 'NO_DISK_TELEMETRY', message: 'This gateway cannot report disk space.', drill_into: 'hd_storage_checks' },
  ],
  degraded: [],
  hint: 'status 1 = online, 2 = OFFLINE',
};

const DOORS = [
  { doorIndexCode: '341', acsDevIndexCode: '48', regionIndexCode: '15', doorNo: '4', doorName: 'acs1_Door_1', doorState: 4, doorOutState: -1 },
];
const ACS_DEVS = {
  total: 1,
  count: 1,
  rows: [
    {
      acsDevIndexCode: '48',
      acsDevName: 'acs1',
      acsDevIp: '192.168.10.166',
      acsDevPort: '8000',
      treatyType: 'hiksdk_net',
      acsDevCode: 'DS-K1T342MFWX-E120260128V044800ENFW4685808',
      status: 2,
    },
  ],
};
const NO_GROUPS = { total: 0, count: 0, rows: [] };
const NO_PERSONS = { total: 0, count: 0, rows: [] };

function reader(records: Record<string, unknown>): { read: GuideReader; calls: string[] } {
  const calls: string[] = [];
  const read: GuideReader = async (_label, call) => {
    calls.push(call.tool);
    return call.tool in records
      ? { data: records[call.tool] }
      : { degraded: { section: 'x', path: call.tool, code: 217, meaning: 'not in this fixture' } };
  };
  return { read, calls };
}

const byId = (g: Guide, id: string) => g.checks.find((c) => c.id === id)!;
const fixOf = (g: Guide, id: string) => {
  const fix = byId(g, id).fix;
  return fix ? { tool: fix.tool, args: fix.args } : null;
};

describe('guide salud', () => {
  it('reports the lab as it is: 14 cameras down, one recorder up, no disk telemetry', async () => {
    const { read } = reader({ hc_site_health: HEALTH });
    const g = await guideSalud(read, () => null);

    expect(g.topic).toBe('salud');
    expect(g.verdict).toBe('bloqueado');
    expect(byId(g, 'platform').state).toBe('ok');
    expect(byId(g, 'recorders').state).toBe('ok');
    expect(byId(g, 'cameras').state).toBe('fail');
    expect(byId(g, 'cameras').now).toContain('14 caída(s)');
    expect(byId(g, 'disk').state).toBe('unknown');
    expect(byId(g, 'disk').cannotFix).toContain('hd_storage_checks');
  });

  it('never offers an action: the gateway cannot repair a camera or a disk', async () => {
    const { read } = reader({ hc_site_health: HEALTH });
    const g = await guideSalud(read, () => null);

    expect(g.checks.every((c) => !c.fix)).toBe(true);
    expect(g.canDo).toEqual([]);
  });

  it('is happy when everything the gateway can see is up', async () => {
    const { read } = reader({
      hc_site_health: {
        ...HEALTH,
        cameras: { ...HEALTH.cameras, online: 16, offline: 0, offline_cameras: [] },
        findings: [],
      },
    });
    const g = await guideSalud(read, () => null);

    expect(g.verdict).toBe('correcto');
    expect(byId(g, 'cameras').state).toBe('ok');
    expect(g.canDo).toEqual([]);
  });

  it('never prints an address, only counts', async () => {
    const { read } = reader({ hc_site_health: HEALTH });
    const g = await guideSalud(read, () => null);

    const serialized = JSON.stringify(g);
    expect(serialized).not.toContain('192.168.10.164');
    expect(serialized).not.toContain('127.0.0.1');
    expect(g.checks.every((c) => !c.now.includes('undefined') && !c.now.includes('[object'))).toBe(true);
  });

  it('reports sin_datos when the site cannot be read at all', async () => {
    const { read } = reader({});
    const g = await guideSalud(read, () => null);

    expect(g.verdict).toBe('sin_datos');
    expect(g.degraded).toHaveLength(1);
  });

  it('surfaces the endpoints hc_site_health could not read, instead of an empty list', async () => {
    const { read } = reader({
      hc_site_health: { ...HEALTH, degraded: [{ endpoint: '/api/resource/v1/cameras', error: 'timeout' }] },
    });
    const g = await guideSalud(read, () => null);

    expect(g.degraded).toHaveLength(1);
    expect(g.degraded[0].path).toBe('/api/resource/v1/cameras');
  });

  it('reads only hc_site_health', async () => {
    const { read, calls } = reader({ hc_site_health: HEALTH });
    await guideSalud(read, () => null);

    expect(calls).toEqual(['hc_site_health']);
  });
});

describe('guide puerta', () => {
  const lab = {
    hc_door_list: DOORS,
    hc_acs_devices: ACS_DEVS,
    hc_acs_groups: NO_GROUPS,
    hc_acs_persons: NO_PERSONS,
  };

  it('says the lab door cannot work: terminal down, no access level, no person', async () => {
    const { read } = reader(lab);
    const g = await guidePuerta(read);

    expect(g.topic).toBe('puerta');
    expect(g.verdict).toBe('bloqueado');
    expect(byId(g, 'doors').state).toBe('ok');
    expect(byId(g, 'terminal_state').state).toBe('fail');
    expect(byId(g, 'access_levels').state).toBe('fail');
    expect(byId(g, 'persons').state).toBe('fail');
    expect(byId(g, 'door_control').state).toBe('warn');
    expect(fixOf(g, 'door_control')).toBeNull();
    expect(g.canDo).toEqual([]);
  });

  it('shows the raw doorState without inventing a translation', async () => {
    const { read } = reader(lab);
    const g = await guidePuerta(read);

    expect(byId(g, 'door_state').state).toBe('unknown');
    expect(byId(g, 'door_state').now).toContain('doorState 4');
    expect(byId(g, 'door_state').now).toContain('sin traducción medida');
  });

  it('offers the door action only when the terminal is online, with a measured call', async () => {
    const { read } = reader({
      hc_door_list: DOORS,
      hc_acs_devices: { ...ACS_DEVS, rows: [{ ...ACS_DEVS.rows[0], status: 1 }] },
      hc_acs_groups: { total: 1, count: 1, rows: [{ privilegeGroupId: '1' }] },
      hc_acs_persons: { total: 1, count: 1, rows: [{ personId: '7' }] },
    });
    const g = await guidePuerta(read);

    expect(g.verdict).toBe('correcto');
    expect(byId(g, 'door_control').state).toBe('ok');
    expect(fixOf(g, 'door_control')).toEqual({
      tool: 'hc_door_control',
      args: { doorIndexCodes: ['341'], controlType: 2, controlDirection: 0, confirmed: true, dry_run: false },
    });
    expect(g.canDo).toHaveLength(1);
    expect(g.canDo[0]).toContain('hc_door_control');
  });

  it('points at the measured UI sections instead of inventing labels', async () => {
    const { read } = reader(lab);
    const g = await guidePuerta(read);

    expect(byId(g, 'access_levels').where).toContain('s_menu_baseacs_access_level_manager');
    expect(byId(g, 'persons').where).toContain('s_menu_platform_person_list');
    expect(byId(g, 'doors').where).toContain('s_menu_devrsc_resource_access_device');
  });

  it('never prints an address', async () => {
    const { read } = reader(lab);
    const g = await guidePuerta(read);

    expect(JSON.stringify(g)).not.toContain('192.168.10.166');
    expect(g.checks.every((c) => !c.now.includes('undefined') && !c.now.includes('[object'))).toBe(true);
  });

  it('reports sin_datos when nothing can be read', async () => {
    const { read } = reader({});
    const g = await guidePuerta(read);

    expect(g.verdict).toBe('sin_datos');
    expect(g.degraded).toHaveLength(4);
    expect(g.canDo).toEqual([]);
  });

  it('reads the four access-control tools, in order', async () => {
    const { read, calls } = reader(lab);
    await guidePuerta(read);

    expect(calls).toEqual(['hc_door_list', 'hc_acs_devices', 'hc_acs_groups', 'hc_acs_persons']);
  });
});

describe('guide dispatcher', () => {
  it('routes each topic to its guide', async () => {
    const { read } = reader({ hc_site_health: HEALTH });
    expect((await guide('salud', read, () => null)).topic).toBe('salud');
  });

  it('refuses an unknown topic instead of guessing', async () => {
    const { read } = reader({});
    await expect(guide('nada' as never, read)).rejects.toThrow(/unknown topic/);
  });
});
