import { describe, expect, it } from 'vitest';
import {
  guideDirecto,
  guideEventos,
  guideGrabacion,
  guideMatricula,
  type Guide,
  type GuideReader,
} from '../src/guide.js';

// Shapes are the ones measured on the lab (2026-12-11): hc_preview_urls answers
// an array of {cameraIndexCode, url, state, browser, opens_with}, hc_video_playback_urls
// an object {url, authentication, uuid, recordLocation} (+ list when it can), and
// hc_event_search {total, pageNo, pageSize}. Nothing here may invent a verdict.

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

const PREVIEW = [
  { cameraIndexCode: '316', url: 'http://media/live', state: 'online', browser: 'chrome', opens_with: 'browser' },
];
const PLAYBACK = { url: 'rtsp://media/recorded', authentication: 'auth-token', uuid: 'u', recordLocation: 1 };
const WINDOW = { beginTime: '2026-12-11T00:00:00+08:00', endTime: '2026-12-11T01:00:00+08:00' };

describe('guide directo', () => {
  it('asks for the camera id when it is missing', async () => {
    const { read, calls } = reader({});
    const g = await guideDirecto(read);
    expect(g.verdict).toBe('sin_datos');
    expect(g.nextSteps[0]).toContain('cameraIndexCode');
    expect(calls).toEqual([]);
  });

  it('is happy with a live url and never prints it', async () => {
    const { read, calls } = reader({ hc_preview_urls: PREVIEW });
    const g = await guideDirecto(read, { cameraIndexCode: '316' });
    expect(g.verdict).toBe('correcto');
    expect(byId(g, 'preview_url').state).toBe('ok');
    expect(JSON.stringify(g)).not.toContain('http://media/live');
    expect(calls).toEqual(['hc_preview_urls']);
    expect(g.checks.every((c) => !c.fix)).toBe(true);
  });

  it('fails when the camera is offline', async () => {
    const { read } = reader({
      hc_preview_urls: [{ cameraIndexCode: '316', url: 'http://media/live', state: 'offline' }],
    });
    const g = await guideDirecto(read, { cameraIndexCode: '316' });
    expect(byId(g, 'camera_state').state).toBe('fail');
    expect(g.verdict).toBe('bloqueado');
  });
});

describe('guide grabacion', () => {
  it('needs the camera and the window', async () => {
    const { read } = reader({});
    const g = await guideGrabacion(read, { cameraIndexCode: '316' });
    expect(g.verdict).toBe('sin_datos');
    expect(g.nextSteps[0]).toContain('beginTime');
  });

  it('never treats an empty list as "no recording" and never prints url or authentication', async () => {
    const { read, calls } = reader({ hc_video_playback_urls: PLAYBACK });
    const g = await guideGrabacion(read, { cameraIndexCode: '316', ...WINDOW });
    expect(byId(g, 'recorded_segments').state).toBe('warn');
    expect(byId(g, 'recorded_url').state).toBe('warn');
    expect(g.verdict).toBe('incompleto');
    expect(JSON.stringify(g)).not.toContain('rtsp://media/recorded');
    expect(JSON.stringify(g)).not.toContain('auth-token');
    expect(calls).toEqual(['hc_video_playback_urls']);
  });

  it('is happy when the gateway lists segments', async () => {
    const { read } = reader({
      hc_video_playback_urls: { ...PLAYBACK, list: [{ beginTime: 'a', endTime: 'b', size: 1 }] },
    });
    const g = await guideGrabacion(read, { cameraIndexCode: '316', ...WINDOW });
    expect(byId(g, 'recorded_segments').state).toBe('ok');
    expect(g.verdict).toBe('correcto');
  });
});

describe('guide eventos', () => {
  it('needs the codes and the window', async () => {
    const { read } = reader({});
    const g = await guideEventos(read, { eventTypes: '131331' });
    expect(g.verdict).toBe('sin_datos');
  });

  it('never turns zero results into "all good" and reports the codes it asked for', async () => {
    const { read, calls } = reader({ hc_event_search: { total: 0, pageNo: 1, pageSize: 20 } });
    const g = await guideEventos(read, { eventTypes: '131331', ...WINDOW, cameraIndexCode: '316' });
    expect(byId(g, 'events_found').state).toBe('warn');
    expect(byId(g, 'event_filter').now).toContain('131331');
    expect(g.verdict).toBe('incompleto');
    expect(calls).toEqual(['hc_event_search']);
  });

  it('is happy when there are events', async () => {
    const { read } = reader({ hc_event_search: { total: 3, pageNo: 1, pageSize: 20 } });
    const g = await guideEventos(read, { eventTypes: '131331', ...WINDOW });
    expect(byId(g, 'events_found').state).toBe('ok');
    expect(g.verdict).toBe('correcto');
  });
});

describe('guide matricula', () => {
  it('fails when there is no vehicle group, because the search cannot run', async () => {
    const { read, calls } = reader({ hc_vehicle_group_list: [] });
    const g = await guideMatricula(read, { vehiclePlate: 'ABC123' });
    expect(byId(g, 'vehicle_groups').state).toBe('fail');
    expect(g.verdict).toBe('bloqueado');
    expect(calls).toEqual(['hc_vehicle_group_list']);
    expect(JSON.stringify(g)).not.toContain('ABC123');
  });

  it('is happy when a group exists and a plate was given', async () => {
    const { read } = reader({ hc_vehicle_group_list: [{ vehicleGroupIndexCode: '1', name: 'g' }] });
    const g = await guideMatricula(read, { vehiclePlate: 'ABC123' });
    expect(byId(g, 'vehicle_groups').state).toBe('ok');
    expect(byId(g, 'plate_search').state).toBe('ok');
    expect(g.verdict).toBe('correcto');
  });
});
