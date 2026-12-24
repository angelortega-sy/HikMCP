import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { describe, expect, it, vi } from 'vitest';
import { startMcpHttp, resolveHttpConfig } from '../src/http.js';
import { OAuthServer, isExplicitHttpAuth, pkceChallenge, resolveOAuthConfig } from '../src/oauth.js';

describe('oauth config', () => {
  it('is disabled by default', () => {
    const c = resolveOAuthConfig({});
    expect(c).toEqual({
      enabled: false,
      password: null,
      issuer: null,
      mcpPath: '/mcp',
      accessTtlSec: 3600,
      refreshTtlSec: 2592000,
      codeTtlSec: 300,
      requestTtlSec: 1800,
      clientId: null,
      clientSecret: null,
      staticRedirectUris: [],
      clientsFile: null,
      trustedProxies: ['127.0.0.1', '::1'],
      allowDcr: false,
      maxClients: 32,
      maxPending: 64,
      maxCodes: 64,
      maxTokens: 256,
    });
  });

  it('parses HIKROUTER_OAUTH_TRUSTED_PROXIES', () => {
    const c = resolveOAuthConfig({ HIKROUTER_OAUTH_TRUSTED_PROXIES: '10.0.0.1' });
    expect(c.trustedProxies).toEqual(['10.0.0.1']);
  });

  it('rejects an invalid trusted proxy naming the variable', () => {
    expect(() => resolveOAuthConfig({ HIKROUTER_OAUTH_TRUSTED_PROXIES: 'no-es-ip' }))
      .toThrow(/HIKROUTER_OAUTH_TRUSTED_PROXIES/);
  });

  it('rejects an IPv6 CIDR other than ::1/128 naming the variable', () => {
    expect(() => resolveOAuthConfig({ HIKROUTER_OAUTH_TRUSTED_PROXIES: '2001:db8::/32' }))
      .toThrow(/HIKROUTER_OAUTH_TRUSTED_PROXIES/);
  });

  it('requires a password when enabled', () => {
    expect(() => resolveOAuthConfig({ HIKROUTER_AUTH: 'oauth' })).toThrow(/HIKROUTER_OAUTH_PASSWORD/);
    expect(() => resolveOAuthConfig({ HIKROUTER_OAUTH: '1', HIKROUTER_OAUTH_PASSWORD: 'corta' })).toThrow(/minimum 8/);
  });

  it('normalizes the issuer and static client', () => {
    const c = resolveOAuthConfig({
      HIKROUTER_AUTH: 'oauth',
      HIKROUTER_OAUTH_PASSWORD: 'secreto-largo',
      HIKROUTER_OAUTH_ISSUER: 'https://demo.example/',
      HIKROUTER_OAUTH_CLIENT_ID: 'demo',
      HIKROUTER_OAUTH_CLIENT_SECRET: 'cs',
      HIKROUTER_OAUTH_REDIRECT_URIS: 'https://chat.example/cb, http://localhost:9000/cb',
    });
    expect(c.enabled).toBe(true);
    expect(c.issuer).toBe('https://demo.example');
    expect(c.clientId).toBe('demo');
    expect(c.staticRedirectUris).toEqual(['https://chat.example/cb', 'http://localhost:9000/cb']);
  });

  it('requires an issuer when oauth is enabled', () => {
    expect(() => resolveOAuthConfig({ HIKROUTER_AUTH: 'oauth', HIKROUTER_OAUTH_PASSWORD: 'clave-de-prueba' }))
      .toThrow(/HIKROUTER_OAUTH_ISSUER/);
    const c = resolveOAuthConfig({
      HIKROUTER_AUTH: 'oauth',
      HIKROUTER_OAUTH_PASSWORD: 'clave-de-prueba',
      HIKROUTER_OAUTH_ISSUER: 'https://demo.example/',
    });
    expect(c.enabled).toBe(true);
    expect(c.issuer).toBe('https://demo.example');
  });

  it('resolves disabled auth with HIKROUTER_AUTH=none', () => {
    const c = resolveOAuthConfig({ HIKROUTER_AUTH: 'none' });
    expect(c.enabled).toBe(false);
    expect(c.password).toBeNull();
  });

  it('treats the legacy HIKROUTER_OAUTH flag as configured auth', () => {
    const c = resolveOAuthConfig({
      HIKROUTER_OAUTH: '1',
      HIKROUTER_OAUTH_PASSWORD: 'clave-de-prueba',
      HIKROUTER_OAUTH_ISSUER: 'https://demo.example/',
    });
    expect(c.enabled).toBe(true);
  });

  it('rejects an unknown auth mode', () => {
    expect(() => resolveOAuthConfig({ HIKROUTER_AUTH: 'basic' })).toThrow(/oauth" or "none/);
  });

  it('accepts a longer authorization request window', () => {
    const c = resolveOAuthConfig({
      HIKROUTER_AUTH: 'oauth',
      HIKROUTER_OAUTH_PASSWORD: 'clave-de-prueba',
      HIKROUTER_OAUTH_ISSUER: 'https://demo.example/',
      HIKROUTER_OAUTH_REQUEST_TTL: '3600',
    });
    expect(c.requestTtlSec).toBe(3600);
    expect(() => resolveOAuthConfig({
      HIKROUTER_AUTH: 'oauth',
      HIKROUTER_OAUTH_PASSWORD: 'clave-de-prueba',
      HIKROUTER_OAUTH_ISSUER: 'https://demo.example/',
      HIKROUTER_OAUTH_REQUEST_TTL: '10',
    })).toThrow(/invalid OAuth lifetime/);
  });
});

describe('pkce', () => {
  it('matches the RFC 7636 vector', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'))
      .toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
});

describe('oauth DCR gating and redirect validation', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    HIKROUTER_AUTH: 'oauth',
    HIKROUTER_OAUTH_PASSWORD: 'clave-de-prueba',
    HIKROUTER_OAUTH_ISSUER: 'https://demo.example/',
  };

  async function startDcrServer(env: NodeJS.ProcessEnv) {
    const httpConfig = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const oauth = new OAuthServer(resolveOAuthConfig(env), () => undefined);
    const handle = await startMcpHttp(
      () => new Server({ name: 'oauth-dcr', version: '0' }, { capabilities: { tools: {} } }),
      httpConfig,
      () => ({ children: 0, tools: 0, readonly: true, profile: 'operator' }),
      () => undefined,
      oauth,
    );
    return handle;
  }

  async function authorizeForm(origin: string, clientId: string, redirectUri: string) {
    const authorizeUrl = new URL(`${origin}/authorize`);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', clientId);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('scope', 'mcp:read');
    authorizeUrl.searchParams.set('code_challenge', pkceChallenge('verifier-de-prueba-1234567890-abcdefghijklmnop'));
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    return fetch(authorizeUrl);
  }

  it('refuses /register and hides registration_endpoint with DCR off by default', async () => {
    const handle = await startDcrServer({ ...baseEnv });
    try {
      const origin = new URL(handle.url).origin;
      const metadata = await fetch(`${origin}/.well-known/oauth-authorization-server`).then((r) => r.json());
      expect(metadata.registration_endpoint).toBeUndefined();
      const registration = await fetch(`${origin}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'test', redirect_uris: ['http://127.0.0.1:9999/cb'] }),
      });
      expect(registration.status).toBe(403);
      expect(await registration.json()).toMatchObject({ error: 'registration_disabled' });
    } finally {
      await handle.close();
    }
  }, 20000);

  it('still authorizes the pre-registered static client with DCR off', async () => {
    const handle = await startDcrServer({
      ...baseEnv,
      HIKROUTER_OAUTH_CLIENT_ID: 'chatgpt',
      HIKROUTER_OAUTH_REDIRECT_URIS: 'https://chat.example/cb',
    });
    try {
      const origin = new URL(handle.url).origin;
      const page = await authorizeForm(origin, 'chatgpt', 'https://chat.example/cb');
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('Autorizar');
    } finally {
      await handle.close();
    }
  }, 20000);

  it('rejects * in HIKROUTER_OAUTH_REDIRECT_URIS', () => {
    expect(() => resolveOAuthConfig({ ...baseEnv, HIKROUTER_OAUTH_REDIRECT_URIS: '*' }))
      .toThrow(/HIKROUTER_OAUTH_REDIRECT_URIS/);
  });

  it('requires redirect URIs when a static client id is configured', () => {
    expect(() => resolveOAuthConfig({ ...baseEnv, HIKROUTER_OAUTH_CLIENT_ID: 'chatgpt' }))
      .toThrow(/HIKROUTER_OAUTH_REDIRECT_URIS/);
  });

  it('validates each static redirect URI', () => {
    expect(() => resolveOAuthConfig({ ...baseEnv, HIKROUTER_OAUTH_REDIRECT_URIS: 'https://ok.example/cb#frag' }))
      .toThrow(/HIKROUTER_OAUTH_REDIRECT_URIS/);
    expect(() => resolveOAuthConfig({ ...baseEnv, HIKROUTER_OAUTH_REDIRECT_URIS: 'http://evil.example/cb' }))
      .toThrow(/HIKROUTER_OAUTH_REDIRECT_URIS/);
    expect(() => resolveOAuthConfig({ ...baseEnv, HIKROUTER_OAUTH_REDIRECT_URIS: 'no-es-una-url' }))
      .toThrow(/HIKROUTER_OAUTH_REDIRECT_URIS/);
    const ok = resolveOAuthConfig({
      ...baseEnv,
      HIKROUTER_OAUTH_REDIRECT_URIS: 'https://ok.example/cb, http://localhost:3000/cb',
    });
    expect(ok.staticRedirectUris).toEqual(['https://ok.example/cb', 'http://localhost:3000/cb']);
    const tooLong = `https://ok.example/${'a'.repeat(2048)}`;
    expect(tooLong.length).toBeGreaterThan(2048);
    expect(() => resolveOAuthConfig({ ...baseEnv, HIKROUTER_OAUTH_REDIRECT_URIS: tooLong }))
      .toThrow(/HIKROUTER_OAUTH_REDIRECT_URIS/);
  });

  it('parses HIKROUTER_OAUTH_MAX_CLIENTS with default 32 and bounds 1..1000', () => {
    expect(resolveOAuthConfig({}).maxClients).toBe(32);
    expect(resolveOAuthConfig({ HIKROUTER_OAUTH_MAX_CLIENTS: '5' }).maxClients).toBe(5);
    expect(() => resolveOAuthConfig({ HIKROUTER_OAUTH_MAX_CLIENTS: '0' }))
      .toThrow(/HIKROUTER_OAUTH_MAX_CLIENTS/);
    expect(() => resolveOAuthConfig({ HIKROUTER_OAUTH_MAX_CLIENTS: '1001' }))
      .toThrow(/HIKROUTER_OAUTH_MAX_CLIENTS/);
  });

  it('returns 503 naming HIKROUTER_OAUTH_MAX_CLIENTS when full and never evicts the static client', async () => {
    const handle = await startDcrServer({
      ...baseEnv,
      HIKROUTER_OAUTH_ALLOW_DCR: '1',
      HIKROUTER_OAUTH_MAX_CLIENTS: '1',
      HIKROUTER_OAUTH_CLIENT_ID: 'estatico',
      HIKROUTER_OAUTH_REDIRECT_URIS: 'https://chat.example/cb',
    });
    try {
      const origin = new URL(handle.url).origin;
      const registration = await fetch(`${origin}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'otro', redirect_uris: ['http://127.0.0.1:9999/cb'] }),
      });
      expect(registration.status).toBe(503);
      expect(await registration.text()).toContain('HIKROUTER_OAUTH_MAX_CLIENTS');
      const page = await authorizeForm(origin, 'estatico', 'https://chat.example/cb');
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('Autorizar');
    } finally {
      await handle.close();
    }
  }, 20000);
});

describe('oauth flow over http', () => {
  it('registers, authorizes with PKCE, exchanges the code and protects /mcp', async () => {
    const httpConfig = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const oauth = new OAuthServer(
      resolveOAuthConfig({
        HIKROUTER_AUTH: 'oauth',
        HIKROUTER_OAUTH_PASSWORD: 'clave-de-prueba',
        HIKROUTER_OAUTH_ISSUER: 'https://demo.example/',
        HIKROUTER_OAUTH_ALLOW_DCR: '1',
      }),
      () => undefined,
    );
    const handle = await startMcpHttp(
      () => new Server({ name: 'oauth-test', version: '0' }, { capabilities: { tools: {} } }),
      httpConfig,
      () => ({ children: 0, tools: 0, readonly: true, profile: 'operator' }),
      () => undefined,
      oauth,
    );
    const origin = new URL(handle.url).origin;
    const issuerBase = 'https://demo.example';
    const redirectUri = 'http://127.0.0.1:9999/cb';
    const verifier = 'verifier-de-prueba-1234567890-abcdefghijklmnop';
    try {
      const metadata = await fetch(`${origin}/.well-known/oauth-authorization-server`).then((r) => r.json());
      expect(metadata.issuer).toBe(issuerBase);
      expect(metadata.registration_endpoint).toBe(`${issuerBase}/register`);
      expect(metadata.code_challenge_methods_supported).toEqual(['S256']);

      const registration = await fetch(`${origin}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'test', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
      });
      expect(registration.status).toBe(201);
      const client = await registration.json() as { client_id: string };

      const authorizeUrl = new URL(`${origin}/authorize`);
      authorizeUrl.searchParams.set('response_type', 'code');
      authorizeUrl.searchParams.set('client_id', client.client_id);
      authorizeUrl.searchParams.set('redirect_uri', redirectUri);
      authorizeUrl.searchParams.set('state', 'estado-1');
      authorizeUrl.searchParams.set('scope', 'mcp:read');
      authorizeUrl.searchParams.set('code_challenge', pkceChallenge(verifier));
      authorizeUrl.searchParams.set('code_challenge_method', 'S256');

      const authorizePage = await fetch(authorizeUrl);
      const page = await authorizePage.text();
      expect(authorizePage.headers.get('content-security-policy')).not.toContain('form-action');
      const requestId = /name="request" value="([^"]+)"/.exec(page)?.[1];
      expect(requestId).toBeTruthy();

      const authorized = await fetch(`${origin}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request: requestId!, password: 'clave-de-prueba' }),
        redirect: 'manual',
      });
      expect(authorized.status).toBe(302);
      const location = new URL(authorized.headers.get('location')!);
      expect(location.origin + location.pathname).toBe(redirectUri);
      expect(location.searchParams.get('state')).toBe('estado-1');
      const code = location.searchParams.get('code');
      expect(code).toBeTruthy();

      // Double submit: the browser (or ChatGPT) may replay the form. The same
      // pending request must return the same code instead of "expired_request".
      const replay = await fetch(`${origin}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request: requestId!, password: 'clave-de-prueba' }),
        redirect: 'manual',
      });
      expect(replay.status).toBe(302);
      const replayLocation = new URL(replay.headers.get('location')!);
      expect(replayLocation.searchParams.get('code')).toBe(code);
      expect(replayLocation.searchParams.get('state')).toBe('estado-1');

      const tokenResponse = await fetch(`${origin}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code!,
          redirect_uri: redirectUri,
          client_id: client.client_id,
          code_verifier: verifier,
        }),
      });
      expect(tokenResponse.status).toBe(200);
      const tokens = await tokenResponse.json() as { access_token: string; refresh_token: string };
      expect(tokens.access_token).toBeTruthy();
      expect(tokens.refresh_token).toBeTruthy();

      const initialize = (auth?: string) => fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(auth ? { authorization: auth } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'oauth-test', version: '0' } },
        }),
      });

      const denied = await initialize();
      expect(denied.status).toBe(401);
      expect(denied.headers.get('www-authenticate')).toContain('resource_metadata=');

      const allowed = await initialize(`Bearer ${tokens.access_token}`);
      expect(allowed.status).toBe(200);
      expect(allowed.headers.get('mcp-session-id')).toBeTruthy();
    } finally {
      await handle.close();
    }
  }, 20000);
});

describe('trusted proxies and password lockout', () => {
  async function startOAuthServer(trustedProxies?: string) {
    const httpConfig = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const oauthEnv: NodeJS.ProcessEnv = {
      HIKROUTER_AUTH: 'oauth',
      HIKROUTER_OAUTH_PASSWORD: 'clave-de-prueba',
      HIKROUTER_OAUTH_ISSUER: 'https://mcp.example',
      HIKROUTER_OAUTH_ALLOW_DCR: '1',
    };
    if (trustedProxies !== undefined) oauthEnv.HIKROUTER_OAUTH_TRUSTED_PROXIES = trustedProxies;
    const oauth = new OAuthServer(resolveOAuthConfig(oauthEnv), () => undefined);
    const handle = await startMcpHttp(
      () => new Server({ name: 'oauth-trust', version: '0' }, { capabilities: { tools: {} } }),
      httpConfig,
      () => ({ children: 0, tools: 0, readonly: true, profile: 'operator' }),
      () => undefined,
      oauth,
    );
    return handle;
  }

  async function registerClient(origin: string): Promise<string> {
    const redirectUri = 'http://127.0.0.1:9999/cb';
    const registration = await fetch(`${origin}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'test', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
    });
    expect(registration.status).toBe(201);
    const client = await registration.json() as { client_id: string };
    return client.client_id;
  }

  async function freshRequestId(origin: string, clientId: string): Promise<string> {
    const verifier = 'verifier-de-prueba-1234567890-abcdefghijklmnop';
    const authorizeUrl = new URL(`${origin}/authorize`);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', clientId);
    authorizeUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9999/cb');
    authorizeUrl.searchParams.set('scope', 'mcp:read');
    authorizeUrl.searchParams.set('code_challenge', pkceChallenge(verifier));
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    const page = await fetch(authorizeUrl);
    const text = await page.text();
    const requestId = /name="request" value="([^"]+)"/.exec(text)?.[1];
    expect(requestId).toBeTruthy();
    return requestId!;
  }

  it('ignores X-Forwarded-Host in metadata when an issuer is configured', async () => {
    const handle = await startOAuthServer();
    try {
      const origin = new URL(handle.url).origin;
      const metadata = await fetch(`${origin}/.well-known/oauth-authorization-server`, {
        headers: { 'x-forwarded-host': 'evil.example' },
      }).then((r) => r.json());
      expect(metadata.issuer).toBe('https://mcp.example');
    } finally {
      await handle.close();
    }
  }, 20000);

  it('keys the password lockout on the real socket IP, not X-Forwarded-For', async () => {
    // The loopback socket is NOT in ['10.0.0.1'], so X-Forwarded-For is ignored
    // and every failure lands in the same per-socket bucket.
    const handle = await startOAuthServer('10.0.0.1');
    try {
      const origin = new URL(handle.url).origin;
      const clientId = await registerClient(origin);
      // One fresh pending request per attempt so the 5th-failure invalidation
      // cannot mask the 429 on the 6th.
      for (let i = 0; i < 5; i++) {
        const requestId = await freshRequestId(origin, clientId);
        const attempt = await fetch(`${origin}/authorize`, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': `1.2.3.${i + 1}`,
          },
          body: new URLSearchParams({ request: requestId, password: 'mala' }),
          redirect: 'manual',
        });
        expect(attempt.status).toBe(401);
      }
      const sixthId = await freshRequestId(origin, clientId);
      const sixth = await fetch(`${origin}/authorize`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': '9.9.9.9',
        },
        body: new URLSearchParams({ request: sixthId, password: 'mala' }),
        redirect: 'manual',
      });
      expect(sixth.status).toBe(429);
    } finally {
      await handle.close();
    }
  }, 20000);

  it('invalidates the pending request at the 5th password failure', async () => {
    const handle = await startOAuthServer('10.0.0.1');
    try {
      const origin = new URL(handle.url).origin;
      const clientId = await registerClient(origin);
      const requestId = await freshRequestId(origin, clientId);
      for (let i = 0; i < 5; i++) {
        await fetch(`${origin}/authorize`, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': `1.2.3.${i + 1}`,
          },
          body: new URLSearchParams({ request: requestId, password: 'mala' }),
          redirect: 'manual',
        });
      }
      const retry = await fetch(`${origin}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request: requestId, password: 'clave-de-prueba' }),
        redirect: 'manual',
      });
      expect(retry.status).toBe(400);
      expect(await retry.text()).toContain('expired_request');
    } finally {
      await handle.close();
    }
  }, 20000);
});

describe('oauth task 5: caps, purge, revoke and rate-limit', () => {
  const task5Base: NodeJS.ProcessEnv = {
    HIKROUTER_AUTH: 'oauth',
    HIKROUTER_OAUTH_PASSWORD: 'clave-de-prueba',
    HIKROUTER_OAUTH_ISSUER: 'https://demo.example/',
    HIKROUTER_OAUTH_ALLOW_DCR: '1',
  };

  async function startTask5(env: NodeJS.ProcessEnv) {
    const httpConfig = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const oauth = new OAuthServer(resolveOAuthConfig(env), () => undefined);
    const handle = await startMcpHttp(
      () => new Server({ name: 'oauth-task5', version: '0' }, { capabilities: { tools: {} } }),
      httpConfig,
      () => ({ children: 0, tools: 0, readonly: true, profile: 'operator' }),
      () => undefined,
      oauth,
    );
    return { handle, oauth, origin: new URL(handle.url).origin };
  }

  async function registerTask5(origin: string): Promise<string> {
    const redirectUri = 'http://127.0.0.1:9999/cb';
    const registration = await fetch(`${origin}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'task5', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
    });
    expect(registration.status).toBe(201);
    const client = await registration.json() as { client_id: string };
    return client.client_id;
  }

  function authorizeQuery(origin: string, clientId: string, verifier = 'verifier-de-prueba-1234567890-abcdefghijklmnop') {
    const authorizeUrl = new URL(`${origin}/authorize`);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', clientId);
    authorizeUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9999/cb');
    authorizeUrl.searchParams.set('scope', 'mcp:read');
    authorizeUrl.searchParams.set('code_challenge', pkceChallenge(verifier));
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    return authorizeUrl;
  }

  async function approveTask5(origin: string, requestId: string, password = 'clave-de-prueba') {
    return fetch(`${origin}/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ request: requestId, password }),
      redirect: 'manual',
    });
  }

  it('parses the task-5 caps with defaults 64/64/256', () => {
    const c = resolveOAuthConfig({});
    expect(c.maxPending).toBe(64);
    expect(c.maxCodes).toBe(64);
    expect(c.maxTokens).toBe(256);
    const custom = resolveOAuthConfig({
      HIKROUTER_OAUTH_MAX_PENDING: '2',
      HIKROUTER_OAUTH_MAX_CODES: '3',
      HIKROUTER_OAUTH_MAX_TOKENS: '4',
    });
    expect(custom.maxPending).toBe(2);
    expect(custom.maxCodes).toBe(3);
    expect(custom.maxTokens).toBe(4);
    expect(() => resolveOAuthConfig({ HIKROUTER_OAUTH_MAX_CODES: '0' }))
      .toThrow(/HIKROUTER_OAUTH_MAX_CODES/);
  });

  it('rejects a second pending request with 503 naming HIKROUTER_OAUTH_MAX_PENDING', async () => {
    const { handle, origin } = await startTask5({ ...task5Base, HIKROUTER_OAUTH_MAX_PENDING: '1' });
    try {
      const clientId = await registerTask5(origin);
      const first = await fetch(authorizeQuery(origin, clientId));
      expect(first.status).toBe(200);
      const second = await fetch(authorizeQuery(origin, clientId));
      expect(second.status).toBe(503);
      expect(await second.text()).toContain('HIKROUTER_OAUTH_MAX_PENDING');
    } finally {
      await handle.close();
    }
  }, 20000);

  it('rejects a second authorization with 503 naming HIKROUTER_OAUTH_MAX_CODES', async () => {
    const { handle, origin } = await startTask5({ ...task5Base, HIKROUTER_OAUTH_MAX_CODES: '1' });
    try {
      const clientId = await registerTask5(origin);
      const page1 = await (await fetch(authorizeQuery(origin, clientId))).text();
      const request1 = /name="request" value="([^"]+)"/.exec(page1)?.[1];
      expect(request1).toBeTruthy();
      const ok1 = await approveTask5(origin, request1!);
      expect(ok1.status).toBe(302);

      const page2 = await (await fetch(authorizeQuery(origin, clientId))).text();
      const request2 = /name="request" value="([^"]+)"/.exec(page2)?.[1];
      expect(request2).toBeTruthy();
      const full = await approveTask5(origin, request2!);
      expect(full.status).toBe(503);
      expect(await full.text()).toContain('HIKROUTER_OAUTH_MAX_CODES');
    } finally {
      await handle.close();
    }
  }, 20000);

  it('revokes the access and refresh tokens together (RFC 7009)', async () => {
    const { handle, origin } = await startTask5({ ...task5Base });
    const verifier = 'verifier-de-prueba-1234567890-abcdefghijklmnop';
    const redirectUri = 'http://127.0.0.1:9999/cb';
    try {
      const clientId = await registerTask5(origin);
      const page = await (await fetch(authorizeQuery(origin, clientId, verifier))).text();
      const requestId = /name="request" value="([^"]+)"/.exec(page)?.[1];
      expect(requestId).toBeTruthy();
      const authorized = await approveTask5(origin, requestId!);
      expect(authorized.status).toBe(302);
      const code = new URL(authorized.headers.get('location')!).searchParams.get('code');
      expect(code).toBeTruthy();
      const tokenResponse = await fetch(`${origin}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code!,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: verifier,
        }),
      });
      expect(tokenResponse.status).toBe(200);
      const tokens = await tokenResponse.json() as { access_token: string; refresh_token: string };

      const revoked = await fetch(`${origin}/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: tokens.refresh_token, client_id: clientId }),
      });
      expect(revoked.status).toBe(200);

      const withOldAccess = await fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't5', version: '0' } },
        }),
      });
      expect(withOldAccess.status).toBe(401);

      const reuseRefresh = await fetch(`${origin}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: clientId,
        }),
      });
      expect(reuseRefresh.status).toBe(400);
      expect(await reuseRefresh.json()).toMatchObject({ error: 'invalid_grant' });
    } finally {
      await handle.close();
    }
  }, 20000);

  it('purge() expires a password-failure entry older than 15 min', async () => {
    const { handle, oauth, origin } = await startTask5({ ...task5Base });
    try {
      const clientId = await registerTask5(origin);
      const page = await (await fetch(authorizeQuery(origin, clientId))).text();
      const requestId = /name="request" value="([^"]+)"/.exec(page)?.[1];
      expect(requestId).toBeTruthy();
      for (let i = 0; i < 2; i++) {
        const bad = await approveTask5(origin, requestId!, 'mala');
        expect(bad.status).toBe(401);
      }
      expect((oauth as unknown as { failures: Map<string, unknown> }).failures.size).toBe(1);
      const t0 = Date.now();
      const spy = vi.spyOn(Date, 'now').mockReturnValue(t0 + 16 * 60 * 1000);
      try {
        oauth.purge();
      } finally {
        spy.mockRestore();
      }
      expect((oauth as unknown as { failures: Map<string, unknown> }).failures.size).toBe(0);
      const retry = await approveTask5(origin, requestId!, 'mala');
      expect(retry.status).toBe(401);
    } finally {
      await handle.close();
    }
  }, 20000);

  it('purge() keeps a recent password-failure entry', async () => {
    const { handle, oauth, origin } = await startTask5({ ...task5Base });
    try {
      const clientId = await registerTask5(origin);
      const page = await (await fetch(authorizeQuery(origin, clientId))).text();
      const requestId = /name="request" value="([^"]+)"/.exec(page)?.[1];
      expect(requestId).toBeTruthy();
      const bad = await approveTask5(origin, requestId!, 'mala');
      expect(bad.status).toBe(401);
      expect((oauth as unknown as { failures: Map<string, unknown> }).failures.size).toBe(1);
      oauth.purge();
      expect((oauth as unknown as { failures: Map<string, unknown> }).failures.size).toBe(1);
    } finally {
      await handle.close();
    }
  }, 20000);

  it('purge() drops an expired authorization code', async () => {
    const { handle, oauth, origin } = await startTask5({ ...task5Base });
    try {
      const clientId = await registerTask5(origin);
      const page = await (await fetch(authorizeQuery(origin, clientId))).text();
      const requestId = /name="request" value="([^"]+)"/.exec(page)?.[1];
      expect(requestId).toBeTruthy();
      const authorized = await approveTask5(origin, requestId!);
      expect(authorized.status).toBe(302);
      expect((oauth as unknown as { codes: Map<string, unknown> }).codes.size).toBe(1);
      const t0 = Date.now();
      const spy = vi.spyOn(Date, 'now').mockReturnValue(t0 + 10 * 60 * 1000);
      try {
        oauth.purge();
      } finally {
        spy.mockRestore();
      }
      expect((oauth as unknown as { codes: Map<string, unknown> }).codes.size).toBe(0);
    } finally {
      await handle.close();
    }
  }, 20000);

  it('rate-limits /token per IP without charging /authorize', async () => {
    const { handle, origin } = await startTask5({ ...task5Base });
    try {
      const clientId = await registerTask5(origin);
      const badExchange = () => fetch(`${origin}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: 'inexistente',
          redirect_uri: 'http://127.0.0.1:9999/cb',
          client_id: clientId,
          code_verifier: 'verifier-de-prueba-1234567890-abcdefghijklmnop',
        }),
      });
      let lastStatus = 0;
      let lastRetry: string | null = null;
      for (let i = 0; i < 31; i++) {
        const response = await badExchange();
        await response.text();
        lastStatus = response.status;
        lastRetry = response.headers.get('retry-after');
        if (i < 30) expect(response.status).toBe(400);
      }
      expect(lastStatus).toBe(429);
      expect(lastRetry).toBeTruthy();
      const authorizePage = await fetch(authorizeQuery(origin, clientId));
      expect(authorizePage.status).toBe(200);
    } finally {
      await handle.close();
    }
  }, 30000);
});

describe('oauth client persistence', () => {
  it('keeps a DCR client across a router restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hikmcp-oauth-'));
    const clientsFile = join(dir, 'clients.json');
    const config = resolveOAuthConfig({
      HIKROUTER_AUTH: 'oauth',
      HIKROUTER_OAUTH_PASSWORD: 'clave-de-prueba',
      HIKROUTER_OAUTH_ISSUER: 'https://demo.example/',
      HIKROUTER_OAUTH_CLIENTS_FILE: clientsFile,
      HIKROUTER_OAUTH_ALLOW_DCR: '1',
    });
    const httpConfig = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const status = () => ({ children: 0, tools: 0, readonly: true, profile: 'operator' });
    const newServer = () => new Server({ name: 'oauth-persist', version: '0' }, { capabilities: { tools: {} } });
    const redirectUri = 'http://127.0.0.1:9999/cb';
    let first;
    let second;
    try {
      first = await startMcpHttp(newServer, httpConfig, status, () => undefined, new OAuthServer(config));
      const origin = new URL(first.url).origin;
      const registration = await fetch(`${origin}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'persist', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
      });
      expect(registration.status).toBe(201);
      const { client_id: clientId } = await registration.json() as { client_id: string };
      await first.close();

      second = await startMcpHttp(newServer, httpConfig, status, () => undefined, new OAuthServer(config));
      const origin2 = new URL(second.url).origin;
      const authorizeUrl = new URL(`${origin2}/authorize`);
      authorizeUrl.searchParams.set('response_type', 'code');
      authorizeUrl.searchParams.set('client_id', clientId);
      authorizeUrl.searchParams.set('redirect_uri', redirectUri);
      authorizeUrl.searchParams.set('scope', 'mcp:read');
      authorizeUrl.searchParams.set('code_challenge', pkceChallenge('verifier-de-prueba-1234567890-abcdefghijklmnop'));
      authorizeUrl.searchParams.set('code_challenge_method', 'S256');
      const page = await fetch(authorizeUrl);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('Autorizar');
    } finally {
      await first?.close();
      await second?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});

describe('http auth boot gate', () => {
  it('rejects the legacy flag unless truthy, like resolveOAuthConfig', () => {
    expect(isExplicitHttpAuth({})).toBe(false);
    expect(isExplicitHttpAuth({ HIKROUTER_OAUTH: '0' })).toBe(false);
    expect(isExplicitHttpAuth({ HIKROUTER_OAUTH: 'nope' })).toBe(false);
    expect(isExplicitHttpAuth({ HIKROUTER_OAUTH: '' })).toBe(false);
    expect(isExplicitHttpAuth({ HIKROUTER_OAUTH: '1' })).toBe(true);
    expect(isExplicitHttpAuth({ HIKROUTER_OAUTH: 'true' })).toBe(true);
  });

  it('treats any explicit HIKROUTER_AUTH as configured', () => {
    expect(isExplicitHttpAuth({ HIKROUTER_AUTH: 'none' })).toBe(true);
    expect(isExplicitHttpAuth({ HIKROUTER_AUTH: 'oauth' })).toBe(true);
    expect(isExplicitHttpAuth({ HIKROUTER_AUTH: '  ' })).toBe(false);
    expect(isExplicitHttpAuth({ HIKROUTER_AUTH: 'none', HIKROUTER_OAUTH: '0' })).toBe(true);
  });

  it('documents the trap: HIKROUTER_OAUTH=0 resolves to mode:none, so the gate must stop it', () => {
    expect(resolveOAuthConfig({ HIKROUTER_OAUTH: '0' }).enabled).toBe(false);
    expect(isExplicitHttpAuth({ HIKROUTER_OAUTH: '0' })).toBe(false);
  });
});

describe('oauth security headers', () => {
  const staticEnv: NodeJS.ProcessEnv = {
    HIKROUTER_AUTH: 'oauth',
    HIKROUTER_OAUTH_PASSWORD: 'clave-de-prueba',
    HIKROUTER_OAUTH_ISSUER: 'https://demo.example/',
    HIKROUTER_OAUTH_CLIENT_ID: 'chatgpt',
    HIKROUTER_OAUTH_REDIRECT_URIS: 'https://chat.example/cb',
  };
  const verifier = 'verifier-de-prueba-1234567890-abcdefghijklmnop';

  async function startHeaderServer() {
    const httpConfig = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const oauth = new OAuthServer(resolveOAuthConfig(staticEnv), () => undefined);
    return startMcpHttp(
      () => new Server({ name: 'oauth-headers', version: '0' }, { capabilities: { tools: {} } }),
      httpConfig,
      () => ({ children: 0, tools: 0, readonly: true, profile: 'operator' }),
      () => undefined,
      oauth,
    );
  }

  function authorizeQuery(origin: string, extra: Record<string, string> = {}) {
    const url = new URL(`${origin}/authorize`);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', 'chatgpt');
    url.searchParams.set('redirect_uri', 'https://chat.example/cb');
    url.searchParams.set('scope', 'mcp:read');
    url.searchParams.set('code_challenge', pkceChallenge(verifier));
    url.searchParams.set('code_challenge_method', 'S256');
    for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
    return url;
  }

  it('sends nosniff and no-referrer on JSON responses', async () => {
    const handle = await startHeaderServer();
    try {
      const origin = new URL(handle.url).origin;
      const metadata = await fetch(`${origin}/.well-known/oauth-authorization-server`);
      expect(metadata.status).toBe(200);
      expect(metadata.headers.get('x-content-type-options')).toBe('nosniff');
      expect(metadata.headers.get('referrer-policy')).toBe('no-referrer');
      const denied = await fetch(`${origin}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'test', redirect_uris: ['http://127.0.0.1:9999/cb'] }),
      });
      expect(denied.status).toBe(403);
      expect(denied.headers.get('x-content-type-options')).toBe('nosniff');
      expect(denied.headers.get('referrer-policy')).toBe('no-referrer');
    } finally {
      await handle.close();
    }
  }, 20000);

  it('sends nosniff and no-referrer on the authorize page and on HTML errors', async () => {
    const handle = await startHeaderServer();
    try {
      const origin = new URL(handle.url).origin;
      const page = await fetch(authorizeQuery(origin));
      expect(page.status).toBe(200);
      expect(page.headers.get('x-content-type-options')).toBe('nosniff');
      expect(page.headers.get('referrer-policy')).toBe('no-referrer');
      expect(await page.text()).toContain('Autorizar');
      const missing = await fetch(`${origin}/authorize?client_id=desconocido`);
      expect(missing.status).toBe(400);
      expect(missing.headers.get('x-content-type-options')).toBe('nosniff');
      expect(missing.headers.get('referrer-policy')).toBe('no-referrer');
    } finally {
      await handle.close();
    }
  }, 20000);

  it('sends nosniff and no-referrer on 302 redirects, success and error', async () => {
    const handle = await startHeaderServer();
    try {
      const origin = new URL(handle.url).origin;
      const page = await fetch(authorizeQuery(origin));
      const requestId = /name="request" value="([^"]+)"/.exec(await page.text())?.[1];
      expect(requestId).toBeTruthy();
      const authorized = await fetch(`${origin}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request: requestId!, password: 'clave-de-prueba' }),
        redirect: 'manual',
      });
      expect(authorized.status).toBe(302);
      expect(authorized.headers.get('x-content-type-options')).toBe('nosniff');
      expect(authorized.headers.get('referrer-policy')).toBe('no-referrer');
      const badFlow = await fetch(authorizeQuery(origin, { response_type: 'token' }), { redirect: 'manual' });
      expect(badFlow.status).toBe(302);
      expect(badFlow.headers.get('x-content-type-options')).toBe('nosniff');
      expect(badFlow.headers.get('referrer-policy')).toBe('no-referrer');
      expect(new URL(badFlow.headers.get('location')!).searchParams.get('error')).toBeTruthy();
    } finally {
      await handle.close();
    }
  }, 20000);
});
