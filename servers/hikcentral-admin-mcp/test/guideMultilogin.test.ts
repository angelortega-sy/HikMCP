import { describe, expect, it } from 'vitest';
import { guideMultilogin, type Guide, type GuideReader } from '../src/guide.js';

// Records are the ones measured on the lab (2026-12-11). Same rules as the other
// guides: nothing is invented, no fix is offered for a field that is not curated
// in settings.ts, and a value with no measured translation is reported as such.

const LOGIN_PATH = 'Platform/V1/SystemConfig/MultiLogin';
const SEC_PATH = 'Platform/V0/Permission/SecuritySetting';

const LOGIN = (v: unknown = 1) => ({ MultiLoginConfig: v });
const SEC = (over: Record<string, unknown> = {}) => ({
  SecuritySetting: {
    AccountLock: { FailCount: 5, Duration: 10 },
    PasswordStrength: '***',
    PasswordExpiry: '***',
    PasswordExpiryRemind: '***',
    ClientLock: { Enable: 1, Config: 1, Duration: 10 },
    ClientLogout: { Enable: 0 },
    LoginAgreeSettings: { EnableMobileClient: 0 },
    SecondaryAuth: { Enable: 0 },
    SessionValidityTime: { WebSessionValidityTime: 30 },
    ...over,
  },
});

function reader(records: Record<string, unknown>): { read: GuideReader; paths: string[] } {
  const paths: string[] = [];
  const read: GuideReader = async (_label, path) => {
    paths.push(path);
    const hit = Object.entries(records).find(([route]) => path === route || path.endsWith(route));
    return hit
      ? { data: hit[1] }
      : { degraded: { section: 'x', path, code: 217, meaning: 'this route does not accept MT=GET' } };
  };
  return { read, paths };
}

const byId = (g: Guide, id: string) => g.checks.find((c) => c.id === id)!;
const fixOf = (g: Guide, id: string) => {
  const fix = byId(g, id).fix;
  return fix ? { args: fix.args as Record<string, unknown>, needsPhrase: fix.needsPhrase } : null;
};
const nows = (g: Guide): string => g.checks.map((c) => c.now).join(' | ');
const all = (login: unknown = 1, sec: Record<string, unknown> = {}) => ({
  [LOGIN_PATH]: LOGIN(login),
  [SEC_PATH]: SEC(sec),
});

describe('guide multilogin', () => {
  it('warns and offers only the off switch when concurrent login is enabled', async () => {
    const { read } = reader(all(1));
    const g = await guideMultilogin(read);

    expect(g.topic).toBe('multilogin');
    expect(byId(g, 'concurrent_login').state).toBe('warn');
    expect(fixOf(g, 'concurrent_login')).toEqual({
      args: {
        action: 'setting_set',
        setting: 'multi_login',
        fields: { MultiLoginConfig: 0 },
        confirmed: true,
        dry_run: false,
      },
      needsPhrase: undefined,
    });
    expect(g.canDo).toHaveLength(1);
    expect(g.verdict).toBe('incompleto');
  });

  it('is happy when it is off and never proposes turning it on', async () => {
    const { read } = reader(all(0));
    const g = await guideMultilogin(read);

    expect(byId(g, 'concurrent_login').state).toBe('ok');
    expect(fixOf(g, 'concurrent_login')).toBeNull();
    expect(JSON.stringify(g)).not.toContain('setting_set');
    expect(g.canDo).toEqual([]);
  });

  it('never proposes a change when the value is not 0 or 1', async () => {
    const { read } = reader(all(2));
    const g = await guideMultilogin(read);

    expect(byId(g, 'concurrent_login').state).toBe('unknown');
    expect(fixOf(g, 'concurrent_login')).toBeNull();
    expect(g.canDo).toEqual([]);
  });

  it('reports the session switches without inventing units or translations', async () => {
    const { read } = reader(all(1));
    const g = await guideMultilogin(read);

    expect(byId(g, 'account_lock').state).toBe('ok');
    expect(byId(g, 'account_lock').now).toContain('5 fallo(s)');
    expect(byId(g, 'account_lock').now).toContain('unidad no medida');
    expect(byId(g, 'client_lock').state).toBe('ok');
    expect(byId(g, 'client_lock').now).toContain('config 1');
    expect(byId(g, 'client_logout').state).toBe('ok');
    expect(byId(g, 'session_validity').now).toBe('30 (unidad no medida)');
    expect(byId(g, 'secondary_auth').state).toBe('warn');
    expect(g.checks.every((c) => !c.now.includes('undefined') && !c.now.includes('[object'))).toBe(true);
  });

  it('says the password policy cannot be read and never prints the redacted blob', async () => {
    const { read } = reader(all(1));
    const g = await guideMultilogin(read);

    expect(byId(g, 'password_policy').state).toBe('unknown');
    expect(byId(g, 'password_policy').now).toBe('no se puede leer');
    expect(nows(g)).not.toContain('***');
  });

  it('survives a firmware that answers numbers instead of objects', async () => {
    const { read } = reader(
      all(1, { ClientLock: 1, ClientLogout: 0, SecondaryAuth: 0, SessionValidityTime: 30 }),
    );
    const g = await guideMultilogin(read);

    expect(byId(g, 'client_lock').state).toBe('unknown');
    expect(byId(g, 'client_logout').state).toBe('unknown');
    expect(byId(g, 'secondary_auth').state).toBe('unknown');
    expect(byId(g, 'session_validity').state).toBe('unknown');
    expect(g.checks.every((c) => !c.now.includes('undefined') && !c.now.includes('[object'))).toBe(true);
  });

  it('reports sin_datos when nothing can be read', async () => {
    const { read } = reader({});
    const g = await guideMultilogin(read);

    expect(g.verdict).toBe('sin_datos');
    expect(g.degraded).toHaveLength(2);
    expect(g.canDo).toEqual([]);
  });

  it('reads only the two measured routes, in order', async () => {
    const { read, paths } = reader(all());
    await guideMultilogin(read);

    expect(paths).toEqual([LOGIN_PATH, SEC_PATH]);
  });
});
