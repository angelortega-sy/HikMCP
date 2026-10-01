import { describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '../src/toolNames.js';

describe('tool registry', () => {
  it('exposes exactly the 16 tools, four of them writes', () => {
    expect(TOOL_NAMES).toEqual([
      'hpp_whoami', 'hpp_site_list', 'hpp_device_list', 'hpp_camera_list',
      'hpp_device_info', 'hpp_upgrade_state', 'hpp_events_poll', 'hpp_alarm_picture',
      'hpp_knowledge_search', 'hpp_device_add',
      'hpp_site_health', 'hpp_defence_get', 'hpp_defence_set',
      'hpp_webhook_query', 'hpp_webhook_save', 'hpp_isapi_passthrough',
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
      `const c = spawn(process.execPath, [${JSON.stringify(entry)}], { env, stdio: ['pipe','pipe','pipe'] });`,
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
