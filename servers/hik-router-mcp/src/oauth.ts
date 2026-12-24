// Minimal OAuth 2.1 authorization server for the remote MCP mode.
//
// Scope: one tenant, one password. DCR clients persist in a local JSON file so
// a connector survives a restart; codes and tokens stay in memory and do not.
//
// Implements the pieces the MCP spec needs:
//   - protected resource metadata (RFC 9728)
//   - authorization server metadata (RFC 8414)
//   - authorization code + PKCE S256 (OAuth 2.1)
//   - dynamic client registration (RFC 7591)
//   - opaque bearer access tokens + refresh tokens
//
// It deliberately does not implement OpenID Connect, user accounts or a
// persistent database. The login is a single shared password.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { securePath } from '@hikmcp/shared';

export interface OAuthConfig {
  enabled: boolean;
  password: string | null;
  issuer: string | null;
  mcpPath: string;
  accessTtlSec: number;
  refreshTtlSec: number;
  codeTtlSec: number;
  requestTtlSec: number;
  clientId: string | null;
  clientSecret: string | null;
  staticRedirectUris: string[];
  /** DCR clients survive a restart; tokens and codes still do not. */
  clientsFile: string | null;
  /**
   * Dynamic client registration (RFC 7591). Off by default; set
   * HIKROUTER_OAUTH_ALLOW_DCR=1 to enable it. With DCR off, connectors
   * must use the pre-registered static client (HIKROUTER_OAUTH_CLIENT_ID).
   */
  allowDcr: boolean;
  /**
   * Cap on registered clients (static + DCR). When full, /register answers
   * 503; no client is ever evicted. Set with HIKROUTER_OAUTH_MAX_CLIENTS
   * (default 32, bounds 1..1000).
   */
  maxClients: number;
  /**
   * Cap on live pending authorization requests. When full, GET /authorize
   * answers 503; nothing is evicted. Set with HIKROUTER_OAUTH_MAX_PENDING
   * (default 64, bounds 1..10000).
   */
  maxPending: number;
  /**
   * Cap on live authorization codes. When full, POST /authorize answers 503;
   * nothing is evicted. Set with HIKROUTER_OAUTH_MAX_CODES
   * (default 64, bounds 1..10000).
   */
  maxCodes: number;
  /**
   * Cap on live access tokens (refresh tokens ride along with their access
   * peer). When full, /token answers 503; nothing is evicted. Set with
   * HIKROUTER_OAUTH_MAX_TOKENS (default 256, bounds 1..10000).
   */
  maxTokens: number;
  /**
   * Socket IPs whose `X-Forwarded-*` headers are honoured. Exact IP match,
   * plus IPv4 CIDR (`a.b.c.d/n`). IPv6 only as exact literals (`::1`);
   * the sole accepted IPv6 CIDR is `::1/128`.
   */
  trustedProxies: string[];
}

function truthy(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true';
}

/**
 * Boot-gate criterion for `--http`: serving without authentication is never
 * implicit. Any non-empty HIKROUTER_AUTH counts as explicit (an unknown value
 * still aborts at boot, with resolveOAuthConfig's precise error); the legacy
 * HIKROUTER_OAUTH flag only counts when truthy ('1'/'true'), the same
 * criterion resolveOAuthConfig uses — so HIKROUTER_OAUTH=0 aborts instead of
 * silently resolving to mode:none.
 */
export function isExplicitHttpAuth(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.HIKROUTER_AUTH ?? '').trim() !== '') return true;
  return truthy(env.HIKROUTER_OAUTH);
}

/** Hardened responses on every OAuth endpoint (design A7). */
const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

function intEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw ?? fallback);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`invalid OAuth lifetime: ${raw} (expected ${min}..${max} seconds)`);
  }
  return n;
}

function isValidIPv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}

/** Strip the IPv4-mapped IPv6 prefix and lowercase, for comparison only. */
function normalizeIp(ip: string): string {
  let value = ip.trim().toLowerCase();
  if (value.startsWith('::ffff:')) value = value.slice('::ffff:'.length);
  return value;
}

/** Validate one trusted-proxy entry; normalize `::1/128` to `::1`. */
function normalizeTrustedProxyEntry(entry: string): string {
  if (entry.includes('/')) {
    const slash = entry.lastIndexOf('/');
    const addr = entry.slice(0, slash).trim();
    const prefix = entry.slice(slash + 1).trim();
    if (addr.includes(':')) {
      if (entry.trim() === '::1/128') return '::1';
      throw new Error(
        `HIKROUTER_OAUTH_TRUSTED_PROXIES: unsupported IPv6 CIDR "${entry}" (use an exact IPv6 address; only ::1/128 is accepted).`,
      );
    }
    const bits = Number(prefix);
    if (!isValidIPv4(addr) || !Number.isInteger(bits) || bits < 0 || bits > 32) {
      throw new Error(
        `HIKROUTER_OAUTH_TRUSTED_PROXIES: invalid entry "${entry}" (expected an IP address or IPv4 CIDR a.b.c.d/n).`,
      );
    }
    return `${addr}/${bits}`;
  }
  if (entry.includes(':')) return entry;
  if (isValidIPv4(entry)) return entry;
  throw new Error(
    `HIKROUTER_OAUTH_TRUSTED_PROXIES: invalid entry "${entry}" (expected an IP address or IPv4 CIDR a.b.c.d/n).`,
  );
}

function parseTrustedProxies(raw: string | undefined): string[] {
  const text = raw?.trim() ?? '';
  const source = text === '' ? '127.0.0.1,::1' : text;
  return source.split(',').map((s) => s.trim()).filter(Boolean).map(normalizeTrustedProxyEntry);
}

function ipv4CidrContains(cidr: string, ip: string): boolean {
  const slash = cidr.lastIndexOf('/');
  const base = cidr.slice(0, slash);
  const bits = Number(cidr.slice(slash + 1));
  if (!isValidIPv4(ip)) return false;
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
  return (ipv4ToInt(base) & mask) === (ipv4ToInt(ip) & mask);
}

function parseMaxClients(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 32;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 1000) {
    throw new Error(`HIKROUTER_OAUTH_MAX_CLIENTS must be an integer between 1 and 1000 (got ${raw}).`);
  }
  return n;
}

function parseBoundedCap(raw: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max} (got ${raw}).`);
  }
  return n;
}

/** Host literals where plain http redirect_uris are accepted. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function validateStaticRedirectUri(uri: string): void {
  const fail = (why: string): never => {
    throw new Error(`HIKROUTER_OAUTH_REDIRECT_URIS: invalid redirect_uri "${uri}" (${why}).`);
  };
  if (uri.length > 2048) fail('longer than 2048 characters');
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error(`HIKROUTER_OAUTH_REDIRECT_URIS: invalid redirect_uri "${uri}" (not a parseable absolute URL).`);
  }
  if (parsed.hash) fail('fragment (#...) is not allowed');
  if (parsed.protocol === 'https:') return;
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) return;
  fail('scheme must be https, or http only for localhost/127.0.0.1/[::1]');
}

function parseStaticRedirectUris(raw: string | undefined): string[] {
  const uris = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (uris.includes('*')) {
    throw new Error(
      'HIKROUTER_OAUTH_REDIRECT_URIS: "*" (allow any redirect) is not supported; list explicit https or localhost redirect_uris instead.',
    );
  }
  for (const uri of uris) validateStaticRedirectUri(uri);
  return uris;
}

/** Pure config resolver, testable without opening a socket. */
export function resolveOAuthConfig(env: NodeJS.ProcessEnv = process.env, mcpPath = '/mcp'): OAuthConfig {
  const rawMode = (env.HIKROUTER_AUTH ?? '').trim().toLowerCase();
  const mode = rawMode || (truthy(env.HIKROUTER_OAUTH) ? 'oauth' : 'none');
  if (mode !== 'none' && mode !== 'oauth') {
    throw new Error(`HIKROUTER_AUTH must be "oauth" or "none" (got ${mode}).`);
  }
  const enabled = mode === 'oauth';
  const password = env.HIKROUTER_OAUTH_PASSWORD?.trim() ?? '';
  if (enabled && password.length < 8) {
    throw new Error('HIKROUTER_OAUTH_PASSWORD is required when HIKROUTER_AUTH=oauth (minimum 8 characters).');
  }
  const issuer = env.HIKROUTER_OAUTH_ISSUER?.trim().replace(/\/+$/, '') || null;
  if (issuer && !/^https?:\/\/[^/]+/.test(issuer)) {
    throw new Error('HIKROUTER_OAUTH_ISSUER must be an absolute http(s) URL.');
  }
  if (enabled && !issuer) {
    throw new Error('HIKROUTER_OAUTH_ISSUER is required when HIKROUTER_AUTH=oauth (set it to the public http(s) URL of this router).');
  }
  const clientId = env.HIKROUTER_OAUTH_CLIENT_ID?.trim() || null;
  const staticRedirectUris = parseStaticRedirectUris(env.HIKROUTER_OAUTH_REDIRECT_URIS);
  if (clientId && staticRedirectUris.length === 0) {
    throw new Error(
      'HIKROUTER_OAUTH_REDIRECT_URIS: HIKROUTER_OAUTH_CLIENT_ID is set but no redirect_uri is configured; add at least one explicit https or localhost redirect_uri.',
    );
  }
  return {
    enabled,
    password: enabled ? password : null,
    issuer,
    mcpPath: mcpPath.startsWith('/') ? mcpPath : `/${mcpPath}`,
    accessTtlSec: intEnv(env.HIKROUTER_OAUTH_ACCESS_TTL, 3600, 60, 86400),
    refreshTtlSec: intEnv(env.HIKROUTER_OAUTH_REFRESH_TTL, 2592000, 300, 31536000),
    codeTtlSec: intEnv(env.HIKROUTER_OAUTH_CODE_TTL, 300, 30, 900),
    requestTtlSec: intEnv(env.HIKROUTER_OAUTH_REQUEST_TTL, 1800, 60, 86400),
    clientId,
    clientSecret: env.HIKROUTER_OAUTH_CLIENT_SECRET?.trim() || null,
    staticRedirectUris,
    clientsFile: env.HIKROUTER_OAUTH_CLIENTS_FILE?.trim() || null,
    trustedProxies: parseTrustedProxies(env.HIKROUTER_OAUTH_TRUSTED_PROXIES),
    allowDcr: truthy(env.HIKROUTER_OAUTH_ALLOW_DCR),
    maxClients: parseMaxClients(env.HIKROUTER_OAUTH_MAX_CLIENTS),
    maxPending: parseBoundedCap(env.HIKROUTER_OAUTH_MAX_PENDING, 64, 1, 10000, 'HIKROUTER_OAUTH_MAX_PENDING'),
    maxCodes: parseBoundedCap(env.HIKROUTER_OAUTH_MAX_CODES, 64, 1, 10000, 'HIKROUTER_OAUTH_MAX_CODES'),
    maxTokens: parseBoundedCap(env.HIKROUTER_OAUTH_MAX_TOKENS, 256, 1, 10000, 'HIKROUTER_OAUTH_MAX_TOKENS'),
  };
}

function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function htmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
    ...extra,
  });
  res.end(text);
}

async function readBody(req: IncomingMessage, limit = 65536): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseBody(raw: string, contentType: string): Record<string, string> {
  if (contentType.includes('application/json')) {
    const value = raw ? JSON.parse(raw) : {};
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => typeof v === 'string')
        .map(([k, v]) => [k, v as string]),
    );
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

interface Client {
  id: string;
  secret?: string;
  name: string;
  redirectUris: string[];
  allowAnyRedirect: boolean;
  authMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  createdAt: number;
}

interface PendingAuthorization {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scope: string;
  expiresAt: number;
  /** Set after the first successful POST so a double submit replays the same redirect. */
  issuedCode?: string;
}

interface AuthCode {
  requestId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  expiresAt: number;
}

interface AccessToken {
  clientId: string;
  scope: string;
  expiresAt: number;
  /** The refresh token issued in the same pair; revoked together. */
  peer: string;
}

interface RefreshToken {
  clientId: string;
  scope: string;
  expiresAt: number;
  /** The access token issued in the same pair; revoked together. */
  peer: string;
}

type TokenCheck =
  | { ok: true; clientId: string; tokenId: string }
  | { ok: false; reason: 'missing' | 'invalid' };

interface FailureEntry {
  count: number;
  until: number;
  /** Instant of the last failed attempt; the entry expires 15 min after it. */
  lastAt: number;
}

/** Fixed 60 s window, 30 requests per minute, per IP+endpoint. */
const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW_MS = 60_000;
/** Password-failure entries die 15 min after the last failure, whatever `until` says. */
const FAILURE_ENTRY_TTL_MS = 15 * 60_000;
/** Sweep cadence for every in-memory OAuth map. */
const PURGE_INTERVAL_MS = 60_000;

export class OAuthServer {
  private readonly clients = new Map<string, Client>();
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, AuthCode>();
  private readonly access = new Map<string, AccessToken>();
  private readonly refresh = new Map<string, RefreshToken>();
  private readonly failures = new Map<string, FailureEntry>();
  /** One bucket per IP+endpoint (`${ip}\n${endpoint}`), fixed 60 s window. */
  private readonly rateLimits = new Map<string, { count: number; resetAt: number }>();
  private readonly purgeTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly config: OAuthConfig,
    private readonly log: (message: string) => void = (message) => console.error(message),
  ) {
    if (config.staticRedirectUris.includes('*')) {
      throw new Error(
        'HIKROUTER_OAUTH_REDIRECT_URIS: "*" (allow any redirect) is not supported; list explicit redirect_uris instead.',
      );
    }
    if (config.allowDcr) {
      this.log(
        'oauth: dynamic client registration is ENABLED (HIKROUTER_OAUTH_ALLOW_DCR=1); pre-register clients and leave DCR off when possible.',
      );
    }
    this.loadClients();
    if (config.clientId) {
      this.clients.set(config.clientId, {
        id: config.clientId,
        secret: config.clientSecret ?? undefined,
        name: 'cliente configurado',
        redirectUris: config.staticRedirectUris,
        allowAnyRedirect: false,
        authMethod: config.clientSecret ? 'client_secret_post' : 'none',
        createdAt: Date.now(),
      });
    }
    const timer = setInterval(() => {
      try {
        this.purge();
      } catch {
        // purge() only deletes map entries; never let the sweeper throw.
      }
    }, PURGE_INTERVAL_MS);
    if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
      (timer as unknown as { unref: () => void }).unref();
    }
    this.purgeTimer = timer;
  }

  /** Drop every expired entry so the in-memory maps stay bounded. Public for tests. */
  purge(): void {
    const now = Date.now();
    for (const [key, value] of this.pending) {
      if (value.expiresAt <= now) this.pending.delete(key);
    }
    for (const [key, value] of this.codes) {
      if (value.expiresAt <= now) this.codes.delete(key);
    }
    for (const [key, value] of this.access) {
      if (value.expiresAt <= now) this.access.delete(key);
    }
    for (const [key, value] of this.refresh) {
      if (value.expiresAt <= now) this.refresh.delete(key);
    }
    for (const [key, value] of this.failures) {
      if (now - value.lastAt >= FAILURE_ENTRY_TTL_MS) this.failures.delete(key);
    }
    for (const [key, value] of this.rateLimits) {
      if (value.resetAt <= now) this.rateLimits.delete(key);
    }
  }

  /** Single rate-limit mechanism shared by every OAuth endpoint. */
  private checkRateLimit(req: IncomingMessage, res: ServerResponse, endpoint: string): boolean {
    const ip = this.clientIp(req);
    const now = Date.now();
    const key = `${ip}\n${endpoint}`;
    const entry = this.rateLimits.get(key);
    if (!entry || entry.resetAt <= now) {
      this.rateLimits.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
      return true;
    }
    if (entry.count >= RATE_LIMIT_MAX) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      sendJson(res, 429, {
        error: 'rate_limited',
        error_description: 'too many requests for this endpoint; retry later',
      }, { 'retry-after': String(retryAfter) });
      return false;
    }
    entry.count++;
    return true;
  }

  /** Public DCR clients are the only thing worth persisting; never the static secret. */
  private loadClients(): void {
    if (!this.config.clientsFile) return;
    let raw: string;
    try {
      raw = readFileSync(this.config.clientsFile, 'utf8');
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      const rows = Array.isArray(parsed) ? parsed : [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const value = row as Record<string, unknown>;
        const id = typeof value.id === 'string' ? value.id : '';
        if (!id.startsWith('mcp_')) continue;
        const authMethod = value.authMethod;
        if (authMethod !== 'none' && authMethod !== 'client_secret_post' && authMethod !== 'client_secret_basic') continue;
        const redirectUris = Array.isArray(value.redirectUris)
          ? value.redirectUris.filter((uri): uri is string => typeof uri === 'string' && uri.length <= 2048)
          : [];
        if (!redirectUris.length) continue;
        this.clients.set(id, {
          id,
          secret: typeof value.secret === 'string' ? value.secret : undefined,
          name: typeof value.name === 'string' ? value.name.slice(0, 100) : 'MCP client',
          redirectUris,
          allowAnyRedirect: false,
          authMethod,
          createdAt: typeof value.createdAt === 'number' ? value.createdAt : Date.now(),
        });
      }
    } catch (error) {
      this.log(`oauth: ignoring unreadable clients file: ${(error as Error)?.message ?? error}`);
    }
  }

  private async persistClients(): Promise<void> {
    if (!this.config.clientsFile) return;
    try {
      const rows = [...this.clients.values()]
        .filter((client) => client.id.startsWith('mcp_'))
        .map((client) => ({
          id: client.id,
          secret: client.secret,
          name: client.name,
          redirectUris: client.redirectUris,
          authMethod: client.authMethod,
          createdAt: client.createdAt,
        }));
      mkdirSync(dirname(this.config.clientsFile), { recursive: true, mode: 0o700 });
      writeFileSync(this.config.clientsFile, `${JSON.stringify(rows, null, 2)}\n`, { mode: 0o600 });
      const hardened = await securePath(this.config.clientsFile);
      if (!hardened.ok) this.log(`oauth: no se pudo restringir ${this.config.clientsFile}: ${hardened.detail}`);
    } catch (error) {
      this.log(`oauth: could not save clients file: ${(error as Error)?.message ?? error}`);
    }
  }

  private baseUrl(req: IncomingMessage): string {
    if (this.config.issuer) return this.config.issuer;
    const rawProto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim();
    const proto = rawProto === 'https' ? 'https' : 'http';
    const rawHost = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost').split(',')[0].trim();
    return `${proto}://${rawHost}`;
  }

  private redirectAllowed(client: Client, uri: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      return false;
    }
    if (parsed.hash) return false;
    if (client.allowAnyRedirect) {
      return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
    }
    return client.redirectUris.includes(uri);
  }

  /** True when this request belonged to the OAuth endpoints. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const base = this.baseUrl(req);
    if (
      url.pathname === '/.well-known/oauth-protected-resource' ||
      url.pathname === `/.well-known/oauth-protected-resource${this.config.mcpPath}`
    ) {
      sendJson(res, 200, {
        resource: `${base}${this.config.mcpPath}`,
        authorization_servers: [base],
        scopes_supported: ['mcp:read'],
        bearer_methods_supported: ['header'],
      }, { 'access-control-allow-origin': '*' });
      return true;
    }
    if (
      url.pathname === '/.well-known/oauth-authorization-server' ||
      url.pathname === '/.well-known/openid-configuration'
    ) {
      sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        revocation_endpoint: `${base}/revoke`,
        ...(this.config.allowDcr ? { registration_endpoint: `${base}/register` } : {}),
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        scopes_supported: ['mcp:read'],
      }, { 'access-control-allow-origin': '*' });
      return true;
    }
    if (url.pathname === '/authorize') {
      if (!this.checkRateLimit(req, res, '/authorize')) return true;
      if (req.method === 'GET') await this.authorizeGet(req, res, url);
      else if (req.method === 'POST') await this.authorizePost(req, res);
      else sendJson(res, 405, { error: 'method_not_allowed' });
      return true;
    }
    if (url.pathname === '/token') {
      if (!this.checkRateLimit(req, res, '/token')) return true;
      if (req.method !== 'POST') sendJson(res, 405, { error: 'method_not_allowed' });
      else await this.token(req, res);
      return true;
    }
    if (url.pathname === '/revoke') {
      if (!this.checkRateLimit(req, res, '/revoke')) return true;
      if (req.method !== 'POST') sendJson(res, 405, { error: 'method_not_allowed' });
      else await this.revoke(req, res);
      return true;
    }
    if (url.pathname === '/register') {
      if (!this.checkRateLimit(req, res, '/register')) return true;
      if (req.method !== 'POST') sendJson(res, 405, { error: 'method_not_allowed' });
      else await this.register(req, res);
      return true;
    }
    return false;
  }

  /** Bearer check for /mcp. */
  validate(req: IncomingMessage): TokenCheck {
    const header = req.headers.authorization;
    if (!header || !/^Bearer\s+/i.test(header)) return { ok: false, reason: 'missing' };
    const value = header.replace(/^Bearer\s+/i, '').trim();
    const token = this.access.get(value);
    if (!token || token.expiresAt <= Date.now()) {
      if (token) this.access.delete(value);
      return { ok: false, reason: 'invalid' };
    }
    if (!this.clients.has(token.clientId)) {
      this.access.delete(value);
      return { ok: false, reason: 'invalid' };
    }
    // Sessions are scoped to the bearer token itself, not just its OAuth
    // client_id: a shared pre-registered client (the public VPS uses one)
    // issues a distinct token per user, and their sessions must not cross.
    const tokenId = createHash('sha256').update(value).digest('hex');
    return { ok: true, clientId: token.clientId, tokenId };
  }

  challenge(res: ServerResponse, req: IncomingMessage, reason: 'missing' | 'invalid'): void {
    const base = this.baseUrl(req);
    const meta = `${base}/.well-known/oauth-protected-resource`;
    const value = `Bearer resource_metadata="${meta}"${reason === 'invalid' ? ', error="invalid_token"' : ''}`;
    sendJson(res, 401, {
      error: reason === 'invalid' ? 'invalid_token' : 'unauthorized',
      error_description: 'A Bearer token is required for /mcp.',
    }, { 'www-authenticate': value });
  }

  private authorizeParams(url: URL): {
    client: Client; redirectUri: string; state?: string; codeChallenge: string; scope: string;
  } | { error: string; description: string; redirectUri?: string; state?: string } {
    const q = url.searchParams;
    const clientId = q.get('client_id') ?? '';
    const client = this.clients.get(clientId);
    const redirectUri = q.get('redirect_uri') ?? '';
    const state = q.get('state') ?? undefined;
    if (!client) return { error: 'invalid_client', description: 'unknown client_id' };
    if (!redirectUri || !this.redirectAllowed(client, redirectUri)) {
      return { error: 'invalid_request', description: 'redirect_uri is not registered' };
    }
    if ((q.get('response_type') ?? '') !== 'code') {
      return { error: 'unsupported_response_type', description: 'only code is supported', redirectUri, state };
    }
    const codeChallenge = q.get('code_challenge') ?? '';
    if (!codeChallenge || (q.get('code_challenge_method') ?? '') !== 'S256') {
      return { error: 'invalid_request', description: 'PKCE with S256 is required', redirectUri, state };
    }
    return {
      client,
      redirectUri,
      state,
      codeChallenge,
      scope: (q.get('scope') || 'mcp:read').slice(0, 200),
    };
  }

  private async authorizeGet(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const params = this.authorizeParams(url);
    if ('error' in params) {
      if (params.redirectUri) this.redirectError(res, params.redirectUri, params.error, params.description, params.state);
      else this.renderError(res, 400, params.error, params.description);
      return;
    }
    if (this.pending.size >= this.config.maxPending) {
      this.renderError(
        res,
        503,
        'temporarily_unavailable',
        `authorization store is full (HIKROUTER_OAUTH_MAX_PENDING=${this.config.maxPending}); retry later`,
      );
      return;
    }
    const requestId = randomToken(18);
    this.pending.set(requestId, {
      clientId: params.client.id,
      clientName: params.client.name,
      redirectUri: params.redirectUri,
      state: params.state,
      codeChallenge: params.codeChallenge,
      scope: params.scope,
      expiresAt: Date.now() + this.config.requestTtlSec * 1000,
    });
    this.renderAuthorize(res, 200, requestId, params.client.name, params.redirectUri, params.scope);
  }

  private async authorizePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, string>;
    try {
      body = parseBody(await readBody(req, 16 * 1024), String(req.headers['content-type'] ?? ''));
    } catch {
      this.renderError(res, 400, 'invalid_request', 'bad form body');
      return;
    }
    const requestId = body.request ?? '';
    const pending = this.pending.get(requestId);
    if (!pending || pending.expiresAt <= Date.now()) {
      this.pending.delete(requestId);
      this.renderError(res, 400, 'expired_request', 'authorization request expired; start the flow again from the MCP client');
      return;
    }
    const ip = this.clientIp(req);
    const lock = this.failures.get(ip);
    if (lock && lock.until > Date.now()) {
      this.renderAuthorize(res, 429, requestId, pending.clientName, pending.redirectUri, pending.scope, 'Demasiados intentos. Espera un minuto.');
      return;
    }
    if (!this.config.password || !safeEqual(body.password ?? '', this.config.password)) {
      const entry: FailureEntry = { count: (lock?.count ?? 0) + 1, until: 0, lastAt: Date.now() };
      if (entry.count >= 5) entry.until = Date.now() + 60_000;
      this.failures.set(ip, entry);
      // At the 5th failure the pending request itself is burnt: even rotating
      // the source IP cannot keep guessing against the same request.
      if (entry.count >= 5) this.pending.delete(requestId);
      this.log('oauth: rejected authorization attempt');
      this.renderAuthorize(res, 401, requestId, pending.clientName, pending.redirectUri, pending.scope, 'Clave incorrecta.');
      return;
    }
    this.failures.delete(ip);

    // Double submit: the first POST already issued a code. Replay the same
    // redirect instead of treating the pending request as expired.
    if (pending.issuedCode) {
      const existing = this.codes.get(pending.issuedCode);
      if (existing && existing.expiresAt > Date.now()) {
        this.redirectAuthorized(res, pending, pending.issuedCode);
        return;
      }
      this.pending.delete(requestId);
      this.renderError(res, 400, 'expired_code', 'authorization code expired; start the flow again from the MCP client');
      return;
    }

    if (this.codes.size >= this.config.maxCodes) {
      this.renderError(
        res,
        503,
        'temporarily_unavailable',
        `authorization code store is full (HIKROUTER_OAUTH_MAX_CODES=${this.config.maxCodes}); retry later`,
      );
      return;
    }
    const code = randomToken(32);
    this.codes.set(code, {
      requestId,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scope: pending.scope,
      expiresAt: Date.now() + this.config.codeTtlSec * 1000,
    });
    pending.issuedCode = code;
    pending.expiresAt = Math.max(pending.expiresAt, Date.now() + this.config.codeTtlSec * 1000);
    this.redirectAuthorized(res, pending, code);
  }

  private redirectAuthorized(res: ServerResponse, pending: PendingAuthorization, code: string): void {
    const location = new URL(pending.redirectUri);
    location.searchParams.set('code', code);
    if (pending.state) location.searchParams.set('state', pending.state);
    res.writeHead(302, { location: location.toString(), 'cache-control': 'no-store', ...SECURITY_HEADERS });
    res.end();
  }

  private async token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, string>;
    try {
      body = parseBody(await readBody(req, 32 * 1024), String(req.headers['content-type'] ?? ''));
    } catch {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'bad token body' });
      return;
    }
    const client = this.authenticateClient(req, body);
    if ('error' in client) {
      sendJson(res, 401, { error: 'invalid_client', error_description: client.error });
      return;
    }
    const grant = body.grant_type ?? '';
    if (grant === 'authorization_code') {
      const code = this.codes.get(body.code ?? '');
      if (!code || code.expiresAt <= Date.now() || code.clientId !== client.id) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'invalid or expired code' });
        return;
      }
      if (body.redirect_uri !== code.redirectUri) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
        return;
      }
      const verifier = body.code_verifier ?? '';
      if (!verifier || !safeEqual(pkceChallenge(verifier), code.codeChallenge)) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
        return;
      }
      this.codes.delete(body.code ?? '');
      this.pending.delete(code.requestId);
      this.issue(res, client.id, code.scope);
      return;
    }
    if (grant === 'refresh_token') {
      const token = this.refresh.get(body.refresh_token ?? '');
      if (!token || token.expiresAt <= Date.now() || token.clientId !== client.id) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'invalid refresh token' });
        return;
      }
      this.refresh.delete(body.refresh_token ?? '');
      this.issue(res, client.id, token.scope);
      return;
    }
    sendJson(res, 400, { error: 'unsupported_grant_type', error_description: 'authorization_code or refresh_token' });
  }

  private async revoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, string>;
    try {
      body = parseBody(await readBody(req, 32 * 1024), String(req.headers['content-type'] ?? ''));
    } catch {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'bad revoke body' });
      return;
    }
    const client = this.authenticateClient(req, body);
    if ('error' in client) {
      sendJson(res, 401, { error: 'invalid_client', error_description: client.error });
      return;
    }
    const presented = body.token ?? '';
    if (!presented) {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'token is required' });
      return;
    }
    // RFC 7009: the presented token and its pair die together. An unknown
    // token still answers 200 so the endpoint is not a token oracle, and a
    // token owned by another client is left alone.
    const at = this.access.get(presented);
    if (at) {
      if (at.clientId === client.id) {
        this.access.delete(presented);
        if (at.peer) this.refresh.delete(at.peer);
      }
      sendJson(res, 200, {});
      return;
    }
    const rt = this.refresh.get(presented);
    if (rt) {
      if (rt.clientId === client.id) {
        this.refresh.delete(presented);
        if (rt.peer) this.access.delete(rt.peer);
      }
      sendJson(res, 200, {});
      return;
    }
    sendJson(res, 200, {});
  }

  private authenticateClient(
    req: IncomingMessage,
    body: Record<string, string>,
  ): Client | { error: string } {
    let id = body.client_id ?? '';
    let secret = body.client_secret ?? '';
    const header = req.headers.authorization;
    if (header?.startsWith('Basic ')) {
      try {
        const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        if (idx >= 0) {
          id = decodeURIComponent(decoded.slice(0, idx));
          secret = decodeURIComponent(decoded.slice(idx + 1));
        }
      } catch {
        return { error: 'bad basic authorization header' };
      }
    }
    const client = this.clients.get(id);
    if (!client) return { error: 'unknown client_id' };
    if (client.secret && !safeEqual(secret, client.secret)) return { error: 'bad client secret' };
    return client;
  }

  private issue(res: ServerResponse, clientId: string, scope: string): void {
    if (this.access.size >= this.config.maxTokens) {
      sendJson(res, 503, {
        error: 'temporarily_unavailable',
        error_description: `token store is full (HIKROUTER_OAUTH_MAX_TOKENS=${this.config.maxTokens}); retry later`,
      });
      return;
    }
    const access = randomToken(32);
    const refresh = randomToken(32);
    this.access.set(access, { clientId, scope, expiresAt: Date.now() + this.config.accessTtlSec * 1000, peer: refresh });
    this.refresh.set(refresh, { clientId, scope, expiresAt: Date.now() + this.config.refreshTtlSec * 1000, peer: access });
    sendJson(res, 200, {
      access_token: access,
      token_type: 'Bearer',
      expires_in: this.config.accessTtlSec,
      refresh_token: refresh,
      scope,
    });
  }

  private async register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.config.allowDcr) {
      sendJson(res, 403, {
        error: 'registration_disabled',
        error_description: 'dynamic client registration is disabled (set HIKROUTER_OAUTH_ALLOW_DCR=1 to enable it)',
      });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(await readBody(req, 32 * 1024)) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'JSON body required' });
      return;
    }
    const rawUris = body.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 10) {
      sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array' });
      return;
    }
    const redirectUris: string[] = [];
    for (const raw of rawUris) {
      if (typeof raw !== 'string' || raw.length > 2048) {
        sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'invalid redirect_uri' });
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'invalid redirect_uri' });
        return;
      }
      const local = parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname);
      if (parsed.hash || (parsed.protocol !== 'https:' && !local)) {
        sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'https or localhost required' });
        return;
      }
      redirectUris.push(raw);
    }
    const requestedAuth = body.token_endpoint_auth_method;
    const authMethod = requestedAuth === 'client_secret_post' || requestedAuth === 'client_secret_basic'
      ? requestedAuth
      : 'none';
    if (this.clients.size >= this.config.maxClients) {
      sendJson(res, 503, {
        error: 'temporarily_unavailable',
        error_description: `client store is full (HIKROUTER_OAUTH_MAX_CLIENTS=${this.config.maxClients}); remove unused clients or raise the limit`,
      });
      return;
    }
    const id = `mcp_${randomToken(16)}`;
    const secret = authMethod === 'none' ? undefined : randomToken(24);
    const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : 'MCP client';
    this.clients.set(id, {
      id,
      secret,
      name,
      redirectUris,
      allowAnyRedirect: false,
      authMethod,
      createdAt: Date.now(),
    });
    await this.persistClients();
    sendJson(res, 201, {
      client_id: id,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: redirectUris,
      client_name: name,
      token_endpoint_auth_method: authMethod,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  }

  private isTrustedProxy(socketIp: string): boolean {
    const ip = normalizeIp(socketIp);
    for (const entry of this.config.trustedProxies) {
      if (entry.includes('/')) {
        if (ipv4CidrContains(entry, ip)) return true;
        continue;
      }
      if (normalizeIp(entry) === ip) return true;
    }
    return false;
  }

  private clientIp(req: IncomingMessage): string {
    const socketIp = req.socket.remoteAddress ?? 'unknown';
    // Never trust client-supplied headers from an untrusted socket.
    if (!this.isTrustedProxy(socketIp)) return socketIp;
    const raw = req.headers['x-forwarded-for'];
    const header = Array.isArray(raw) ? raw.join(',') : (raw ?? '');
    const hops = String(header).split(',').map((s) => s.trim()).filter(Boolean);
    if (!hops.length) return socketIp;
    // Right to left: the last untrusted hop is the closest client address an
    // attacker cannot spoof past a trusted proxy chain.
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!this.isTrustedProxy(hops[i])) return hops[i];
    }
    return hops[0];
  }

  private redirectError(res: ServerResponse, uri: string, error: string, description: string, state?: string): void {
    const location = new URL(uri);
    location.searchParams.set('error', error);
    location.searchParams.set('error_description', description);
    if (state) location.searchParams.set('state', state);
    res.writeHead(302, { location: location.toString(), 'cache-control': 'no-store', ...SECURITY_HEADERS });
    res.end();
  }

  private renderError(res: ServerResponse, status: number, error: string, description: string): void {
    const html = `<!doctype html><html lang="es"><meta charset="utf-8"><title>HikMCP · Error</title>
<body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">
<h1>No se pudo autorizar</h1><p><strong>${htmlEscape(error)}</strong>: ${htmlEscape(description)}</p></body></html>`;
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS });
    res.end(html);
  }

  private renderAuthorize(
    res: ServerResponse,
    status: number,
    requestId: string,
    clientName: string,
    redirectUri: string,
    scope: string,
    error?: string,
  ): void {
    const html = `<!doctype html><html lang="es"><meta charset="utf-8"><title>HikMCP · Autorizar</title>
<body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#111">
<h1 style="margin-bottom:.25rem">HikMCP</h1>
<p style="color:#555;margin-top:0">Autoriza el acceso de solo lectura a tu instalación.</p>
<p><strong>${htmlEscape(clientName)}</strong> solicita <code>${htmlEscape(scope)}</code>.</p>
<p style="font-size:.85rem;color:#666">Volverá a: <code>${htmlEscape(redirectUri)}</code></p>
${error ? `<p style="color:#b00020"><strong>${htmlEscape(error)}</strong></p>` : ''}
<form method="post" action="/authorize">
<input type="hidden" name="request" value="${htmlEscape(requestId)}">
<label>Clave de acceso<br><input type="password" name="password" autofocus required style="width:100%;padding:.6rem;margin:.4rem 0;font-size:1rem"></label>
<button type="submit" style="padding:.6rem 1rem;font-size:1rem">Autorizar</button>
</form>
<p style="font-size:.8rem;color:#777;margin-top:2rem">Los tokens se pierden al reiniciar el router.</p>
</body></html>`;
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      ...SECURITY_HEADERS,
    });
    res.end(html);
  }
}
