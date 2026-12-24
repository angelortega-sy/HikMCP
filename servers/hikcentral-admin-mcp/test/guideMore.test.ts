import { describe, expect, it } from 'vitest';
import { guideAcceso, guideNotificaciones, guideOpenapi, type Guide, type GuideReader } from '../src/guide.js';

// Records are the ones measured on the lab (2026-12-11). Three rules hold for
// every one of these guides: nothing is invented (a route that cannot be read
// or a value with no measured translation is reported as such), no fix is ever
// offered for a field that is not curated in settings.ts, and nothing that
// identifies the site (addresses, SMTP host, credentials) is printed.

const iso = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const validity = (days: number): string => `${iso(-30)} , ${iso(days)}`;

const ACC = (over: Record<string, unknown> = {}) => ({
  AccessTypeConfig: {
    SecurityRequirement: 1,
    SSLIPOrDomain: '',
    CretExpired: 0,
    DefaultIPOrDomain: [
      { IPOrDomain: '127.0.0.1', Status: 0 },
      { IPOrDomain: '192.168.10.11', Status: 0 },
      { IPOrDomain: '::1', Status: 0 },
      { IPOrDomain: 'localhost', Status: 0 },
    ],
    ServerIssueObject: 'SYS-Service',
    ServerIssuer: 'ProductRoot',
    ServerValidityPeriod: validity(1800),
    ServerFingerprint: 'aa:bb:cc',
    RootIssueObject: 'ProductRoot',
    RootIssuer: 'ProductRoot',
    RootValidityPeriod: validity(3600),
    RootFingerprint: 'dd:ee:ff',
    AccessType: 'https',
    IsDefaultCert: 1,
    InterSrvAccessType: 1,
    ...over,
  },
});
const CERTS = { CertificateCount: 0 };
const ISUP = { ISUPAccessType: { Type: 0, IsSupport: 1 } };
const WAY = { DeviceAccessWay: { Type: 0 } };
const ONVIF = { OnvifConfig: { IsSupport: 1 } };

const API = (over: Record<string, unknown> = {}) => ({
  OpenAPISettings: {
    Enable: 1,
    InstallType: 0,
    Address: '127.0.0.1',
    ManagerPort: 6208,
    PartnerUserIDs: '1',
    APIInfo: { APINum: -1 },
    ConsumerInfo: { ConsumerNum: -1 },
    ...over,
  },
});
const THIRD = { ThirdPartySettings: { Enable: 0 } };
const APPS = {
  ApplicationList: {
    Application: [
      { AppID: 1, NameKey: 'app_one', View: 1 },
      { AppID: 2, NameKey: 'app_two', View: 0 },
    ],
  },
};

const MAIL = (over: Record<string, unknown> = {}) => ({
  EmailSettings: {
    ServerAuthentication: 1,
    EncryptMode: 0,
    SenderEmailAddress: '',
    SenderName: '',
    SMTPAddress: '',
    SMTPPort: 25,
    UserName: '',
    Password: 'secret-no-imprimir',
    ...over,
  },
});
const SSP = (over: Record<string, unknown> = {}) => ({
  SSPEmailNotification: { AdvanceDays: 30, Enable: 0, RecipientList: '', ...over },
});
const SUP = (over: Record<string, unknown> = {}) => ({
  SUPEmailNotification: { AdvanceDays: 30, Enable: 0, RecipientList: '', ...over },
});

const ACCESO_PATHS = [
  'Platform/V0/SystemConfig/AccessTypeConfig',
  'Platform/V1/SystemConfig/Certificates',
  'Platform/V0/SystemConfig/ISUPAccessType',
  'Platform/V0/SystemConfig/DeviceAccessWay',
  'Platform/V0/SystemConfig/OnvifConfig',
];
const OPENAPI_PATHS = [
  'Platform/V0/SystemConfig/Open/OpenAPISettings',
  'Integration/V0/ThirdParty/ThirdPartySettings',
  'Platform/V1/SystemConfig/ApplicationConfig',
];
const MAIL_PATHS = [
  'Platform/V0/SystemConfig/Emails/EmailSettings',
  'Platform/V0/SystemConfig/SSPConfig',
  'Platform/V0/SystemConfig/SUPConfig',
];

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

describe('guide acceso', () => {
  const all = (over: Record<string, unknown> = {}) => ({
    [ACCESO_PATHS[0]]: ACC(over),
    [ACCESO_PATHS[1]]: CERTS,
    [ACCESO_PATHS[2]]: ISUP,
    [ACCESO_PATHS[3]]: WAY,
    [ACCESO_PATHS[4]]: ONVIF,
  });

  it('is happy with https and a valid certificate, and offers no fix at all', async () => {
    const { read } = reader(all());
    const g = await guideAcceso(read);

    expect(g.topic).toBe('acceso');
    expect(byId(g, 'portal_protocol').state).toBe('ok');
    expect(byId(g, 'cert_server').state).toBe('ok');
    expect(byId(g, 'cert_root').state).toBe('ok');
    expect(g.checks.every((c) => !c.fix)).toBe(true);
    expect(g.canDo).toEqual([]);
  });

  it('breaks the verdict when the server certificate has expired', async () => {
    const { read } = reader(all({ ServerValidityPeriod: validity(-10) }));
    const g = await guideAcceso(read);

    expect(byId(g, 'cert_server').state).toBe('fail');
    expect(g.verdict).toBe('bloqueado');
  });

  it('fails when the portal is served over plain http', async () => {
    const { read } = reader(all({ AccessType: 'http' }));
    const g = await guideAcceso(read);

    expect(byId(g, 'portal_protocol').state).toBe('fail');
    expect(g.verdict).toBe('bloqueado');
  });

  it('never proposes a curated field whose value it cannot choose', async () => {
    const { read } = reader(all());
    const g = await guideAcceso(read);

    const serialized = JSON.stringify(g);
    expect(serialized).not.toContain('setting_set');
    expect(serialized).not.toContain('needsPhrase');
    expect(g.checks.every((c) => !c.fix)).toBe(true);
  });

  it('never prints an address, only whether it is usable', async () => {
    const { read } = reader(all());
    const g = await guideAcceso(read);

    expect(nows(g)).not.toContain('192.168.10.11');
    expect(nows(g)).not.toContain('127.0.0.1');
    expect(g.checks.every((c) => !c.now.includes('undefined') && !c.now.includes('[object'))).toBe(true);
  });

  it('reports sin_datos when nothing can be read', async () => {
    const { read } = reader({});
    const g = await guideAcceso(read);

    expect(g.verdict).toBe('sin_datos');
    expect(g.degraded).toHaveLength(5);
    expect(g.canDo).toEqual([]);
  });

  it('reads only the five measured routes, in order', async () => {
    const { read, paths } = reader(all());
    await guideAcceso(read);

    expect(paths).toEqual(ACCESO_PATHS);
  });
});

describe('guide openapi', () => {
  const all = (api: unknown = API()) => ({
    [OPENAPI_PATHS[0]]: api,
    [OPENAPI_PATHS[1]]: THIRD,
    [OPENAPI_PATHS[2]]: APPS,
  });

  it('offers the gated fix when OpenAPI is switched off', async () => {
    const { read } = reader(all(API({ Enable: 0 })));
    const g = await guideOpenapi(read);

    expect(byId(g, 'openapi_enabled').state).toBe('fail');
    const fix = fixOf(g, 'openapi_enabled');
    expect(fix).not.toBeNull();
    expect(fix!.args.action).toBe('setting_set');
    expect(fix!.args.setting).toBe('openapi_settings');
    expect(fix!.args.fields).toEqual({ Enable: 1 });
    expect(fix!.needsPhrase).toBe('CAMBIA openapi_settings');
    expect(g.canDo.length).toBeGreaterThan(0);
  });

  it('warns when it only listens on loopback', async () => {
    const { read } = reader(all());
    const g = await guideOpenapi(read);

    expect(byId(g, 'openapi_address').state).toBe('warn');
    expect(g.checks.every((c) => !c.now.includes('undefined') && !c.now.includes('[object'))).toBe(true);
  });

  it('never invents a number for the API and consumer counters', async () => {
    const { read } = reader(all());
    const g = await guideOpenapi(read);

    expect(byId(g, 'openapi_counts').state).toBe('unknown');
    expect(byId(g, 'openapi_counts').fix ?? null).toBeNull();
  });

  it('reports sin_datos when nothing can be read', async () => {
    const { read } = reader({});
    const g = await guideOpenapi(read);

    expect(g.verdict).toBe('sin_datos');
    expect(g.degraded).toHaveLength(3);
  });

  it('reads only the three measured routes, in order', async () => {
    const { read, paths } = reader(all());
    await guideOpenapi(read);

    expect(paths).toEqual(OPENAPI_PATHS);
  });
});

describe('guide notificaciones', () => {
  const all = (mail: unknown = MAIL(), ssp: unknown = SSP(), sup: unknown = SUP()) => ({
    [MAIL_PATHS[0]]: mail,
    [MAIL_PATHS[1]]: ssp,
    [MAIL_PATHS[2]]: sup,
  });

  it('fails without an SMTP server and offers no notification fix', async () => {
    const { read } = reader(all());
    const g = await guideNotificaciones(read);

    expect(byId(g, 'smtp_server').state).toBe('fail');
    expect(byId(g, 'ssp_notice').fix ?? null).toBeNull();
    expect(byId(g, 'sup_notice').fix ?? null).toBeNull();
    expect(g.canDo).toEqual([]);
    expect(g.verdict).toBe('bloqueado');
  });

  it('offers the notification fix once SMTP and recipients exist', async () => {
    const { read } = reader(all(MAIL({ SMTPAddress: 'smtp.lab.local', SenderEmailAddress: 'avisos@lab.local' }), SSP({ RecipientList: 'admin@lab.local' })));
    const g = await guideNotificaciones(read);

    expect(byId(g, 'smtp_server').state).toBe('ok');
    const fix = fixOf(g, 'ssp_notice');
    expect(fix).not.toBeNull();
    expect(fix!.args.setting).toBe('ssp_config');
    expect(fix!.args.fields).toEqual({ Enable: 1 });
    // ssp_config is not in the dangerous list: no phrase is required.
    expect(fix!.needsPhrase).toBeUndefined();
  });

  it('never prints the SMTP host, the sender or the password', async () => {
    const { read } = reader(all(MAIL({ SMTPAddress: 'smtp.lab.local', SenderEmailAddress: 'avisos@lab.local' }), SSP({ RecipientList: 'admin@lab.local' })));
    const g = await guideNotificaciones(read);

    const serialized = JSON.stringify(g);
    expect(serialized).not.toContain('smtp.lab.local');
    expect(serialized).not.toContain('avisos@lab.local');
    expect(serialized).not.toContain('admin@lab.local');
    expect(serialized).not.toContain('secret-no-imprimir');
  });

  it('reports sin_datos when nothing can be read', async () => {
    const { read } = reader({});
    const g = await guideNotificaciones(read);

    expect(g.verdict).toBe('sin_datos');
    expect(g.degraded).toHaveLength(3);
    expect(g.canDo).toEqual([]);
  });

  it('reads only the three measured routes, in order', async () => {
    const { read, paths } = reader(all());
    await guideNotificaciones(read);

    expect(paths).toEqual(MAIL_PATHS);
  });
});
