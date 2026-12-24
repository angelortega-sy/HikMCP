import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bbEnvStatus,
  bbGetEnvelope,
  bbIterateB64,
  bbLoginModel,
  bbModuleCounts,
  bbSessionInfo,
  checkBbRoute,
  describeBbCode,
  findBbEndpoint,
  isBbError,
  nearestBbRoutes,
  readBbConfig,
  redactBb,
  type BbConfig,
} from '../src/index.js';

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

describe('bbIterateB64 (the web client login digest)', () => {
  it('is sha256-hex applied k times, base64 of the ASCII hex', () => {
    const expected = Buffer.from(sha(sha(sha('salt+password'))), 'utf8').toString('base64');
    expect(bbIterateB64('salt+password', 3)).toBe(expected);
    expect(bbIterateB64('x', 1)).toBe(Buffer.from(sha('x'), 'utf8').toString('base64'));
  });

  it('always answers the 88-char shape the server expects', () => {
    expect(bbIterateB64('password', 10_000)).toHaveLength(88);
    expect(bbIterateB64('password', 0)).toBe(bbIterateB64('password', 1));
  });
});

describe('bbLoginModel', () => {
  it('follows the web client: plain admin, domain account, non-admin', () => {
    expect(bbLoginModel('admin')).toBe(1);
    expect(bbLoginModel('admin', false)).toBe(4);
    expect(bbLoginModel('HIK\\admin')).toBe(3);
    expect(bbLoginModel('HIK/admin')).toBe(3);
  });
});

describe('checkBbRoute (shape + hard denylist)', () => {
  it('allows the read-only routes the curated tools use', () => {
    for (const p of [
      'Platform/V1/ControlItem',
      'Platform/V1/NavigationMenu',
      'Platform/V1/Portal/AllSubMenu',
      'Platform/V0/Permission/SecuritySetting',
      'DeviceResource/V1/PhysicalResource/Devices',
      'DeviceResource/V1/LogicalResource/Elements',
      'ResourceMaintain/V0/StatusMonitor/CameraElements',
      'AlarmPlugin/V1/Alarm/AlarmLog/Sort',
      'Platform/V1/SystemConfig/Storage/LocalStorageBucket',
      // Disk telemetry of the picture storage is a read, not a photo: the
      // denylist must not swallow it (measured: the broad pattern did).
      'Platform/V0/SystemConfig/Storage/PictureDiskInfo',
      'Platform/V0/SystemConfig/Storage/PictureDiskConfig',
    ]) {
      expect(checkBbRoute(p), p).toEqual({ ok: true });
    }
  });

  it('denies state-changing families even with MT=GET', () => {
    for (const p of [
      'Platform/V0/Maintenance/Upgrade',
      'Platform/V0/Maintenance/UpgradeState',
      'Platform/V1/Maintenance/DatabaseRestore',
      'Platform/V1/Maintenance/BackupUploadCheck',
      'Platform/V0/SystemConfig/ServerInfoReset',
      'Platform/V1/ResetSlaveSession',
      'Platform/V0/License/Active',
      'DeviceResource/V1/FirmwareUpgrade/Task',
    ]) {
      const r = checkBbRoute(p);
      expect(r.ok, p).toBe(false);
      expect(r.reason, p).toMatch(/denied by policy/);
    }
  });

  it('denies secret-bearing and PII families', () => {
    for (const p of [
      'Platform/V0/Permission/Security/Users',
      'Platform/V0/Permission/Security/UserGroup',
      'Platform/V0/Permission/Users/BatchFreeze',
      'Platform/V1/PersonCredential/Persons/1/Photo',
      'Platform/V0/Storage/Picture',
      'Platform/V0/Storage/Picture/SubPath',
      'Platform/V0/SystemConfig/SecretKey',
      'Platform/V0/SystemConfig/DBPassword',
      'Platform/V0/SystemConfig/SSHSetting',
      'Platform/V1/Security/Crypto',
      'Platform/V1/Login',
      'Platform/V1/DAM/Devices/47/ChangePassword',
    ]) {
      expect(checkBbRoute(p).ok, p).toBe(false);
    }
  });

  it('refuses anything that is not a plain path', () => {
    for (const p of ['', '   ', '../Platform/V1/ControlItem', 'Platform//V1', 'Platform/V1/ControlItem?MT=PUT', 'Platform/V1/Control Item', 'a'.repeat(201)]) {
      expect(checkBbRoute(p).ok, p).toBe(false);
    }
  });
});

describe('redactBb', () => {
  it('hides credential-shaped keys at any depth and keeps the rest', () => {
    const out = redactBb({
      ID: 47,
      UserName: 'admin',
      Password: 'ZmVLfeMZjVjp0OUtLE/FEA==',
      StreamSecretKey: 'abc',
      AesSourceKey: 'x'.repeat(192),
      SID: 'a'.repeat(32),
      CRYPTO: 'y',
      Salt: 'z',
      Challenge: 'c',
      AccessToken: 't',
      Consider: 'not a secret: contains sid as a substring',
      BaseInfo: [{ Password: 'p', Alias: '192.168.10.164' }],
    }) as Record<string, unknown>;

    for (const k of ['Password', 'StreamSecretKey', 'AesSourceKey', 'SID', 'CRYPTO', 'Salt', 'Challenge', 'AccessToken']) {
      expect(out[k], k).toBe('***');
    }
    expect(out.ID).toBe(47);
    expect(out.UserName).toBe('admin');
    expect(out.Consider).toContain('not a secret');
    expect((out.BaseInfo as Record<string, unknown>[])[0]).toEqual({ Password: '***', Alias: '192.168.10.164' });
  });

  it('stops at the depth cap instead of recursing forever', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 12; i++) deep = { next: deep };
    expect(JSON.stringify(redactBb(deep))).toContain('[max-depth]');
  });
});

describe('readBbConfig / bbEnvStatus', () => {
  it('names the missing variables and never a value', () => {
    try {
      readBbConfig({ HIKCENTRAL_HOST: '10.0.0.1' } as NodeJS.ProcessEnv);
      throw new Error('should have thrown');
    } catch (e) {
      expect(isBbError(e)).toBe(true);
      const err = e as { code: string; message: string };
      expect(err.code).toBe('CONFIG');
      expect(err.message).toContain('HIKCENTRAL_WEB_USER');
      expect(err.message).toContain('HIKCENTRAL_WEB_PASS');
      expect(err.message).toContain('values hidden');
    }
  });

  it('falls back to the gateway host and strips the scheme', () => {
    const cfg = readBbConfig({
      HIKCENTRAL_HOST: 'https://192.168.10.164:443/',
      HIKCENTRAL_WEB_USER: 'admin',
      HIKCENTRAL_WEB_PASS: 'secret-value',
      HIKCENTRAL_WEB_TIMEOUT_MS: '20000',
    } as NodeJS.ProcessEnv);
    expect(cfg.host).toBe('192.168.10.164:443');
    expect(cfg.loginAddress).toBe('192.168.10.164');
    expect(cfg.timeoutMs).toBe(20_000);
    // The credential lives in the config object (the client has to log in with
    // it) and nowhere else: no error message, log line or tool payload carries it.
    expect(Object.keys(cfg).sort()).toEqual(['caFile', 'host', 'loginAddress', 'pass', 'timeoutMs', 'user']);
  });

  it('never echoes a provided value when a variable is missing', () => {
    try {
      readBbConfig({ HIKCENTRAL_HOST: '10.0.0.9', HIKCENTRAL_WEB_USER: 'operator' } as NodeJS.ProcessEnv);
      throw new Error('should have thrown');
    } catch (e) {
      const err = e as { message: string };
      expect(err.message).toContain('HIKCENTRAL_WEB_PASS');
      expect(err.message).not.toContain('10.0.0.9');
      expect(err.message).not.toContain('operator');
    }
  });

  it('reports the lab-only TLS switch without needing credentials', () => {
    expect(bbEnvStatus({ NODE_TLS_REJECT_UNAUTHORIZED: '0' } as NodeJS.ProcessEnv)).toEqual({
      host: false, user: false, pass: false, tlsDisabled: true, caFile: undefined,
    });
    expect(bbEnvStatus({ HIKCENTRAL_WEB_HOST: 'h', HIKCENTRAL_WEB_USER: 'u', HIKCENTRAL_WEB_PASS: 'p' } as NodeJS.ProcessEnv).tlsDisabled).toBe(false);
  });
});

describe('describeBbCode', () => {
  it('translates the measured codes and keeps the raw one for the rest', () => {
    expect(describeBbCode(216)).toMatch(/not authenticated/);
    expect(describeBbCode('217')).toMatch(/wrong method/);
    expect(describeBbCode(2)).toMatch(/invalid request body/);
    expect(describeBbCode(99999)).toMatch(/unknown Bumblebee error code/);
  });
});

describe('Bumblebee catalogue lookups', () => {
  it('finds a route with and without the prefix, and through a template id', () => {
    expect(findBbEndpoint('Platform/V1/ControlItem')?.module).toBe('Platform');
    expect(findBbEndpoint('/ISAPI/Bumblebee/Platform/V1/Portal/AllSubMenu')?.path).toBe('Platform/V1/Portal/AllSubMenu');
    expect(findBbEndpoint('DeviceResource/V1/PhysicalResource/Devices/47')).toBeDefined();
    expect(findBbEndpoint('Platform/V1/NoSuchRoute')).toBeUndefined();
  });

  it('suggests close routes for a near miss and summarizes the surface', () => {
    expect(nearestBbRoutes('Platform/V1/ControlItemX').join(' ')).toContain('ControlItem');
    const counts = bbModuleCounts();
    expect(counts[0].module).toBe('Platform');
    expect(counts.reduce((n, c) => n + c.routes, 0)).toBeGreaterThan(500);
  });
});

// The handshake is the one part of the client that is not a plain MT=GET, and it
// has a trap that looks like a wrong password: the Crypto answer sets the
// `CRYPTO` cookie and Login answers code 2 ("new CCmdTask can not in protocal")
// when that cookie is missing. Measured against V3.1.0.0 on 2026-12-11.
describe('login handshake (stubbed transport, no network)', () => {
  const CRYPTO = { CryptoResponse: { Salt: 's'.repeat(64), Challenge: 'c'.repeat(32), Iterations1: 1, Iterations2: 1, EncryMode: 0 } };
  const LOGIN = {
    Login: {
      UserName: 'admin',
      SoftVersion: 'V3.1.0.0',
      WebSessionValidityTime: 30,
      PasswordExpiryRemind: 1104225,
      HaveInnerSuperPermission: true,
      Permission: { a: 1 },
    },
  };

  interface Seen { url: string; cookie?: string }

  function stub(seen: Seen[], opts: { readCode?: number } = {}): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url, cookie: headers.cookie });
      const reply = (code: number, data: unknown, setCookie?: string): Response =>
        new Response(JSON.stringify({ ResponseStatus: { ErrorModule: 0, ErrorCode: code, Data: data } }), {
          status: 200,
          headers: { 'content-type': 'application/json', ...(setCookie ? { 'set-cookie': setCookie } : {}) },
        });
      if (url.includes('Platform/V1/Security/Crypto')) return reply(0, CRYPTO, 'CRYPTO=from-crypto; Path=/');
      if (url.includes('Platform/V1/Login')) return reply(0, LOGIN, 'SID=session-value; Path=/');
      return reply(opts.readCode ?? 0, { Ok: true });
    });
  }

  const cfgFor = (host: string): BbConfig => ({ host, user: 'admin', pass: 'p', timeoutMs: 2000, loginAddress: host });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends the CRYPTO cookie from the Crypto answer with the Login call', async () => {
    const seen: Seen[] = [];
    stub(seen);
    const env = await bbGetEnvelope(cfgFor('login-cookie.test'), 'Platform/V1/ControlItem', {});
    expect(env.code).toBe(0);
    expect(env.data).toEqual({ Ok: true });

    const crypto = seen.find((s) => s.url.includes('Platform/V1/Security/Crypto'));
    const login = seen.find((s) => s.url.includes('Platform/V1/Login'));
    expect(crypto?.url).toContain('MT=GET');
    expect(crypto?.cookie).toBeUndefined();
    expect(login?.url).toContain('MT=POST');
    expect(login?.url).toContain('CT=0');
    expect(login?.cookie).toContain('CRYPTO=from-crypto');
  });

  it('re-logins once when a read answers 216 and returns the second answer', async () => {
    const seen: Seen[] = [];
    stub(seen, { readCode: 216 });
    const env = await bbGetEnvelope(cfgFor('relogin.test'), 'Platform/V1/ControlItem', {});
    expect(env.code).toBe(216);
    expect(seen.filter((s) => s.url.includes('Platform/V1/Login'))).toHaveLength(2);
    expect(seen.filter((s) => s.url.includes('Platform/V1/ControlItem'))).toHaveLength(2);
  });

  it('reports sanitized session facts: cookie names, never a cookie value', async () => {
    stub([]);
    const info = await bbSessionInfo(cfgFor('session-facts.test'));
    expect(info.cookieNames).toEqual(['CRYPTO', 'SID']);
    expect(info.login.softVersion).toBe('V3.1.0.0');
    expect(info.login.passwordExpiryRemind).toBe(1104225);
    expect(info.expiresInSeconds).toBeGreaterThan(0);
    const text = JSON.stringify(info);
    expect(text).not.toContain('from-crypto');
    expect(text).not.toContain('session-value');
  });
});
