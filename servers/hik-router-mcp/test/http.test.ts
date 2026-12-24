import { describe, expect, it } from 'vitest';
import { request as httpRequest } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { healthBody, resolveHttpConfig, startMcpHttp } from '../src/http.js';

describe('http config', () => {
  it('is disabled by default and keeps stdio', () => {
    const c = resolveHttpConfig({}, []);
    expect(c).toEqual({
      enabled: false, host: '127.0.0.1', port: 8790, path: '/mcp', allowRemote: false,
      maxSessions: 8, maxSessionsPerClient: 4,
      allowedHosts: ['127.0.0.1'], allowedOrigins: null,
    });
  });

  it('enables with --http and accepts env overrides', () => {
    const c = resolveHttpConfig(
      { HIKROUTER_HTTP_HOST: '::1', HIKROUTER_HTTP_PORT: '9000', HIKROUTER_HTTP_PATH: 'gateway/mcp/' },
      ['--http'],
    );
    expect(c.enabled).toBe(true);
    expect(c.host).toBe('::1');
    expect(c.port).toBe(9000);
    expect(c.path).toBe('/gateway/mcp');
  });

  it('allows port 0 for an ephemeral demo port', () => {
    expect(resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']).port).toBe(0);
  });

  it('rejects a non-loopback host without the explicit remote flag', () => {
    expect(() => resolveHttpConfig({ HIKROUTER_HTTP_HOST: '0.0.0.0' }, ['--http'])).toThrow(
      /HIKROUTER_HTTP_ALLOW_REMOTE=1/,
    );
  });

  it('accepts a remote host with the flag', () => {
    const c = resolveHttpConfig(
      { HIKROUTER_HTTP_HOST: '0.0.0.0', HIKROUTER_HTTP_ALLOW_REMOTE: '1' },
      ['--http'],
    );
    expect(c.allowRemote).toBe(true);
  });

  it('rejects a bad port', () => {
    expect(() => resolveHttpConfig({ HIKROUTER_HTTP_PORT: 'mucho' }, ['--http'])).toThrow(
      /HIKROUTER_HTTP_PORT/,
    );
  });

  it('reads the session caps from env with global and per-client defaults', () => {
    const c = resolveHttpConfig(
      { HIKROUTER_HTTP_MAX_SESSIONS: '2', HIKROUTER_HTTP_MAX_SESSIONS_PER_CLIENT: '1' },
      ['--http'],
    );
    expect(c.maxSessions).toBe(2);
    expect(c.maxSessionsPerClient).toBe(1);
  });

  it('rejects a non-positive session cap', () => {
    expect(() => resolveHttpConfig({ HIKROUTER_HTTP_MAX_SESSIONS: '0' }, ['--http'])).toThrow(
      /HIKROUTER_HTTP_MAX_SESSIONS/,
    );
    expect(() => resolveHttpConfig({ HIKROUTER_HTTP_MAX_SESSIONS_PER_CLIENT: 'muchos' }, ['--http'])).toThrow(
      /HIKROUTER_HTTP_MAX_SESSIONS_PER_CLIENT/,
    );
  });

  it('sets server timeouts and keeps serving requests', async () => {
    const config = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const handle = await startMcpHttp(
      () => new Server({ name: 'http-timeouts', version: '0' }, { capabilities: { tools: {} } }),
      config,
      () => ({ children: 0, tools: 0, readonly: true, profile: 'operator' }),
      () => undefined,
      null,
    );
    try {
      expect(handle.server.requestTimeout).toBe(30_000);
      expect(handle.server.headersTimeout).toBe(10_000);
      const origin = new URL(handle.url).origin;
      const healthz = await fetch(`${origin}/healthz`);
      expect(healthz.status).toBe(200);
      const missing = await fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } },
        }),
      });
      expect(missing.status).toBe(200);
      expect(missing.headers.get('mcp-session-id')).toBeTruthy();
    } finally {
      await handle.close();
    }
  }, 20000);
});

describe('http surface (task 7)', () => {
  // fetch() treats Host and Origin as forbidden headers, so spoof them over a
  // raw node:http request instead.
  async function rawRequest(
    origin: string,
    path: string,
    headers: Record<string, string>,
    method = 'GET',
    body?: unknown,
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: any }> {
    const url = new URL(path, origin);
    return new Promise((resolve, reject) => {
      const req = httpRequest(url, { method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          let json: any = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
        });
      });
      req.on('error', reject);
      if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
      req.end();
    });
  }

  function initBody() {
    return {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } },
    };
  }

  function testServer() {
    return new Server({ name: 'http-surface', version: '0' }, { capabilities: { tools: {} } });
  }

  function testStatus() {
    return { children: 0, tools: 0, readonly: true, profile: 'operator' };
  }

  it('wires the issuer into the Host/Origin allowlists, bind-only without one', () => {
    const c = resolveHttpConfig({ HIKROUTER_HTTP_ALLOW_REMOTE: '1' }, ['--http'], 'https://mcp.example');
    expect(c.allowedHosts).toContain('mcp.example');
    expect(c.allowedHosts).toContain('127.0.0.1');
    expect(c.allowedOrigins).toEqual(['https://mcp.example']);

    const none = resolveHttpConfig({}, []);
    expect(none.allowedHosts).toEqual(['127.0.0.1']);
    expect(none.allowedOrigins).toBeNull();
  });

  it('lets explicit allowlists override the issuer defaults (CSV, case and port folded)', () => {
    const c = resolveHttpConfig(
      {
        HIKROUTER_HTTP_ALLOW_REMOTE: '1',
        HIKROUTER_HTTP_ALLOWED_HOSTS: 'MCP.Example, 10.0.0.5:8790',
        HIKROUTER_HTTP_ALLOWED_ORIGINS: 'https://app.example, https://OTRA.example:8443/',
      },
      ['--http'],
      'https://mcp.example',
    );
    expect(c.allowedHosts).toEqual(['mcp.example', '10.0.0.5']);
    expect(c.allowedOrigins).toEqual(['https://app.example', 'https://otra.example:8443']);
  });

  it('rejects an unlisted Host before touching auth, and an unlisted Origin', async () => {
    const config = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http'], 'https://mcp.example');
    const handle = await startMcpHttp(testServer, config, testStatus, () => undefined, null);
    try {
      const origin = new URL(handle.url).origin;

      const evilHost = await rawRequest(origin, '/mcp', {
        host: 'evil.example',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      }, 'POST', initBody());
      expect(evilHost.status).toBe(403);
      expect(evilHost.json).toMatchObject({ error: 'forbidden_host' });
      expect(evilHost.headers['x-content-type-options']).toBe('nosniff');

      const evilOrigin = await rawRequest(origin, '/mcp', {
        host: '127.0.0.1',
        origin: 'https://evil.example',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      }, 'POST', initBody());
      expect(evilOrigin.status).toBe(403);
      expect(evilOrigin.json).toMatchObject({ error: 'forbidden_origin' });

      // Origin is optional: a client that sends none still initializes.
      const noOrigin = await rawRequest(origin, '/mcp', {
        host: '127.0.0.1',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      }, 'POST', initBody());
      expect(noOrigin.status).toBe(200);
    } finally {
      await handle.close();
    }
  }, 20000);

  it('keeps the full /healthz body on loopback and a minimal one elsewhere', () => {
    const full = { ok: true, service: 'hik-router-mcp', version: '9.9.9', sessions: 2 };
    expect(healthBody('127.0.0.1', full)).toEqual(full);
    expect(healthBody('::1', full)).toEqual(full);
    expect(healthBody('::ffff:127.0.0.1', full)).toEqual(full);
    expect(healthBody('203.0.113.7', full)).toEqual({ ok: true, service: 'hik-router-mcp' });
    expect(healthBody(undefined, full)).toEqual({ ok: true, service: 'hik-router-mcp' });
  });

  it('sends the hardening headers on /healthz and on /mcp rejections', async () => {
    const config = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    const handle = await startMcpHttp(testServer, config, testStatus, () => undefined, null);
    try {
      const origin = new URL(handle.url).origin;
      const healthz = await fetch(`${origin}/healthz`);
      expect(healthz.status).toBe(200);
      expect(healthz.headers.get('x-content-type-options')).toBe('nosniff');
      expect(healthz.headers.get('referrer-policy')).toBe('no-referrer');

      const rejected = await rawRequest(origin, '/mcp', { host: 'evil.example' }, 'GET');
      expect(rejected.status).toBe(403);
      expect(rejected.headers['x-content-type-options']).toBe('nosniff');
      expect(rejected.headers['referrer-policy']).toBe('no-referrer');
    } finally {
      await handle.close();
    }
  }, 20000);
});
