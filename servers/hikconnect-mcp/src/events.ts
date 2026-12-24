import type { HkcClient } from '@hikmcp/shared';

export const HKC_MAX_EVENTS_PER_CALL = 100;

export interface PollResult {
  batch_id: string | null;
  count: number;
  /** How many the platform still holds after this drain. */
  remaining: number | null;
  events: unknown[];
  acked: boolean;
  duplicate_risk: boolean;
}

// Raw subscribe/messages/complete are deliberately NOT exposed as tools: an
// agent must not be able to leave the queue un-acked (the platform redelivers
// -> duplicates) or to ACK without reading. The subscription is opened and
// closed around a single drain, so the ACK is guaranteed by construction.
//
// Guide contract: the messages live 3 days, an ACKed batch is NEVER fetched
// again, and the platform expects a poll roughly every 500 ms. A subscription
// with no traffic for 2 days is cancelled by the platform on its own.
export async function pollEvents(client: HkcClient): Promise<PollResult> {
  // subscribeType 1 = subscribe, subscribeMode 0 = all alarm types.
  await client.hkcPost('/alarm/v1/mq/subscribe', { subscribeType: 1, subscribeMode: 0 });
  try {
    const res = await client.hkcPost('/alarm/v1/mq/messages', {}) as {
      batchId?: string; remainingNumber?: number; list?: unknown[];
    } | null;
    const batchId = res?.batchId ?? null;
    const list = Array.isArray(res?.list) ? res!.list as unknown[] : [];
    const events = list.slice(0, HKC_MAX_EVENTS_PER_CALL);

    let acked = false;
    if (batchId) {
      // Catch EVERYTHING. A failed ACK means the platform will redeliver the
      // batch, so the agent must be told (duplicate_risk) rather than handed a
      // silent exception that reads like a failed poll.
      try {
        await client.hkcPost('/alarm/v1/mq/messages/complete', { batchId });
        acked = true;
      } catch {
        acked = false;
      }
    }
    return {
      batch_id: batchId,
      count: events.length,
      remaining: typeof res?.remainingNumber === 'number' ? res.remainingNumber : null,
      events,
      acked,
      duplicate_risk: !acked,
    };
  } finally {
    // subscribeType 0 = unsubscribe. Always runs, even if the drain threw.
    await client.hkcPost('/alarm/v1/mq/subscribe', { subscribeType: 0, subscribeMode: 0 }).catch(() => undefined);
  }
}
