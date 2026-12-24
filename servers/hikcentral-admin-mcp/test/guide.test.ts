import { describe, expect, it } from 'vitest';
import { guideWan, type GuideReader } from '../src/guide.js';

// The guide is pure interpretation over what the platform answers: it reads
// through the injected reader, never writes, and every fix it prints is an
// hca_write call the user still has to confirm. The records below are the ones
// measured on the lab (2026-12-11, HikCentral Professional V3.1.0.0).

const WAN_OFF = {
  WanAccess: {
    Enable: 0,
    IPAddress: '',
    IsRSMModify: 0,
    WanPortGroupList: Array.from({ length: 9 }, (_, i) => ({ ID: i + 1 })),
  },
};
const WAN_ON = {
  WanAccess: { Enable: 1, IPAddress: '203.0.113.7', IsRSMModify: 0, WanPortGroupList: [{ ID: 1 }] },
};
const ACCESS = {
  AccessTypeConfig: {
    SecurityRequirement: 1,
    SSLIPOrDomain: '',
    CretExpired: 0,
    DefaultIPOrDomain: [{ IPOrDomain: '192.168.10.10', Status: 1 }],
    AccessType: 'https',
  },
};
const OPENAPI = {
  OpenAPISettings: { Enable: 1, InstallType: 0, Address: '127.0.0.1', ManagerPort: 6208, PartnerUserIDs: '1' },
};
const ISUP = { ISUPAccessType: { Type: 0, IsSupport: 1 } };

const ALL = {
  'SystemConfig/WanAccess': WAN_OFF,
  'SystemConfig/AccessTypeConfig': ACCESS,
  'Open/OpenAPISettings': OPENAPI,
  'SystemConfig/ISUPAccessType': ISUP,
};

function reader(records: Record<string, unknown>): { read: GuideReader; paths: string[] } {
  const paths: string[] = [];
  const read: GuideReader = async (_label, path) => {
    paths.push(path);
    const hit = Object.entries(records).find(([route]) => path.includes(route));
    return hit
      ? { data: hit[1] }
      : { degraded: { section: 'x', path, code: 217, meaning: 'this route does not accept MT=GET' } };
  };
  return { read, paths };
}

describe('guide wan', () => {
  it('says the remote access is blocked and offers the exact gated fix', async () => {
    const { read } = reader(ALL);
    const g = await guideWan(read);

    expect(g.what).toBe('guia');
    expect(g.topic).toBe('wan');
    expect(g.verdict).toBe('bloqueado');
    expect(g.summary).toContain('bloqueado');

    const enable = g.checks.find((c) => c.id === 'wan_enable')!;
    expect(enable.state).toBe('fail');
    expect(enable.now).toBe('desactivado');
    expect(enable.fix).toEqual({
      tool: 'hca_write',
      args: { action: 'setting_set', setting: 'wan_access', fields: { Enable: 1 }, confirmed: true, dry_run: false },
      needsPhrase: 'CAMBIA wan_access',
    });

    const ip = g.checks.find((c) => c.id === 'wan_ip')!;
    expect(ip.state).toBe('fail');
    expect(ip.fix).toBeNull();
    expect(ip.cannotFix).toContain('IPAddress');

    expect(g.canDo).toHaveLength(1);
    expect(g.canDo[0]).toContain('CAMBIA wan_access');
    expect(g.cannotDo.some((x) => x.includes('IPAddress'))).toBe(true);
    expect(g.nextSteps.length).toBeGreaterThan(0);
  });

  it('never proposes a field hca_write does not curate', async () => {
    const { read } = reader(ALL);
    const g = await guideWan(read);
    for (const c of g.checks) {
      if (!c.fix) continue;
      expect(c.fix.tool).toBe('hca_write');
      expect(c.fix.args.action).toBe('setting_set');
      expect(c.fix.args.dry_run).toBe(false);
    }
    expect(g.checks.find((c) => c.id === 'wan_ip')!.fix).toBeNull();
    expect(g.checks.find((c) => c.id === 'lan_ports')!.fix).toBeNull();
  });

  it('translates every check: no raw code without words, no placeholders', async () => {
    const { read } = reader(ALL);
    const g = await guideWan(read);
    for (const c of g.checks) {
      expect(c.what.length).toBeGreaterThan(0);
      expect(c.means.length).toBeGreaterThan(0);
      expect(c.where.length).toBeGreaterThan(0);
      expect(c.now).not.toContain('undefined');
      expect(c.now).not.toContain('[object');
    }
  });

  it('reports the unreadable LAN ports honestly instead of inventing a value', async () => {
    const { read } = reader(ALL);
    const g = await guideWan(read);
    const ports = g.checks.find((c) => c.id === 'lan_ports')!;
    expect(ports.state).toBe('unknown');
    expect(ports.now).toBe('no se puede leer');
    expect(ports.cannotFix).toContain('217');
  });

  it('is verde when everything readable is right, and warns about the loopback API', async () => {
    const { read } = reader({ ...ALL, 'SystemConfig/WanAccess': WAN_ON });
    const g = await guideWan(read);
    expect(g.verdict).toBe('incompleto'); // OpenAPI listens on 127.0.0.1
    const api = g.checks.find((c) => c.id === 'openapi')!;
    expect(api.state).toBe('warn');
    expect(api.now).toContain('loopback');
    expect(g.checks.find((c) => c.id === 'wan_enable')!.state).toBe('ok');
  });

  it('degrades the whole guide when WAN cannot be read', async () => {
    const { read } = reader({ 'SystemConfig/AccessTypeConfig': ACCESS });
    const g = await guideWan(read);
    expect(g.verdict).toBe('sin_datos');
    expect(g.degraded.length).toBeGreaterThan(0);
    expect(g.degraded[0].code).toBe(217);
    expect(g.checks.find((c) => c.id === 'wan_enable')!.state).toBe('unknown');
    expect(g.canDo).toHaveLength(0);
  });

  it('only reads: it asks for the four settings and nothing else', async () => {
    const { read, paths } = reader(ALL);
    await guideWan(read);
    expect(paths).toEqual([
      'Platform/V1/SystemConfig/WanAccess',
      'Platform/V0/SystemConfig/AccessTypeConfig',
      'Platform/V0/SystemConfig/Open/OpenAPISettings',
      'Platform/V0/SystemConfig/ISUPAccessType',
    ]);
  });
});
