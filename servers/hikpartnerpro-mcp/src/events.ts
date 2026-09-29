import type { HppClient } from '@hikmcp/shared';

export const HPP_MAX_EVENTS_PER_CALL = 100;

export interface PollResult {
  batch_id: string | null;
  count: number;
  events: unknown[];
  acked: boolean;
  duplicate_risk: boolean;
}

// Raw subscribe/offset are deliberately NOT exposed as tools: an agent must not
// be able to leave the queue un-acked (gateway redelivers -> duplicates) or to
// unsubscribe and lose events. The subscription is opened and closed around a
// single drain, so the ACK is guaranteed by construction.
export async function pollEvents(client: HppClient): Promise<PollResult> {
  await client.hppPost('/v1/mq/subscribe', { subType: 1, subMode: 'all' });
  try {
    const res = await client.hppPost('/v1/mq/messages', {}) as { batchId?: string; list?: unknown[] } | null;
    const batchId = res?.batchId ?? null;
    const list = Array.isArray(res?.list) ? res!.list as unknown[] : [];
    const events = list.slice(0, HPP_MAX_EVENTS_PER_CALL);

    let acked = false;
    if (batchId) {
      // Catch EVERYTHING. A failed ACK means the gateway will redeliver the
      // batch, so the agent must be told (duplicate_risk) rather than handed a
      // silent exception that reads like a failed poll.
      try {
        await client.hppPost('/v1/mq/offset', { batchId });
        acked = true;
      } catch {
        acked = false;
      }
    }
    return { batch_id: batchId, count: events.length, events, acked, duplicate_risk: !acked };
  } finally {
    // subType 0 = unsubscribe. Always runs, even if the drain threw.
    await client.hppPost('/v1/mq/subscribe', { subType: 0, subMode: 'all' }).catch(() => undefined);
  }
}
