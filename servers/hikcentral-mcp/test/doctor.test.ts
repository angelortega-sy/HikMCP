import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTool, TOOL_DEFS } from '../src/tools.js';

// hc_doctor reads process.env directly (that is the point: it must work when
// the client spawned us with nothing). So every test brackets the env it owns
// and restores it, or the suite leaks credentials into the next file.
const MANAGED = [
  'HIKCENTRAL_HOST', 'HIKCENTRAL_APPKEY', 'HIKCENTRAL_APPSECRET', 'HIKCENTRAL_USERID',
  'HIKCENTRAL_READONLY', 'HIKCENTRAL_TIMEOUT_MS', 'HIKCENTRAL_CA_FILE', 'HIKCENTRAL_AUDIT_FILE',
  'MCP_AUDIT_FILE', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS',
];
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
// que los helpers admiten unknown y estrechan aqui.
interface ReportShape { findings: Array<{ code: string; severity: string; message: string; fix?: string }> }
const codes = (r: unknown): string[] =>
  (r as ReportShape).findings?.map((f) => f.code) ?? [];
const finding = (r: unknown, code: string) =>
  (r as ReportShape).findings.find((f) => f.code === code)!;

describe('hc_doctor', () => {
  it('reports missing credentials as a finding, not an exception', async () => {
    // The whole design: a doctor that needs working credentials cannot report
    // that the credentials are the problem.
    const r = await runTool('hc_doctor', {}, []);
    expect(finding(r, 'HC_NO_CREDENTIALS').severity).toBe('error');
    expect(finding(r, 'HC_NO_CREDENTIALS').fix).toMatch(/add-device --central/);
    expect((r as { errors: number }).errors).toBeGreaterThan(0);
  });

  it('names the real version key, not a made-up one', async () => {
    // Measured live: /api/common/v1/version answers {produceName, softVersion}.
    // Reading `version` (which does not exist) reported "unknown" while the
    // signed call had actually succeeded, so a working install looked broken.
    process.env.HIKCENTRAL_HOST = '192.168.10.9';
    process.env.HIKCENTRAL_APPKEY = 'ak';
    process.env.HIKCENTRAL_APPSECRET = 'sk';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ code: '0', msg: 'success', data: { produceName: 'HikCentral Professional', softVersion: 'V3.1.0.0' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const r = await runTool('hc_doctor', { probe: true }, []);
    expect(fetchSpy).toHaveBeenCalled();
    expect(finding(r, 'HC_AUTH').message).toMatch(/V3\.1\.0\.0/);
    expect((r as { probe: { version: string } }).probe.version).toBe('V3.1.0.0');
    expect((r as { probe: { version: string } }).probe.version).not.toBe('unknown');
  });

  it('does not contact the gateway unless asked', async () => {
    process.env.HIKCENTRAL_HOST = '192.168.10.9';
    process.env.HIKCENTRAL_APPKEY = 'ak';
    process.env.HIKCENTRAL_APPSECRET = 'sk';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const r = await runTool('hc_doctor', {}, []);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(codes(r)).not.toContain('HC_TCP');
    // And it says why the network was not touched.
    expect(finding(r, 'HC_PROBE_SKIPPED').message).toMatch(/no network check/i);
  });

  it('flags a declared-but-empty credential (the .env.example copy-paste)', async () => {
    process.env.HIKCENTRAL_HOST = '192.168.10.9';
    process.env.HIKCENTRAL_APPKEY = '';
    process.env.HIKCENTRAL_APPSECRET = 'sk';
    const r = await runTool('hc_doctor', {}, []);
    const f = finding(r, 'HC_BLANK_VALUE');
    // Names the variable, never its (empty) value.
    expect(f.message).toMatch(/HIKCENTRAL_APPKEY/);
  });

  it('flags a CA file that can never be used, and a disabled TLS', async () => {
    process.env.HIKCENTRAL_HOST = '192.168.10.9';
    process.env.HIKCENTRAL_APPKEY = 'ak';
    process.env.HIKCENTRAL_APPSECRET = 'sk';
    process.env.HIKCENTRAL_CA_FILE = 'C:/lab/ca.pem';
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    const r = await runTool('hc_doctor', {}, []);
    expect(finding(r, 'HC_CA_FILE_UNUSED').severity).toBe('error');
    expect(finding(r, 'HC_TLS_DISABLED').severity).toBe('error');
  });

  it('warns when the audit trail goes nowhere and the timeout is the 10s default', async () => {
    process.env.HIKCENTRAL_HOST = '192.168.10.9';
    process.env.HIKCENTRAL_APPKEY = 'ak';
    process.env.HIKCENTRAL_APPSECRET = 'sk';
    const r = await runTool('hc_doctor', {}, []);
    expect(finding(r, 'HC_NO_AUDIT_FILE').severity).toBe('warn');
    expect(finding(r, 'HC_DEFAULT_TIMEOUT').severity).toBe('warn');
  });

  it('knows it is read/write and says how to stop being', async () => {
    process.env.HIKCENTRAL_HOST = '192.168.10.9';
    process.env.HIKCENTRAL_APPKEY = 'ak';
    process.env.HIKCENTRAL_APPSECRET = 'sk';
    const r = await runTool('hc_doctor', {}, []);
    const f = finding(r, 'HIKCENTRAL_READWRITE');
    expect(f.severity).toBe('warn');
    expect(f.fix).toMatch(/HIKCENTRAL_READONLY=1/);
    expect(f.message).toMatch(/6 write tools/);
  });

  it('reports a healthy gateway as ok instead of inventing a problem', async () => {
    process.env.HIKCENTRAL_HOST = '192.168.10.9';
    process.env.HIKCENTRAL_APPKEY = 'ak';
    process.env.HIKCENTRAL_APPSECRET = 'sk';
    process.env.HIKCENTRAL_TIMEOUT_MS = '60000';
    process.env.HIKCENTRAL_AUDIT_FILE = 'C:/lab/audit.log';
    const r = await runTool('hc_doctor', {}, []);
    expect((r as { errors: number }).errors).toBe(0);
    expect(codes(r)).toContain('HC_AUDIT_FILE');
    expect(codes(r)).not.toContain('HC_NO_CREDENTIALS');
  });

  it('never prints a secret value', async () => {
    process.env.HIKCENTRAL_HOST = '192.168.10.9';
    process.env.HIKCENTRAL_APPKEY = 'zzNEVERLEAKMEzz';
    process.env.HIKCENTRAL_APPSECRET = 'zzALSOMEVERLEAKMEzz';
    const r = await runTool('hc_doctor', {}, []);
    expect(JSON.stringify(r)).not.toMatch(/NEVERLEAKME/);
  });

  it('is a read: it needs no confirmation', () => {
    expect(TOOL_DEFS.find((t) => t.name === 'hc_doctor')?.write).toBe(false);
  });
});
