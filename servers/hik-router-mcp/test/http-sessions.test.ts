// Task 2 (A1): every MCP session is bound to the OAuth client that created
// it (or to 'local' without OAuth). A session id from another owner must look
// exactly like an unknown id, and per-owner/global caps reject new sessions.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveHttpConfig, startMcpHttp, type HttpHandle } from '../src/http.js';
import { OAuthServer, pkceChallenge, resolveOAuthConfig } from '../src/oauth.js';

const PASSWORD = 'clave-de-prueba';
const ISSUER = 'https://demo.example/';
const REDIRECT_URI = 'http://127.0.0.1:9999/cb';

let handles: HttpHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.map((h) => h.close()));
  handles = [];
});

function track(handle: HttpHandle): HttpHandle {
  handles.push(handle);
  return handle;
}

function serverFactory(): Server {
  const server = new Server(
    { name: 'http-sessions-test', version: '0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
      name: 'ping',
      description: 'ping',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }],
  }));
  return server;
}

function status() {
  return { children: 0, tools: 1, readonly: true, profile: 'test' };
}

function parseBody(text: string, contentType: string | null): any {
  if (!text.trim()) return null;
  if ((contentType ?? '').includes('text/event-stream')) {
    const line = text.split('\n').find((l) => l.startsWith('data: '));
    return line ? JSON.parse(line.slice(6)) : null;
  }
  return JSON.parse(text);
}

interface RpcResult {
  status: number;
  sid: string | null;
  body: any;
}

async function rpc(url: string, body: unknown, opts: { auth?: string; sid?: string } = {}): Promise<RpcResult> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(opts.auth ? { authorization: opts.auth } : {}),
      ...(opts.sid ? { 'mcp-session-id': opts.sid } : {}),
    },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    sid: res.headers.get('mcp-session-id'),
    body: parseBody(await res.text(), res.headers.get('content-type')),
  };
}

let nextId = 100;
function initBody() {
  return {
    jsonrpc: '2.0', id: nextId++, method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'http-sessions-test', version: '0' },
    },
  };
}

function listBody() {
  return { jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} };
}

function toolNames(body: any): string[] {
  return body?.result?.tools?.map((t: { name: string }) => t.name) ?? [];
}

async function healthSessions(origin: string): Promise<number> {
  const res = await fetch(`${origin}/healthz`);
  expect(res.status).toBe(200);
  const data = await res.json() as { sessions: number };
  return data.sessions;
}

async function registerClient(origin: string): Promise<string> {
  const registration = await fetch(`${origin}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'sessions-test', redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' }),
  });
  expect(registration.status).toBe(201);
  const client = await registration.json() as { client_id: string };
  return client.client_id;
}

// PKCE authorize + code exchange for an existing client. Calling it twice for
// the same client_id yields two distinct bearer tokens, as with the shared
// pre-registered OAuth client on the public VPS.
async function issueTokenForClient(
  origin: string,
  clientId: string,
  verifier: string,
): Promise<{ clientId: string; access: string }> {
  const authorizeUrl = new URL(`${origin}/authorize`);
  authorizeUrl.searchParams.set('response_type', 'code');
  authorizeUrl.searchParams.set('client_id', clientId);
  authorizeUrl.searchParams.set('redirect_uri', REDIRECT_URI);
  authorizeUrl.searchParams.set('scope', 'mcp:read');
  authorizeUrl.searchParams.set('code_challenge', pkceChallenge(verifier));
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');
  const page = await fetch(authorizeUrl).then((r) => r.text());
  const requestId = /name="request" value="([^"]+)"/.exec(page)?.[1];
  expect(requestId).toBeTruthy();

  const authorized = await fetch(`${origin}/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request: requestId!, password: PASSWORD }),
    redirect: 'manual',
  });
  expect(authorized.status).toBe(302);
  const code = new URL(authorized.headers.get('location')!).searchParams.get('code');
  expect(code).toBeTruthy();

  const tokenResponse = await fetch(`${origin}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
    }),
  });
  expect(tokenResponse.status).toBe(200);
  const tokens = await tokenResponse.json() as { access_token: string };
  expect(tokens.access_token).toBeTruthy();
  return { clientId, access: tokens.access_token };
}

// Full PKCE flow for one fresh client: register, authorize, exchange the code.
async function issueToken(origin: string, verifier: string): Promise<{ clientId: string; access: string }> {
  const clientId = await registerClient(origin);
  return issueTokenForClient(origin, clientId, verifier);
}

function oauthServer(): OAuthServer {
  return new OAuthServer(
    resolveOAuthConfig({ HIKROUTER_AUTH: 'oauth', HIKROUTER_OAUTH_PASSWORD: PASSWORD, HIKROUTER_OAUTH_ISSUER: ISSUER, HIKROUTER_OAUTH_ALLOW_DCR: '1' }),
    () => undefined,
  );
}

describe('http sessions bound to owner', () => {
  it('rejects a session id owned by another client with the same 404 as an unknown id', async () => {
    const config = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const handle = track(await startMcpHttp(serverFactory, config, status, () => undefined, oauthServer()));
    const origin = new URL(handle.url).origin;
    const a = await issueToken(origin, 'verifier-de-prueba-aaaaaaaaaaaaaaaa-000000000001');
    const b = await issueToken(origin, 'verifier-de-prueba-bbbbbbbbbbbbbbbb-000000000002');

    const initA = await rpc(handle.url, initBody(), { auth: `Bearer ${a.access}` });
    expect(initA.status).toBe(200);
    expect(initA.sid).toBeTruthy();

    const cross = await rpc(handle.url, listBody(), { auth: `Bearer ${b.access}`, sid: initA.sid! });
    expect(cross.status).toBe(404);
    expect(cross.body).toEqual({ error: 'session_not_found' });

    const unknown = await rpc(handle.url, listBody(), { auth: `Bearer ${b.access}`, sid: '00000000-0000-0000-0000-000000000000' });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual(cross.body);
  }, 20000);

  it('reuses the owner session for headerless follow-ups and isolates the other client', async () => {
    const config = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const handle = track(await startMcpHttp(serverFactory, config, status, () => undefined, oauthServer()));
    const origin = new URL(handle.url).origin;
    const a = await issueToken(origin, 'verifier-de-prueba-aaaaaaaaaaaaaaaa-000000000003');
    const b = await issueToken(origin, 'verifier-de-prueba-bbbbbbbbbbbbbbbb-000000000004');

    const initA = await rpc(handle.url, initBody(), { auth: `Bearer ${a.access}` });
    expect(initA.status).toBe(200);

    const listA = await rpc(handle.url, listBody(), { auth: `Bearer ${a.access}` });
    expect(listA.status).toBe(200);
    expect(toolNames(listA.body)).toEqual(['ping']);
    expect(await healthSessions(origin)).toBe(1);

    // B never initialized: it must not fall into A's session.
    const listB = await rpc(handle.url, listBody(), { auth: `Bearer ${b.access}` });
    expect(listB.status).toBe(400);
    expect(await healthSessions(origin)).toBe(1);
  }, 20000);

  it('binds the headerless fallback to the access token when tokens share one client id', async () => {
    const config = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const handle = track(await startMcpHttp(serverFactory, config, status, () => undefined, oauthServer()));
    const origin = new URL(handle.url).origin;
    const clientId = await registerClient(origin);
    const a = await issueTokenForClient(origin, clientId, 'verifier-de-prueba-cccccccccccccccc-000000000008');
    const b = await issueTokenForClient(origin, clientId, 'verifier-de-prueba-dddddddddddddddd-000000000009');
    expect(a.clientId).toBe(b.clientId);
    expect(a.access).not.toBe(b.access);

    const initA = await rpc(handle.url, initBody(), { auth: `Bearer ${a.access}` });
    expect(initA.status).toBe(200);
    expect(initA.sid).toBeTruthy();

    // B uses the same client_id but not A's token: it must never land in A's session.
    const listB = await rpc(handle.url, listBody(), { auth: `Bearer ${b.access}` });
    expect(listB.status).toBe(400);
    expect(listB.body).toEqual({ error: 'missing_session_id' });
    const withSid = await rpc(handle.url, listBody(), { auth: `Bearer ${b.access}`, sid: initA.sid! });
    expect(withSid.status).toBe(404);
    expect(withSid.body).toEqual({ error: 'session_not_found' });

    // A's own headerless follow-up still uses A's session.
    const listA = await rpc(handle.url, listBody(), { auth: `Bearer ${a.access}` });
    expect(listA.status).toBe(200);
    expect(toolNames(listA.body)).toEqual(['ping']);
    expect(await healthSessions(origin)).toBe(1);
  }, 20000);

  it('requires a session header without OAuth (no cross-session shortcut)', async () => {
    const config = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const handle = track(await startMcpHttp(serverFactory, config, status, () => undefined, null));

    // No session at all: a headerless follow-up has nothing to attach to.
    const fresh = await rpc(handle.url, listBody());
    expect(fresh.status).toBe(400);
    expect(fresh.body).toEqual({ error: 'missing_session_id' });

    const init = await rpc(handle.url, initBody());
    expect(init.status).toBe(200);
    expect(init.sid).toBeTruthy();

    // Without OAuth nothing is re-injected: a settled 'local' session still
    // requires the header. The sid returned by initialize keeps working.
    const list = await rpc(handle.url, listBody());
    expect(list.status).toBe(400);
    expect(list.body).toEqual({ error: 'missing_session_id' });

    const withSid = await rpc(handle.url, listBody(), { sid: init.sid! });
    expect(withSid.status).toBe(200);
    expect(toolNames(withSid.body)).toEqual(['ping']);
  }, 20000);

  it('rejects a second initialize over the per-client cap with 503 naming the variable', async () => {
    const config = resolveHttpConfig(
      { HIKROUTER_HTTP_PORT: '0', HIKROUTER_HTTP_MAX_SESSIONS_PER_CLIENT: '1' },
      ['--http'],
    );
    const handle = track(await startMcpHttp(serverFactory, config, status, () => undefined, oauthServer()));
    const origin = new URL(handle.url).origin;
    const a = await issueToken(origin, 'verifier-de-prueba-aaaaaaaaaaaaaaaa-000000000005');

    const first = await rpc(handle.url, initBody(), { auth: `Bearer ${a.access}` });
    expect(first.status).toBe(200);

    const second = await rpc(handle.url, initBody(), { auth: `Bearer ${a.access}` });
    expect(second.status).toBe(503);
    expect(JSON.stringify(second.body)).toContain('HIKROUTER_HTTP_MAX_SESSIONS_PER_CLIENT');
  }, 20000);

  it('rejects a third initialize over the global cap with 503 naming the variable', async () => {
    const config = resolveHttpConfig(
      { HIKROUTER_HTTP_PORT: '0', HIKROUTER_HTTP_MAX_SESSIONS: '2' },
      ['--http'],
    );
    const handle = track(await startMcpHttp(serverFactory, config, status, () => undefined, oauthServer()));
    const origin = new URL(handle.url).origin;
    const a = await issueToken(origin, 'verifier-de-prueba-aaaaaaaaaaaaaaaa-000000000010');
    const b = await issueToken(origin, 'verifier-de-prueba-bbbbbbbbbbbbbbbb-000000000011');
    const c = await issueToken(origin, 'verifier-de-prueba-cccccccccccccccc-000000000012');

    expect((await rpc(handle.url, initBody(), { auth: `Bearer ${a.access}` })).status).toBe(200);
    expect((await rpc(handle.url, initBody(), { auth: `Bearer ${b.access}` })).status).toBe(200);
    const third = await rpc(handle.url, initBody(), { auth: `Bearer ${c.access}` });
    expect(third.status).toBe(503);
    expect(JSON.stringify(third.body)).toContain('HIKROUTER_HTTP_MAX_SESSIONS');
  }, 20000);

  it('admits exactly one of two concurrent initializes under the per-client cap without orphans', async () => {
    const config = resolveHttpConfig(
      { HIKROUTER_HTTP_PORT: '0', HIKROUTER_HTTP_MAX_SESSIONS_PER_CLIENT: '1' },
      ['--http'],
    );
    const handle = track(await startMcpHttp(serverFactory, config, status, () => undefined, oauthServer()));
    const origin = new URL(handle.url).origin;
    const a = await issueToken(origin, 'verifier-de-prueba-aaaaaaaaaaaaaaaa-000000000006');

    const [r1, r2] = await Promise.all([
      rpc(handle.url, initBody(), { auth: `Bearer ${a.access}` }),
      rpc(handle.url, initBody(), { auth: `Bearer ${a.access}` }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 503]);
    expect(await healthSessions(origin)).toBe(1);
  }, 20000);

  it('rate-limits initialize per owner with 429 and Retry-After', async () => {
    // Caps raised high so the 503 session cap cannot mask the 429.
    const config = resolveHttpConfig(
      {
        HIKROUTER_HTTP_PORT: '0',
        HIKROUTER_HTTP_MAX_SESSIONS: '100',
        HIKROUTER_HTTP_MAX_SESSIONS_PER_CLIENT: '100',
      },
      ['--http'],
    );
    const handle = track(await startMcpHttp(serverFactory, config, status, () => undefined, oauthServer()));
    const origin = new URL(handle.url).origin;
    const a = await issueToken(origin, 'verifier-de-prueba-aaaaaaaaaaaaaaaa-000000000007');

    let limited: Response | null = null;
    for (let i = 0; i < 31; i++) {
      const res = await fetch(handle.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${a.access}`,
        },
        body: JSON.stringify(initBody()),
      });
      await res.text();
      if (i < 30) expect(res.status).toBe(200);
      else limited = res;
    }
    expect(limited!.status).toBe(429);
    // Read case-insensitively: the server writes the header in lower case.
    const retryAfter = limited!.headers.get('Retry-After');
    expect(retryAfter).toBeTruthy();
    expect(Number(retryAfter)).toBeGreaterThan(0);
  }, 30000);
});
