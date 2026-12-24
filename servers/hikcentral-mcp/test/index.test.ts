import { describe, expect, it, vi } from 'vitest';
import { TOOL_DEFS, WRITE_TOOL_NAMES, runTool, visibleTools } from '../src/tools.js';

// Gate: TOOL_DEFS is the single source of truth. Adding a tool without
// listing it here (with its write flag) fails CI.
describe('tool gate', () => {
  it('exposes exactly the 36 tools (Fase A+B, the generic api call, the doctor, the gateway access control and the guide)', () => {
    expect(TOOL_DEFS.map((t) => t.name)).toEqual([
      'hc_version',
      'hc_device_list',
      'hc_camera_list',
      'hc_site_health',
      'hc_preview_urls',
      'hc_view_camera',
      'hc_preset_list',
      'hc_snapshot',
      'hc_door_list',
      'hc_ptz_control',
      'hc_door_control',
      'hc_alarm_trigger',
      'hc_acs_events',
      'hc_acs_groups',
      'hc_acs_persons',
      'hc_acs_devices',
      'hc_acs_visitors',
      'hc_acs_vehicles',
      'hc_person_search',
      'hc_vehicle_group_list',
      'hc_vehicle_search',
      'hc_video_playback_urls',
      'hc_video_download_status',
      'hc_video_download',
      'hc_video_download_stitch',
      'hc_region_list',
      'hc_region_cameras',
      'hc_site_list',
      'hc_record_server_list',
      'hc_event_search',
      'hc_event_subscribe',
      'hc_event_unsubscribe',
      'hc_knowledge_search',
      'hc_api_call',
      'hc_doctor',
      'hc_guide',
    ]);
  });
  it('registers every tool, so a tool cannot exist without being reachable', async () => {
    // Regression gate, 2026-09-30: hc_site_health lived in TOOL_DEFS, in the
    // runTool switch, in the tests and in the docs, but its registration line
    // was never added to index.ts. Every gate above passed (the name list was
    // correct) while the server exposed 24 of 25 tools, so no client could call
    // it. The gap these tests had was checking the *list*, never the *server*.
    // This spawns the real server over stdio and asks it what it serves.
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const run = promisify(execFile);

    // A throwaway env file with a syntactically valid gateway, so the server
    // boots far enough to answer tools/list without touching the real one.
    const dir = await mkdtemp(join(tmpdir(), 'hcmcp-gate-'));
    const envFile = join(dir, '.env');
    await writeFile(
      envFile,
      ['HIKCENTRAL_HOST=127.0.0.1', 'HIKCENTRAL_APPKEY=k', 'HIKCENTRAL_APPSECRET=s', 'HIKCENTRAL_READONLY=0'].join('\n'),
    );
    const entry = new URL('../dist/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const script = [
      "const { spawn } = require('node:child_process');",
      `const c = spawn(process.execPath, [${JSON.stringify(entry)}], { env: { ...process.env, HIKCENTRAL_ENV_FILE: ${JSON.stringify(envFile)} }, stdio: ['pipe','pipe','pipe'] });`,
      'let buf = "";',
      'c.stdout.on("data", async (d) => {',
      '  buf += d;',
      '  for (const line of buf.split("\\n").slice(0, -1)) {',
      '    const m = line.trim(); if (!m) continue;',
      '    const msg = JSON.parse(m);',
      '    if (msg.id === 1) { c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n"); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\\n"); }',
      '    if (msg.id === 2) { console.log(JSON.stringify(msg.result.tools.map((t) => t.name))); c.kill(); process.exit(0); }',
      '  }',
      '  buf = buf.slice(buf.lastIndexOf("\\n") + 1);',
      '});',
      'c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "gate", version: "0" } } }) + "\\n");',
      'setTimeout(() => { c.kill(); process.exit(3); }, 20000);',
    ].join('\n');

    try {
      const { stdout } = await run(process.execPath, ['-e', script], { timeout: 25000 });
      const served = JSON.parse(stdout.trim().split('\n').pop() as string) as string[];
      expect([...served].sort()).toEqual(TOOL_DEFS.map((t) => t.name).sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('boots unconfigured: full catalog on list, missing vars named on call', async () => {
    // Lazy config (2026-10-01): clients and CI spawn the server with zero
    // operator secrets. Boot must still reach tools/list with the whole
    // catalog; the call itself fails naming the missing vars (never values).
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const run = promisify(execFile);

    const dir = await mkdtemp(join(tmpdir(), 'hcmcp-noconfig-'));
    const emptyFile = join(dir, 'empty.env');
    await writeFile(emptyFile, '');
    const entry = new URL('../dist/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const script = [
      "const { spawn } = require('node:child_process');",
      'const env = { ...process.env };',
      'for (const k of Object.keys(env)) if (/^(HIKCENTRAL|HIKDEVICE|HPP)_/.test(k)) delete env[k];',
      `env.HIKCENTRAL_ENV_FILE = ${JSON.stringify(emptyFile)};`,
      `const c = spawn(process.execPath, [${JSON.stringify(entry)}], { cwd: ${JSON.stringify(dir)}, env, stdio: ['pipe','pipe','pipe'] });`,
      'let buf = "", list = null;',
      'c.stdout.on("data", async (d) => {',
      '  buf += d;',
      '  for (const line of buf.split("\\n").slice(0, -1)) {',
      '    const m = line.trim(); if (!m) continue;',
      '    const msg = JSON.parse(m);',
      '    if (msg.id === 1) { c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n"); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\\n"); }',
      '    if (msg.id === 2) { list = msg.result.tools.map((t) => t.name); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hc_version", arguments: {} } }) + "\\n"); }',
      '    if (msg.id === 3) { console.log(JSON.stringify({ list, call: msg.result })); c.kill(); process.exit(0); }',
      '  }',
      '  buf = buf.slice(buf.lastIndexOf("\\n") + 1);',
      '});',
      'c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "gate", version: "0" } } }) + "\\n");',
      'setTimeout(() => { c.kill(); process.exit(3); }, 20000);',
    ].join('\n');

    try {
      const { stdout } = await run(process.execPath, ['-e', script], { timeout: 25000 });
      const { list, call } = JSON.parse(stdout.trim().split('\n').pop() as string) as { list: string[]; call: { isError: boolean; content: { text: string }[] } };
      expect([...list].sort()).toEqual(TOOL_DEFS.map((t) => t.name).sort());
      expect(call.isError).toBe(true);
      expect(call.content[0].text).toMatch(/HIKCENTRAL_HOST/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('flags write tools (name heuristic cross-check; *_list/*_search/*_urls/*_status never write)', () => {
    const heuristic = TOOL_DEFS.filter((t) => !/(_list|_search|_urls|_status)$/.test(t.name) && /(control|trigger|download|subscribe)/.test(t.name)).map((t) => t.name);
    expect([...WRITE_TOOL_NAMES].sort()).toEqual([...heuristic].sort());
  });
  it('readonly hides write tools, keeps reads', () => {
    expect(visibleTools({ host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).toEqual([
      'hc_version',
      'hc_device_list',
      'hc_camera_list',
      'hc_site_health',
      'hc_preview_urls',
      'hc_view_camera',
      'hc_preset_list',
      'hc_snapshot',
      'hc_door_list',
      'hc_acs_events',
      'hc_acs_groups',
      'hc_acs_persons',
      'hc_acs_devices',
      'hc_acs_visitors',
      'hc_acs_vehicles',
      'hc_person_search',
      'hc_vehicle_group_list',
      'hc_vehicle_search',
      'hc_video_playback_urls',
      'hc_video_download_status',
      'hc_region_list',
      'hc_region_cameras',
      'hc_site_list',
      'hc_record_server_list',
      'hc_event_search',
      'hc_knowledge_search',
      'hc_api_call',
      'hc_doctor',
      'hc_guide',
    ]);
    expect(visibleTools({ host: 'h', appKey: 'k', appSecret: 's' })).toHaveLength(36);
  });
  it('runTool refuses writes in readonly without touching the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', direction: 'left', confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_door_control', { doorIndexCodes: ['d1'], controlType: 2, confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_alarm_trigger', { ruleIndexCodes: '1', description: 'x', alarmPriority: 1, triggerPopupWindows: 0, confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_video_download', { url: 'u', authentication: 'a', beginTime: 'b', endTime: 'e', confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_video_download_stitch', { url: 'u', authentication: 'a', beginTime: 'b', endTime: 'e', confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_event_subscribe', { eventTypes: [131331], eventDest: 'https://h/e', token: 't', confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_event_unsubscribe', { eventTypes: [131331], confirmed: true }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hc_api_call', { path: '/api/resource/v1/person/single/delete', body: { personId: '1' }, confirmed: true, dry_run: false }, { host: 'h', appKey: 'k', appSecret: 's', readOnly: true })).rejects.toThrow(/READONLY/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('hc_knowledge_search: offline docs, no gateway needed', () => {
  type Know = { hits: unknown[]; indexed_docs: number; corpus_hint?: string };

  // Development machines DO have a corpus at the repo root, and discovery now
  // climbs up to find it, so pin the engine to a path that cannot exist: this
  // test is about running with no gateway, not about which corpus is on disk.
  // (In CI there is no corpus either way, which is exactly why it must be
  // explicit here rather than accidental.)
  async function offline<T>(fn: () => Promise<T>): Promise<T> {
    const prev = process.env.HIKMCP_KNOWLEDGE_DIR;
    process.env.HIKMCP_KNOWLEDGE_DIR = '/nonexistent-hikmcp-corpus';
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete process.env.HIKMCP_KNOWLEDGE_DIR;
      else process.env.HIKMCP_KNOWLEDGE_DIR = prev;
    }
  }

  it('answers from the local corpus without resolving a gateway profile', async () => {
    // No corpus reachable, so the engine reports the hint instead of throwing —
    // and it never reached the gateway to get there.
    const out = await offline(
      () => runTool('hc_knowledge_search', { query: 'recording schedule', topK: 3 }, { host: 'h', appKey: 'k', appSecret: 's' }) as Promise<Know>,
    );
    expect(Array.isArray(out.hits)).toBe(true);
    expect(typeof out.indexed_docs).toBe('number');
    expect(out.corpus_hint).toMatch(/extract-manuals/);
  });

  it('works with an empty profile list (no credentials at all)', async () => {
    const out = await offline(() => runTool('hc_knowledge_search', { query: 'storage' }, []) as Promise<Know>);
    expect(out.corpus_hint).toMatch(/extract-manuals/);
  });

  it('rejects a query that is too short before doing anything', async () => {
    await expect(runTool('hc_knowledge_search', { query: 'a' }, [])).rejects.toThrow();
  });
});
