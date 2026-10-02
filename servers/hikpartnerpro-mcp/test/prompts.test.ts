import { describe, expect, it } from 'vitest';
import { PROMPT_NAMES } from '../src/toolNames.js';

// Same gate as the other two servers: prompts live only in index.ts, so only
// a real stdio spawn can prove they are reachable.
// Names from the same source `pnpm verify-registration` checks, so this gate and
// that one cannot drift apart about which prompts should exist.
const PROMPTS: readonly string[] = PROMPT_NAMES;

async function spawnRpc(entry: string, env: NodeJS.ProcessEnv, calls: { id: number; method: string; params?: unknown }[]) {
  const { spawn } = await import('node:child_process');
  const c = spawn(process.execPath, [entry], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  return new Promise<Record<number, { result?: any; error?: any }>>((resolve, reject) => {
    let buf = '';
    const out: Record<number, { result?: any; error?: any }> = {};
    const timer = setTimeout(() => { c.kill(); reject(new Error('prompt gate timeout')); }, 20000);
    c.stdout.on('data', (d) => {
      buf += d;
      for (const line of buf.split('\n').slice(0, -1)) {
        const m = line.trim(); if (!m) continue;
        let msg: any; try { msg = JSON.parse(m); } catch { continue; }
        if (msg.id === 1) {
          c.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: calls[0].method, params: calls[0].params }) + '\n');
        } else if (msg.id >= 2) {
          out[msg.id] = msg.error ? { error: msg.error } : { result: msg.result };
          const next = calls.find((x) => x.id === msg.id + 1);
          if (next) c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next.id, method: next.method, params: next.params }) + '\n');
          else { clearTimeout(timer); c.kill(); resolve(out); }
        }
      }
      buf = buf.slice(buf.lastIndexOf('\n') + 1);
    });
    c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gate', version: '0' } } }) + '\n');
  });
}

async function unconfiguredEnv() {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'hppmcp-prompts-'));
  const emptyFile = join(dir, 'empty.env');
  await writeFile(emptyFile, '');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(HIKCENTRAL|HIKDEVICE|HPP)_/.test(k)) delete env[k];
  env.HPP_ENV_FILE = emptyFile;
  return { dir, env };
}

const entry = () => new URL('../dist/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const textOf = (res: any) => res.messages[0].content.text as string;

describe('prompts gate', () => {
  it('serves exactly the 2 guided flows', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/list' }]);
      expect(out[2].result.prompts.map((p: any) => p.name).sort()).toEqual([...PROMPTS].sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('resumen-sitios walks whoami -> sites -> devices', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'resumen-sitios', arguments: {} } }]);
      const t = textOf(out[2].result);
      expect(t).toContain('hpp_whoami');
      expect(t).toContain('hpp_site_list');
      expect(t).toContain('hpp_device_list');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('estado-dispositivo needs the serial and names the drill-down tools', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const ok = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'estado-dispositivo', arguments: { deviceSerial: 'S1' } } }]);
      const t = textOf(ok[2].result);
      expect(t).toContain('S1');
      expect(t).toContain('hpp_device_info');
      expect(t).toContain('hpp_camera_list');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('estado-dispositivo rejects a missing serial (schema is wired, not decorative)', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'estado-dispositivo', arguments: {} } }]);
      const failed = out[2].error !== undefined || (out[2].result as any)?.isError === true;
      expect(failed).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
