import { describe, expect, it } from 'vitest';
import { PROMPT_NAMES } from '../src/tools.js';

// Gate: prompts are registered directly on the server object in index.ts, so
// (like the 2026-09-30 hc_site_health incident with tools) nothing checks them
// unless a test asks the REAL server over stdio.
// The names come from PROMPT_NAMES, the same source `pnpm verify-registration`
// diffs against, so this file and the gate cannot disagree about what should
// exist. Hardcoding them here was the old arrangement and it drifted.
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
  const dir = await mkdtemp(join(tmpdir(), 'hcmcp-prompts-'));
  const emptyFile = join(dir, 'empty.env');
  await writeFile(emptyFile, '');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(HIKCENTRAL|HIKDEVICE|HPP)_/.test(k)) delete env[k];
  env.HIKCENTRAL_ENV_FILE = emptyFile;
  return { dir, env };
}

const entry = () => new URL('../dist/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const textOf = (res: any) => res.messages[0].content.text as string;

describe('prompts gate', () => {
  it('serves exactly the 4 guided flows', async () => {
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
      const out = await spawnRpc(entry(), { ...env, HIKCENTRAL_READONLY: '1' }, [{ id: 2, method: 'prompts/list' }]);
      expect(out[2].result.prompts.map((p: any) => p.name).sort()).toEqual([...PROMPTS].sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('diagnostico-sitio points at hc_site_health, not at the raw lists', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'diagnostico-sitio', arguments: {} } }]);
      const t = textOf(out[2].result);
      expect(t).toContain('hc_site_health');
      expect(t).toMatch(/NO_DISK_TELEMETRY/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('investigar-grabacion separates LIVE from RECORDED and states the measured 404', async () => {
    // The bug this prompt exists for (2026-10-02): the user asked for "the 16:00
    // recording in HLS" and only ever got RTSP from the NVR. So the prompt must
    // say which tool is which, and that the gateway is the only HLS source.
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      // channelId arrives as the string '2' on the wire: MCP prompt arguments are
// JSON strings by protocol, so z.coerce.number() is mandatory here. A plain
// z.number() would be unsatisfiable by every conforming client.
const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'investigar-grabacion', arguments: { cameraId: '179', channelId: '2', beginTime: '2026-10-01 16:00:00', endTime: '2026-10-01 16:30:00' } } }]);
      const t = textOf(out[2].result);
      expect(t).toContain('179');
      expect(t).toContain('hc_video_playback_urls'); // recorded
      expect(t).toContain('hc_view_camera'); // live, and the hls player
      // The three truths the measurements produced that day.
      expect(t).toMatch(/curl a la live.m3u8 da 200/i);
      expect(t).toMatch(/GRABADO del gateway da 404/i);
      expect(t).toContain('1400 < 2564');
      // Neither claim may come back: a free route, or a promise that the
      // bridge fixes recorded playback.
      expect(t).not.toMatch(/NO hay que instalar nada|no hay que instalar/i);
      expect(t).toMatch(/funciona para el vivo, no para el playback/i);
      expect(t).toMatch(/NO tiene HLS|verificado, cero m3u8/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('investigar-grabacion rejects a missing window (schema is wired)', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'investigar-grabacion', arguments: { cameraId: '179' } } }]);
      expect(out[2].error ?? out[2].result?.isError).toBeTruthy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('ver-camara teaches the hls-vs-rtsp rule with a real cameraId', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'ver-camara', arguments: { cameraId: 'c1' } } }]);
      const t = textOf(out[2].result);
      expect(t).toContain('c1');
      expect(t).toContain('hc_view_camera');
      expect(t).toContain('hc_preview_urls');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('ver-camara rejects a missing cameraId (schema is wired, not decorative)', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{ id: 2, method: 'prompts/get', params: { name: 'ver-camara', arguments: {} } }]);
      expect(out[2].error ?? out[2].result).toBeDefined();
      // Either a JSON-RPC error or an MCP isError result — never a usable prompt.
      const failed = out[2].error !== undefined || (out[2].result as any)?.isError === true;
      expect(failed).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('investigar-eventos bakes the date rule and the search tool into the text', async () => {
    const { dir, env } = await unconfiguredEnv();
    const { rm } = await import('node:fs/promises');
    try {
      const out = await spawnRpc(entry(), env, [{
        id: 2, method: 'prompts/get', params: {
          name: 'investigar-eventos',
          arguments: { eventTypes: '131329', srcType: 'camera', startTime: '2026-09-30 14:00:00', endTime: '2026-09-30 15:00:00' },
        },
      }]);
      const t = textOf(out[2].result);
      expect(t).toContain('hc_event_search');
      expect(t).toMatch(/sin ms ni Z|±HH:MM/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
