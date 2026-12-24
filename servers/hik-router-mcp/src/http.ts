// Optional Streamable HTTP transport for the umbrella.
//
// The default is still stdio: a local MCP client launches the process and talks
// over pipes. `--http` is for a remote connector (ChatGPT, a hosted agent) where
// the client cannot spawn a process. It is deliberately single-tenant: one
// router process, one MCP session per client, no built-in auth yet.
//
// Put TLS and the public hostname in front (Cloudflare Tunnel, Caddy, nginx).
// Do not bind 0.0.0.0 without HIKROUTER_HTTP_ALLOW_REMOTE=1.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { VERSION } from '@hikmcp/shared';
import type { OAuthServer } from './oauth.js';

export interface HttpConfig {
  enabled: boolean;
  host: string;
  port: number;
  path: string;
  allowRemote: boolean;
  /** Global cap on live MCP sessions. Raise with HIKROUTER_HTTP_MAX_SESSIONS. */
  maxSessions: number;
  /** Cap on live MCP sessions per owner (OAuth bearer token, or 'local'). Raise with HIKROUTER_HTTP_MAX_SESSIONS_PER_CLIENT. */
  maxSessionsPerClient: number;
  /** Host allowlist for /mcp (no port, lowercase). Default: bind host + issuer host. */
  allowedHosts: string[];
  /** Origin allowlist for /mcp, or null to ignore Origin (no issuer). */
  allowedOrigins: string[] | null;
}

export type ServerFactory = () => Server;

function truthy(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true';
}

function sessionCap(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${name} must be a positive integer (got ${raw}).`);
  }
  return n;
}

/** Pure config resolver, so the parsing rules are testable without a socket. */
export function resolveHttpConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
  issuer?: string | null,
): HttpConfig {
  const enabled = argv.includes('--http') || truthy(env.HIKROUTER_HTTP);
  const host = env.HIKROUTER_HTTP_HOST?.trim() || '127.0.0.1';
  const rawPort = env.HIKROUTER_HTTP_PORT?.trim() || '8790';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`HIKROUTER_HTTP_PORT must be an integer between 0 and 65535 (got ${rawPort}).`);
  }
  let path = env.HIKROUTER_HTTP_PATH?.trim() || '/mcp';
  if (!path.startsWith('/')) path = `/${path}`;
  if (path.length > 1) path = path.replace(/\/+$/, '');

  const allowRemote = truthy(env.HIKROUTER_HTTP_ALLOW_REMOTE);
  const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  if (!loopback && !allowRemote) {
    throw new Error(
      `HIKROUTER_HTTP_HOST=${host} is not loopback. Set HIKROUTER_HTTP_ALLOW_REMOTE=1 only behind a tunnel or TLS proxy.`,
    );
  }
  return {
    enabled,
    host,
    port,
    path,
    allowRemote,
    maxSessions: sessionCap(env.HIKROUTER_HTTP_MAX_SESSIONS, 8, 'HIKROUTER_HTTP_MAX_SESSIONS'),
    maxSessionsPerClient: sessionCap(env.HIKROUTER_HTTP_MAX_SESSIONS_PER_CLIENT, 4, 'HIKROUTER_HTTP_MAX_SESSIONS_PER_CLIENT'),
    allowedHosts: resolveAllowedHosts(env, host, issuer),
    allowedOrigins: resolveAllowedOrigins(env, issuer),
  };
}

/** A loopback socket address, in any of the forms Node reports it. */
function isLoopbackIp(ip: string | undefined): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/** Fold a Host value (header, bind host or CSV entry) to a bare lowercase host: no port. */
function normalizeHost(value: string): string {
  const v = value.trim().toLowerCase();
  if (v.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::\d+)?$/.exec(v);
    return m ? m[1] : v;
  }
  // A bare IPv6 address carries no port without brackets; only strip :port
  // from a single-colon value whose suffix is all digits.
  if ((v.match(/:/g) ?? []).length === 1) {
    const [host, port] = v.split(':');
    if (/^\d+$/.test(port)) return host;
  }
  return v;
}

function parseHostList(raw: string | undefined): string[] | null {
  if (raw === undefined || raw.trim() === '') return null;
  const list = [...new Set(raw.split(',').map((s) => normalizeHost(s)).filter((s) => s !== ''))];
  return list.length > 0 ? list : null;
}

/** Fold an Origin value to scheme + lowercase host (+ port): no trailing slash. */
function normalizeOrigin(value: string): string {
  return value.trim().toLowerCase().replace(/\/+$/, '');
}

function parseOriginList(raw: string | undefined): string[] | null {
  if (raw === undefined || raw.trim() === '') return null;
  const list = [...new Set(raw.split(',').map(normalizeOrigin).filter((s) => s !== ''))];
  return list.length > 0 ? list : null;
}

function issuerParts(issuer: string | null | undefined): { host: string; origin: string } | null {
  if (!issuer || !issuer.trim()) return null;
  let url: URL;
  try {
    url = new URL(issuer.trim());
  } catch {
    throw new Error('HIKROUTER_OAUTH_ISSUER must be an absolute http(s) URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('HIKROUTER_OAUTH_ISSUER must be an absolute http(s) URL.');
  }
  return { host: url.hostname.toLowerCase(), origin: url.origin };
}

function resolveAllowedHosts(
  env: NodeJS.ProcessEnv,
  bindHost: string,
  issuer?: string | null,
): string[] {
  const explicit = parseHostList(env.HIKROUTER_HTTP_ALLOWED_HOSTS);
  if (explicit) return explicit;
  const hosts = [normalizeHost(bindHost)];
  const parts = issuerParts(issuer ?? null);
  if (parts && !hosts.includes(parts.host)) hosts.push(parts.host);
  return hosts;
}

function resolveAllowedOrigins(
  env: NodeJS.ProcessEnv,
  issuer?: string | null,
): string[] | null {
  const explicit = parseOriginList(env.HIKROUTER_HTTP_ALLOWED_ORIGINS);
  if (explicit) return explicit;
  const parts = issuerParts(issuer ?? null);
  return parts ? [parts.origin] : null;
}

/**
 * The /healthz body, chosen without opening a socket so it stays testable:
 * loopback sees the full diagnostic body, anyone else only `{ok, service}`.
 */
export function healthBody(socketIp: string | undefined, full: Record<string, unknown>): Record<string, unknown> {
  if (isLoopbackIp(socketIp)) return full;
  return { ok: true, service: 'hik-router-mcp' };
}

export interface HttpHandle {
  url: string;
  close: () => Promise<void>;
  /** The underlying server, exposed so tests can assert hardening timeouts. */
  server: import('node:http').Server;
}

export interface HttpStatus {
  children: number;
  tools: number;
  readonly: boolean;
  profile: string;
}

interface HttpSession {
  server: Server;
  transport: StreamableHTTPServerTransport;
  /** OAuth bearer-token id that created the session, or 'local' without OAuth. */
  owner: string;
  createdAt: number;
}

/**
 * initialize is session setup, not steady traffic: a handful per connector is
 * normal. 30/min per owner (fixed 60 s window, in memory) stops a tight
 * reconnect loop from churning Servers while staying far above real use
 * (one ChatGPT connector initializes once and reuses the session).
 */
const INITIALIZE_RATE_LIMIT = 30;
const INITIALIZE_RATE_WINDOW_MS = 60_000;

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extra,
  });
  res.end(text);
}

/**
 * Runs the MCP server over Streamable HTTP. A Server instance cannot reconnect
 * to a second transport, so each session gets its own Server from the factory.
 * `port: 0` asks the OS for a free port (used by tests and local demos).
 */
export async function startMcpHttp(
  newServer: ServerFactory,
  config: HttpConfig,
  status: () => HttpStatus,
  log: (message: string) => void = (message) => console.error(message),
  oauth: OAuthServer | null = null,
): Promise<HttpHandle> {
  const sessions = new Map<string, HttpSession>();
  // Reservations for initialize calls that passed the caps but have not
  // registered their session yet. The check and the reservation run in the
  // same synchronous block, so two concurrent initializes cannot both slip
  // under a cap of 1.
  const initializingByOwner = new Map<string, number>();
  let initializingTotal = 0;
  // Fixed 60 s initialize budget per owner, in memory.
  const initializeHits = new Map<string, { count: number; resetAt: number }>();

  function countOwnerSessions(owner: string): number {
    let n = 0;
    for (const session of sessions.values()) if (session.owner === owner) n++;
    return n;
  }

  function mostRecentSession(owner: string): HttpSession | null {
    let found: HttpSession | null = null;
    for (const session of sessions.values()) if (session.owner === owner) found = session;
    return found;
  }

  async function openSession(owner: string): Promise<HttpSession> {
    const server = newServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });
    transport.onerror = (error) => log(`hik-router-mcp: http transport error: ${error.message}`);
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id) sessions.delete(id);
      void server.close().catch(() => undefined);
    };
    await server.connect(transport);
    return { server, transport, owner, createdAt: Date.now() };
  }

  async function readJsonBody(req: IncomingMessage): Promise<{ method?: string; body?: unknown } | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > 1_048_576) throw new Error('request body too large');
      chunks.push(buf);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text) return {};
    const parsed = JSON.parse(text) as unknown;
    const message = Array.isArray(parsed) ? parsed[0] : parsed;
    return message && typeof message === 'object'
      ? { body: parsed, method: (message as { method?: unknown }).method as string | undefined }
      : { body: parsed };
  }

  /** Fixed-window initialize budget per owner. Returns false after answering 429. */
  function checkInitializeRate(owner: string, res: ServerResponse): boolean {
    const now = Date.now();
    const entry = initializeHits.get(owner);
    if (!entry || entry.resetAt <= now) {
      initializeHits.set(owner, { count: 1, resetAt: now + INITIALIZE_RATE_WINDOW_MS });
      return true;
    }
    if (entry.count >= INITIALIZE_RATE_LIMIT) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      sendJson(res, 429, {
        error: 'rate_limited',
        message: 'Too many initialize requests for this client; retry later.',
      }, { 'retry-after': String(retryAfter) });
      return false;
    }
    entry.count++;
    return true;
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (oauth && await oauth.handle(req, res, url)) return;
    if (url.pathname === '/healthz') {
      const s = status();
      sendJson(res, 200, healthBody(req.socket.remoteAddress, {
        ok: true,
        service: 'hik-router-mcp',
        version: VERSION,
        transport: 'streamable-http',
        auth: oauth ? 'oauth' : 'none',
        sessions: sessions.size,
        ...s,
      }));
      return;
    }
    if (url.pathname !== config.path) {
      sendJson(res, 404, { error: 'not_found', path: url.pathname });
      return;
    }

    // A foreign Host or Origin never reaches the OAuth check: no password
    // attempt is spent and no session is created for it.
    const host = normalizeHost(typeof req.headers.host === 'string' ? req.headers.host : '');
    if (!config.allowedHosts.includes(host)) {
      sendJson(res, 403, {
        error: 'forbidden_host',
        message: 'This Host is not allowed; set HIKROUTER_HTTP_ALLOWED_HOSTS to allow it.',
      });
      return;
    }
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (origin !== '' && config.allowedOrigins && !config.allowedOrigins.includes(normalizeOrigin(origin))) {
      sendJson(res, 403, {
        error: 'forbidden_origin',
        message: 'This Origin is not allowed; set HIKROUTER_HTTP_ALLOWED_ORIGINS to allow it.',
      });
      return;
    }

    let owner = 'local';
    if (oauth) {
      const check = oauth.validate(req);
      if (!check.ok) {
        oauth.challenge(res, req, check.reason);
        return;
      }
      // Bind the session to the token, not only to the shared client_id:
      // two users of the same pre-registered client have different tokens.
      owner = check.tokenId;
    }

    const sid = typeof req.headers['mcp-session-id'] === 'string'
      ? req.headers['mcp-session-id']
      : undefined;

    if (sid) {
      const session = sessions.get(sid);
      // A session id from another owner is indistinguishable from an unknown
      // one: same status, same body.
      if (!session || session.owner !== owner) {
        sendJson(res, 404, { error: 'session_not_found' });
        return;
      }
      await session.transport.handleRequest(req, res);
      return;
    }

    // The first initialize arrives without a session header. ChatGPT also
    // retries it after a dropped connection, so every such POST gets a fresh
    // Server+transport instead of hitting "Server already initialized".
    if (req.method !== 'POST') {
      sendJson(res, 400, { error: 'missing_session_id' });
      return;
    }

    let parsed: { method?: string; body?: unknown } | null = null;
    try {
      parsed = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { error: 'invalid_request_body', message: (error as Error)?.message });
      return;
    }

    // A follow-up can arrive while `initialize` is still in flight. Wait for
    // the session it creates instead of opening a new, uninitialized Server.
    // Re-injection is scoped to the same OAuth owner: another owner's session
    // is never reused. Without OAuth there is no owner to scope to, so a
    // headerless non-initialize request is always rejected (400) — even when
    // a settled 'local' session exists. The old global lastSession shortcut
    // is gone.
    if (parsed?.method !== 'initialize') {
      if (!oauth) {
        sendJson(res, 400, { error: 'missing_session_id' });
        return;
      }
      let owned = mostRecentSession(owner);
      if (!owned) {
        for (let i = 0; i < 40 && !owned; i++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          owned = mostRecentSession(owner);
        }
        if (!owned) {
          sendJson(res, 400, { error: 'missing_session_id' });
          return;
        }
      }

      // Some clients (ChatGPT among them) initialize once and then omit
      // Mcp-Session-Id. Sending those follow-ups to the most recent session of
      // the same owner keeps the connection usable; only a new `initialize`
      // opens a new session.
      // The SDK transport itself rejects a request without this header even
      // when we already know the session, so restore it before delegating.
      const reused = owned.transport.sessionId;
      if (reused) {
        req.headers['mcp-session-id'] = reused;
        // @hono/node-server may materialize the web Headers from rawHeaders,
        // so keep both views in sync or the SDK still reports a missing header.
        const raw = req.rawHeaders;
        let found = false;
        for (let i = 0; i < raw.length; i += 2) {
          if (raw[i].toLowerCase() === 'mcp-session-id') {
            raw[i + 1] = reused;
            found = true;
            break;
          }
        }
        if (!found) raw.push('mcp-session-id', reused);
      }
      await owned.transport.handleRequest(req, res, parsed?.body);
      return;
    }

    // A new `initialize` always opens a fresh Server+transport instead of
    // hitting "Server already initialized" (ChatGPT retries it after a
    // dropped connection). New sessions are rejected — never silently evicted —
    // once the global or the per-owner cap is reached.
    if (!checkInitializeRate(owner, res)) return;
    // The check and the reservation below run in one synchronous block, so a
    // concurrent initialize cannot slip under the same cap (no orphans).
    const reservedOwner = (initializingByOwner.get(owner) ?? 0) + countOwnerSessions(owner);
    if (sessions.size + initializingTotal >= config.maxSessions) {
      sendJson(res, 503, {
        error: 'session_limit_reached',
        message: `Session limit reached (${sessions.size} live); raise HIKROUTER_HTTP_MAX_SESSIONS to allow more.`,
      });
      return;
    }
    if (reservedOwner >= config.maxSessionsPerClient) {
      sendJson(res, 503, {
        error: 'session_limit_reached',
        message: `Per-client session limit reached; raise HIKROUTER_HTTP_MAX_SESSIONS_PER_CLIENT to allow more.`,
      });
      return;
    }
    initializingByOwner.set(owner, (initializingByOwner.get(owner) ?? 0) + 1);
    initializingTotal++;
    try {
      const session = await openSession(owner);
      try {
        await session.transport.handleRequest(req, res, parsed?.body);
      } finally {
        const id = session.transport.sessionId;
        if (id) {
          sessions.set(id, session);
        } else {
          await session.server.close().catch(() => undefined);
        }
      }
    } finally {
      initializingByOwner.set(owner, (initializingByOwner.get(owner) ?? 1) - 1);
      initializingTotal--;
    }
  }

  const httpServer = createServer((req, res) => {
    void route(req, res).catch((error: unknown) => {
      log(`hik-router-mcp: http request failed: ${(error as Error)?.message ?? error}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'transport_error' });
      else res.end();
    });
  });
  httpServer.requestTimeout = 30_000;
  httpServer.headersTimeout = 10_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    httpServer.once('error', onError);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off('error', onError);
      resolve();
    });
  });

  const address = httpServer.address();
  const boundPort = typeof address === 'object' && address ? address.port : config.port;
  const hostForUrl = config.host.includes(':') ? `[${config.host}]` : config.host;
  const url = `http://${hostForUrl}:${boundPort}${config.path}`;
  log(`hik-router-mcp: streamable HTTP on ${url} (auth ${oauth ? 'oauth' : 'none'}; loopback=${!config.allowRemote})`);

  return {
    url,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await Promise.allSettled([...sessions.values()].map((s) => s.server.close()));
      sessions.clear();
    },
    server: httpServer,
  };
}
