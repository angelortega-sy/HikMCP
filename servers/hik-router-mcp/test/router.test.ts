// Integration: spawn the real router (dist/index.js), let it start the three
// Node children, and check it merges their catalogs and routes a call. Skips
// when any dist is missing (e.g. before a build).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..');
const root = join(pkg, '..', '..');
const routerEntry = join(pkg, 'dist', 'index.js');
const childEntries = ['hikcentral', 'hikdevice', 'hikpartnerpro'].map((k) => join(root, 'servers', `${k}-mcp`, 'dist', 'index.js'));
const haveDist = existsSync(routerEntry) && childEntries.every((p) => existsSync(p));

interface Rpc { id: number; method: string; params?: unknown }
type Res = { result?: any; error?: any };

function runRouter(requests: Rpc[], env: Record<string, string>, timeoutMs = 40000): Promise<Map<number, Res>> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [routerEntry], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    const out = new Map<number, Res>();
    const pending = new Set(requests.map((r) => r.id));
    const timer = setTimeout(() => { c.kill(); reject(new Error('router integration test timed out')); }, timeoutMs);
    c.on('error', (e) => { clearTimeout(timer); reject(e); });
    c.stdout.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          c.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          for (const r of requests) c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, method: r.method, params: r.params }) + '\n');
        } else if (typeof msg.id === 'number' && pending.has(msg.id)) {
          out.set(msg.id, { result: msg.result, error: msg.error });
          pending.delete(msg.id);
          if (pending.size === 0) { clearTimeout(timer); c.kill(); resolve(out); }
        }
      }
    });
    c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'router-test', version: '0' } } }) + '\n');
  });
}

describe.runIf(haveDist)('hik-router-mcp (integration)', () => {
  it('merges the three Node servers and routes a tool call', async () => {
    const res = await runRouter(
      [
        { id: 2, method: 'tools/list' },
        { id: 3, method: 'tools/call', params: { name: 'hc_doctor', arguments: {} } },
        { id: 4, method: 'tools/call', params: { name: 'hik_knowledge_search', arguments: { query: 'door' } } },
      ],
      { HIKROUTER_INCLUDE: 'hikcentral,hikdevice,hikpartnerpro' },
    );
    const tools: string[] = res.get(2)!.result.tools.map((t: { name: string }) => t.name);
    expect(tools).toContain('hc_doctor');
    expect(tools).toContain('hd_knowledge_search');
    expect(tools).toContain('hpp_site_health');
    expect(tools).toContain('hik_knowledge_search');
    // 29 (hc) + 37 (hd) + 18 (hpp) + the router's own hik_knowledge_search.
    expect(tools.length).toBe(85);
    expect(new Set(tools).size).toBe(85);

    const call = res.get(3)!.result;
    expect(call.isError).toBeFalsy();
    expect(call.content[0].type).toBe('text');
    const knowledge = JSON.parse(res.get(4)!.result.content[0].text);
    expect(res.get(4)!.result.isError).toBeFalsy();
    expect(knowledge).toHaveProperty('hits');
  });

  it('returns UNKNOWN_TOOL for a name no child serves', async () => {
    const res = await runRouter(
      [{ id: 2, method: 'tools/call', params: { name: 'nope_not_real', arguments: {} } }],
      { HIKROUTER_INCLUDE: 'hikcentral' },
    );
    const call = res.get(2)!.result;
    expect(call.isError).toBe(true);
    expect(JSON.parse(call.content[0].text).error).toBe('UNKNOWN_TOOL');
  });

  it('serves the router knowledge index as a resource', async () => {
    const res = await runRouter(
      [
        { id: 2, method: 'resources/list' },
        { id: 3, method: 'resources/read', params: { uri: 'hikmcp://knowledge' } },
      ],
      { HIKROUTER_INCLUDE: 'hikcentral' },
    );
    const uris = res.get(2)!.result.resources.map((r: { uri: string }) => r.uri);
    expect(uris).toContain('hikmcp://knowledge');
    const catalog = JSON.parse(res.get(3)!.result.contents[0].text);
    expect(Array.isArray(catalog.docs)).toBe(true);
    expect(typeof catalog.present).toBe('boolean');
  });
});
