import { describe, expect, it } from 'vitest';
import { PROMPT_NAMES, TOOL_DEFS } from '../src/tools.js';

// Gate: TOOL_DEFS is the single source of truth. A tool that exists in the list
// but was never registered in index.ts is invisible to every client, and the
// name-list test alone cannot see it (that regression shipped once in
// hikcentral-mcp), so the second test spawns the real server over stdio.

describe('tool gate', () => {
  it('exposes exactly the 9 tools (8 reads + hca_write)', () => {
    expect(TOOL_DEFS.map((t) => t.name)).toEqual([
      'hca_platform_map',
      'hca_alarms',
      'hca_inventory',
      'hca_health',
      'hca_system',
      'hca_bb_call',
      'hca_doctor',
      'hca_write',
      'hca_tour',
    ]);
  });

  it('registers every tool, so a tool cannot exist without being reachable', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const run = promisify(execFile);

    // A throwaway env file with a syntactically valid portal account, so the
    // server boots far enough to answer tools/list without touching the real one.
    const dir = await mkdtemp(join(tmpdir(), 'hcamcp-gate-'));
    const envFile = join(dir, '.env');
    await writeFile(
      envFile,
      ['HIKCENTRAL_WEB_HOST=127.0.0.1', 'HIKCENTRAL_WEB_USER=u', 'HIKCENTRAL_WEB_PASS=p', 'HIKCENTRAL_WEB_TIMEOUT_MS=2000'].join('\n'),
    );
    const entry = new URL('../dist/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const script = [
      "const { spawn } = require('node:child_process');",
      'const env = { ...process.env };',
      'for (const k of Object.keys(env)) if (/^(HIKCENTRAL|HIKDEVICE|HPP)_/.test(k)) delete env[k];',
      `env.HIKCENTRAL_ENV_FILE = ${JSON.stringify(envFile)};`,
      `const c = spawn(process.execPath, [${JSON.stringify(entry)}], { cwd: ${JSON.stringify(dir)}, env, stdio: ['pipe','pipe','pipe'] });`,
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
    // Lazy config: clients and CI spawn the server with zero operator secrets.
    // Boot must still reach tools/list with the whole catalog; the call itself
    // fails naming the missing vars (never values).
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const run = promisify(execFile);

    const dir = await mkdtemp(join(tmpdir(), 'hcamcp-noconfig-'));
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
      '    if (msg.id === 2) { list = msg.result.tools.map((t) => t.name); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hca_inventory", arguments: { what: "areas" } } }) + "\\n"); }',
      '    if (msg.id === 3) { console.log(JSON.stringify({ list, call: msg.result })); c.kill(); process.exit(0); }',
      '  }',
      '  buf = buf.slice(buf.lastIndexOf("\\n") + 1);',
      '});',
      'c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "gate", version: "0" } } }) + "\\n");',
      'setTimeout(() => { c.kill(); process.exit(3); }, 20000);',
    ].join('\n');

    try {
      const { stdout } = await run(process.execPath, ['-e', script], { timeout: 25000 });
      const { list, call } = JSON.parse(stdout.trim().split('\n').pop() as string) as {
        list: string[];
        call: { isError: boolean; content: { text: string }[] };
      };
      expect([...list].sort()).toEqual(TOOL_DEFS.map((t) => t.name).sort());
      expect(call.isError).toBe(true);
      expect(call.content[0].text).toMatch(/HIKCENTRAL_WEB_HOST/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('declares no prompts', () => {
    // verify-registration reads PROMPT_NAMES; this server ships none, so a
    // prompt added later must also be registered in index.ts.
    expect(PROMPT_NAMES).toEqual([]);
  });
});
