// Integration: spawn the real router (dist/index.js), let it start the three
// Node children, and check it merges their catalogs and routes a call. Skips
// when any dist is missing (e.g. before a build).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { KNOWLEDGE_TOOLS, OPERATOR_TOOLS } from '../src/profile.js';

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
        { id: 5, method: 'tools/call', params: { name: 'hik_doctor', arguments: {} } },
        { id: 6, method: 'tools/call', params: { name: 'ev_sources', arguments: {} } },
      ],
      // This asserts routing, not retrieval: with a local corpus the hybrid
      // path would load the ONNX encoder (~380 MB, seconds) on first search and
      // blow the 5 s budget. The lexical answer has the same shape (`hits`).
      { HIKROUTER_INCLUDE: 'hikcentral,hikdevice,hikpartnerpro', HIKMCP_EMBED: '0' },
    );
    const tools: string[] = res.get(2)!.result.tools.map((t: { name: string }) => t.name);
    expect(tools).toContain('hc_doctor');
    expect(tools).toContain('hd_knowledge_search');
    expect(tools).toContain('hpp_site_health');
    expect(tools).toContain('hik_knowledge_search');
    expect(tools).toContain('hik_doctor');
    expect(tools).toContain('ev_sources');
    expect(tools).toContain('ev_poll');
    expect(tools).toContain('ev_recent');
    expect(tools).toContain('ev_webhook');
    // 36 (hc) + 57 (hd) + 18 (hpp) + the router's own eight local tools.
    expect(tools.length).toBe(119);
    expect(new Set(tools).size).toBe(119);

    const call = res.get(3)!.result;
    expect(call.isError).toBeFalsy();
    expect(call.content[0].type).toBe('text');
    const knowledge = JSON.parse(res.get(4)!.result.content[0].text);
    expect(res.get(4)!.result.isError).toBeFalsy();
    expect(knowledge).toHaveProperty('hits');
    const doctor = JSON.parse(res.get(5)!.result.content[0].text);
    expect(res.get(5)!.result.isError).toBeFalsy();
    expect(doctor.products.map((p: { key: string }) => p.key)).toEqual([
      'hikcentral',
      'hikcentral-admin',
      'hikdevice',
      'hikpartnerpro',
      'hikconnect',
    ]);
    expect(doctor.products.find((p: { key: string }) => p.key === 'hikcentral-admin')?.status).toBe('not_loaded');
    expect(doctor.products.find((p: { key: string }) => p.key === 'hikconnect')?.status).toBe('not_loaded');
    const eventSources = JSON.parse(res.get(6)!.result.content[0].text);
    expect(res.get(6)!.result.isError).toBeFalsy();
    expect(eventSources.sources).toHaveLength(4);
    expect(eventSources.sources[0]).toMatchObject({ source: 'hikconnect', loaded: false, tool: 'hkc_alarm_poll' });
    // 40 s, not the vitest default of 5 s: this one spawns three real servers
    // and waits for all three catalogs, and the whole monorepo runs its suites
    // in parallel. The test already had its own 40 s budget inside runRouter.
  }, 40000);

  it('operator profile lists only diagnostic tools and audits the blocked write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hikmcp-router-profile-'));
    const audit = join(dir, 'audit.jsonl');
    try {
      const res = await runRouter(
        [
          { id: 2, method: 'tools/list' },
          { id: 3, method: 'tools/call', params: { name: 'hc_door_control', arguments: { doorIndexCodes: ['1'], controlType: 1 } } },
          { id: 4, method: 'tools/call', params: { name: 'hik_doctor', arguments: {} } },
        ],
        {
          HIKROUTER_INCLUDE: 'hikcentral',
          HIKROUTER_PROFILE: 'operator',
          HIKROUTER_OPERATOR: 'ana',
          HIKROUTER_AUDIT_FILE: audit,
          HIKMCP_EMBED: '0',
        },
      );
      const tools: string[] = res.get(2)!.result.tools.map((t: { name: string }) => t.name);
      const allowed = new Set<string>(OPERATOR_TOOLS);
      expect(tools.length).toBeGreaterThan(0);
      expect(tools.every((name) => allowed.has(name))).toBe(true);
      expect(tools).toContain('hik_doctor');
      expect(tools).toContain('hc_site_health');
      expect(tools).toContain('hc_event_search');
      expect(tools).not.toContain('hc_door_control');
      expect(tools).not.toContain('ev_webhook');
      expect(tools).not.toContain('hd_site_health');
      const blocked = JSON.parse(res.get(3)!.result.content[0].text);
      expect(res.get(3)!.result.isError).toBe(true);
      expect(blocked.error).toBe('PROFILE_BLOCKED');
      const rows = readFileSync(audit, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      expect(rows[0]).toMatchObject({
        tool: 'hc_door_control',
        decision: 'deny',
        reason: 'HIKROUTER_PROFILE=operator',
        operator: 'ana',
      });
      const doctor = JSON.parse(res.get(4)!.result.content[0].text);
      expect(res.get(4)!.result.isError).toBeFalsy();
      expect(doctor.products.map((p: { key: string }) => p.key)).toContain('hikcentral');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40000);

  it('knowledge profile lists only the five search tools and blocks prompts and child resources', async () => {
    const res = await runRouter(
      [
        { id: 2, method: 'tools/list' },
        { id: 3, method: 'tools/call', params: { name: 'hc_doctor', arguments: {} } },
        { id: 4, method: 'prompts/list' },
        { id: 5, method: 'prompts/get', params: { name: 'diagnostico-sitio', arguments: {} } },
        { id: 6, method: 'resources/list' },
        { id: 7, method: 'resources/templates/list' },
        { id: 8, method: 'resources/read', params: { uri: 'hikmcp://knowledge' } },
        { id: 9, method: 'resources/read', params: { uri: 'hikmcp://some-child-resource' } },
        { id: 10, method: 'tools/call', params: { name: 'hik_doctor', arguments: {} } },
      ],
      {
        HIKROUTER_INCLUDE: 'hikcentral,hikdevice,hikpartnerpro,hikconnect',
        HIKROUTER_EXCLUDE: 'hikcentral-admin',
        HIKROUTER_PROFILE: 'knowledge',
        HIKMCP_EMBED: '0',
      },
      50000,
    );

    const tools: string[] = res.get(2)!.result.tools.map((t: { name: string }) => t.name);
    expect(tools.sort()).toEqual([...KNOWLEDGE_TOOLS].sort());

    const blocked = res.get(3)!.result;
    expect(blocked.isError).toBe(true);
    expect(JSON.parse(blocked.content[0].text)).toMatchObject({
      error: 'PROFILE_BLOCKED',
      profile: 'knowledge',
    });

    expect(res.get(4)!.result.prompts).toEqual([]);
    expect(res.get(5)!.error?.message).toContain('PROFILE_BLOCKED');
    expect(JSON.parse(res.get(5)!.error.message)).toMatchObject({ error: 'PROFILE_BLOCKED', profile: 'knowledge' });

    const resources: Array<{ uri: string }> = res.get(6)!.result.resources;
    expect(resources.map((r) => r.uri)).toEqual(['hikmcp://knowledge']);
    expect(res.get(7)!.result.resourceTemplates).toEqual([]);

    const catalog = JSON.parse(res.get(8)!.result.contents[0].text);
    expect(Array.isArray(catalog.docs)).toBe(true);

    expect(res.get(9)!.error?.message).toContain('PROFILE_BLOCKED');
    expect(JSON.parse(res.get(9)!.error.message)).toMatchObject({ error: 'PROFILE_BLOCKED', profile: 'knowledge' });

    const localBlocked = res.get(10)!.result;
    expect(localBlocked.isError).toBe(true);
    expect(JSON.parse(localBlocked.content[0].text)).toMatchObject({
      error: 'PROFILE_BLOCKED',
      profile: 'knowledge',
    });
  }, 50000);

  it('returns UNKNOWN_TOOL for a name no child serves', async () => {
    const res = await runRouter(
      [{ id: 2, method: 'tools/call', params: { name: 'nope_not_real', arguments: {} } }],
      { HIKROUTER_INCLUDE: 'hikcentral' },
    );
    const call = res.get(2)!.result;
    expect(call.isError).toBe(true);
    expect(JSON.parse(call.content[0].text).error).toBe('UNKNOWN_TOOL');
  });

  it('blocks writes at the router and still serves reads', async () => {
    const res = await runRouter(
      [
        {
          id: 2,
          method: 'tools/call',
          params: {
            name: 'hc_door_control',
            arguments: { doorIndexCodes: ['1'], controlType: 1, confirmed: true },
          },
        },
      ],
      { HIKROUTER_INCLUDE: 'hikcentral', HIKROUTER_READONLY: '1' },
    );
    const blocked = res.get(2)!.result;
    expect(blocked.isError).toBe(true);
    expect(JSON.parse(blocked.content[0].text).error).toBe('ROUTER_WRITE_BLOCKED');
    const docRes = await runRouter(
      [{ id: 3, method: 'tools/call', params: { name: 'hik_doctor', arguments: {} } }],
      { HIKROUTER_INCLUDE: 'hikcentral', HIKROUTER_READONLY: '1' },
    );
    const doctor = docRes.get(3)!.result;
    expect(doctor.isError).toBeFalsy();
    expect(JSON.parse(doctor.content[0].text).policy.readonly).toBe(true);
  });

  it('operator preset blocks destructive writes before the child', async () => {
    const res = await runRouter(
      [{
        id: 2,
        method: 'tools/call',
        params: {
          name: 'hc_door_control',
          arguments: { doorIndexCodes: ['1'], controlType: 1, confirmed: true, dry_run: true },
        },
      }],
      { HIKROUTER_INCLUDE: 'hikcentral', HIKROUTER_POLICY: 'operator' },
    );
    const blocked = res.get(2)!.result;
    expect(blocked.isError).toBe(true);
    const body = JSON.parse(blocked.content[0].text);
    expect(body.error).toBe('ROUTER_WRITE_BLOCKED');
    expect(body.reason).toContain('HIKROUTER_POLICY=operator');
  }, 40000);

  it('admin advertises approval, blocks without it and audits the approved write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hikmcp-router-audit-'));
    const audit = join(dir, 'audit.jsonl');
    try {
      const res = await runRouter(
        [
          { id: 2, method: 'tools/list' },
          {
            id: 3,
            method: 'tools/call',
            params: {
              name: 'hc_door_control',
              arguments: { doorIndexCodes: ['1'], controlType: 1, confirmed: true, dry_run: true },
            },
          },
          {
            id: 4,
            method: 'tools/call',
            params: {
              name: 'hc_door_control',
              arguments: {
                doorIndexCodes: ['1'], controlType: 1, confirmed: true, dry_run: true,
                approval: { by: 'beto', reason: 'mantenimiento programado' },
              },
            },
          },
        ],
        {
          HIKROUTER_INCLUDE: 'hikcentral',
          HIKROUTER_POLICY: 'admin',
          HIKROUTER_OPERATOR: 'ana',
          HIKROUTER_SESSION: 'ses-7',
          HIKROUTER_AUDIT_FILE: audit,
        },
      );

      const tools = res.get(2)!.result.tools as Array<{ name: string; inputSchema: any }>;
      const door = tools.find((t) => t.name === 'hc_door_control')!;
      expect(door.inputSchema.properties.approval).toBeDefined();
      expect(door.inputSchema.required).toContain('approval');

      const blocked = res.get(3)!.result;
      const blockBody = JSON.parse(blocked.content[0].text);
      expect(blockBody.error).toBe('ROUTER_WRITE_BLOCKED');
      expect(blockBody.approval_required).toBe(true);
      expect(blockBody.reason).toContain('approval.reason');

      // The write is allowed and reaches the child. In CI the child has no
      // credentials, so it answers with a plain-text CONFIG error instead of
      // JSON; what matters here is the router did not block it (the allow row
      // in the audit below proves the approval was accepted).
      const allowed = res.get(4)!.result;
      expect(allowed.content[0].text).not.toContain('ROUTER_WRITE_BLOCKED');

      const rows = readFileSync(audit, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      const deny = rows.find((r) => r.decision === 'deny');
      expect(deny).toMatchObject({ tool: 'hc_door_control', operator: 'ana', session: 'ses-7' });
      const allow = rows.find((r) => r.decision === 'allow');
      expect(allow).toMatchObject({
        tool: 'hc_door_control',
        operator: 'ana',
        session: 'ses-7',
        approval_by: 'beto',
        approval_reason: 'mantenimiento programado',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40000);

  it('merges the Hik-Connect child when it is included', async () => {
    // A child that boots unconfigured still serves its whole catalog: the
    // router must not lose the hkc_* tools just because there are no AK/SK.
    const res = await runRouter(
      [
        { id: 2, method: 'tools/list' },
        { id: 3, method: 'tools/call', params: { name: 'hkc_doctor', arguments: {} } },
      ],
      { HIKROUTER_INCLUDE: 'hikconnect' },
    );
    const tools: string[] = res.get(2)!.result.tools.map((t: { name: string }) => t.name);
    expect(tools).toContain('hkc_whoami');
    expect(tools).toContain('hkc_api_call');
    expect(tools).toContain('hkc_knowledge_search');
    expect(tools).toContain('hik_doctor');
    expect(tools).toHaveLength(34); // 26 hkc_* + the router's eight local tools
    const call = res.get(3)!.result;
    expect(call.isError).toBeFalsy();
    const report = JSON.parse(call.content[0].text);
    expect(report.findings.some((f: { code: string }) => f.code === 'HKC_CREDENTIALS' || f.code === 'HKC_NO_CREDENTIALS')).toBe(true);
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
