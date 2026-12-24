// Webhook receiver for the umbrella router.
//
// The event bus already knows how to normalize, deduplicate and persist events.
// This module is only the HTTP door: a local listener that accepts the callbacks
// a Hikvision platform (or a small relay) posts, then feeds them to the same
// SQLite/FTS5 history. It is intentionally not a public gateway: it binds to
// loopback by default, caps the body at 1 MB, and refuses a non-loopback bind
// without HIKMCP_WEBHOOK_TOKEN or HIKMCP_WEBHOOK_SECRET.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  enrichEventsForSource,
  eventHistoryInfo,
  extractEventList,
  normalizeEvent,
  storeEvents,
  type BusEvent,
  type EventDeps,
  type EventSource,
} from './events.js';

const SOURCES: EventSource[] = ['hikconnect', 'hikpartnerpro', 'hikcentral', 'hikdevice'];
const DEFAULT_PORT = 8787;
const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const SIGNATURE_WINDOW_SECONDS = 300;
const DEFAULT_RATE_LIMIT = 120;
const DEFAULT_MAX_EVENTS = 500;

interface WebhookStats {
  requests: number;
  accepted: number;
  duplicates: number;
  rejected: number;
  rateLimited: number;
  lastEventAt: string | null;
  lastSource: EventSource | null;
  lastError: string | null;
}

interface WebhookState {
  server: Server | null;
  host: string | null;
  port: number | null;
  startedAt: string | null;
  stoppedAt: string | null;
  stats: WebhookStats;
}

const state: WebhookState = {
  server: null,
  host: null,
  port: null,
  startedAt: null,
  stoppedAt: null,
  stats: emptyStats(),
};

// Fixed one-minute windows per client IP. Small and local on purpose: the
// receiver is a callback door, not a public API gateway.
const rateBuckets = new Map<string, { windowStart: number; count: number }>();

function emptyStats(): WebhookStats {
  return {
    requests: 0,
    accepted: 0,
    duplicates: 0,
    rejected: 0,
    rateLimited: 0,
    lastEventAt: null,
    lastSource: null,
    lastError: null,
  };
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

function rateLimitPerMinute(): number {
  return envInt('HIKMCP_WEBHOOK_RATE_LIMIT', DEFAULT_RATE_LIMIT, 0, 100_000);
}

function maxEventsPerRequest(): number {
  return envInt('HIKMCP_WEBHOOK_MAX_EVENTS', DEFAULT_MAX_EVENTS, 1, 5000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function authToken(): string | null {
  const value = process.env.HIKMCP_WEBHOOK_TOKEN?.trim();
  return value ? value : null;
}

function webhookSecret(): string | null {
  const value = process.env.HIKMCP_WEBHOOK_SECRET?.trim();
  return value ? value : null;
}

function headerValue(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value) && value.length > 0 && value[0].trim()) return value[0].trim();
  return null;
}

/** Verify an optional HMAC-SHA256 callback signature over `<timestamp>.<raw body>`. */
function signatureError(req: IncomingMessage, raw: Buffer): string | null {
  const secret = webhookSecret();
  if (!secret) return null;

  const timestamp = headerValue(req, 'x-hikmcp-timestamp');
  const signature = headerValue(req, 'x-hikmcp-signature');
  if (!timestamp || !signature) return 'missing signature';

  const seconds = Number(timestamp);
  if (!Number.isInteger(seconds)) return 'invalid signature timestamp';
  if (Math.abs(Date.now() / 1000 - seconds) > SIGNATURE_WINDOW_SECONDS) return 'stale signature timestamp';

  const match = /^sha256=([0-9a-f]{64})$/i.exec(signature);
  if (!match) return 'invalid signature format';
  const expected = createHmac('sha256', secret).update(timestamp).update('.').update(raw).digest('hex');
  return secretEquals(match[1].toLowerCase(), expected) ? null : 'invalid signature';
}

function clientIp(req: IncomingMessage): string {
  const socketIp = req.socket.remoteAddress ?? 'unknown';
  // When the listener sits behind the local Caddy proxy every request appears
  // to come from 127.0.0.1. In that case use the forwarded client address so
  // the per-IP rate limit keeps working per real caller. The listener is
  // loopback-only by default, so this header cannot be spoofed from outside.
  const isLoopback = socketIp === '127.0.0.1' || socketIp === '::1' || socketIp === '::ffff:127.0.0.1';
  if (!isLoopback) return socketIp;
  const forwarded = headerValue(req, 'x-forwarded-for')
    ?.split(',')[0]
    ?.trim();
  return forwarded || socketIp;
}

function checkRateLimit(req: IncomingMessage): { ok: true } | { ok: false; retryAfter: number } {
  const limit = rateLimitPerMinute();
  if (limit === 0) return { ok: true };

  const now = Date.now();
  const key = clientIp(req);
  const bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.windowStart >= 60_000) {
    rateBuckets.set(key, { windowStart: now, count: 1 });
    return { ok: true };
  }
  if (bucket.count >= limit) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((bucket.windowStart + 60_000 - now) / 1000)) };
  }
  bucket.count += 1;
  return { ok: true };
}

function secretEquals(provided: string | null, expected: string): boolean {
  if (!provided) return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return a.length === b.length && timingSafeEqual(a, b);
}

function queryTokenAllowed(): boolean {
  const raw = process.env.HIKMCP_WEBHOOK_ALLOW_QUERY_TOKEN?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function requestToken(req: IncomingMessage, url: URL): string | null {
  const authorization = req.headers.authorization;
  if (typeof authorization === 'string' && /^bearer\s+/i.test(authorization)) {
    return authorization.replace(/^bearer\s+/i, '').trim();
  }
  const header = req.headers['x-hikmcp-token'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  // The query string is not a secret channel (URLs land in logs and history):
  // ?token= stays off unless the operator opts out explicitly.
  if (queryTokenAllowed()) return url.searchParams.get('token');
  return null;
}

function sourceFromRequest(req: IncomingMessage, url: URL, pathSource: string | null): EventSource {
  const fromPath = pathSource?.trim();
  const fromQuery = url.searchParams.get('source')?.trim();
  const header = req.headers['x-hikmcp-source'];
  const fromHeader = typeof header === 'string' ? header.trim() : null;
  const candidate = fromPath || fromQuery || fromHeader || 'hikconnect';
  if (!SOURCES.includes(candidate as EventSource)) {
    throw new Error(`unknown event source: ${candidate}`);
  }
  return candidate as EventSource;
}

function publicHost(host: string): string {
  // A wildcard bind is not a reachable address for a callback URL.
  return host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
}

export interface WebhookStatus {
  running: boolean;
  host: string | null;
  port: number | null;
  url: string | null;
  paths: { ingest: string[]; health: string };
  authRequired: boolean;
  tokenRequired: boolean;
  signatureRequired: boolean;
  rateLimitPerMinute: number;
  maxEventsPerRequest: number;
  uptimeSeconds: number | null;
  stats: WebhookStats;
  startedAt: string | null;
  stoppedAt: string | null;
  history: ReturnType<typeof eventHistoryInfo>;
  note: string;
}

export function webhookStatus(): WebhookStatus {
  const host = state.host;
  const port = state.port;
  const tokenRequired = authToken() !== null;
  const signatureRequired = webhookSecret() !== null;
  return {
    running: state.server !== null,
    host,
    port,
    url: host && port ? `http://${publicHost(host)}:${port}` : null,
    paths: {
      ingest: ['/webhook', '/webhooks', '/webhook/:source', '/webhooks/:source'],
      health: '/health',
    },
    authRequired: tokenRequired || signatureRequired,
    tokenRequired,
    signatureRequired,
    rateLimitPerMinute: rateLimitPerMinute(),
    maxEventsPerRequest: maxEventsPerRequest(),
    uptimeSeconds: state.startedAt && state.server
      ? Math.max(0, Math.round((Date.now() - Date.parse(state.startedAt)) / 1000))
      : null,
    stats: { ...state.stats },
    startedAt: state.startedAt,
    stoppedAt: state.stoppedAt,
    history: eventHistoryInfo(),
    note: 'Receptor HTTP local. Configura esta URL como callback de la plataforma (detras de un proxy HTTPS si es remoto); los eventos entran al mismo historial SQLite/FTS5 que ev_poll. Loopback por defecto; token y/o firma HMAC para exponerlo.',
  };
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('body too large'), { statusCode: 413 });
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function parseBody(raw: Buffer): unknown {
  const text = raw.toString('utf8').trim();
  if (!text) throw Object.assign(new Error('empty body'), { statusCode: 400 });
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('invalid JSON body'), { statusCode: 400 });
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

// Optional enrichment: the bus can fill camera/area/device for HikCentral
// events, but only if the router hands us its child caller. Without a provider
// (or with the child down) the webhook still stores every event, just
// unenriched: a callback must never be dropped because a lookup failed.
let depsProvider: (() => EventDeps | null) | null = null;

export function setWebhookDeps(provider: (() => EventDeps | null) | null): void {
  depsProvider = provider;
}

async function ingestPayload(source: EventSource, payload: unknown): Promise<{ fresh: BusEvent[]; duplicates: number }> {
  const list = extractEventList(payload);
  const rawList = list.length > 0 ? list : (Array.isArray(payload) ? payload : isRecord(payload) ? [payload] : []);
  const limit = maxEventsPerRequest();
  if (rawList.length > limit) {
    throw Object.assign(new Error(`too many events: ${rawList.length} > ${limit}`), { statusCode: 413 });
  }
  const normalized = rawList.map((raw) => normalizeEvent(source, raw));
  const events = await enrichEventsForSource(source, normalized, depsProvider?.() ?? null);
  return storeEvents(events);
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  state.stats.requests += 1;
  const url = new URL(req.url ?? '/', 'http://localhost');
  const method = (req.method ?? 'GET').toUpperCase();

  if (method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
    sendJson(res, 200, { ok: true, ...webhookStatus() });
    return;
  }

  if (method !== 'POST') {
    res.setHeader('allow', 'GET, POST');
    sendJson(res, 405, { ok: false, error: 'method not allowed' });
    return;
  }

  const match = /^\/(?:webhooks?)(?:\/([^/]+))?\/?$/.exec(url.pathname);
  if (!match) {
    sendJson(res, 404, { ok: false, error: 'not found', paths: webhookStatus().paths });
    return;
  }

  const limit = checkRateLimit(req);
  if (!limit.ok) {
    state.stats.rejected += 1;
    state.stats.rateLimited += 1;
    state.stats.lastError = 'rate limit exceeded';
    res.setHeader('retry-after', String(limit.retryAfter));
    sendJson(res, 429, { ok: false, error: 'rate limit exceeded' });
    return;
  }

  const expected = authToken();
  if (expected && !secretEquals(requestToken(req, url), expected)) {
    state.stats.rejected += 1;
    res.setHeader('www-authenticate', 'Bearer');
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  let source: EventSource;
  try {
    source = sourceFromRequest(req, url, match[1] ?? null);
  } catch (e) {
    state.stats.rejected += 1;
    state.stats.lastError = String((e as Error)?.message ?? e);
    sendJson(res, 400, { ok: false, error: state.stats.lastError });
    return;
  }

  try {
    const raw = await readBody(req);
    const signature = signatureError(req, raw);
    if (signature) {
      state.stats.rejected += 1;
      state.stats.lastError = signature;
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    const payload = parseBody(raw);
    const { fresh, duplicates } = await ingestPayload(source, payload);
    state.stats.accepted += fresh.length;
    state.stats.duplicates += duplicates;
    state.stats.lastSource = source;
    state.stats.lastEventAt = new Date().toISOString();
    state.stats.lastError = null;
    console.error(`ev webhook: ${source} accepted=${fresh.length} duplicates=${duplicates}`);
    sendJson(res, 202, {
      ok: true,
      source,
      accepted: fresh.length,
      duplicates,
      eventIds: fresh.slice(0, 20).map((event) => event.eventId),
      history: eventHistoryInfo(),
    });
  } catch (e) {
    const statusCode = isRecord(e) && typeof e.statusCode === 'number' ? e.statusCode : 500;
    state.stats.rejected += 1;
    state.stats.lastError = String((e as Error)?.message ?? e);
    console.error(`ev webhook: rejected ${source} status=${statusCode}`);
    sendJson(res, statusCode, { ok: false, error: statusCode === 500 ? 'ingest failed' : state.stats.lastError });
  }
}

export async function startWebhook(options: { host?: string; port?: number } = {}): Promise<WebhookStatus> {
  if (state.server) {
    rateBuckets.clear();
    return webhookStatus();
  }

  const host = options.host?.trim() || process.env.HIKMCP_WEBHOOK_HOST?.trim() || '127.0.0.1';
  const rawPort = options.port ?? Number(process.env.HIKMCP_WEBHOOK_PORT ?? DEFAULT_PORT);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid webhook port: ${String(rawPort)}`);
  }
  if (!LOOPBACK_HOSTS.has(host) && !authToken() && !webhookSecret()) {
    throw new Error('refusing to bind a non-loopback webhook host without HIKMCP_WEBHOOK_TOKEN or HIKMCP_WEBHOOK_SECRET');
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((e) => {
      state.stats.rejected += 1;
      state.stats.lastError = String((e as Error)?.message ?? e);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' });
      else res.end();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (e: Error) => {
      server.off('listening', onListening);
      reject(e);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address() as AddressInfo | null;
  state.server = server;
  state.host = host;
  state.port = address?.port ?? port;
  state.startedAt = new Date().toISOString();
  state.stoppedAt = null;
  state.stats = emptyStats();
  rateBuckets.clear();
  if (queryTokenAllowed()) {
    console.error('ev webhook: WARNING HIKMCP_WEBHOOK_ALLOW_QUERY_TOKEN is set; ?token= is accepted. Query strings land in logs and history: prefer the x-hikmcp-token header or an HMAC signature.');
  }
  console.error(`ev webhook: listening on http://${publicHost(host)}:${state.port}`);
  return webhookStatus();
}

export async function stopWebhook(): Promise<WebhookStatus> {
  const server = state.server;
  if (!server) return webhookStatus();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    // Undici keeps idle sockets alive; do not let a test or a restart hang.
    server.closeAllConnections?.();
  });
  state.server = null;
  state.stoppedAt = new Date().toISOString();
  rateBuckets.clear();
  console.error('ev webhook: stopped');
  return webhookStatus();
}

/** Start only when HIKMCP_WEBHOOK_PORT is configured. A failure is logged, never fatal. */
export async function startWebhookFromEnv(): Promise<WebhookStatus | null> {
  const raw = process.env.HIKMCP_WEBHOOK_PORT;
  if (!raw) return null;
  try {
    return await startWebhook();
  } catch (e) {
    console.error(`ev webhook: could not start from env: ${String((e as Error)?.message ?? e)}`);
    return null;
  }
}

export const evWebhookTool = {
  name: 'ev_webhook',
  description: 'ev_webhook (bus de eventos) — receptor HTTP local para callbacks: status muestra si escucha, start lo levanta y stop lo apaga. Acepta POST /webhooks/:source (hikconnect, hikpartnerpro, hikcentral, hikdevice), normaliza y guarda en el mismo historial SQLite/FTS5. Bind loopback por defecto; un host no-loopback exige HIKMCP_WEBHOOK_TOKEN o HIKMCP_WEBHOOK_SECRET (HMAC SHA-256). Limita tamano, eventos y tasa por IP.',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['status', 'start', 'stop'],
        default: 'status',
        description: 'status: estado; start: levantar el receptor; stop: apagarlo.',
      },
      host: {
        type: 'string',
        description: 'Host de escucha. Por defecto HIKMCP_WEBHOOK_HOST o 127.0.0.1. Un host no-loopback exige HIKMCP_WEBHOOK_TOKEN o HIKMCP_WEBHOOK_SECRET.',
      },
      port: {
        type: 'integer',
        minimum: 0,
        maximum: 65535,
        description: 'Puerto de escucha. Por defecto HIKMCP_WEBHOOK_PORT o 8787; 0 elige uno libre.',
      },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
} as const;

export async function runEvWebhook(args: unknown): Promise<Record<string, unknown>> {
  const a = isRecord(args) ? args : {};
  const action = typeof a.action === 'string' ? a.action : 'status';
  if (!['status', 'start', 'stop'].includes(action)) throw new Error(`unknown action: ${action}`);
  if (action === 'status') return { ...webhookStatus() };
  if (action === 'stop') return { ...(await stopWebhook()) };

  const host = typeof a.host === 'string' && a.host.trim() ? a.host.trim() : undefined;
  const port = a.port === undefined ? undefined : Number(a.port);
  return { ...(await startWebhook({ host, port })) };
}
