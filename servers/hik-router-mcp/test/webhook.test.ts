import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeEventStoreForTests, resetEventHistoryForTests, runEvRecent } from '../src/events.js';
import { startWebhook, stopWebhook, webhookStatus } from '../src/webhook.js';

const EVENT_DIR = mkdtempSync(join(tmpdir(), 'hikmcp-webhook-'));
process.env.HIKMCP_EVENT_DB = join(EVENT_DIR, 'events.db');
// Fixed 2026-10-30 fixtures: pin the retention window so the 30-day default
// cannot prune them on insert as the wall clock moves (see events.test.ts).
process.env.HIKMCP_EVENT_RETENTION_DAYS = '3650';
delete process.env.HIKMCP_WEBHOOK_TOKEN;
delete process.env.HIKMCP_WEBHOOK_SECRET;
delete process.env.HIKMCP_WEBHOOK_HOST;
delete process.env.HIKMCP_WEBHOOK_PORT;
delete process.env.HIKMCP_WEBHOOK_RATE_LIMIT;
delete process.env.HIKMCP_WEBHOOK_MAX_EVENTS;

const DIRECT_EVENT = {
  id: 'wh-1',
  eventType: 'intrusion',
  deviceSerialNo: 'GR7399999',
  eventTime: '2026-10-30T21:00:00Z',
  name: 'Webhook intrusion',
  severity: 'high',
};

const SECOND_EVENT = {
  eventId: 'wh-2',
  alarmType: 'doorOpen',
  deviceSerial: 'ACS-1',
  alarmTime: '2026-10-30T21:05:00Z',
  alarmName: 'Webhook door',
};

afterAll(async () => {
  await stopWebhook();
  delete process.env.HIKMCP_EVENT_DB;
  delete process.env.HIKMCP_EVENT_RETENTION_DAYS;
  closeEventStoreForTests();
  rmSync(EVENT_DIR, { recursive: true, force: true });
});

beforeEach(() => {
  resetEventHistoryForTests();
});

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('ev_webhook', () => {
  it('starts on an ephemeral port, ingests a direct event and exposes it through ev_recent', async () => {
    const started = await startWebhook({ host: '127.0.0.1', port: 0 });
    expect(started.running).toBe(true);
    expect(started.port).toBeGreaterThan(0);
    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const res = await post(`${started.url}/webhooks/hikconnect`, DIRECT_EVENT);
    expect(res.status).toBe(202);
    const body = await res.json() as { ok: boolean; source: string; accepted: number; eventIds: string[] };
    expect(body).toMatchObject({ ok: true, source: 'hikconnect', accepted: 1 });
    expect(body.eventIds).toContain('hikconnect:wh-1');

    const recent = runEvRecent({ query: 'intrusion' }) as { total: number; events: Array<{ eventId: string; source: string }> };
    expect(recent.total).toBe(1);
    expect(recent.events[0]).toMatchObject({ eventId: 'hikconnect:wh-1', source: 'hikconnect' });
  });

  it('accepts a batch and deduplicates a repeated event', async () => {
    const started = await startWebhook({ host: '127.0.0.1', port: 0 });
    const first = await post(`${started.url}/webhook`, { events: [DIRECT_EVENT, SECOND_EVENT] });
    const firstBody = await first.json() as { accepted: number; duplicates: number };
    expect(firstBody).toMatchObject({ accepted: 2, duplicates: 0 });

    const again = await post(`${started.url}/webhook?source=hikpartnerpro`, { events: [SECOND_EVENT] });
    const againBody = await again.json() as { accepted: number; duplicates: number };
    // Same payload, different source path: the event id includes the source.
    expect(againBody).toMatchObject({ accepted: 1, duplicates: 0 });
  });

  it('requires the token only when HIKMCP_WEBHOOK_TOKEN is set', async () => {
    const started = await startWebhook({ host: '127.0.0.1', port: 0 });
    process.env.HIKMCP_WEBHOOK_TOKEN = 'test-token';
    try {
      const denied = await post(`${started.url}/webhooks/hikconnect`, DIRECT_EVENT);
      expect(denied.status).toBe(401);

      const allowed = await post(`${started.url}/webhooks/hikconnect`, DIRECT_EVENT, { authorization: 'Bearer test-token' });
      expect(allowed.status).toBe(202);
      expect(webhookStatus().authRequired).toBe(true);
    } finally {
      delete process.env.HIKMCP_WEBHOOK_TOKEN;
    }
  });

  it('rejects malformed JSON and an unknown source', async () => {
    const started = await startWebhook({ host: '127.0.0.1', port: 0 });
    const malformed = await post(`${started.url}/webhooks/hikconnect`, '{not json');
    expect(malformed.status).toBe(400);

    const badSource = await post(`${started.url}/webhooks/onvif`, DIRECT_EVENT);
    expect(badSource.status).toBe(400);
  });

  it('accepts a valid HMAC signature and rejects missing, bad or stale ones', async () => {
    const started = await startWebhook({ host: '127.0.0.1', port: 0 });
    const secret = 'test-webhook-secret';
    process.env.HIKMCP_WEBHOOK_SECRET = secret;
    try {
      expect(webhookStatus().signatureRequired).toBe(true);
      const raw = JSON.stringify(DIRECT_EVENT);
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = `sha256=${createHmac('sha256', secret).update(String(timestamp)).update('.').update(raw).digest('hex')}`;

      const allowed = await post(`${started.url}/webhooks/hikconnect`, raw, {
        'x-hikmcp-timestamp': String(timestamp),
        'x-hikmcp-signature': signature,
      });
      expect(allowed.status).toBe(202);

      const missing = await post(`${started.url}/webhooks/hikconnect`, raw);
      expect(missing.status).toBe(401);

      const bad = await post(`${started.url}/webhooks/hikconnect`, raw, {
        'x-hikmcp-timestamp': String(timestamp),
        'x-hikmcp-signature': `sha256=${'0'.repeat(64)}`,
      });
      expect(bad.status).toBe(401);

      const staleTimestamp = timestamp - 1000;
      const staleSignature = `sha256=${createHmac('sha256', secret).update(String(staleTimestamp)).update('.').update(raw).digest('hex')}`;
      const stale = await post(`${started.url}/webhooks/hikconnect`, raw, {
        'x-hikmcp-timestamp': String(staleTimestamp),
        'x-hikmcp-signature': staleSignature,
      });
      expect(stale.status).toBe(401);
    } finally {
      delete process.env.HIKMCP_WEBHOOK_SECRET;
    }
  });

  it('rate limits a client that exceeds the per-minute budget', async () => {
    process.env.HIKMCP_WEBHOOK_RATE_LIMIT = '2';
    try {
      const started = await startWebhook({ host: '127.0.0.1', port: 0 });
      expect(webhookStatus().rateLimitPerMinute).toBe(2);

      expect((await post(`${started.url}/webhooks/hikconnect`, DIRECT_EVENT)).status).toBe(202);
      expect((await post(`${started.url}/webhooks/hikconnect`, DIRECT_EVENT)).status).toBe(202);
      const limited = await post(`${started.url}/webhooks/hikconnect`, DIRECT_EVENT);
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBeTruthy();
      expect(webhookStatus().stats.rateLimited).toBe(1);
    } finally {
      delete process.env.HIKMCP_WEBHOOK_RATE_LIMIT;
    }
  });

  it('uses X-Forwarded-For behind the local proxy so each caller has its own bucket', async () => {
    process.env.HIKMCP_WEBHOOK_RATE_LIMIT = '1';
    try {
      const started = await startWebhook({ host: '127.0.0.1', port: 0 });
      const firstClient = { 'x-forwarded-for': '203.0.113.10' };
      const secondClient = { 'x-forwarded-for': '203.0.113.11' };

      expect((await post(`${started.url}/webhooks/hikconnect`, DIRECT_EVENT, firstClient)).status).toBe(202);
      expect((await post(`${started.url}/webhooks/hikconnect`, DIRECT_EVENT, firstClient)).status).toBe(429);
      // A different real caller must not inherit the first caller's bucket.
      expect((await post(`${started.url}/webhooks/hikconnect`, DIRECT_EVENT, secondClient)).status).toBe(202);
    } finally {
      delete process.env.HIKMCP_WEBHOOK_RATE_LIMIT;
    }
  });

  it('rejects a batch larger than the configured maximum', async () => {
    process.env.HIKMCP_WEBHOOK_MAX_EVENTS = '1';
    try {
      const started = await startWebhook({ host: '127.0.0.1', port: 0 });
      expect(webhookStatus().maxEventsPerRequest).toBe(1);
      const res = await post(`${started.url}/webhook`, { events: [DIRECT_EVENT, SECOND_EVENT] });
      expect(res.status).toBe(413);
    } finally {
      delete process.env.HIKMCP_WEBHOOK_MAX_EVENTS;
    }
  });

  it('stops the listener and reports health only while running', async () => {
    const started = await startWebhook({ host: '127.0.0.1', port: 0 });
    const health = await fetch(`${started.url}/health`);
    expect(health.status).toBe(200);

    const stopped = await stopWebhook();
    expect(stopped.running).toBe(false);
    expect(stopped.stoppedAt).toBeTruthy();
    await expect(fetch(`${started.url}/health`)).rejects.toBeTruthy();
  });

  it('rejects ?token= unless the explicit opt-out is set', async () => {
    const started = await startWebhook({ host: '127.0.0.1', port: 0 });
    process.env.HIKMCP_WEBHOOK_TOKEN = 'test-token';
    try {
      const viaQuery = await post(`${started.url}/webhooks/hikconnect?token=test-token`, DIRECT_EVENT);
      expect(viaQuery.status).toBe(401);

      const viaHeader = await post(`${started.url}/webhooks/hikconnect`, DIRECT_EVENT, { 'x-hikmcp-token': 'test-token' });
      expect(viaHeader.status).toBe(202);

      process.env.HIKMCP_WEBHOOK_ALLOW_QUERY_TOKEN = '1';
      const viaQueryAllowed = await post(`${started.url}/webhooks/hikconnect?token=test-token`, DIRECT_EVENT);
      expect(viaQueryAllowed.status).toBe(202);
    } finally {
      delete process.env.HIKMCP_WEBHOOK_TOKEN;
      delete process.env.HIKMCP_WEBHOOK_ALLOW_QUERY_TOKEN;
    }
  });
});
