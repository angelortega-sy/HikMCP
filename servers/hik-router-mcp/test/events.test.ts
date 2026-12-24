import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  closeEventStoreForTests, extractEventList, normalizeEvent, resetEventHistoryForTests, runEvPoll, runEvRecent, runEvSources,
  type EventDeps,
} from '../src/events.js';

const EVENT_DIR = mkdtempSync(join(tmpdir(), 'hikmcp-events-'));
const EVENT_DB = join(EVENT_DIR, 'events.db');
process.env.HIKMCP_EVENT_DB = EVENT_DB;
// The fixtures below carry FIXED timestamps (2026-10-30) because several
// assertions compare them literally, and the store prunes anything older than
// HIKMCP_EVENT_RETENTION_DAYS (30 by default) on every write. Without this the
// suite silently starts failing once the wall clock moves 30 days past the
// fixtures: the events are deleted on insert, so dedupe and persistence look
// broken. These tests are about normalisation/dedupe/persistence, never about
// retention, so the window is pinned instead of the dates being made relative
// (incidents.test.ts already uses relative times for that reason).
process.env.HIKMCP_EVENT_RETENTION_DAYS = '3650';

afterAll(() => {
  delete process.env.HIKMCP_EVENT_DB;
  delete process.env.HIKMCP_EVENT_RETENTION_DAYS;
  closeEventStoreForTests();
  rmSync(EVENT_DIR, { recursive: true, force: true });
});

const HKC_EVENT = {
  id: 'e1',
  eventType: 'VMD',
  deviceSerialNo: 'GR7399999',
  channelNo: 2,
  eventTime: '2026-10-30T19:10:33Z',
  name: 'Intrusion',
  severity: 'high',
  areaId: 'area-1',
};

const HPP_EVENT = {
  eventId: 'hpp-1',
  alarmType: 'doorOpen',
  deviceSerial: 'ACS-1',
  alarmTime: '2026-10-30T20:00:00Z',
  alarmName: 'Door open',
  level: 'media',
};

function deps(overrides: Partial<EventDeps> = {}): EventDeps {
  return {
    has: () => true,
    call: async () => ({}),
    ...overrides,
  };
}

beforeEach(() => {
  resetEventHistoryForTests();
});

describe('normalizeEvent', () => {
  it('maps a Hik-Connect event into the common envelope', () => {
    const event = normalizeEvent('hikconnect', HKC_EVENT);
    expect(event).toMatchObject({
      eventId: 'hikconnect:e1',
      source: 'hikconnect',
      sourceEventId: 'e1',
      type: 'VMD',
      severity: 'high',
      deviceSerial: 'GR7399999',
      areaId: 'area-1',
      channel: '2',
      startTime: '2026-10-30T19:10:33Z',
      title: 'Intrusion',
    });
  });

  it('maps a HikPartner Pro event and normalizes Spanish severity', () => {
    const event = normalizeEvent('hikpartnerpro', HPP_EVENT);
    expect(event.eventId).toBe('hikpartnerpro:hpp-1');
    expect(event.type).toBe('doorOpen');
    expect(event.severity).toBe('medium');
    expect(event.deviceSerial).toBe('ACS-1');
    expect(event.title).toBe('Door open');
  });

  it('creates a stable id when the source does not provide one', () => {
    const raw = { eventType: 'VMD', deviceSerialNo: 'GR7399999', eventTime: '2026-10-30T19:10:33Z' };
    expect(normalizeEvent('hikdevice', raw).eventId).toBe(normalizeEvent('hikdevice', raw).eventId);
    expect(normalizeEvent('hikdevice', raw).eventId).toMatch(/^hikdevice:[0-9a-f]{24}$/);
  });

  it('unwraps the HikCentral OnEventNotify push payload', () => {
    const raw = {
      method: 'OnEventNotify',
      params: {
        sendTime: '2026-11-02T07:50:31-06:00',
        ability: 'event_vss',
        events: [
          {
            eventId: '6644347C4CF2484EA089F89BF31441D6',
            srcIndex: '316',
            srcType: 'camera',
            srcName: 'iDS-2CD7146G2-IZS  1',
            eventType: 131588,
            status: 2,
            eventLvl: 3,
            happenTime: '2026-11-02T07:50:11-06:00',
          },
        ],
      },
      isHistory: 0,
    };
    const events = extractEventList(raw).map((item) => normalizeEvent('hikcentral', item));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: '131588',
      cameraId: '316',
      title: 'Intrusion - iDS-2CD7146G2-IZS  1',
      startTime: '2026-11-02T07:50:11-06:00',
      severity: 'medium',
    });
  });
});

describe('ev_poll', () => {
  it('drains the default queues and deduplicates on a second poll', async () => {
    const call = async (key: string) => {
      if (key === 'hikconnect') return { batch_id: 'b1', count: 1, events: [HKC_EVENT] };
      if (key === 'hikpartnerpro') return { batch_id: 'b2', count: 1, events: [HPP_EVENT] };
      throw new Error(`unexpected source ${key}`);
    };
    const first = await runEvPoll({}, deps({ call }));
    expect(first.newEvents).toBe(2);
    expect(first.duplicates).toBe(0);
    expect((first.sources as Array<{ status: string }>).map((s) => s.status)).toEqual(['ok', 'ok']);
    expect((first.events as Array<Record<string, unknown>>)[0].raw).toBeUndefined();

    const second = await runEvPoll({}, deps({ call }));
    expect(second.newEvents).toBe(0);
    expect(second.duplicates).toBe(2);
    expect(second.events).toEqual([]);
  });

  it('includes raw only when includeRaw is true', async () => {
    const call = async () => ({ events: [HKC_EVENT] });
    const out = await runEvPoll({ sources: ['hikconnect'], includeRaw: true }, deps({ call }));
    expect((out.events as Array<Record<string, unknown>>)[0].raw).toEqual(HKC_EVENT);
  });

  it('persists events across a store reopen', async () => {
    const call = async () => ({ events: [HKC_EVENT] });
    await runEvPoll({ sources: ['hikconnect'] }, deps({ call }));
    closeEventStoreForTests();
    const recent = runEvRecent({ source: 'hikconnect' });
    expect(recent.total).toBe(1);
    expect((recent.events as Array<Record<string, unknown>>)[0].sourceEventId).toBe('e1');
  });

  it('isolates a failing source and still returns the healthy ones', async () => {
    const call = async (key: string) => {
      if (key === 'hikconnect') throw new Error('queue unavailable');
      return { events: [HPP_EVENT] };
    };
    const out = await runEvPoll({ sources: ['hikconnect', 'hikpartnerpro'] }, deps({ call }));
    const reports = out.sources as Array<{ source: string; status: string; error?: string }>;
    expect(reports[0]).toMatchObject({ source: 'hikconnect', status: 'error', error: 'queue unavailable' });
    expect(reports[1]).toMatchObject({ source: 'hikpartnerpro', status: 'ok' });
    expect(out.newEvents).toBe(1);
  });

  it('reports a missing child instead of failing the call', async () => {
    const out = await runEvPoll({ sources: ['hikconnect'] }, deps({ has: () => false }));
    expect((out.sources as Array<{ status: string }>)[0].status).toBe('not_loaded');
    expect(out.newEvents).toBe(0);
  });

  it('skips HikCentral and HikDevice when their required arguments are missing', async () => {
    const out = await runEvPoll({ sources: ['hikcentral', 'hikdevice'] }, deps());
    const reports = out.sources as Array<{ source: string; status: string; reason?: string }>;
    expect(reports[0].status).toBe('skipped');
    expect(reports[0].reason).toContain('hcEventTypes');
    expect(reports[1].status).toBe('skipped');
    expect(reports[1].reason).toContain('hdDevice');
  });

  it('passes the HikCentral search window and source filters', async () => {
    const captured: Array<Record<string, unknown>> = [];
    const call = async (_key: string, _tool: string, args: unknown) => {
      captured.push(args as Record<string, unknown>);
      return { events: [] };
    };
    await runEvPoll({
      sources: ['hikcentral'], hcEventTypes: '10103', hcSrcType: 'camera',
      hcSrcIndexs: 'cam-1', hcStartTime: '2026-10-30T00:00:00Z', hcEndTime: '2026-10-30T12:00:00Z',
    }, deps({ call }));
    const seen = captured[0];
    expect(seen).toMatchObject({
      eventTypes: '10103', srcType: 'camera', srcIndexs: 'cam-1', pageNo: 1, sortField: 'TriggeringTime', orderType: 1,
    });
    expect(seen.startTime).toBeTypeOf('string');
    expect(seen.endTime).toBeTypeOf('string');
  });

  it('enriches HikCentral events with camera name, area and device serial', async () => {
    const call = async (_key: string, tool: string) => {
      if (tool === 'hc_event_search') {
        return {
          list: [{
            eventIndexCode: 'evt-1', eventType: '131588', srcType: 'camera', srcIndex: '316',
            description: '', startTime: '2026-10-30T15:22:58-06:00',
          }],
        };
      }
      if (tool === 'hc_camera_list') {
        return [{
          cameraIndexCode: '316', cameraName: 'iDS-2CD7146G2-IZS  1',
          encodeDevIndexCode: '47', regionIndexCode: '16',
        }];
      }
      if (tool === 'hc_device_list') {
        return [{ encodeDevIndexCode: '47', encodeDevCode: 'DS-7616NXI-K2/16P/VPro1620260314CCRRGR7399999WC' }];
      }
      throw new Error(`unexpected tool ${tool}`);
    };
    const out = await runEvPoll({
      sources: ['hikcentral'], hcEventTypes: '131588', hcSrcType: 'camera',
      hcStartTime: '2026-10-30T00:00:00Z', hcEndTime: '2026-10-31T00:00:00Z',
    }, deps({ call }));
    expect((out.events as Array<Record<string, unknown>>)[0]).toMatchObject({
      source: 'hikcentral', cameraId: '316', areaId: '16',
      deviceSerial: 'DS-7616NXI-K2/16P/VPro1620260314CCRRGR7399999WC',
      title: 'Intrusion - iDS-2CD7146G2-IZS  1',
    });
  });

  it('keeps HikCentral events when the metadata lookup fails', async () => {
    const call = async (_key: string, tool: string) => {
      if (tool === 'hc_event_search') {
        return { list: [{ eventIndexCode: 'evt-2', eventType: '131588', srcType: 'camera', srcIndex: '999', startTime: '2026-10-30T15:22:58-06:00' }] };
      }
      throw new Error('camera metadata unavailable');
    };
    const out = await runEvPoll({
      sources: ['hikcentral'], hcEventTypes: '131588', hcSrcType: 'camera',
      hcStartTime: '2026-10-30T00:00:00Z', hcEndTime: '2026-10-31T00:00:00Z',
    }, deps({ call }));
    expect(out.newEvents).toBe(1);
    expect((out.events as Array<Record<string, unknown>>)[0]).toMatchObject({
      source: 'hikcentral', cameraId: '999', title: 'Intrusion',
    });
  });

  it('parses Arming-Mode XML from HikDevice and gives the capture room to finish', async () => {
    let callTimeout = 0;
    const call = async (_key: string, _tool: string, _args: unknown, timeoutMs: number) => {
      callTimeout = timeoutMs;
      return {
        events: ['<EventNotificationAlert><eventType>VMD</eventType><dateTime>2026-10-30T20:00:00Z</dateTime><channelID>2</channelID><eventDescription>Motion</eventDescription></EventNotificationAlert>'],
      };
    };
    const out = await runEvPoll({ sources: ['hikdevice'], hdDevice: 'nvr', hdBudgetMs: 12000 }, deps({ call }));
    expect(out.newEvents).toBe(1);
    expect(callTimeout).toBeGreaterThanOrEqual(14000);
    expect((out.events as Array<Record<string, unknown>>)[0]).toMatchObject({
      source: 'hikdevice', type: 'VMD', channel: '2', title: 'Motion', startTime: '2026-10-30T20:00:00Z',
    });
  });

  it('gives the HikPartner Pro long poll enough room to answer', async () => {
    let callTimeout = 0;
    const call = async (_key: string, _tool: string, _args: unknown, timeoutMs: number) => {
      callTimeout = timeoutMs;
      return { events: [] };
    };
    const out = await runEvPoll({ sources: ['hikpartnerpro'] }, deps({ call }));
    expect(callTimeout).toBeGreaterThanOrEqual(35000);
    expect((out.sources as Array<Record<string, unknown>>)[0]).toMatchObject({ source: 'hikpartnerpro', status: 'ok', count: 0 });
  });
});

describe('ev_recent', () => {
  it('filters the local history and returns newest first', async () => {
    let batch = 0;
    const call = async () => {
      batch += 1;
      return {
        events: [
          { id: `a${batch}`, eventType: 'VMD', deviceSerialNo: 'GR7399999', eventTime: `2026-10-30T1${batch}:00:00Z`, severity: 'high' },
          { id: `b${batch}`, eventType: 'doorOpen', deviceSerialNo: 'ACS-1', eventTime: `2026-10-30T2${batch}:00:00Z`, severity: 'low' },
        ],
      };
    };
    await runEvPoll({ sources: ['hikconnect'] }, deps({ call }));
    const all = runEvRecent({});
    expect(all.total).toBe(2);
    expect((all.events as Array<Record<string, unknown>>)[0].sourceEventId).toBe('b1');

    const filtered = runEvRecent({ source: 'hikconnect', deviceSerial: 'gr7399999', type: 'vm', severity: 'high' });
    expect(filtered.total).toBe(1);
    expect((filtered.events as Array<Record<string, unknown>>)[0].sourceEventId).toBe('a1');

    const recent = runEvRecent({ since: '2026-10-30T15:00:00Z', limit: 1 });
    expect(recent.count).toBe(1);
    expect((recent.events as Array<Record<string, unknown>>)[0].sourceEventId).toBe('b1');
  });

  it('searches title, type and serial with FTS5, combined with structured filters', async () => {
    const call = async (key: string) => {
      if (key === 'hikconnect') return { events: [HKC_EVENT] };
      return { events: [HPP_EVENT] };
    };
    await runEvPoll({}, deps({ call }));

    const byTitle = runEvRecent({ query: 'intrusion' });
    expect(byTitle.query).toBe('intrusion');
    expect(byTitle.total).toBe(1);
    expect((byTitle.events as Array<Record<string, unknown>>)[0].sourceEventId).toBe('e1');

    const bySerial = runEvRecent({ query: 'gr7399999' });
    expect(bySerial.total).toBe(1);

    const byType = runEvRecent({ query: 'dooropen' });
    expect(byType.total).toBe(1);
    expect((byType.events as Array<Record<string, unknown>>)[0].sourceEventId).toBe('hpp-1');

    const phrase = runEvRecent({ query: 'door open' });
    expect(phrase.total).toBe(1);

    const combined = runEvRecent({ source: 'hikconnect', query: 'intrusion' });
    expect(combined.total).toBe(1);
    const wrongSource = runEvRecent({ source: 'hikpartnerpro', query: 'intrusion' });
    expect(wrongSource.total).toBe(0);
  });

  it('rejects an unknown source and an invalid date', () => {
    expect(() => runEvRecent({ source: 'nope' })).toThrow(/unknown event source/);
    expect(() => runEvRecent({ since: 'not-a-date' })).toThrow(/invalid since/);
  });
});

describe('ev_sources', () => {
  it('reports availability, tool and kind for the four sources', () => {
    const out = runEvSources(deps({ has: (key) => key !== 'hikcentral' }));
    const sources = out.sources as Array<Record<string, unknown>>;
    expect(sources).toHaveLength(4);
    expect(sources[0]).toMatchObject({ source: 'hikconnect', loaded: true, tool: 'hkc_alarm_poll', kind: 'queue', default: true });
    expect(sources[2]).toMatchObject({ source: 'hikcentral', loaded: false, tool: 'hc_event_search', kind: 'search', default: false });
    expect(sources[3]).toMatchObject({ source: 'hikdevice', loaded: true, tool: 'hd_event_stream', kind: 'capture' });
    expect(out.history).toMatchObject({ size: 0, backend: 'sqlite' });
    expect(existsSync(EVENT_DB)).toBe(true);
  });
});
