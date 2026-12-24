import { describe, expect, it, vi } from 'vitest';
import { createHppClient } from '@hikmcp/shared';
import { pollEvents, HPP_MAX_EVENTS_PER_CALL } from '../src/events.js';
import { TOKEN_DATA } from './fixtures.js';

const BASE = Date.parse('2026-01-01T00:00:00Z');
const envelope = (data: unknown) => new Response(JSON.stringify({ errorCode: '0', message: 'OK', data }), { status: 200 });
const errBody = (errorCode: string, message: string) => new Response(JSON.stringify({ errorCode, message, data: null }), { status: 200 });

const EVENTS = Array.from({ length: 3 }, (_, i) => ({ eventType: 'ISAPI_ALARM', deviceSerial: 'GR7399999', channelNo: i + 1 }));

function clientWith(seq: unknown[]) {
  const fetchFn = vi.fn();
  for (const v of seq) fetchFn.mockResolvedValueOnce(v);
  fetchFn.mockImplementation(async () => envelope({ rows: [] }));
  return { client: createHppClient({ appKey: 'ak', secretKey: 'sk' }, fetchFn, () => BASE), fetchFn };
}

const callsOf = (m: ReturnType<typeof vi.fn>): Array<[string, RequestInit]> =>
  m.mock.calls as unknown as Array<[string, RequestInit]>;

const paths = (fetchFn: ReturnType<typeof vi.fn>) => callsOf(fetchFn).map((c) => {
  const u = c[0];
  return u.slice(u.indexOf('/api/hpcgw') + '/api/hpcgw'.length);
});

const bodyAt = (fetchFn: ReturnType<typeof vi.fn>, needle: string): Record<string, unknown> => {
  const call = callsOf(fetchFn).find((c) => c[0].includes(needle));
  if (!call) throw new Error(`no fetch call containing ${needle}`);
  return JSON.parse(String(call[1].body)) as Record<string, unknown>;
};

describe('pollEvents', () => {
  it('runs subscribe -> messages -> offset -> unsubscribe in that exact order', async () => {
    const { client, fetchFn } = clientWith([
      envelope(TOKEN_DATA),
      envelope({ batchId: 'b-1' }),
      envelope({ batchId: 'b-1', list: EVENTS }),
      envelope({}),
      envelope({}),
    ]);
    const out = await pollEvents(client);
    // There is no /v1/mq/unsubscribe path: the live contract closes the
    // subscription with mq/subscribe + subType 0.
    expect(paths(fetchFn)).toEqual([
      '/v1/token/get',
      '/v1/mq/subscribe',
      '/v1/mq/messages',
      '/v1/mq/offset',
      '/v1/mq/subscribe',
    ]);
    const subs = callsOf(fetchFn).filter((c) => c[0].includes('/v1/mq/subscribe')).map((c) => JSON.parse(String(c[1].body)));
    expect(subs).toEqual([{ subType: 1, subMode: 'all' }, { subType: 0, subMode: 'all' }]);
    expect(out).toEqual({ batch_id: 'b-1', count: 3, events: EVENTS, acked: true, duplicate_risk: false });
  });

  it('sends BOTH subType and subMode on subscribe (doc omits subType; gateway 500s without it)', async () => {
    const { client, fetchFn } = clientWith([envelope(TOKEN_DATA), envelope({ batchId: 'b-1' }), envelope({ batchId: 'b-1', list: [] }), envelope({}), envelope({})]);
    await pollEvents(client);
    expect(bodyAt(fetchFn, '/v1/mq/subscribe')).toEqual({ subType: 1, subMode: 'all' });
  });

  it('acks with the batchId from the messages call', async () => {
    const { client, fetchFn } = clientWith([envelope(TOKEN_DATA), envelope({ batchId: 'b-9' }), envelope({ batchId: 'b-9', list: EVENTS }), envelope({}), envelope({})]);
    await pollEvents(client);
    expect(bodyAt(fetchFn, '/v1/mq/offset')).toEqual({ batchId: 'b-9' });
  });

  it('caps events at 100 per call and reports the overflow', async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ eventType: 'X', seq: i }));
    const { client } = clientWith([envelope(TOKEN_DATA), envelope({ batchId: 'b-1' }), envelope({ batchId: 'b-1', list: many }), envelope({}), envelope({})]);
    const out = await pollEvents(client);
    expect(out.events).toHaveLength(HPP_MAX_EVENTS_PER_CALL);
    expect(out.count).toBe(HPP_MAX_EVENTS_PER_CALL);
  });

  it('reports duplicate_risk when the ACK fails instead of swallowing it', async () => {
    const { client } = clientWith([envelope(TOKEN_DATA), envelope({ batchId: 'b-1' }), envelope({ batchId: 'b-1', list: EVENTS }), errBody('LAP500009', 'offset failed'), envelope({})]);
    const out = await pollEvents(client);
    expect(out.acked).toBe(false);
    expect(out.duplicate_risk).toBe(true);
  });

  it('still unsubscribes when messages returns an empty list', async () => {
    const { client, fetchFn } = clientWith([envelope(TOKEN_DATA), envelope({ batchId: 'b-1' }), envelope({ batchId: 'b-1', list: [] }), envelope({}), envelope({})]);
    const out = await pollEvents(client);
    const last = callsOf(fetchFn).at(-1)!;
    expect(last[0]).toContain('/v1/mq/subscribe');
    expect(JSON.parse(String(last[1].body))).toEqual({ subType: 0, subMode: 'all' });
    expect(out.events).toEqual([]);
    expect(out.acked).toBe(true);
  });
});
