import { describe, expect, it } from 'vitest';
import { PROMPT_NAMES, TOOL_NAMES } from '../src/toolNames.js';
import { HKC_WRITE_TOOLS } from '../src/tools.js';

/**
 * Spawns the REAL server (dist/index.js) over stdio and talks JSON-RPC to it,
 * exactly like a client does. The gate has to hold in the server, not only in
 * runTool: an agent that reads tools/list must not even see the writes.
 */
async function spawnServer(envFileContent: string, requests: { id: number; method: string; params?: unknown }[]) {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const run = promisify(execFile);

  const dir = await mkdtemp(join(tmpdir(), 'hkcmcp-'));
  const emptyFile = join(dir, 'empty.env');
  await writeFile(emptyFile, envFileContent);
  const entry = new URL('../dist/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const script = [
    "const { spawn } = require('node:child_process');",
    'const env = { ...process.env };',
    'for (const k of Object.keys(env)) if (/^(HIKCENTRAL|HIKDEVICE|HPP|HIKCONNECT)_/.test(k)) delete env[k];',
    `env.HIKCONNECT_ENV_FILE = ${JSON.stringify(emptyFile)};`,
    `const c = spawn(process.execPath, [${JSON.stringify(entry)}], { env, stdio: ['pipe','pipe','pipe'] });`,
    'let buf = "", out = {};',
    'c.stdout.on("data", (d) => {',
    '  buf += d;',
    '  for (const line of buf.split("\\n").slice(0, -1)) {',
    '    const m = line.trim(); if (!m) continue;',
    '    let msg; try { msg = JSON.parse(m); } catch { continue; }',
    '    if (msg.id === 1) { c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");',
    `      for (const r of ${JSON.stringify(requests)}) c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: r.id, method: r.method, params: r.params }) + "\\n"); }`,
    '    if (typeof msg.id === "number" && msg.id !== 1) { out[msg.id] = msg.result ?? { error: msg.error };',
    '      if (Object.keys(out).length === ' + requests.length + ') { console.log(JSON.stringify(out)); c.kill(); process.exit(0); } }',
    '  }',
    '  buf = buf.slice(buf.lastIndexOf("\\n") + 1);',
    '});',
    'c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "gate", version: "0" } } }) + "\\n");',
    'setTimeout(() => { c.kill(); process.exit(3); }, 20000);',
  ].join('\n');

  try {
    const { stdout } = await run(process.execPath, ['-e', script], { timeout: 25000 });
    return JSON.parse(stdout.trim().split('\n').pop() as string) as Record<string, any>;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('hikconnect-mcp (stdio)', () => {
  it('boots unconfigured: full catalog on list, missing vars named on call', async () => {
    const out = await spawnServer('', [
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'hkc_whoami', arguments: {} } },
    ]);
    const list: string[] = out['2'].tools.map((t: { name: string }) => t.name);
    expect([...list].sort()).toEqual([...TOOL_NAMES].sort());
    const call = out['3'];
    expect(call.isError).toBe(true);
    // The error names the VARIABLES, never their values.
    expect(call.content[0].text).toMatch(/HIKCONNECT_APP_KEY/);
  });

  it('serves a read-only catalog when HIKCONNECT_READONLY=1', async () => {
    const out = await spawnServer('HIKCONNECT_READONLY=1\n', [
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'hkc_webhook_save', arguments: { callbackUrl: 'https://ops.example.com/hook', confirmed: true, dry_run: false } } },
    ]);
    const list: string[] = out['2'].tools.map((t: { name: string }) => t.name);
    expect(list).not.toContain('hkc_webhook_save');
    // The read handoff survives: that is the whole reason to keep passthrough.
    expect(list).toContain('hkc_isapi_passthrough');
    expect(list).toContain('hkc_area_list');
    expect(list.sort()).toEqual(TOOL_NAMES.filter((n) => !HKC_WRITE_TOOLS.includes(n as never)).sort());
    // And a direct call to a deregistered name is an unknown tool, not a run.
    expect(out['3'].content?.[0].text ?? '').toMatch(/Unknown tool|not found/i);
  });

  it('serves every guided prompt declared in PROMPT_NAMES', async () => {
    const out = await spawnServer('', [
      { id: 2, method: 'prompts/list' },
      { id: 3, method: 'prompts/get', params: { name: 'estado-dispositivo', arguments: { deviceSerial: 'GR7399999' } } },
      { id: 4, method: 'prompts/get', params: { name: 'diagnostico-hikconnect', arguments: { sintoma: 'el alta falla', errorCode: 'EVZ20010' } } },
      { id: 5, method: 'prompts/get', params: { name: 'alta-dispositivo', arguments: { serialNo: 'GR7399999' } } },
    ]);
    const names: string[] = out['2'].prompts.map((p: { name: string }) => p.name);
    expect(names.sort()).toEqual([...PROMPT_NAMES].sort());
    const text = out['3'].messages[0].content.text as string;
    expect(text).toContain('hkc_device_detail');
    expect(text).toContain('GR7399999');
    // The diagnostic prompt must force the translation and the tool order.
    const diag = out['4'].messages[0].content.text as string;
    expect(diag).toContain('EVZ20010');
    expect(diag).toContain('hkc_doctor');
    expect(diag).toContain('operator');
    // The onboarding prompt must never ask for the code in chat.
    const alta = out['5'].messages[0].content.text as string;
    expect(alta).toContain('verifyCodeRef');
    expect(alta).toContain('add_device.results');
  });
});
