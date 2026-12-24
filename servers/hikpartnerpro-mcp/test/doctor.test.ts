import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHppClient, HPP_TOKEN_HOST } from '@hikmcp/shared';
import { runTool } from '../src/tools.js';
import { TOKEN_DATA } from './fixtures.js';

const MANAGED = ['HPP_APP_KEY', 'HPP_APP_SECRET', 'HPP_READONLY', 'HPP_TIMEOUT_MS', 'HPP_REFRESH_MARGIN_MS', 'HPP_TOKEN_HOST', 'HPP_CONTENT_TYPE'];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(MANAGED.map((k) => [k, process.env[k]]));
  for (const k of MANAGED) delete process.env[k];
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  for (const k of MANAGED) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

// runTool devuelve Promise<unknown> a proposito (cada tool tiene su forma), asi
// que el helper admite unknown y estrecha aqui.
const codes = (r: unknown): string[] =>
  (r as { findings?: Array<{ code: string }> }).findings?.map((f) => f.code) ?? [];
interface ReportShape { findings: Array<{ code: string; severity: string; fix?: string; message: string }> }
const finding = (r: unknown, code: string) =>
  (r as ReportShape).findings.find((f) => f.code === code)!;
const withClient = (readOnly = false) => ({
  client: createHppClient({ appKey: 'ak', secretKey: 'sk' }, vi.fn(async (url: string) => {
    if (url === `${HPP_TOKEN_HOST}/api/hpcgw/v1/token/get`) {
      return new Response(JSON.stringify({ errorCode: '0', message: 'OK', data: TOKEN_DATA }), { status: 200 });
    }
    throw new Error('unexpected call');
  })),
  readOnly,
});

describe('hpp_doctor', () => {
  it('reports missing credentials as a finding, not an exception', async () => {
    const r = await runTool('hpp_doctor', {}, { client: null });
    expect(finding(r, 'HPP_NO_CREDENTIALS').severity).toBe('error');
    expect(finding(r, 'HPP_NO_CREDENTIALS').fix).toMatch(/add-device --hpp/);
  });

  it('does not touch the cloud unless probe:true', async () => {
    const fetchFn = vi.fn();
    const client = createHppClient({ appKey: 'ak', secretKey: 'sk' }, fetchFn);
    const r = await runTool('hpp_doctor', {}, { client });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(codes(r)).not.toContain('HPP_AUTH');
  });

  it('probes the token with probe:true and reports the region and validity', async () => {
    const d = withClient();
    const r = await runTool('hpp_doctor', { probe: true }, d);
    expect(finding(r, 'HPP_AUTH').severity).toBe('ok');
    expect((r as { probe: { authenticated: boolean; area_domain: string; validity_days: number } }).probe.authenticated).toBe(true);
  });

  it('refuses to probe without a client instead of throwing', async () => {
    const r = await runTool('hpp_doctor', { probe: true }, { client: null });
    expect(finding(r, 'HPP_PROBE_NO_CLIENT').severity).toBe('error');
  });

  it('flags the HPP constants that look like env vars and do nothing', async () => {
    // The measured trap: HPP_TIMEOUT_MS in the .env is silently ignored.
    process.env.HPP_TIMEOUT_MS = '60000';
    const r = await runTool('hpp_doctor', {}, { client: null });
    const f = finding(r, 'HPP_FAKE_ENV');
    expect(f.severity).toBe('warn');
    expect(f.message).toMatch(/HPP_TIMEOUT_MS/);
  });

  it('knows it is read/write and names the three it would disable', async () => {
    const r = await runTool('hpp_doctor', {}, { client: null });
    const f = finding(r, 'HPP_READWRITE');
    expect(f.severity).toBe('warn');
    expect(f.fix).toMatch(/HPP_READONLY=1/);
    expect(f.message).toMatch(/3 write tools/);
  });

  it('reports the readonly mode it is actually running in', async () => {
    const r = await runTool('hpp_doctor', {}, { client: null, readOnly: true });
    expect(codes(r)).toContain('HPP_READONLY');
    expect(codes(r)).not.toContain('HPP_READWRITE');
  });

  it('never prints a secret value', async () => {
    const r = await runTool('hpp_doctor', {}, { client: null });
    expect(JSON.stringify(r)).not.toMatch(/secretKey|appSecret/i);
  });
});
