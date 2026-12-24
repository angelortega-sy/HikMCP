import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WriteGuard, extractApproval, isDestructiveTool, isWriteTool, loadWritePolicy, policyAuditSink, withApprovalSchema } from '../src/policy.js';

const read = { name: 'hc_doctor', annotations: { readOnlyHint: true, destructiveHint: false } };
const write = { name: 'hc_door_control', annotations: { readOnlyHint: false, destructiveHint: true } };
const otherWrite = { name: 'hc_ptz_control', annotations: { readOnlyHint: false, destructiveHint: true } };

const collect = () => {
  const entries: { tool: string; decision: 'allow' | 'deny'; reason?: string }[] = [];
  return { entries, sink: (e: (typeof entries)[number]) => entries.push(e) };
};

const config = (over: Partial<{
  preset: 'legacy' | 'readonly' | 'operator' | 'admin';
  readonly: boolean;
  allow: Set<string> | null;
  budget: number;
  operator: string;
  session: string | null;
  note: string | null;
}> = {}) => ({
  preset: 'legacy' as const,
  readonly: false,
  allow: null,
  budget: Infinity,
  operator: 'tester',
  session: null,
  note: null,
  ...over,
});

describe('isWriteTool', () => {
  it('trusts the MCP annotations the Node servers derive', () => {
    expect(isWriteTool(read)).toBe(false);
    expect(isWriteTool(write)).toBe(true);
  });

  it('classifies Hikui mutating tools even without annotations', () => {
    expect(isWriteTool({ name: 'hik_ui_add_device' })).toBe(true);
    expect(isWriteTool({ name: 'hik_ui_click' })).toBe(true);
    expect(isWriteTool({ name: 'hik_ui_click_text_visual' })).toBe(true);
    expect(isWriteTool({ name: 'hik_ui_read' })).toBe(false);
  });

  it('treats the five passthrough tools as writes even without annotations', () => {
    for (const name of ['hc_api_call', 'hd_isapi_call', 'hpp_api_call', 'hkc_api_call', 'hca_write']) {
      expect(isWriteTool({ name })).toBe(true);
    }
  });
});

describe('WriteGuard', () => {
  it('allows reads and denies writes in readonly mode', () => {
    const { entries, sink } = collect();
    const guard = new WriteGuard(config({ readonly: true }), sink);
    expect(guard.check(read)).toEqual({ write: false, allowed: true });
    const denied = guard.check(write);
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toContain('HIKROUTER_READONLY');
    expect(entries).toEqual([
      expect.objectContaining({ tool: 'hc_door_control', decision: 'deny', reason: 'HIKROUTER_READONLY=1', operator: 'tester' }),
    ]);
  });

  it('enforces the allow-list only for write tools', () => {
    const guard = new WriteGuard(config({ allow: new Set(['hc_door_control']) }), () => {});
    expect(guard.check(read).allowed).toBe(true);
    expect(guard.check(write).allowed).toBe(true);
    expect(guard.check(otherWrite).allowed).toBe(false);
  });

  it('counts writes against the budget and never counts reads', () => {
    const guard = new WriteGuard(config({ budget: 2 }), () => {});
    expect(guard.check(read).allowed).toBe(true);
    expect(guard.check(write).allowed).toBe(true);
    expect(guard.check(write).allowed).toBe(true);
    const third = guard.check(write);
    expect(third.allowed).toBe(false);
    expect(third.reason).toContain('HIKROUTER_WRITE_BUDGET=2');
    expect(guard.snapshot()).toEqual({
      preset: 'legacy',
      readonly: false,
      allow: null,
      budget: 2,
      used: 2,
      approval_required: null,
      operator: 'tester',
      session: null,
    });
  });

  it('treats budget 0 as no writes at all', () => {
    const guard = new WriteGuard(config({ budget: 0 }), () => {});
    expect(guard.check(write).allowed).toBe(false);
  });

  it('reports the active policy in the snapshot', () => {
    const guard = new WriteGuard(config({ preset: 'readonly', readonly: true, allow: new Set(['hc_door_control']), budget: 5 }), () => {});
    expect(guard.snapshot()).toEqual({
      preset: 'readonly',
      readonly: true,
      allow: ['hc_door_control'],
      budget: 5,
      used: 0,
      approval_required: null,
      operator: 'tester',
      session: null,
    });
  });
});

describe('policy presets', () => {
  it('operator allows safe writes and blocks destructive ones', () => {
    const { entries, sink } = collect();
    const guard = new WriteGuard(config({ preset: 'operator' }), sink);
    expect(guard.check(write).allowed).toBe(false);
    expect(guard.check(write).reason).toContain('HIKROUTER_POLICY=operator');
    const ok = guard.check({ name: 'hc_channel_add', annotations: { readOnlyHint: false, destructiveHint: false } });
    expect(ok.allowed).toBe(true);
    expect(entries.some((e) => e.decision === 'allow')).toBe(true);
  });

  it('admin requires an explicit reason and attributes the approval', () => {
    const { entries, sink } = collect();
    const guard = new WriteGuard(config({ preset: 'admin', operator: 'ana', session: 'ses-1' }), sink);
    const missing = guard.check(write);
    expect(missing.allowed).toBe(false);
    expect(missing.approval_required).toBe(true);
    expect(missing.reason).toContain('approval.reason');
    const allowed = guard.check(write, { by: 'beto', reason: 'puerta bloqueada' });
    expect(allowed.allowed).toBe(true);
    const last = entries.at(-1)!;
    expect(last).toMatchObject({
      tool: 'hc_door_control',
      decision: 'allow',
      operator: 'ana',
      session: 'ses-1',
      approval_by: 'beto',
      approval_reason: 'puerta bloqueada',
    });
  });

  it('admin does not ask for approval on a non-destructive write', () => {
    const guard = new WriteGuard(config({ preset: 'admin' }), () => {});
    expect(guard.needsApproval(write)).toBe(true);
    expect(guard.needsApproval(read)).toBe(false);
    expect(guard.check({ name: 'hc_channel_add', annotations: { readOnlyHint: false, destructiveHint: false } }).allowed).toBe(true);
  });

  it('treats unknown presets as readonly and explains why', () => {
    const cfg = loadWritePolicy({ HIKROUTER_POLICY: 'superuser' } as NodeJS.ProcessEnv);
    expect(cfg.preset).toBe('readonly');
    expect(cfg.readonly).toBe(true);
    expect(cfg.note).toContain('unknown HIKROUTER_POLICY');
  });
});

describe('approval metadata', () => {
  it('strips approval from the arguments before dispatch', () => {
    const { args, approval } = extractApproval({ alias: 'nvr', approval: { by: 'ana', reason: '  mantenimiento  ' } });
    expect(args).toEqual({ alias: 'nvr' });
    expect(approval).toEqual({ by: 'ana', reason: 'mantenimiento' });
  });

  it('ignores malformed approval and treats an empty reason as missing', () => {
    expect(extractApproval({ alias: 'nvr', approval: 'si' }).approval).toBeNull();
    expect(extractApproval({ alias: 'nvr', approval: {} }).approval).toBeNull();
    expect(extractApproval({ alias: 'nvr', approval: { by: 'ana' } }).approval).toEqual({ by: 'ana', reason: undefined });
  });

  it('advertises approval as required only for destructive tools', () => {
    const schema = { type: 'object', properties: { door: { type: 'string' } }, required: ['door'] };
    const augmented = withApprovalSchema({ ...write, inputSchema: schema }, true) as any;
    expect(augmented.inputSchema.properties.door).toBeDefined();
    expect(augmented.inputSchema.properties.approval.required).toEqual(['reason']);
    expect(augmented.inputSchema.required).toEqual(['door', 'approval']);
    const untouched = withApprovalSchema({ ...read, inputSchema: schema }, false) as any;
    expect(untouched.inputSchema).toBe(schema);
  });

  it('classifies Hikui fallback writes as destructive', () => {
    expect(isDestructiveTool({ name: 'hik_ui_click' })).toBe(true);
    expect(isDestructiveTool(read)).toBe(false);
  });
});

describe('loadWritePolicy', () => {
  it('parses the three variables', () => {
    const cfg = loadWritePolicy({
      HIKROUTER_POLICY: 'admin',
      HIKROUTER_READONLY: '1',
      HIKROUTER_WRITE_ALLOW: 'hc_door_control, hik_ui_confirm',
      HIKROUTER_WRITE_BUDGET: '3',
      HIKROUTER_OPERATOR: 'ana',
      HIKROUTER_SESSION: 'ses-1',
    } as NodeJS.ProcessEnv);
    expect(cfg.preset).toBe('admin');
    expect(cfg.readonly).toBe(true);
    expect([...cfg.allow!]).toEqual(['hc_door_control', 'hik_ui_confirm']);
    expect(cfg.budget).toBe(3);
    expect(cfg.operator).toBe('ana');
    expect(cfg.session).toBe('ses-1');
  });

  it('defaults to the legacy policy and all writes allowed', () => {
    const cfg = loadWritePolicy({ HIKROUTER_WRITE_BUDGET: 'many' } as NodeJS.ProcessEnv);
    expect(cfg.preset).toBe('legacy');
    expect(cfg.readonly).toBe(false);
    expect(cfg.allow).toBeNull();
    expect(cfg.budget).toBe(Infinity);
  });
});

describe('policyAuditSink', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('appends JSON lines to HIKROUTER_AUDIT_FILE without arguments', () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-policy-'));
    const file = join(dir, 'audit.jsonl');
    const sink = policyAuditSink({ HIKROUTER_AUDIT_FILE: file } as NodeJS.ProcessEnv);
    sink({ tool: 'hc_door_control', decision: 'deny', reason: 'HIKROUTER_READONLY=1' });
    const row = JSON.parse(readFileSync(file, 'utf8').trim());
    expect(row.kind).toBe('router-policy');
    expect(row.tool).toBe('hc_door_control');
    expect(row.decision).toBe('deny');
    expect(row).not.toHaveProperty('args');
  });
});
