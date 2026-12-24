import { describe, expect, it } from 'vitest';
import { PROMPT_NAMES } from '../src/tools.js';

// Same gate as hikcentral-mcp/test/prompts.test.ts: prompts live only in
// index.ts, so only a real stdio spawn can prove they are reachable.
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
  const dir = await mkdtemp(join(tmpdir(), 'hdmcp-prompts-'));
  const emptyFile = join(dir, 'empty.env');
  await writeFile(emptyFile, '');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(HIKCENTRAL|HIKDEVICE|HPP)_/.test(k)) delete env[k];
  env.HIKDEVICE_ENV_FILE = emptyFile;
  env.HIKDEVICE_SECRET_DIR = join(dir, 'none');
  return { dir, env };
}

const entry = () => new URL('../dist/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const textOf = (res: any) => res.messages[0].content.text as string;

describe('prompts gate', () => {
  it('serves exactly the 5 guided flows', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/list' }]);
      expect(out[2].result.prompts.map((p: any) => p.name).sort()).toEqual([...PROMPTS].sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('prompts survive readonly (they instruct, they never execute)', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), { ...env, HIKDEVICE_READONLY: '1' }, [{ id: 2, method: 'prompts/list' }]);
      expect(out[2].result.prompts.map((p: any) => p.name).sort()).toEqual([...PROMPTS].sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('salud-equipo points at hd_site_health with the string-online trap spelled out', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'salud-equipo', arguments: {} } }]);
      const t = textOf(out[2].result);
      expect(t).toContain('hd_site_health');
      expect(t).toMatch(/"true"|string/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('diagnostico-canales separates cable from credentials (the two tools it names)', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'diagnostico-canales', arguments: {} } }]);
      const t = textOf(out[2].result);
      expect(t).toContain('hd_channel_status');
      expect(t).toContain('hd_net_check');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('inspeccionar-almacenamiento names the only valid disk path + the SMART drill-down', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'inspeccionar-almacenamiento', arguments: {} } }]);
      const t = textOf(out[2].result);
      expect(t).toContain('hd_storage_checks');
      expect(t).toContain('hd_smart_test');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('descubrir-red points at hd_onboard_status with the guess order spelled out', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'descubrir-red', arguments: {} } }]);
      const t = textOf(out[2].result);
      expect(t).toContain('hd_onboard_status');
      expect(t).toContain('hikvision_candidate');
      expect(t).toContain('pnpm add-device');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('agregar-dispositivo keeps the password out of the chat', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'agregar-dispositivo', arguments: {} } }]);
      const t = textOf(out[2].result);
      expect(t).toContain('pnpm add-device');
      expect(t).toContain('hd_device_info');
      expect(t).toMatch(/NUNCA/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
