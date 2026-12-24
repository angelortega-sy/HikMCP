import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { putOnboardSecret, readOnboardSecret } from '../src/onboardSecret.js';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hikmcp-onboard-test-'));
  process.env.HIKMCP_ONBOARD_DIR = dir;
});

afterEach(async () => {
  delete process.env.HIKMCP_ONBOARD_DIR;
  await rm(dir, { recursive: true, force: true });
});

describe('onboardSecret', () => {
  it('stores the code out of band and returns only a ref', async () => {
    const put = await putOnboardSecret('9876543210', { deviceRef: 'nvr', ttlSeconds: 120 });
    expect(put.verifyCodeRef).toMatch(/^vcr_[A-Za-z0-9_-]{16,128}$/);
    expect(JSON.stringify(put)).not.toContain('9876543210');

    const file = join(dir, `${put.verifyCodeRef}.json`);
    const stored = await readFile(file, 'utf8');
    expect(stored).toContain('9876543210');
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('read with consume:false leaves the ref usable for the real call', async () => {
    const put = await putOnboardSecret('abcdef', { deviceRef: 'nvr' });
    const preview = await readOnboardSecret(put.verifyCodeRef, { consume: false });
    expect(preview).toMatchObject({ code: 'abcdef', deviceRef: 'nvr' });
    const real = await readOnboardSecret(put.verifyCodeRef);
    expect(real.code).toBe('abcdef');
  });

  it('consumes a ref exactly once', async () => {
    const put = await putOnboardSecret('one-shot', {});
    await expect(readOnboardSecret(put.verifyCodeRef)).resolves.toMatchObject({ code: 'one-shot' });
    await expect(readOnboardSecret(put.verifyCodeRef)).rejects.toThrow(/already used|not found/);
  });

  it('rejects an expired ref without leaking the code', async () => {
    const put = await putOnboardSecret('expired-code', { ttlSeconds: 30 });
    // Rewrite the expiry instead of waiting 30 s.
    const file = join(dir, `${put.verifyCodeRef}.json`);
    const stored = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    stored.expiresAt = new Date(Date.now() - 1000).toISOString();
    const { writeFile } = await import('node:fs/promises');
    await writeFile(file, JSON.stringify(stored));
    await expect(readOnboardSecret(put.verifyCodeRef)).rejects.toThrow(/expired/);
    await expect(readOnboardSecret(put.verifyCodeRef)).rejects.not.toThrow(/expired-code/);
  });

  it('rejects malformed refs before touching the filesystem', async () => {
    await expect(readOnboardSecret('../../etc/passwd')).rejects.toThrow(/Invalid verifyCodeRef/);
  });
});
