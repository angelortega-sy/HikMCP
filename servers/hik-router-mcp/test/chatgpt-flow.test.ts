// Regression: ChatGPT initializes once and then sends notifications/tools-list
// without Mcp-Session-Id. They must reuse the session created by initialize
// instead of opening a fresh, uninitialized Server ("Server not initialized").
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveHttpConfig, startMcpHttp, type HttpHandle } from '../src/http.js';

let handle: HttpHandle | null = null;
afterEach(async () => {
  await handle?.close();
  handle = null;
});

function serverFactory(): Server {
  const server = new Server(
    { name: 'chatgpt-flow-test', version: '0' },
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

async function rpc(url: string, body: unknown, opts: { sid?: string } = {}): Promise<RpcResult> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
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

describe('ChatGPT-style flow without Mcp-Session-Id', () => {
  it('serves follow-ups carrying the initialize session id, and rejects headerless ones', async () => {
    const config = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    handle = await startMcpHttp(
      serverFactory,
      config,
      () => ({ children: 0, tools: 1, readonly: true, profile: 'test' }),
      () => undefined,
    );

    // A real Streamable HTTP client sends the Mcp-Session-Id the server
    // returned in the initialize response on every follow-up.
    const initialized = await rpc(handle.url, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'chatgpt-flow', version: '0' },
      },
    });
    expect(initialized.status).toBe(200);
    expect(initialized.sid).toBeTruthy();
    const sid = initialized.sid!;

    const [notified, listA, listB] = await Promise.all([
      rpc(handle.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, { sid }),
      rpc(handle.url, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { sid }),
      rpc(handle.url, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, { sid }),
    ]);

    expect(notified.status).toBe(202);

    for (const result of [listA, listB]) {
      expect(result.status).toBe(200);
      expect(result.body?.result?.tools?.map((t: { name: string }) => t.name)).toEqual(['ping']);
    }

    // Without OAuth nothing is re-injected: a headerless follow-up is
    // rejected even though a settled 'local' session exists.
    const headerless = await rpc(handle.url, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
    expect(headerless.status).toBe(400);
    expect(headerless.body).toEqual({ error: 'missing_session_id' });
  });

  it('opens a distinct session per initialize without crossing them', async () => {
    const config = resolveHttpConfig({ HIKROUTER_HTTP_PORT: '0' }, ['--http']);
    handle = await startMcpHttp(
      serverFactory,
      config,
      () => ({ children: 0, tools: 1, readonly: true, profile: 'test' }),
      () => undefined,
    );

    const first = await rpc(handle.url, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'chatgpt-flow', version: '0' },
      },
    });
    const second = await rpc(handle.url, {
      jsonrpc: '2.0', id: 2, method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'chatgpt-flow', version: '0' },
      },
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.sid).toBeTruthy();
    expect(second.sid).toBeTruthy();
    expect(second.sid).not.toBe(first.sid);
  });
});
