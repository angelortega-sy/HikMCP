import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { envFileCandidates, loadEnvFile, loadProductEnv, parseEnv, productEnvCandidates } from '../src/envFile.js';

const dir = (): string => mkdtempSync(join(tmpdir(), 'hikmcp-env-'));

describe('parseEnv', () => {
  it('parses plain, quoted, exported and commented lines', () => {
    const parsed = parseEnv(
      ['A=1', 'export B=2', 'C="two words"', "D='single'", '# E=ignored', 'F=val # trailing', 'novalue', 'BAD LINE'].join('\n'),
    );
    expect(parsed).toEqual({ A: '1', B: '2', C: 'two words', D: 'single', F: 'val' });
  });

  it('keeps values that contain a hash or an equals sign', () => {
    expect(parseEnv('TOKEN=abc#def')).toEqual({ TOKEN: 'abc#def' });
    expect(parseEnv('URL=https://h:443/a=b')).toEqual({ URL: 'https://h:443/a=b' });
  });
});

describe('envFileCandidates', () => {
  it('resolves an explicit override first', () => {
    expect(envFileCandidates('/base', 'other/.env')).toEqual([resolve('/base', 'other/.env')]);
  });

  it('walks up the tree when there is no override', () => {
    expect(envFileCandidates('/base')).toEqual([resolve('/base', '.env'), resolve('/base', '../.env'), resolve('/base', '../../.env')]);
  });
});

describe('loadEnvFile', () => {
  it('fills only missing or empty keys and reports names, never values', () => {
    const cwd = dir();
    writeFileSync(join(cwd, '.env'), 'KEEP=fromfile\nSECRET_TOP=filevalue\nFILLED=\n');
    const env: NodeJS.ProcessEnv = { KEEP: 'fromprocess' };
    const result = loadEnvFile(env, cwd);
    expect(result.file).toBe(join(cwd, '.env'));
    expect(env.KEEP).toBe('fromprocess');
    expect(env.SECRET_TOP).toBe('filevalue');
    expect(env.FILLED).toBe('');
    expect(result.loaded.sort()).toEqual(['FILLED', 'SECRET_TOP']);
    expect(JSON.stringify(result)).not.toContain('filevalue');
  });

  it('is a no-op when no candidate file exists', () => {
    const result = loadEnvFile({}, join(dir(), 'nested'));
    expect(result.file).toBeUndefined();
    expect(result.loaded).toEqual([]);
  });
});

describe('loadProductEnv', () => {
  it('fills only missing keys from secrets/<product>.env without touching the root .env values', () => {
    const cwd = dir();
    mkdirSync(join(cwd, 'secrets'), { recursive: true });
    writeFileSync(join(cwd, '.env'), 'HIKCENTRAL_HOST=root-host\n', 'utf8');
    writeFileSync(join(cwd, 'secrets', 'hikcentral.env'), 'HIKCENTRAL_HOST=product-host\nHIKCENTRAL_APPKEY=k\n', 'utf8');
    const env: NodeJS.ProcessEnv = {};
    loadEnvFile(env, cwd);
    const result = loadProductEnv(env, 'hikcentral', cwd);
    expect(result.file).toBe(join(cwd, 'secrets', 'hikcentral.env'));
    expect(env.HIKCENTRAL_HOST).toBe('root-host');
    expect(env.HIKCENTRAL_APPKEY).toBe('k');
    expect(result.loaded).toEqual(['HIKCENTRAL_APPKEY']);
    expect(JSON.stringify(result)).not.toContain('product-host');
  });

  it('is a no-op for unknown products and missing files', () => {
    expect(productEnvCandidates('/base', 'nope')).toEqual([]);
    const cwd = dir();
    expect(loadProductEnv({}, 'hikcentral', cwd)).toEqual({ loaded: [] });
  });
});
