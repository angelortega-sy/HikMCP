import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blankDeclaredValues, hostProblem } from '../src/doctor.js';
import { parseEnv } from '../src/envFile.js';

// scripts/doctor.mjs ran its own copies of the .env parser, the host-shape
// check and the blank-value check instead of the ones in shared. Two
// implementations of the same rule drift silently: a format change lands in
// one and the other keeps passing its tests. This test is the guard — it
// fails while the script carries its own copies and passes once the script
// reuses shared. It asserts in both directions: shared is imported AND the
// local copies are gone (a bare "mentions shared in a comment" is not reuse).
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'doctor.mjs');

function scriptText(): string {
  const text = readFileSync(SCRIPT, 'utf8');
  expect(text.length).toBeGreaterThan(1000); // guard: an empty file would pass every "absent" assert
  return text;
}

describe('doctor.mjs reuses shared instead of reimplementing it', () => {
  it('imports the built shared package (pre-boot, dist — same pattern as setup-player)', () => {
    expect(scriptText()).toContain('packages/shared/dist/index.js');
  });

  it('delegates .env parsing to shared parseEnv', () => {
    expect(scriptText()).toMatch(/parseEnv/);
  });

  it('delegates host-shape validation to shared hostProblem', () => {
    expect(scriptText()).toMatch(/hostProblem/);
  });

  it('delegates blank-value detection to shared blankDeclaredValues', () => {
    expect(scriptText()).toMatch(/blankDeclaredValues/);
  });

  it('carries no generic .env line parser of its own', () => {
    // The generic `KEY = value` parser, with its `export ` prefix support.
    // (The per-device secrets parser below matches `USER|PASS|HOST|...`, a
    // different schema, and is out of scope — this regex does not match it.)
    const own = scriptText().match(/\(\?:export\\s\+\?\)\(\[A-Za-z_\]/g) ?? [];
    expect(own.length).toBe(0);
  });

  it('carries no hostname-shape regex of its own', () => {
    const own = scriptText().match(/\(\?:export|localhost\|\\d\{1,3\}/g) ?? [];
    const hostCopies = own.filter((m) => m.startsWith('localhost'));
    expect(hostCopies.length).toBe(0);
  });
});

// Locks the shared behaviour the script now depends on, so a future change
// to shared that breaks pre-boot diagnosis trips here first.
describe('shared behaviour doctor.mjs depends on', () => {
  it('parseEnv handles the shapes a hand-edited .env actually contains', () => {
    const parsed = parseEnv([
      '# comment',
      'export HIKCENTRAL_HOST=192.168.10.1',
      'HIKCENTRAL_APPKEY="quoted value"',
      "HIKCENTRAL_APPSECRET='single'",
      'HIKCENTRAL_TIMEOUT_MS=60000 # inline comment',
      'HIKCENTRAL_USERID=',
      'not a line at all',
    ].join('\n'));
    expect(parsed.HIKCENTRAL_HOST).toBe('192.168.10.1');
    expect(parsed.HIKCENTRAL_APPKEY).toBe('quoted value');
    expect(parsed.HIKCENTRAL_APPSECRET).toBe('single');
    expect(parsed.HIKCENTRAL_TIMEOUT_MS).toBe('60000');
    expect(parsed.HIKCENTRAL_USERID).toBe('');
    expect('not a line at all' in parsed).toBe(false);
  });

  it('hostProblem tolerates scheme/path and rejects fatal shapes', () => {
    expect(hostProblem('https://10.0.0.5/ISAPI')).toBeNull();
    expect(hostProblem('192.168.10.999')).toMatch(/octet/);
    expect(hostProblem('has space')).toMatch(/whitespace/);
  });

  it('blankDeclaredValues separates empty-but-declared from never-mentioned', () => {
    const env = { A: '', B: 'set' } as NodeJS.ProcessEnv;
    expect(blankDeclaredValues(env, ['A', 'B', 'MISSING'], /_DIR$/)).toEqual(['A']);
  });
});
