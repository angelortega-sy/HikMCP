import { describe, expect, it } from 'vitest';
import { Findings, blankDeclaredValues, findingFromError, hostProblem, readonlyFinding } from '../src/doctor.js';

describe('Findings', () => {
  it('counts errors and warnings separately from info and ok', () => {
    const f = new Findings('test');
    f.ok('A', 'fine');
    f.info('B', 'fyi');
    f.warn('C', 'careful', 'do x');
    f.error('D', 'broken', 'do y');
    const r = f.report();
    expect(r.errors).toBe(1);
    expect(r.warnings).toBe(1);
    expect(r.findings).toHaveLength(4);
    expect(r.server).toBe('test');
  });

  it('leads the verdict with the first error, because that is what stops a tool', () => {
    const f = new Findings('test');
    f.warn('W', 'a warning first in the list', 'ignored');
    f.error('E', 'the real cause', 'set the variable');
    const r = f.report();
    expect(r.verdict).toMatch(/^1 error\(s\): the real cause/);
    expect(r.verdict).toMatch(/set the variable/);
  });

  it('says "not the configuration" when there is nothing wrong', () => {
    const f = new Findings('test');
    f.ok('A', 'fine');
    f.info('B', 'fyi');
    expect(f.report().verdict).toMatch(/not the configuration/);
  });

  it('distinguishes warnings-only from clean', () => {
    const f = new Findings('test');
    f.warn('W', 'carrying on anyway', 'fix later');
    expect(f.report().verdict).toMatch(/No errors, 1 warning/);
  });
});

describe('hostProblem', () => {
  it('accepts the shapes a healthy config actually uses', () => {
    // A scheme and an /ISAPI suffix are stripped by normalizeHost, so flagging
    // them would cry wolf on a working installation.
    for (const h of ['192.168.10.164', 'nvr.lan', 'localhost', '10.0.0.5', 'https://10.0.0.5/ISAPI', 'http://nvr.lan/']) {
      expect(hostProblem(h), h).toBeNull();
    }
  });

  it('rejects only genuinely fatal shapes', () => {
    expect(hostProblem('192.168.10.999')).toMatch(/octet above 255/);
    expect(hostProblem('has space')).toMatch(/whitespace/);
    expect(hostProblem('')).toMatch(/empty/);
    expect(hostProblem('   ')).toMatch(/empty/);
    expect(hostProblem('https://')).toMatch(/empty/);
    expect(hostProblem('a|b')).toMatch(/hostname or IPv4/);
  });
});

describe('blankDeclaredValues', () => {
  it('separates declared-but-empty from never-mentioned', () => {
    const env = { A: '', B: 'set', C: '' } as NodeJS.ProcessEnv;
    expect(blankDeclaredValues(env, ['A', 'B', 'C'], /_DIR$/)).toEqual(['A', 'C']);
  });

  it('respects the allowlist for tunables where empty means "use the default"', () => {
    const env = { TIMEOUT_MS: '', AUDIT_FILE: '' } as NodeJS.ProcessEnv;
    expect(blankDeclaredValues(env, ['TIMEOUT_MS', 'AUDIT_FILE'], /TIMEOUT|_FILE$/)).toEqual([]);
  });

  it('ignores variables that were never declared', () => {
    expect(blankDeclaredValues({} as NodeJS.ProcessEnv, ['MISSING'], /.*/)).toEqual([]);
  });
});

describe('readonlyFinding', () => {
  it('is ok and says what got hidden when the gate is on', () => {
    const f = readonlyFinding('HD', 'ISAPI', true, 7, 'reads: 19 of 26', 'extra');
    expect(f.severity).toBe('ok');
    expect(f.code).toBe('HD_READONLY');
    expect(f.message).toMatch(/7 write tools are not registered/);
    expect(f.message).toMatch(/reads: 19 of 26/);
    expect(f.fix).toBeUndefined();
  });

  it('warns with the exact variable name when writes are live', () => {
    const f = readonlyFinding('HD', 'ISAPI', false, 7, 'reads', 'a device user can wipe disks');
    expect(f.severity).toBe('warn');
    expect(f.code).toBe('HD_READWRITE');
    expect(f.fix).toMatch(/HD_READONLY=1/);
    expect(f.fix).toMatch(/restart/);
  });
});

describe('findingFromError', () => {
  it('captures the message and keeps the fix', () => {
    const f = findingFromError('X', new Error('boom'), 'try this');
    expect(f.severity).toBe('error');
    expect(f.message).toBe('boom');
    expect(f.fix).toBe('try this');
  });

  it('handles a thrown non-Error without throwing itself', () => {
    expect(findingFromError('X', 'a string').message).toBe('a string');
  });
});
