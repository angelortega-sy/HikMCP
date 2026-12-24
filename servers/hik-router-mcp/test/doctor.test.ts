import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readLastVisit, runHikDoctor } from '../src/doctor.js';

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

const all = () => true;

describe('hik_doctor (umbrella)', () => {
  it('merges the five doctors and deduplicates the fixes', async () => {
    const deps = {
      has: all,
      call: async () => ({ findings: [{ severity: 'warn', code: 'W1', message: 'm', fix: 'same fix' }] }),
    };
    const r = await runHikDoctor(deps, {});
    expect(r.products.map((p) => p.key)).toEqual(['hikcentral', 'hikcentral-admin', 'hikdevice', 'hikpartnerpro', 'hikconnect']);
    expect(r.products.every((p) => p.status === 'ok')).toBe(true);
    expect(r.summary.warnings).toBe(5);
    expect(r.actions).toEqual(['same fix']);
    expect(r.ok).toBe(true);
  });

  it('marks an error finding and surfaces its fix', async () => {
    const deps = {
      has: all,
      call: async (key: string) => ({
        findings: key === 'hikcentral' ? [{ severity: 'error', code: 'E1', message: 'broken', fix: 'do this' }] : [],
      }),
    };
    const r = await runHikDoctor(deps, {});
    expect(r.ok).toBe(false);
    expect(r.summary.errors).toBe(1);
    expect(r.actions).toContain('do this');
  });

  it('a doctor that fails does not hide the other products', async () => {
    const deps = {
      has: all,
      call: async (key: string) => {
        if (key === 'hikdevice') throw new Error('boom');
        return { findings: [{ severity: 'ok', code: 'OK', message: 'fine' }] };
      },
    };
    const r = await runHikDoctor(deps, {});
    const device = r.products.find((p) => p.key === 'hikdevice');
    expect(device?.status).toBe('error');
    expect(device?.error).toBe('boom');
    expect(r.summary.errors).toBe(1);
    expect(r.ok).toBe(false);
    expect(r.actions.some((a) => a.includes('HikDevice'))).toBe(true);
  });

  it('does not call a child that is not loaded', async () => {
    let called = 0;
    const deps = {
      has: (key: string) => key !== 'hikconnect',
      call: async () => { called += 1; return { findings: [] }; },
    };
    const r = await runHikDoctor(deps, {});
    expect(called).toBe(4);
    expect(r.products.find((p) => p.key === 'hikconnect')?.status).toBe('not_loaded');
    expect(r.ok).toBe(true);
  });

  it('forwards probe:true to every doctor', async () => {
    const seen: unknown[] = [];
    const deps = {
      has: all,
      call: async (_key: string, _tool: string, args: unknown) => { seen.push(args); return { findings: [] }; },
    };
    await runHikDoctor(deps, { probe: true });
    expect(seen).toEqual([{ probe: true }, { probe: true }, { probe: true }, { probe: true }, { probe: true }]);
  });

  it('ui:false skips Hikui; ui:true runs hik_diagnose_all', async () => {
    const calls: string[] = [];
    const deps = {
      has: all,
      call: async (_key: string, tool: string) => {
        calls.push(tool);
        return tool === 'hik_diagnose_all' ? { ok: true, checks: [] } : { findings: [] };
      },
    };
    const skipped = await runHikDoctor(deps, {});
    expect(skipped.ui.status).toBe('skipped');
    expect(calls).not.toContain('hik_diagnose_all');

    const withUi = await runHikDoctor(deps, { ui: true });
    expect(withUi.ui.status).toBe('ok');
    expect(calls).toContain('hik_diagnose_all');
  });

  it('a failing Hikui diagnosis is reported without inventing findings', async () => {
    const deps = {
      has: all,
      call: async (_key: string, tool: string) => {
        if (tool === 'hik_diagnose_all') throw new Error('playwright missing');
        return { findings: [] };
      },
    };
    const r = await runHikDoctor(deps, { ui: true });
    expect(r.ui).toEqual({ status: 'error', error: 'playwright missing' });
    expect(r.ok).toBe(false);
  });

  it('reads the latest health snapshot and adds it to the report', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-health-'));
    const snap = {
      generated_at: '2026-01-02T03:04:05.000Z',
      site: { data: { status: 'warning', cameras: { online: 8, total: 10, offline: 2 } } },
      fleet: { data: { fleet: 'critical', ok: 1, warning: 0, critical: 1, unreachable: 0 } },
      channels_summary: { total: 16, online: 1, offline: 15, expected_offline: 0, unexpected_offline: 15 },
    };
    writeFileSync(join(dir, 'health-20260102T030405Z.json'), JSON.stringify(snap));
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(snap));

    const visit = readLastVisit(dir);
    expect(visit?.site).toBe('warning');
    expect(visit?.fleet).toBe('critical');
    expect(visit?.cameras).toEqual({ online: 8, total: 10, offline: 2 });
    expect(visit?.devices).toEqual({ ok: 1, warning: 0, critical: 1, unreachable: 0 });
    expect(visit?.channels).toEqual({ total: 16, online: 1, offline: 15, expected_offline: 0, unexpected_offline: 15 });

    const deps = { has: all, call: async () => ({ findings: [] }), healthDir: dir };
    const r = await runHikDoctor(deps, {});
    expect(r.health_since_last_visit?.at).toBe('2026-01-02T03:04:05.000Z');
    expect(r.actions.some((a) => a.includes('pnpm health --diff'))).toBe(true);
    expect(r.actions.some((a) => a.includes('canal(es) offline'))).toBe(true);
  });

  it('does not invent a health block when there are no snapshots', async () => {
    const deps = { has: all, call: async () => ({ findings: [] }), healthDir: join(tmpdir(), 'hikmcp-no-health-xyz') };
    const r = await runHikDoctor(deps, {});
    expect(r.health_since_last_visit).toBeNull();
  });
});
