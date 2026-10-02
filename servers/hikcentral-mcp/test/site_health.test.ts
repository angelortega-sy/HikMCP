import { describe, expect, it, vi } from 'vitest';
import { runTool, TOOL_DEFS } from '../src/tools.js';
import type { HcConfig } from '@hikmcp/shared';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost, hcPostPaged } from '@hikmcp/shared';

const dummyCfg: HcConfig = { host: 'https://gw.example', appKey: 'k', appSecret: 's' };

// Captured live from HikCentral Professional V3.1.0.0. The important detail:
// `status` is 1 for the one camera that is up and 2 for the fifteen that are
// down. The vendor's openapi-api.yaml documents "0-unknown, 1-online,
// 2-offline" for this field, and ISAPI independently reports 1 online / 15
// offline on the same physical recorder, so the two sources agree.
const LIVE_VERSION = { produceName: 'HikCentral Professional', softVersion: 'V3.1.0.0' };
const LIVE_DEVICES = [
  {
    encodeDevIndexCode: '30', encodeDevName: 'Chihuahua', encodeDevIp: '192.168.10.164',
    encodeDevPort: '8000', encodeDevCode: 'DS-7616NXI-K2/16P/VPro1620260314CCRRGR7399999WC',
    treatyType: 'hiksdk_net', status: 1, isSupportWakeUp: 0, wakeUpStatus: -1, pictureStorePosType: 0,
  },
];
const LIVE_CAMERAS = [
  { cameraIndexCode: '193', cameraName: 'Camara de conteo', encodeDevIndexCode: '30', regionIndexCode: '3', siteIndexCode: '0', recordType: '0', status: 1 },
  { cameraIndexCode: '178', cameraName: 'Camera 01', encodeDevIndexCode: '30', regionIndexCode: '3', siteIndexCode: '0', recordType: '0', status: 2 },
  { cameraIndexCode: '179', cameraName: 'IPCamera 02', encodeDevIndexCode: '30', regionIndexCode: '3', siteIndexCode: '0', recordType: '0', status: 2 },
  { cameraIndexCode: '180', cameraName: 'IPCamera 03', encodeDevIndexCode: '30', regionIndexCode: '3', siteIndexCode: '0', recordType: '0', status: 2 },
];

/** Per-path table. Pass an Error to make that endpoint fail, as a 403 does. */
function mockGateway(overrides: Record<string, unknown | Error> = {}) {
  const table: Record<string, unknown> = {
    '/api/common/v1/version': LIVE_VERSION,
    '/api/resource/v1/encodeDevice/encodeDeviceList': LIVE_DEVICES,
    '/api/resource/v1/cameras': LIVE_CAMERAS,
    '/api/resource/v1/recordServer/recordServerList': [],
    ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => !(v instanceof Error))),
  };
  vi.mocked(hcPost).mockImplementation(async (_c: unknown, path: string) => {
    const v = overrides[path] ?? table[path];
    if (v instanceof Error) throw v;
    if (!(path in table)) throw new Error(`unmocked: ${path}`);
    return v;
  });
  vi.mocked(hcPostPaged).mockImplementation(async (_c: HcConfig, path: string) => {
    const v = overrides[path] ?? table[path];
    if (v instanceof Error) throw v;
    if (!(path in table)) throw new Error(`unmocked: ${path}`);
    return v as unknown[];
  });
}

type OfflineCamera = { index: string; name: string; state: string; region?: string | null };
type Health = {
  status: string;
  summary: string;
  host: string;
  profile?: string;
  platform: { product: string; version: string } | null;
  findings: { severity: string; code: string; message: string; drill_into?: string; [k: string]: unknown }[];
  recorders: { total: number; online: number; offline: number; unknown: number; detail: { ip: string | null; state: string }[] };
  cameras: { total: number; online: number; offline: number; unknown: number; offline_cameras?: OfflineCamera[]; truncated?: boolean };
  storage: { disk_telemetry: string; record_servers: number; local_disk_recorders: (string | null)[]; see_also?: string };
  degraded: { endpoint: string; error: string }[];
  hint: string;
};

const codes = (h: Health) => h.findings.map((f) => f.code);
const severityOf = (h: Health, code: string) => h.findings.find((f) => f.code === code)?.severity;

describe('hc_site_health: the composed answer', () => {
  it('reads the four endpoints it needs and nothing else', async () => {
    mockGateway();
    await runTool('hc_site_health', {}, dummyCfg);
    const paths = [...vi.mocked(hcPost).mock.calls, ...vi.mocked(hcPostPaged).mock.calls]
      .map((c) => c[1] as string)
      .sort();
    expect(paths).toEqual([
      '/api/common/v1/version',
      '/api/resource/v1/cameras',
      '/api/resource/v1/encodeDevice/encodeDeviceList',
      '/api/resource/v1/recordServer/recordServerList',
    ]);
  });

  it('is a read tool, so HIKCENTRAL_READONLY never blocks it', () => {
    // toMatchObject, not toEqual: the entry also carries the catalogue
    // description (moved into TOOL_DEFS on 2026-10-02) and this test is only
    // about the read/write flag.
    expect(TOOL_DEFS.find((t) => t.name === 'hc_site_health')).toMatchObject({ name: 'hc_site_health', write: false });
  });

  it('identifies the platform it is reporting on', async () => {
    mockGateway();
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.platform).toEqual({ product: 'HikCentral Professional', version: 'V3.1.0.0' });
    expect(h.host).toBe('https://gw.example');
  });

  it('reports a healthy site as ok', async () => {
    mockGateway({
      '/api/resource/v1/cameras': [LIVE_CAMERAS[0]],
      '/api/resource/v1/recordServer/recordServerList': [{ serverIndexCode: '1' }],
    });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.status).toBe('ok');
    expect(codes(h)).toEqual([]);
  });

  it('summarises in one line what the four tools would say separately', async () => {
    mockGateway();
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.summary).toBe('1/4 camaras en linea; 1 grabador(es); 3 caida(s)');
  });
});

describe('hc_site_health: status 2 means OFFLINE', () => {
  // This is the whole reason the tool needs its own tests. `status === 1 ?
  // 'online' : 'offline'` inverts on every camera that is down, and
  // `status >= 1` calls all four cameras online. Both are one-character
  // mistakes that produce a confidently wrong answer.
  it('counts the fifteen status-2 cameras as offline', async () => {
    mockGateway();
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.cameras).toMatchObject({ total: 4, online: 1, offline: 3, unknown: 0 });
  });

  it('does not treat a higher status number as better', async () => {
    // Sanity check of the inverse: if the mapping were `>= 1` these would be 4 online.
    mockGateway();
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.cameras.online).toBeLessThan(h.cameras.total);
  });

  it('applies the same mapping to recorders', async () => {
    mockGateway({ '/api/resource/v1/encodeDevice/encodeDeviceList': [{ ...LIVE_DEVICES[0], status: 2 }] });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.recorders).toMatchObject({ total: 1, online: 0, offline: 1 });
  });

  it('treats status 0 as unknown, never as offline', async () => {
    // 0 is "unknown" in the vendor's own enum. Calling it offline would
    // invent an outage the gateway never claimed. Both cameras are 0 here, so
    // any CAMERAS_OFFLINE finding is proof the mapping is wrong.
    mockGateway({
      '/api/resource/v1/cameras': [
        { ...LIVE_CAMERAS[0], status: 0 },
        { ...LIVE_CAMERAS[1], status: 0 },
      ],
    });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.cameras).toMatchObject({ total: 2, online: 0, offline: 0, unknown: 2 });
    expect(codes(h)).toContain('CAMERA_STATUS_UNKNOWN');
    expect(codes(h)).not.toContain('CAMERAS_OFFLINE');
    expect(severityOf(h, 'CAMERA_STATUS_UNKNOWN')).toBe('info');
  });

  it('treats a missing status as unknown', async () => {
    const { status: _drop, ...noStatus } = LIVE_CAMERAS[0];
    mockGateway({ '/api/resource/v1/cameras': [noStatus] });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.cameras.unknown).toBe(1);
    expect(codes(h)).not.toContain('CAMERAS_OFFLINE');
  });

  it('accepts a stringified status, because XML-ish backends do that', async () => {
    mockGateway({ '/api/resource/v1/cameras': [{ ...LIVE_CAMERAS[0], status: '2' }] });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.cameras.offline).toBe(1);
  });
});

describe('hc_site_health: partial failures stay visible', () => {
  const forbidden = () => Object.assign(new Error('Gateway returned code 4 (no permission).'), { code: 'FORBIDDEN' });

  it('never turns a denied camera list into "no cameras"', async () => {
    // The worst failure this tool could have: a 403 read as an empty site.
    mockGateway({ '/api/resource/v1/cameras': forbidden() });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(codes(h)).toContain('CAMERAS_UNREPORTED');
    expect(codes(h)).not.toContain('NO_CAMERAS');
    expect(codes(h)).not.toContain('CAMERAS_OFFLINE');
    expect(h.cameras.total).toBe(0);
    expect(h.status).toBe('critical');
  });

  it('never turns a denied device list into "no recorders"', async () => {
    mockGateway({ '/api/resource/v1/encodeDevice/encodeDeviceList': forbidden() });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(codes(h)).toContain('RECORDERS_UNREPORTED');
    expect(codes(h)).not.toContain('NO_RECORDERS');
  });

  it('keeps reporting the endpoints that did answer', async () => {
    mockGateway({ '/api/resource/v1/cameras': forbidden() });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.degraded.map((d) => d.endpoint)).toEqual(['/api/resource/v1/cameras']);
    expect(h.platform?.version).toBe('V3.1.0.0');
    expect(h.recorders.total).toBe(1);
    expect(h.summary).toContain('cameras no reportadas');
  });

  it('does not throw when every endpoint fails', async () => {
    mockGateway({
      '/api/common/v1/version': forbidden(),
      '/api/resource/v1/cameras': forbidden(),
      '/api/resource/v1/encodeDevice/encodeDeviceList': forbidden(),
      '/api/resource/v1/recordServer/recordServerList': forbidden(),
    });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.degraded).toHaveLength(4);
    expect(h.platform).toBeNull();
    expect(codes(h)).toContain('PLATFORM_UNREPORTED');
    expect(h.status).toBe('critical');
  });

  it('flags an empty recorder list as critical', async () => {
    mockGateway({ '/api/resource/v1/encodeDevice/encodeDeviceList': [] });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(codes(h)).toContain('NO_RECORDERS');
    expect(h.status).toBe('critical');
  });

  it('flags an empty camera list as critical', async () => {
    mockGateway({ '/api/resource/v1/cameras': [] });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(codes(h)).toContain('NO_CAMERAS');
    expect(severityOf(h, 'NO_CAMERAS')).toBe('critical');
  });
});

describe('hc_site_health: the gap it cannot close', () => {
  it('says out loud that the gateway cannot see local disk space', async () => {
    // Verified live: recordServerList returns [] on an NVR with a local disk,
    // and it is the only way the OpenAPI exposes storage at all.
    mockGateway();
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    const f = h.findings.find((x) => x.code === 'NO_DISK_TELEMETRY');
    expect(f).toBeDefined();
    expect(f?.drill_into).toBe('hd_storage_checks');
    expect(f?.message).toMatch(/local disk/i);
  });

  it('hands over the recorder IPs so the other server can be pointed at them', async () => {
    mockGateway();
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.storage.local_disk_recorders).toEqual(['192.168.10.164']);
    expect(h.storage.disk_telemetry).toBe('unavailable_on_this_gateway');
  });

  it('explains WHY it is blind, instead of leaving an absence to infer', async () => {
    mockGateway();
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    const f = h.findings.find((x) => x.code === 'NO_DISK_TELEMETRY');
    expect(f?.why).toMatch(/centralized/i);
  });

  it('keeps it at info level: it is a platform limit, not an outage', async () => {
    mockGateway();
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(severityOf(h, 'NO_DISK_TELEMETRY')).toBe('info');
  });

  it('stays quiet when storage is centralized, because then the answer exists', async () => {
    mockGateway({ '/api/resource/v1/recordServer/recordServerList': [{ serverIndexCode: '1', serverName: 'SAN' }] });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(codes(h)).not.toContain('NO_DISK_TELEMETRY');
    expect(h.storage).toMatchObject({ disk_telemetry: 'centralized_only', record_servers: 1 });
  });

  it('stays quiet when there are no recorders to be blind about', async () => {
    mockGateway({ '/api/resource/v1/encodeDevice/encodeDeviceList': [] });
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(codes(h)).not.toContain('NO_DISK_TELEMETRY');
  });
});

describe('hc_site_health: escalation and truncation', () => {
  it('is a warning when some cameras are down and critical when all are', async () => {
    mockGateway();
    const some = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(severityOf(some, 'CAMERAS_OFFLINE')).toBe('warning');

    mockGateway({ '/api/resource/v1/cameras': [LIVE_CAMERAS[1]] });
    const all = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(severityOf(all, 'CAMERAS_OFFLINE')).toBe('critical');
    expect(all.status).toBe('critical');
  });

  it('names the tool that drills into each finding', async () => {
    mockGateway();
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    for (const f of h.findings) {
      if (f.code === 'NO_DISK_TELEMETRY') continue;
      expect(f.drill_into, `${f.code} has no drill_into`).toBeTruthy();
    }
  });

  it('caps the offline list and says it was capped', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ ...LIVE_CAMERAS[1], cameraIndexCode: String(1000 + i) }));
    mockGateway({ '/api/resource/v1/cameras': many });
    const h = (await runTool('hc_site_health', { maxReportedOffline: 10 }, dummyCfg)) as Health;
    expect(h.cameras.total).toBe(60);
    expect(h.cameras.offline_cameras).toHaveLength(10);
    expect(h.findings.find((f) => f.code === 'CAMERAS_OFFLINE')?.truncated).toBe(true);
  });

  it('warns that a page-filling camera list is a floor, not a count', async () => {
    // Otherwise a 200-camera site reads as "200 cameras" and nobody notices
    // the install is bigger.
    mockGateway({ '/api/resource/v1/cameras': Array.from({ length: 4 }, (_, i) => ({ ...LIVE_CAMERAS[0], cameraIndexCode: String(i) })) });
    const h = (await runTool('hc_site_health', { cameraPageSize: 4 }, dummyCfg)) as Health;
    expect(codes(h)).toContain('CAMERA_LIST_TRUNCATED');
    expect(severityOf(h, 'CAMERA_LIST_TRUNCATED')).toBe('warning');
  });

  it('rejects a page size before opening a socket', async () => {
    mockGateway();
    await expect(runTool('hc_site_health', { cameraPageSize: 0 }, dummyCfg)).rejects.toThrow();
    expect(hcPostPaged).not.toHaveBeenCalled();
  });

  it('does not guess event type ids for hc_event_search', async () => {
    // hc_event_search requires an explicit eventTypes CSV and srcType or the
    // gateway answers code 2. There is no "all events" query, so inventing a
    // list here would make the tool intermittently fail on real installs.
    mockGateway();
    const h = (await runTool('hc_site_health', {}, dummyCfg)) as Health;
    expect(h.hint).toMatch(/hc_event_search/);
    const searched = vi.mocked(hcPost).mock.calls.filter((c) => String(c[1]).includes('eventRecords'));
    expect(searched).toHaveLength(0);
  });
});

// An agent connecting this MCP never reads AGENTS.md, so a bare `status: 2` is
// unreadable: it means OFFLINE here and the OPPOSITE for mobile devices in the
// same manual. These tests pin the translation that removes that trap.
describe('the plain list tools also speak in words, not codes', () => {
  const CAMERAS = [
    { cameraIndexCode: '193', cameraName: 'online one', status: 1 },
    { cameraIndexCode: '178', cameraName: 'fallen one', status: 2 },
    { cameraIndexCode: '179', cameraName: 'strange one', status: 7 },
    { cameraIndexCode: '180', cameraName: 'no status at all' },
  ];
  type Row = { cameraIndexCode: string; cameraName: string; status?: number; state?: string };

  it('hc_camera_list labels every row and keeps the raw status', async () => {
    mockGateway({ '/api/resource/v1/cameras': CAMERAS });
    const rows = (await runTool('hc_camera_list', {}, dummyCfg)) as Row[];
    expect(rows.map((r) => r.state)).toEqual(['online', 'offline', 'unknown', undefined]);
  });

  it('never turns a status it cannot read into "offline"', async () => {
    // The key is present but carries no usable value: say so, do not guess.
    mockGateway({ '/api/resource/v1/cameras': [{ cameraIndexCode: '180', status: undefined }] });
    const rows = (await runTool('hc_camera_list', {}, dummyCfg)) as Row[];
    expect(rows[0].state).toBe('unknown');
  });

  it('does not mutate the raw device value', async () => {
    mockGateway({ '/api/resource/v1/cameras': CAMERAS });
    const rows = (await runTool('hc_camera_list', {}, dummyCfg)) as Row[];
    expect(rows[1].status).toBe(2);
    expect(rows[1].cameraName).toBe('fallen one');
  });

  it('accepts status as a string too, because the gateway is inconsistent', async () => {
    mockGateway({ '/api/resource/v1/cameras': [{ cameraIndexCode: '193', status: '1' }, { cameraIndexCode: '178', status: '2' }] });
    const rows = (await runTool('hc_camera_list', {}, dummyCfg)) as Row[];
    expect(rows.map((r) => r.state)).toEqual(['online', 'offline']);
  });

  it('hc_device_list gets the same treatment, so a recorder that is down says so', async () => {
    mockGateway({
      '/api/resource/v1/encodeDevice/encodeDeviceList': [
        { encodeDevIndexCode: '30', encodeDevName: 'Chihuahua', status: 1 },
        { encodeDevIndexCode: '31', encodeDevName: 'Caido', status: 2 },
      ],
    });
    const rows = (await runTool('hc_device_list', {}, dummyCfg)) as { encodeDevName: string; state: string }[];
    expect(rows.map((r) => r.state)).toEqual(['online', 'offline']);
  });

  it('leaves rows alone when the gateway sends no status field at all', async () => {
    mockGateway({ '/api/resource/v1/cameras': [{ cameraIndexCode: '193', capabilitySet: '' }] });
    const rows = (await runTool('hc_camera_list', {}, dummyCfg)) as Record<string, unknown>[];
    expect(rows[0]).toEqual({ cameraIndexCode: '193', capabilitySet: '' });
  });
});
