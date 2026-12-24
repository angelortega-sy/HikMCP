// Bounded ISAPI Listening Mode receiver, extracted from `hd_event_watch` so it
// is observable without credentials or a recorder: it binds a port, answers
// what arrives inside a budget, then closes. Never a daemon.
//
// Hardening (fase 2, B1): every request is checked in this implemented order —
// method (405, counted) → source (403 + destroy, counted) → socket timeout
// armed → rate (429 + destroy, counted) → body streamed with a per-request cap
// (413 + destroy, counted, bytes NOT added) → parse and accumulate. This
// differs deliberately from the brief's literal listing (body cap before rate):
// the body cannot be checked before arming the timeout and the rate without
// reading the stream, so a request that exceeds both rate and body cap gets 429
// instead of 413 and an oversized body consumes rate quota. Stopping
// on maxEvents or on the total-bytes cap resolves early with its own reason;
// `listenedMs` is the real wall-clock between listen and stop.
import { createServer } from 'node:http';
import { parseAlarmBody, summarizeAlarm, type AlarmBrief } from '@hikmcp/shared';

export interface EventReceiverOptions {
  /** Port to bind. 0 picks a free one; read the real one from `onListening`. */
  port: number;
  /** Wall-clock budget: the receiver always closes after this. */
  budgetMs: number;
  /** Stop early once this many deduplicated events arrived. */
  maxEvents: number;
  /** Recorder IPs allowed to POST. `null` = any source (`any_source: true`). */
  allowedSources: string[] | null;
  /** Per-request body cap: larger uploads get 413 and are not counted. */
  maxBodyBytes: number;
  /** Stop early once accepted bodies add up to this. */
  totalBytesCap: number;
  /** Max accepted POSTs per rolling 60 s window (in-memory, per receiver). */
  perMinute: number;
  /** A request that sends nothing for this long gets its socket destroyed. */
  requestTimeoutMs: number;
  /** After stop, wait for 'close' at most this long, then force-close. */
  drainMs: number;
  /** Fires once listening, with the real port (matters when `port: 0`). */
  onListening?: (info: { port: number }) => void;
}

export interface ReceivedEvent {
  brief: AlarmBrief;
  pictures: number;
  picture_bytes: number;
  at: string;
}

export type StopReason = 'budget' | 'max_events' | 'byte_cap' | 'closed';

export interface EventReceiverResult {
  events: ReceivedEvent[];
  /** Sum of accepted body lengths only: 413s never add to it. */
  bytes: number;
  rejected: { source: number; body: number; rate: number; method: number };
  stoppedReason: StopReason;
  /** Real ms between listen and stop (never the configured budget). */
  listenedMs: number;
}

/** `::ffff:127.0.0.1` (IPv4-mapped IPv6) is the same source as `127.0.0.1`. */
export function normalizeSource(addr: string | undefined): string {
  return String(addr ?? '').replace(/^::ffff:/, '');
}

export async function receiveEvents(opts: EventReceiverOptions): Promise<EventReceiverResult> {
  const events: ReceivedEvent[] = [];
  const seen = new Set<string>();
  const rejected = { source: 0, body: 0, rate: 0, method: 0 };
  const hits: number[] = [];
  let bytes = 0;

  let stopped = false;
  let stoppedReason: StopReason | null = null;
  let startedAt = 0;
  let listenedMs = 0;
  let budgetTimer: NodeJS.Timeout | undefined;
  let drainTimer: NodeJS.Timeout | undefined;

  let settle!: (r: EventReceiverResult) => void;
  const outcome = new Promise<EventReceiverResult>((ok) => { settle = ok; });

  const finish = (): void => {
    if (drainTimer) clearTimeout(drainTimer);
    settle({ events, bytes, rejected, stoppedReason: stoppedReason ?? 'closed', listenedMs });
  };

  // The budget closes for real: stop resolves, then the server drains ('close'
  // or drainMs) and force-closes whatever is left.
  const stop = (reason: StopReason): void => {
    if (stopped) return;
    stopped = true;
    stoppedReason = reason;
    listenedMs = Date.now() - startedAt;
    if (budgetTimer) clearTimeout(budgetTimer);
    server.close();
    drainTimer = setTimeout(() => server.closeAllConnections(), opts.drainMs);
  };

  const server = createServer((req, res) => {
    // POST only: a GET here means something else is on the port.
    if (req.method !== 'POST') {
      rejected.method++;
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('method not allowed');
      return;
    }
    const remote = normalizeSource(req.socket.remoteAddress);
    if (opts.allowedSources !== null && !opts.allowedSources.includes(remote)) {
      rejected.source++;
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('source not allowed', () => req.destroy());
      return;
    }
    req.socket.setTimeout(opts.requestTimeoutMs, () => {
      if (!res.writableEnded) req.destroy();
    });
    const now = Date.now();
    while (hits.length && now - hits[0] > 60_000) hits.shift();
    if (hits.length >= opts.perMinute) {
      rejected.rate++;
      res.writeHead(429, { 'content-type': 'text/plain' });
      res.end('rate limit exceeded', () => req.destroy());
      return;
    }
    hits.push(now);

    const chunks: Buffer[] = [];
    let size = 0;
    let answered = false;
    req.on('data', (c: Buffer) => {
      if (answered) return;
      size += c.length;
      if (size > opts.maxBodyBytes) {
        answered = true;
        rejected.body++;
        res.writeHead(413, { 'content-type': 'text/plain' });
        res.end('body too large', () => req.destroy());
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (answered) return;
      req.socket.setTimeout(0);
      const raw = Buffer.concat(chunks);
      bytes += raw.length;
      const { event, pictures } = parseAlarmBody(raw, String(req.headers['content-type'] ?? ''));
      const brief = summarizeAlarm(event);
      // Fingerprint for dedup: a retried upload would otherwise fill the
      // list with one logical event N times.
      const key = JSON.stringify([brief.eventType, brief.eventState, brief.dateTime, brief.channel, brief.uuid]);
      if (!seen.has(key)) {
        seen.add(key);
        events.push({ brief, pictures: pictures.length, picture_bytes: pictures.reduce((a, b) => a + b.length, 0), at: new Date().toISOString() });
      }
      // 2xx or the device treats it as a failed upload and retries.
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      if (bytes >= opts.totalBytesCap) stop('byte_cap');
      else if (events.length >= opts.maxEvents) stop('max_events');
    });
  });

  server.once('close', () => finish());
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    // 0.0.0.0, never 127.0.0.1: the recorder's POST arrives from the LAN,
    // and a loopback bind is the classic push-mode mistake.
    server.listen(opts.port, '0.0.0.0', () => {
      server.off('error', fail);
      ok();
    });
  });
  startedAt = Date.now();
  budgetTimer = setTimeout(() => stop('budget'), opts.budgetMs);
  const addr = server.address();
  opts.onListening?.({ port: typeof addr === 'object' && addr ? addr.port : opts.port });
  return outcome;
}
