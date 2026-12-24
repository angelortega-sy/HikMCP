import { describe, expect, it, vi } from 'vitest';
import { TOOL_NAMES } from '../src/toolNames.js';
import { runTool, HPP_WRITE_TOOLS, hppReadOnlyEnv } from '../src/tools.js';

describe('tool registry', () => {
  it('exposes exactly the 18 tools: three writes and two hybrid passthroughs', () => {
    expect(TOOL_NAMES).toEqual([
      'hpp_whoami', 'hpp_site_list', 'hpp_device_list', 'hpp_camera_list',
      'hpp_device_info', 'hpp_upgrade_state', 'hpp_events_poll', 'hpp_alarm_picture',
      'hpp_knowledge_search', 'hpp_device_add',
      'hpp_site_health', 'hpp_defence_get', 'hpp_defence_set',
      'hpp_webhook_query', 'hpp_webhook_save', 'hpp_isapi_passthrough',
      'hpp_api_call', 'hpp_doctor',
    ]);
  });
  it('has no write tool other than hpp_device_add and hpp_defence_set', () => {
    // Anchored to name segments: an unanchored /arm/ also matches "alarm",
    // so the read-only hpp_alarm_picture would be a false positive. Writes:
    // hpp_device_add registers a device; hpp_defence_set arms/disarms field
    // units. hpp_webhook_save and hpp_isapi_passthrough ARE writes too, but
    // their names carry no write segment (save/passthrough), so the real gate
    // for them is confirmed+dry_run in runTool, covered in tools.test.ts.
    expect(TOOL_NAMES.filter((n) => /(^|_)(add|delete|update|set|arm|disarm|upload|send|control)(_|$)/.test(n))).toEqual(['hpp_device_add', 'hpp_defence_set']);
  });
  it('HPP_READONLY parses like the other two servers', () => {
    expect(hppReadOnlyEnv({} as NodeJS.ProcessEnv)).toBe(false);
    expect(hppReadOnlyEnv({ HPP_READONLY: '0' } as NodeJS.ProcessEnv)).toBe(false);
    expect(hppReadOnlyEnv({ HPP_READONLY: '' } as NodeJS.ProcessEnv)).toBe(false);
    expect(hppReadOnlyEnv({ HPP_READONLY: '1' } as NodeJS.ProcessEnv)).toBe(true);
    expect(hppReadOnlyEnv({ HPP_READONLY: 'true' } as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe('HPP_READONLY', () => {
  it('lists the three write tools it must gate, and leaves passthrough out (its GET is a read)', () => {
    expect([...HPP_WRITE_TOOLS]).toEqual(['hpp_device_add', 'hpp_defence_set', 'hpp_webhook_save']);
  });
  it('runTool refuses every write without touching the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const d = { client: null, readOnly: true };
    for (const name of HPP_WRITE_TOOLS) {
      await expect(runTool(name, { confirmed: true, dry_run: false }, d)).rejects.toThrow(/READONLY/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('runTool limits hpp_isapi_passthrough to GET but still allows it', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const d = { client: null, readOnly: true };
    for (const method of ['PUT', 'POST', 'DELETE']) {
      await expect(runTool('hpp_isapi_passthrough', { deviceSerial: 'GR7399999', method, isapiUri: 'ISAPI/System/time', confirmed: true, dry_run: false }, d))
        .rejects.toThrow(/READONLY/);
    }
    // GET reaches the auth check (it is allowed past the gate) and then fails on
    // the missing client: proof the gate is a method filter, not a tool block.
    await expect(runTool('hpp_isapi_passthrough', { deviceSerial: 'GR7399999', isapiUri: 'ISAPI/System/time' }, d))
      .rejects.toThrow(/HPP_APP_KEY/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('runTool lets hpp_api_call read but refuses its writes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const d = { client: null, readOnly: true };
    await expect(runTool('hpp_api_call', { path: '/v1/site/abc/delete', confirmed: true, dry_run: false }, d)).rejects.toThrow(/READONLY/);
    await expect(runTool('hpp_api_call', { path: '/v1/site/sitemanagers' }, d)).rejects.toThrow(/HPP_APP_KEY/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('unregistered writes fail the same way when called by name (no catalog bypass)', async () => {
    await expect(runTool('hpp_defence_set', { deviceSerials: ['Q01728482'], defenceMode: 'DISARM', confirmed: true, dry_run: false }, { client: null }))
      .rejects.toThrow(/HPP_APP_KEY/);
  });
  it('serves a read-only catalog over stdio when HPP_READONLY=1', async () => {
    // The gate must hold in the real server, not just in runTool: an agent that
    // reads tools/list must not even see the writes, so it cannot retry them.
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const run = promisify(execFile);

    const dir = await mkdtemp(join(tmpdir(), 'hppmcp-ro-'));
    const emptyFile = join(dir, 'empty.env');
    await writeFile(emptyFile, 'HPP_READONLY=1\n');
    const entry = new URL('../dist/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const script = [
      "const { spawn } = require('node:child_process');",
      'const env = { ...process.env };',
      'for (const k of Object.keys(env)) if (/^(HIKCENTRAL|HIKDEVICE|HPP)_/.test(k)) delete env[k];',
      `env.HPP_ENV_FILE = ${JSON.stringify(emptyFile)};`,
      `const c = spawn(process.execPath, [${JSON.stringify(entry)}], { cwd: ${JSON.stringify(dir)}, env, stdio: ['pipe','pipe','pipe'] });`,
      'let buf = "", list = null, called = null;',
      'c.stdout.on("data", (d) => {',
      '  buf += d;',
      '  for (const line of buf.split("\\n").slice(0, -1)) {',
      '    const m = line.trim(); if (!m) continue;',
      '    const msg = JSON.parse(m);',
      '    if (msg.id === 1) { c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n"); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\\n"); }',
      '    if (msg.id === 2) { list = msg.result.tools.map((t) => t.name); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hpp_defence_set", arguments: { deviceSerials: ["Q01728482"], defenceMode: "DISARM", confirmed: true, dry_run: false } } }) + "\\n"); }',
      '    if (msg.id === 3) { called = msg.result; console.log(JSON.stringify({ list, called })); c.kill(); process.exit(0); }',
      '  }',
      '  buf = buf.slice(buf.lastIndexOf("\\n") + 1);',
      '});',
      'c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "gate", version: "0" } } }) + "\\n");',
      'setTimeout(() => { c.kill(); process.exit(3); }, 20000);',
    ].join('\n');

    try {
      const { stdout } = await run(process.execPath, ['-e', script], { timeout: 25000 });
      const { list, called } = JSON.parse(stdout.trim().split('\n').pop() as string) as { list: string[]; called: { isError?: boolean; content?: { text: string }[] } };
      expect(list).not.toContain('hpp_device_add');
      expect(list).not.toContain('hpp_defence_set');
      expect(list).not.toContain('hpp_webhook_save');
      // The read handoff survives: that is the whole reason to keep passthrough.
      expect(list).toContain('hpp_isapi_passthrough');
      expect(list).toContain('hpp_site_health');
      expect(list.sort()).toEqual(TOOL_NAMES.filter((n) => !HPP_WRITE_TOOLS.includes(n as never)).sort());
      // And a direct call to a deregistered name is an unknown tool, not a run.
      expect(called.content?.[0].text ?? '').toMatch(/Unknown tool|not found/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('tool registry', () => {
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

    const dir = await mkdtemp(join(tmpdir(), 'hppmcp-noconfig-'));
    const emptyFile = join(dir, 'empty.env');
    await writeFile(emptyFile, '');
    const entry = new URL('../dist/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const script = [
      "const { spawn } = require('node:child_process');",
      'const env = { ...process.env };',
      'for (const k of Object.keys(env)) if (/^(HIKCENTRAL|HIKDEVICE|HPP)_/.test(k)) delete env[k];',
      `env.HPP_ENV_FILE = ${JSON.stringify(emptyFile)};`,
      `const c = spawn(process.execPath, [${JSON.stringify(entry)}], { cwd: ${JSON.stringify(dir)}, env, stdio: ['pipe','pipe','pipe'] });`,
      'let buf = "", list = null;',
      'c.stdout.on("data", (d) => {',
      '  buf += d;',
      '  for (const line of buf.split("\\n").slice(0, -1)) {',
      '    const m = line.trim(); if (!m) continue;',
      '    const msg = JSON.parse(m);',
      '    if (msg.id === 1) { c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n"); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\\n"); }',
      '    if (msg.id === 2) { list = msg.result.tools.map((t) => t.name); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hpp_whoami", arguments: {} } }) + "\\n"); }',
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
      expect([...list].sort()).toEqual([...TOOL_NAMES].sort());
      expect(call.isError).toBe(true);
      expect(call.content[0].text).toMatch(/HPP_APP_KEY/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
