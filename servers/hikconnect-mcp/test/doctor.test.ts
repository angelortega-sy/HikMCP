import { describe, expect, it } from 'vitest';
import { createHkcClient } from '@hikmcp/shared';
import { runTool } from '../src/tools.js';
import { BASE, fakeFetch } from './fixtures.js';

describe('hkc_doctor', () => {
  it('never throws and reports the missing configuration as findings', async () => {
    const out = await runTool('hkc_doctor', {}, { client: null, readOnly: false }) as Record<string, any>;
    expect(Array.isArray(out.findings)).toBe(true);
    expect(out.errors).toBeGreaterThan(0);
    const codes: string[] = out.findings.map((f: { code: string }) => f.code);
    expect(codes).toContain('HKC_NO_CREDENTIALS');
    // Every finding names something actionable; the ones that ask for action
    // carry the fix (a doctor that says "broken" without saying how is a
    // support ticket, not a diagnosis).
    for (const f of out.findings) {
      expect(typeof f.code).toBe('string');
      expect(typeof f.message).toBe('string');
      if (f.severity === 'error' || f.severity === 'warn') expect(typeof f.fix).toBe('string');
    }
  });

  it('names the blank variables without printing their values', async () => {
    const previous = { ...process.env };
    process.env.HIKCONNECT_APP_KEY = '';
    try {
      const out = await runTool('hkc_doctor', {}, { client: null, readOnly: false }) as Record<string, any>;
      const codes: string[] = out.findings.map((f: { code: string }) => f.code);
      expect(codes).toContain('HKC_BLANK_VALUE');
    } finally {
      process.env = previous;
    }
  });

  it('reports the READONLY gate and what it removes', async () => {
    const out = await runTool('hkc_doctor', {}, { client: null, readOnly: true }) as Record<string, any>;
    const readonly = out.findings.find((f: { code: string }) => f.code === 'HKC_READONLY');
    expect(readonly).toBeDefined();
    expect(JSON.stringify(readonly)).toContain('hkc_webhook_save');
  });

  it('probe:true authenticates without touching areas or devices', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = createHkcClient({ appKey: 'ak', secretKey: 'sk', areaDomain: BASE }, fakeFetch({}, calls), () => Date.now(), 0);
    const out = await runTool('hkc_doctor', { probe: true }, { client, readOnly: false }) as Record<string, any>;
    expect(out.probed).toBe(true);
    expect(out.probe.authenticated).toBe(true);
    expect(calls.every((c) => c.url.includes('/platform/v1/token/get'))).toBe(true);
  });

  it('probe:true reports a rejected AK/SK as a finding, not a crash', async () => {
    const fetchFn = async () => new Response(JSON.stringify({ errorCode: 'OPEN300002', message: 'SECRET_KEY_NOT_EQUALS', data: null }), { status: 200 });
    const client = createHkcClient({ appKey: 'ak', secretKey: 'sk', areaDomain: BASE }, fetchFn, () => Date.now(), 0);
    const out = await runTool('hkc_doctor', { probe: true }, { client, readOnly: false }) as Record<string, any>;
    const codes: string[] = out.findings.map((f: { code: string }) => f.code);
    expect(codes).toContain('HKC_AUTH');
    expect(out.errors).toBeGreaterThan(0);
  });
});
