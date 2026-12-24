import { describe, expect, it } from 'vitest';
import { guideHa, type Guide, type GuideReader } from '../src/guide.js';

// High availability is the one topic that must NOT offer a fix: IsConfigured,
// HotStandbyType and Type are curated fields of hot_spare_config, but writing
// any of them without a paired standby server leaves the platform waiting for a
// node that does not exist. The guide explains and stops there. Records are the
// ones measured on the lab (2026-12-11, HikCentral Professional V3.1.0.0).

const offsite = (filled: boolean) => ({
  VirtualIP: filled ? '10.0.0.5' : '',
  ProductionCenter: { VMSPrimaryServerIP: filled ? '10.0.0.6' : '', VMSStandbyServerIP: filled ? '10.0.0.7' : '' },
  DisasterRecoveryCenter: { VMSServerIP: filled ? '10.0.0.8' : '' },
  CurrentRunServerType: -1,
});

const CFG_OFF = {
  SystemHotSpare: {
    IsConfigured: 0,
    HotStandbyType: 0,
    OffSiteHotStandby: offsite(false),
    Type: 0,
    PlatName: 'MiniHikcentral',
    IPAddressList: { IPAddress: ['192.168.10.11'] },
  },
};
const CFG_ON = { SystemHotSpare: { ...CFG_OFF.SystemHotSpare, IsConfigured: 1, OffSiteHotStandby: offsite(true) } };
const CFG_ON_HALF = {
  SystemHotSpare: { ...CFG_OFF.SystemHotSpare, IsConfigured: 1, OffSiteHotStandby: offsite(false) },
};

const STATUS = {
  SystemHotSpare: {
    Type: 0,
    PlatName: 'MiniHikcentral',
    IPAddressList: { IPAddress: '192.168.10.11' },
    BootupTime: '2026-12-11T14:52:09-06:00',
  },
};

const node = (id: number, anomaly: number) => ({
  BackupInfo: { NodeID: 0 },
  BaseInfo: {
    AbnormalErrorCode: anomaly,
    ID: id,
    IP: '',
    Name: `HikCentral Professional ${id}`,
    NodeStatus: 2,
    NodeType: 0,
    OnlineIdentification: '',
    Port: 8208,
    ServiceHttpsPort: 443,
  },
});
const NODES_ONE = { NodeList: { ClusterNode: [node(0, 0)], TotalNum: 1 } };
const NODES_TWO = { NodeList: { ClusterNode: [node(0, 0), node(1, 0)], TotalNum: 2 } };
const NODES_BROKEN = { NodeList: { ClusterNode: [node(0, 5)], TotalNum: 1 } };

const NVR_NONE = { HotSpareList: { TotalNum: 0, PageIndex: -1, PageSize: -1 } };
const NVR_ONE = { HotSpareList: { TotalNum: 1, PageIndex: -1, PageSize: -1 } };

const all = (cfg: unknown, nodes: unknown, nvr: unknown) => ({
  'SystemConfig/HotSpareConfig': cfg,
  'Status/SystemHotSpare': STATUS,
  'ClusterNodeManagement/ClusterNode': nodes,
  'BaseVideo/V0/HotSpare': nvr,
});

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

const byId = (g: Guide, id: string) => g.checks.find((c) => c.id === id)!;

describe('guide ha', () => {
  it('says a single server has no high availability and offers no fix', async () => {
    const { read } = reader(all(CFG_OFF, NODES_ONE, NVR_NONE));
    const g = await guideHa(read);

    expect(g.topic).toBe('ha');
    expect(g.verdict).toBe('incompleto');
    expect(byId(g, 'ha_configured').state).toBe('warn');
    expect(byId(g, 'ha_nodes').state).toBe('warn');
    expect(byId(g, 'ha_nvr').state).toBe('warn');
    expect(byId(g, 'ha_offsite').state).toBe('ok');
    expect(g.canDo).toEqual([]);
    expect(g.checks.every((c) => !c.fix)).toBe(true);
    expect(g.cannotDo.join(' ')).toContain('IsConfigured');
  });

  it('never proposes a hot spare field, not even the curated ones', async () => {
    const { read } = reader(all(CFG_OFF, NODES_ONE, NVR_NONE));
    const g = await guideHa(read);

    const serialized = JSON.stringify(g);
    expect(serialized).not.toContain('setting_set');
    expect(serialized).not.toContain('hot_spare_config');
    expect(serialized).not.toContain('needsPhrase');
    expect(g.checks.every((c) => !c.fix)).toBe(true);
    expect(g.canDo).toEqual([]);
  });

  it('breaks the verdict when a service node reports an anomaly', async () => {
    const { read } = reader(all(CFG_ON, NODES_BROKEN, NVR_ONE));
    const g = await guideHa(read);

    expect(g.verdict).toBe('bloqueado');
    expect(byId(g, 'ha_nodes').state).toBe('fail');
    expect(g.summary).toContain('Nodos del clúster de servicios');
    expect(byId(g, 'ha_nodes').where).toContain('/distribution/topologyGraph');
  });

  it('warns when the standby cluster is configured but its addresses are missing', async () => {
    const { read } = reader(all(CFG_ON_HALF, NODES_TWO, NVR_ONE));
    const g = await guideHa(read);

    expect(byId(g, 'ha_offsite').state).toBe('warn');
    expect(byId(g, 'ha_offsite').now).toContain('faltan:');
    expect(g.verdict).toBe('incompleto');
  });

  it('is correct when the cluster, its addresses, the nodes and the NVR spare are all there', async () => {
    const { read } = reader(all(CFG_ON, NODES_TWO, NVR_ONE));
    const g = await guideHa(read);

    expect(g.verdict).toBe('correcto');
    expect(g.canDo).toEqual([]);
    expect(g.nextSteps.length).toBeGreaterThan(0);
  });

  it('never prints an IP address, only whether it is set', async () => {
    const { read } = reader(all(CFG_ON, NODES_TWO, NVR_ONE));
    const g = await guideHa(read);

    const nows = g.checks.map((c) => c.now).join(' | ');
    expect(nows).not.toContain('192.168.10.11');
    expect(nows).not.toContain('10.0.0.');
    expect(g.checks.every((c) => !c.now.includes('undefined') && !c.now.includes('[object'))).toBe(true);
  });

  it('reports sin_datos when nothing can be read', async () => {
    const { read } = reader({});
    const g = await guideHa(read);

    expect(g.verdict).toBe('sin_datos');
    expect(g.degraded).toHaveLength(4);
    expect(g.canDo).toEqual([]);
  });

  it('reads only the four measured routes, in order', async () => {
    const { read, paths } = reader(all(CFG_OFF, NODES_ONE, NVR_NONE));
    await guideHa(read);

    expect(paths).toEqual([
      'Platform/V0/SystemConfig/HotSpareConfig',
      'Platform/V0/Status/SystemHotSpare',
      'Platform/V0/ResourceCluster/ClusterNodeManagement/ClusterNode',
      'BaseVideo/V0/HotSpare',
    ]);
  });
});
