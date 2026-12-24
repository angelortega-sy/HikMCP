import { describe, expect, it } from 'vitest';
import { guideCanal, type Guide, type GuideReader } from '../src/guide.js';

// Fixtures are the rows measured on the lab (2026-12-11): 16 cameras, 15 of them
// down, one recorder online. Same rules as the other guides: nothing invented, no
// fix for a field that is not curated, nothing that identifies the site printed.

const CAM = (over: Record<string, unknown> = {}) => ({
  cameraIndexCode: '322',
  cameraName: 'Camera 01',
  capabilitySet: '',
  devResourceType: 'encodeDevice',
  encodeDevIndexCode: '47',
  recordType: '0',
  recordLocation: '1',
  regionIndexCode: '16',
  siteIndexCode: '0',
  status: 2,
  isSupportWakeUp: 0,
  wakeUpStatus: 0,
  state: 'offline',
  ...over,
});
const DEV = (over: Record<string, unknown> = {}) => ({
  encodeDevIndexCode: '47',
  encodeDevName: '192.168.10.164',
  encodeDevIp: '192.168.10.164',
  encodeDevPort: '8000',
  encodeDevCode: 'DS-7616NXI-K2/16P/VPro',
  treatyType: 'hiksdk_net',
  status: 1,
  isSupportWakeUp: 0,
  wakeUpStatus: -1,
  pictureStorePosType: 0,
  state: 'online',
  ...over,
});

const CAMS = (n: number): Record<string, unknown>[] =>
  Array.from({ length: n }, (_, i) => CAM({ cameraIndexCode: String(300 + i), cameraName: `Camera ${i}` }));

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
const noBaseline = () => null;
const baseline = (n: number) => () => ({ devices: [{ name: 'nvr', channels: n }], total: n });

describe('guide canal', () => {
  it('downgrades to warn when the baseline covers the cameras that are down', async () => {
    const { read } = reader({ hc_camera_list: CAMS(15), hc_device_list: [DEV()] });
    const g = await guideCanal(read, baseline(15));

    expect(byId(g, 'camera_states').state).toBe('warn');
    expect(byId(g, 'camera_states').now).toContain('15 canal(es) marcados como esperados offline');
    expect(g.verdict).toBe('incompleto');
  });

  it('fails when more cameras are down than expected and the recorder is fine', async () => {
    const { read } = reader({ hc_camera_list: CAMS(15), hc_device_list: [DEV()] });
    const g = await guideCanal(read, baseline(2));

    expect(byId(g, 'camera_states').state).toBe('fail');
    expect(g.verdict).toBe('bloqueado');
  });

  it('blames the recorder when the cameras that are down belong to a recorder that is down', async () => {
    const { read } = reader({ hc_camera_list: CAMS(2), hc_device_list: [DEV({ state: 'offline', status: 2 })] });
    const g = await guideCanal(read, noBaseline);

    expect(byId(g, 'recorder_owner').state).toBe('fail');
    expect(g.verdict).toBe('bloqueado');
  });

  it('is happy when every camera is online', async () => {
    const { read } = reader({ hc_camera_list: [CAM({ state: 'online', status: 1 })], hc_device_list: [DEV()] });
    const g = await guideCanal(read, noBaseline);

    expect(g.verdict).toBe('correcto');
    expect(g.canDo).toEqual([]);
  });

  it('never offers a fix, never prints an address and reads only the two inventories', async () => {
    const { read, calls } = reader({ hc_camera_list: CAMS(3), hc_device_list: [DEV()] });
    const g = await guideCanal(read, baseline(15));

    expect(g.checks.every((c) => !c.fix)).toBe(true);
    expect(JSON.stringify(g)).not.toContain('192.168.10.164');
    expect(JSON.stringify(g)).not.toContain('setting_set');
    expect(calls).toEqual(['hc_camera_list', 'hc_device_list']);
  });

  it('reports sin_datos when nothing can be read', async () => {
    const { read } = reader({});
    const g = await guideCanal(read, noBaseline);

    expect(g.verdict).toBe('sin_datos');
    expect(g.degraded).toHaveLength(2);
  });
});
