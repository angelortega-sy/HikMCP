import { describe, expect, test } from 'vitest';
import { HcConfig, HcError, normalizeHost, readConfig } from '../src/hcClient.js';
import { HcProfile, readProfiles, resolveProfile } from '../src/profiles.js';

const baseEnv = { HIKCENTRAL_HOST: 'https://127.0.0.1', HIKCENTRAL_APPKEY: 'k', HIKCENTRAL_APPSECRET: 's' };

describe('readProfiles', () => {
  test('legacy env alone yields the default profile', () => {
    const [p] = readProfiles({ ...baseEnv });
    expect(p.name).toBe('default');
    expect(p.host).toBe('127.0.0.1');
  });
  test('numbered profiles resolve by alias (case-insensitive)', () => {
    const ps = readProfiles({
      ...baseEnv,
      HIKCENTRAL_PROFILES: 'lab,edificio-a',
      HIKCENTRAL_PROFILE_LAB_HOST: 'https://10.0.0.2', HIKCENTRAL_PROFILE_LAB_APPKEY: 'k2', HIKCENTRAL_PROFILE_LAB_APPSECRET: 's2',
      HIKCENTRAL_PROFILE_EDIFICIO_A_HOST: 'https://10.0.0.3', HIKCENTRAL_PROFILE_EDIFICIO_A_APPKEY: 'k3', HIKCENTRAL_PROFILE_EDIFICIO_A_APPSECRET: 's3',
    });
    expect(ps.map((p) => p.name)).toEqual(['default', 'lab', 'edificio-a']);
    expect(resolveProfile(ps, 'LAB').host).toBe('10.0.0.2');
  });
  test('missing profile vars name the vars, never values', () => {
    expect(() => readProfiles({ ...baseEnv, HIKCENTRAL_PROFILES: 'lab' }))
      .toThrowError(/HIKCENTRAL_PROFILE_LAB_HOST.*HIKCENTRAL_PROFILE_LAB_APPKEY.*HIKCENTRAL_PROFILE_LAB_APPSECRET/);
  });
  test('reserved alias default is rejected', () => {
    expect(() => readProfiles({ ...baseEnv, HIKCENTRAL_PROFILES: 'default' })).toThrowError(/reserved/);
  });
});

describe('resolveProfile', () => {
  const ps: HcProfile[] = [
    { host: 'a', appKey: 'k', appSecret: 's', name: 'default' },
    { host: 'b', appKey: 'k', appSecret: 's', name: 'lab' },
  ];
  test('omitted selector returns default', () => {
    expect(resolveProfile(ps).name).toBe('default');
  });
  test('unknown alias lists available aliases only (no hosts/keys)', () => {
    let msg = '';
    try { resolveProfile(ps, 'nope'); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('Available: default, lab');
    expect(msg).not.toContain('127.0.0.1');
  });
});

describe('readConfig hardening (unchanged behavior)', () => {
  test('still strips scheme/path from host', () => {
    expect(readConfig({ ...baseEnv, HIKCENTRAL_HOST: 'https://h/artemis/' }).host).toBe('h');
  });
  test('readConfig result is a valid default profile base', () => {
    const cfg: HcConfig = readConfig({ ...baseEnv });
    expect(normalizeHost('https://x/')).toBe('x');
    expect(cfg.timeoutMs).toBe(10_000);
  });
  void HcError;
});
