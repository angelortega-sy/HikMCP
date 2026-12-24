// The catalogue is the ONLY thing an MCP client can see: a model picks a tool
// from the name and description in tools/list, never from our docs. Before
// 2026-10-02, 19 of the 27 hikcentral tools were registered with no description
// at all and fell back to "hd_x (Hikvision device / ISAPI)" — the model was
// choosing between tools with no explanation of the choice.
//
// So this gate exists for the same reason the registration gate exists: to make
// "add a tool and forget to document it" a test failure instead of a silent
// quality regression. The third test checks a REAL spawned server, so a tool
// that is declared in TOOL_DEFS but registered with an empty description fails
// too, which reading the source list alone could never catch.
import { describe, expect, it } from 'vitest';
import { TOOL_DEFS } from '../src/tools.js';

// Matches the fallback that index.ts composes when a tool has no description.
// If someone changes that template, this test has to change with it.
const FALLBACK = /\(\s*(Hikvision device \/ ISAPI|HikCentral|HikPartner Pro)\s*\)\s*$/;

// Same stdio spawn as prompts.test.ts: only a real server proves what is served.
async function listTools(env: NodeJS.ProcessEnv) {
  const { spawn } = await import('node:child_process');
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const entry = resolve(import.meta.dirname, '../dist/index.js');
  // Unconfigured on purpose: the catalogue must be complete without credentials,
  // and descriptions must not depend on them either.
  const dir = await mkdtemp(join(tmpdir(), 'hcmcp-desc-'));
  const emptyEnv = join(dir, 'empty.env');
  await writeFile(emptyEnv, '');
  const child = spawn(process.execPath, [entry], {
    env: { ...env, HIKCENTRAL_ENV_FILE: emptyEnv, HIKCENTRAL_PROFILE_DIR: dir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return new Promise<{ name: string; description?: string }[]>((done, fail) => {
    let buf = '';
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { child.kill(); fail(new Error('description gate timeout')); } }, 20000);
    child.stdout.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const t = line.trim(); if (!t) continue;
        let msg: any; try { msg = JSON.parse(t); } catch { continue; }
        if (msg.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        } else if (msg.id === 2) {
          settled = true; clearTimeout(timer); child.kill();
          done(msg.result?.tools ?? []);
        }
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'desc-gate', version: '0' } } }) + '\n');
  });
}

describe('tool descriptions', () => {
  it('declares a description for every tool in TOOL_DEFS', () => {
    const missing = TOOL_DEFS.filter((t) => !t.description || !t.description.trim());
    expect(missing.map((t) => t.name)).toEqual([]);
  });

  it('never leaves a description as just the fallback template', () => {
    const bare = TOOL_DEFS.filter((t) => FALLBACK.test(t.description.trim()));
    expect(bare.map((t) => t.name)).toEqual([]);
  });

  it('serves a real description for every tool, proven with a spawned server', async () => {
    const tools = await listTools({});
    // Guard first: an empty list would make the assertion below pass for the
    // wrong reason, which is the failure mode this test exists to catch.
    expect(tools.length).toBeGreaterThanOrEqual(TOOL_DEFS.length);
    const bad = tools.filter((t) => !t.description || FALLBACK.test(t.description.trim()));
    expect(bad.map((t) => t.name)).toEqual([]);
  });
});
