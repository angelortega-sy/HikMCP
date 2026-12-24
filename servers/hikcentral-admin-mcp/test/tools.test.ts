import { afterEach, describe, expect, it, vi } from 'vitest';
import { BbError, type BbConfig } from '@hikmcp/shared';
import { TOOL_DEFS, runTool, type RunContext } from '../src/tools.js';

// Unit tests with a stubbed transport: nothing here touches the network. The
// contract they pin is the one measured against HikCentral V3.1.0.0:
//   - always HTTP 200, the real status is ResponseStatus.ErrorCode;
//   - login = Crypto (salt + challenge) then Login, and the answer sets SID;
//   - a list route without its wrapper object answers code 2, not an error page.

type Route = { code?: number; data?: unknown };

const CRYPTO = {
  CryptoResponse: { Salt: 's'.repeat(64), Challenge: 'c'.repeat(32), Iterations1: 1, Iterations2: 1, EncryMode: 1 },
};
const LOGIN = {
  Login: {
    UserName: 'admin',
    DisplayName: 'admin',
    UserType: 1,
    SoftVersion: 'V3.1.0.0',
    WebSessionValidityTime: 30,
    PasswordExpiryRemind: 1104225,
    HaveInnerSuperPermission: true,
    Permission: { a: 1, b: 1 },
  },
};

function json(code: number, data: unknown, cookie = false): Response {
  return new Response(
    JSON.stringify({ ResponseStatus: { ErrorModule: 0, ErrorCode: code, ...(data === undefined ? {} : { Data: data }) } }),
    {
      status: 200,
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { 'set-cookie': 'SID=session; Path=/' } : {}),
      },
    },
  );
}

function stub(routes: Record<string, Route>): { calls: string[] } {
  const calls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('Platform/V1/Security/Crypto')) return json(0, CRYPTO);
    if (url.includes('Platform/V1/Login')) return json(0, LOGIN, true);
    // Exact route match: a prefix match would answer the wrong route for a near
    // miss like .../TimeInfoTypo.
    const clean = url.split('/ISAPI/Bumblebee/')[1]?.split('?')[0] ?? '';
    const hit = Object.entries(routes).find(([path]) => clean === path);
    // An unregistered route answers code 1, exactly like a plugin that does not
    // serve the path.
    if (!hit) return json(1, undefined);
    return json(hit[1].code ?? 0, hit[1].data);
  });
  return { calls };
}

// bbClient caches the web session per `host|user`, so every test gets its own
// host: a shared one would reuse the first session and hide the login handshake.
let hostSeq = 0;
function ctxFor(): RunContext {
  const host = `lab-${++hostSeq}.test`;
  const cfg: BbConfig = { host, user: 'admin', pass: 'x', timeoutMs: 2000, loginAddress: host };
  return { env: {} as NodeJS.ProcessEnv, cfg: () => cfg };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('tool gate', () => {
  it('exposes exactly the 9 tools, with hca_write as the only write', () => {
    expect(TOOL_DEFS.map((t) => t.name)).toEqual([
      'hca_platform_map',
      'hca_alarms',
      'hca_inventory',
      'hca_health',
      'hca_system',
      'hca_bb_call',
      'hca_doctor',
      'hca_write',
      'hca_tour',
    ]);
    expect(TOOL_DEFS.filter((t) => t.write).map((t) => t.name)).toEqual(['hca_write']);
  });

  it('refuses a tool it does not know', async () => {
    await expect(runTool('hca_nope', {}, ctxFor())).rejects.toThrow(/Unknown tool/);
  });

  it('fails the CALL when the server is unconfigured (CONFIG is global, not a degraded section)', async () => {
    const ctx: RunContext = {
      env: {} as NodeJS.ProcessEnv,
      cfg: () => {
        throw new BbError('CONFIG', 'Missing env (values hidden): HIKCENTRAL_WEB_HOST (or HIKCENTRAL_HOST), HIKCENTRAL_WEB_USER');
      },
    };
    await expect(runTool('hca_inventory', { what: 'areas' }, ctx)).rejects.toThrow(/HIKCENTRAL_WEB_HOST/);
  });
});

describe('hca_inventory', () => {
  it('translates the device status and never returns credentials or stream keys', async () => {
    stub({
      'DeviceResource/V1/PhysicalResource/Devices': {
        data: {
          DeviceList: {
            DeviceType: 2002,
            TotalNum: 1,
            PageIndex: -1,
            PageSize: 0,
            OnlineDeviceNum: 0,
            Device: [
              {
                BaseInfo: {
                  ID: 48,
                  Alias: 'acs1',
                  IPAddress: '192.168.10.166',
                  Port: 80,
                  HttpsPort: 443,
                  EnableTLS: 0,
                  ProtocolTypeCategory: 1,
                  Manufacturer: 0,
                  DeviceCategory: 2002,
                  DeviceClass: 101,
                  DeviceSubCategory: 100,
                  SerialNumber: 'SN-ACS',
                  SoftwareVersion: '',
                  LoginMode: 0,
                  DeviceConnetMethod: 1,
                  AvailableCameraNum: 1,
                  AvailableAlarmInputNum: 0,
                  AvailableAlarmOutputNum: 0,
                  AbnormalStatus: -1,
                  UserName: 'admin',
                  Password: 'ZmVLfeMZjVjp0OUtLE/FEA==',
                  StreamSecretKey: 'stream-secret-key',
                },
                Status: { Network: 0, IsActive: 1, ErrorModule: 1, ErrorCode: 7, PasswordStrength: 0 },
              },
            ],
          },
        },
      },
    });

    const out = (await runTool('hca_inventory', { what: 'devices', deviceType: 2002 }, ctxFor())) as {
      devices: { probedTypes: number[]; byType: { deviceTypeLabel: string; online: number; items: Record<string, unknown>[] }[] };
    };
    expect(out.devices.probedTypes).toEqual([2002]);
    const byType = out.devices.byType[0];
    expect(byType.deviceTypeLabel).toBe('access controller');
    expect(byType.online).toBe(0);
    expect(byType.items[0]).toMatchObject({
      id: 48,
      alias: 'acs1',
      ip: '192.168.10.166',
      categoryLabel: 'access controller',
      network: { code: 0, label: 'offline' },
      active: true,
      errorModule: 1,
      errorCode: 7,
    });

    const text = JSON.stringify(out);
    expect(text).not.toContain('ZmVLfeMZjVjp0OUtLE/FEA==');
    expect(text).not.toContain('stream-secret-key');
    expect(text).not.toMatch(/password/i);
    expect(text).not.toContain('admin');
  });

  it('normalizes elements and keeps the ids the Artemis API reports', async () => {
    stub({
      'DeviceResource/V1/LogicalResource/Elements': {
        data: {
          ElementList: {
            TotalNum: 1,
            OnlineNum: 0,
            AltogetherNum: 1,
            PageIndex: 1,
            PageSize: 50,
            Element: [
              {
                ID: 340,
                Type: 1001,
                Name: 'acs1_Camera_1',
                Online: 0,
                AreaID: 15,
                AreaName: 'acs1',
                ResourceID: 251,
                ResourceType: 1001,
                SubResourceType: 0,
                ParentID: 15,
                SiteID: 0,
                SiteName: 'HikCentral Professional',
                AbilityPTZ: 1,
                WakeupState: 0,
                ElementSerialNumber: 'SN-EL',
                Collected: 0,
              },
            ],
          },
        },
      },
    });

    const out = (await runTool('hca_inventory', { what: 'elements', elementType: 1001 }, ctxFor())) as {
      elements: { byType: { elementTypeLabel: string; onlineNum: number; items: Record<string, unknown>[] }[] };
    };
    const byType = out.elements.byType[0];
    expect(byType.elementTypeLabel).toBe('camera');
    expect(byType.onlineNum).toBe(0);
    expect(byType.items[0]).toMatchObject({ id: 340, name: 'acs1_Camera_1', online: false, areaId: 15, areaName: 'acs1', ptz: true });
    expect(byType.items[0].wakeup).toEqual({ code: 0, label: 'awake' });
  });

  it('reports a failed section in degraded[] instead of an empty list', async () => {
    stub({ 'DeviceResource/V1/LogicalResource/Areas': { code: 2 } });
    const out = (await runTool('hca_inventory', { what: 'areas' }, ctxFor())) as {
      areas: { unreported: boolean; code: number };
      degraded: { section: string; code: number }[];
    };
    expect(out.areas.unreported).toBe(true);
    expect(out.areas.code).toBe(2);
    expect(out.degraded).toEqual([expect.objectContaining({ section: 'areas', code: 2 })]);
  });
});

describe('hca_alarms', () => {
  const alarmData = {
    ResponseAlarmLogList: {
      PageIndex: 1,
      PageSize: 100,
      AlarmLogList: [
        {
          Guid: 'BBC3085A1BA44BFD94820BBD1F8CDF4D',
          AlarmState: 0,
          IsPushAlarm: 1,
          IsTest: 0,
          IsPassBack: 0,
          MarkStatus: 0,
          LogTime: {
            StartTime: '2026-11-27 05:48:49',
            EndTime: '2026-11-27 05:49:04',
            StartTimeLocal: '2026-11-26T23:48:49-06:00',
            EndTimeLocal: '2026-11-26T23:49:04-06:00',
          },
          EventSourceList: [
            {
              EventKey: { SourceType: 1001, SourceLogicalID: 329, SourcePhysicalID: 248, EventType: 10103, EventTypeName: 'Intrusion', SiteID: 0, SourceSubType: -1 },
              AreaInfo: { AreaID: 16, AreaName: '192.168.10.164' },
              DeviceInfo: { ID: 47, Name: '192.168.10.164', Category: 2001, SubCategory: 3 },
              SourceInfo: { MainCategoryType: 1, SubCategoryType: 1, SourceName: 'IPCamera 15' },
            },
          ],
          AlarmPriority: { ID: 1, Level: 1, LevelName: '', Color: '#fa3239' },
          AlarmAffirmInfo: { IsAffirmed: 0 },
        },
      ],
      CountList: [{ Count: 1, SourceType: 1001, SourceLogicalID: 329 }],
    },
  };

  it('normalizes an alarm and bridges the event id to the Artemis space', async () => {
    stub({ 'AlarmPlugin/V1/Alarm/AlarmLog/Sort': { data: alarmData } });
    const out = (await runTool('hca_alarms', { what: 'log' }, ctxFor())) as {
      window: { beginTime: string; endTime: string };
      log: { items: Record<string, unknown>[]; countsBySource: unknown[]; total: number };
    };
    expect(out.window.beginTime).toMatch(/Z$/);
    expect(out.window.endTime).toMatch(/Z$/);
    expect(out.log.total).toBe(1);
    const alarm = out.log.items[0];
    expect(alarm.guid).toBe('BBC3085A1BA44BFD94820BBD1F8CDF4D');
    expect(alarm.acknowledged).toBe(false);
    expect(alarm.affirmedCode).toBe(0);
    expect(alarm.startTimeLocal).toBe('2026-11-26T23:48:49-06:00');
    expect(alarm.sources).toEqual([
      expect.objectContaining({
        eventType: 10103,
        eventTypeName: 'Intrusion',
        artemisEventType: '131588',
        sourceLogicalId: 329,
        sourceName: 'IPCamera 15',
        areaId: 16,
        deviceId: 47,
      }),
    ]);
    expect(out.log.countsBySource).toEqual([{ count: 1, sourceType: 1001, sourceLogicalId: 329 }]);
  });

  it('keeps only the alarms whose source carries the requested event type', async () => {
    stub({ 'AlarmPlugin/V1/Alarm/AlarmLog/Sort': { data: alarmData } });
    const out = (await runTool('hca_alarms', { what: 'log', eventType: 10100 }, ctxFor())) as { log: { items: unknown[]; total: number } };
    expect(out.log.items).toEqual([]);
    expect(out.log.total).toBe(0);
  });

  it('serves the id bridge without a session', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const out = (await runTool('hca_alarms', { what: 'bridge' }, ctxFor())) as {
      bridge: { pairs: { bumblebee: number; artemis: number }[] };
    };
    expect(out.bridge.pairs).toHaveLength(7);
    expect(out.bridge.pairs).toContainEqual({ bumblebee: 10103, artemis: 131588 });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('hca_health', () => {
  const cameraData = {
    CameraElementStatusList: {
      TotalNum: 2,
      PageIndex: 1,
      PageSize: 50,
      ShowSolar: 0,
      SolarTotalNum: 0,
      CameraElementStatus: [
        {
          ID: 316,
          Name: 'iDS-2CD7146G2-IZS 1',
          Address: '192.168.10.164',
          AddressChannel: '1',
          AddressDevice: '192.168.10.164',
          AreaID: 16,
          AreaName: '192.168.10.164',
          ArmingStatus: 0,
          CameraType: 0,
          ConnectionNum: 1,
          DeviceFirmware: 'V5.7.12',
          DeviceID: 47,
          DeviceModelName: 'iDS-2CD7146G2-IZS',
          DeviceName: '192.168.10.164',
          DeviceSubCategory: 3,
          DeviceType: 2001,
          IsSupportWakeup: 0,
          MaxVideoBitrate: 4096,
          NetStatus: 1,
          OverallStatus: 1,
          PatrolTime: '2026-12-10T10:00:00-06:00',
          PictureStatus: { OverallStatus: 0 },
          RSMRecordingStatus: { RecordingDetailStatus: { OverallStatus: -1, StorageID: -1, StorageName: '', StorageType: -1 } },
          RecordingStatus: {
            OverallStatus: 0,
            RecordingDetailStatusList: { RecordingDetailStatus: [{ DetailStatus: -1, OverallStatus: 0, StorageID: 47, StorageName: '192.168.10.164', StorageType: 2 }] },
          },
          SignalStatus: 1,
          StreamRouteWay: { AutoJudge: 0, DefaultConfig: 0, SMSName: '' },
        },
        {
          ID: 315,
          Name: 'IPCamera 1',
          Address: '192.168.10.164',
          AddressChannel: '2',
          AddressDevice: '192.168.10.164',
          AreaID: 16,
          AreaName: '192.168.10.164',
          ArmingStatus: 2,
          CameraType: 0,
          ConnectionNum: 0,
          DeviceFirmware: 'V5.7.12',
          DeviceID: 47,
          DeviceModelName: 'IPC',
          DeviceName: '192.168.10.164',
          DeviceSubCategory: 3,
          DeviceType: 2001,
          IsSupportWakeup: 0,
          MaxVideoBitrate: 4096,
          NetStatus: 0,
          OverallStatus: 2,
          PatrolTime: '2026-12-10T10:00:00-06:00',
          PictureStatus: { OverallStatus: 0 },
          RSMRecordingStatus: { RecordingDetailStatus: { OverallStatus: -1, StorageID: -1, StorageName: '', StorageType: -1 } },
          RecordingStatus: { OverallStatus: 2 },
          SignalStatus: 2,
          StreamRouteWay: { AutoJudge: 0, DefaultConfig: 0, SMSName: '' },
        },
      ],
    },
  };

  it('translates every status and flags the missing central recording server', async () => {
    stub({ 'ResourceMaintain/V0/StatusMonitor/CameraElements': { data: cameraData } });
    const out = (await runTool('hca_health', { what: 'cameras' }, ctxFor())) as {
      cameras: {
        summary: Record<string, number | boolean>;
        onlyProblems: boolean;
        items: Record<string, unknown>[];
      };
      findings: string[];
    };
    expect(out.cameras.summary).toEqual({
      total: 2,
      online: 1,
      offline: 1,
      recording: 1,
      withProblems: 2,
      centralRecordingServer: false,
    });
    expect(out.cameras.onlyProblems).toBe(true);
    expect(out.findings.join(' ')).toMatch(/NO_CENTRAL_RECORDING_SERVER/);

    const online = out.cameras.items.find((c) => c.id === 316) as Record<string, unknown>;
    expect(online.network).toEqual({ code: 1, label: 'online' });
    expect(online.recording).toEqual({ code: 0, label: 'recording' });
    expect(online.arming).toEqual({ code: 0, label: 'armed' });
    expect(online.recordingDetail).toEqual([
      {
        status: { code: 0, label: 'recording' },
        detailStatus: -1,
        storageId: 47,
        storageName: '192.168.10.164',
        storageType: { code: 2, label: 'device local storage' },
      },
    ]);
    expect((online.overall as { confirmed: boolean }).confirmed).toBe(false);
    expect(online.problems).toContain('centralRecording:no recording plan');

    const down = out.cameras.items.find((c) => c.id === 315) as Record<string, unknown>;
    expect(down.network).toEqual({ code: 0, label: 'offline' });
    expect(down.signal).toEqual({ code: 2, label: 'could not read the signal status' });
    expect(down.problems).toEqual(expect.arrayContaining(['network:offline', 'recording:abnormal']));
  });

  it('returns every camera when onlyProblems is false', async () => {
    stub({ 'ResourceMaintain/V0/StatusMonitor/CameraElements': { data: cameraData } });
    const out = (await runTool('hca_health', { what: 'cameras', onlyProblems: false }, ctxFor())) as {
      cameras: { items: unknown[]; total: number };
    };
    expect(out.cameras.items).toHaveLength(2);
    expect(out.cameras.total).toBe(2);
  });
});

describe('hca_platform_map', () => {
  it('reads the navigation tree from the server and keeps the i18n key as the label', async () => {
    stub({
      'Platform/V1/NavigationMenu': {
        data: {
          NavigationMenuItemList: {
            MenuItem: [
              {
                ID: 's_menu_navigation_basic_manage',
                Name: '',
                NameKey: 's_menu_navigation_basic_manage',
                MenuItem: [
                  { ID: 's_menu_devrsc_resource', Name: '', NameKey: 's_menu_devrsc_resource', Url: '/resource', RefID: 'devrsc.s', Status: 1 },
                  { ID: 's_menu_platform_security', Name: '', NameKey: 's_menu_platform_security', Url: '/security/roles', RefID: 'platform', Status: 1 },
                ],
              },
            ],
          },
        },
      },
    });
    const out = (await runTool('hca_platform_map', { what: 'modules' }, ctxFor())) as {
      modules: {
        modules: number;
        categories: number;
        tree: { id: string; modules: { id: string; nameKey: string; url: string }[] }[];
      };
    };
    // The tool returns one section per `what`; `modules` is that section.
    expect(out.modules.categories).toBe(1);
    expect(out.modules.modules).toBe(2);
    expect(out.modules.tree[0].modules.map((m) => m.id)).toEqual(['s_menu_devrsc_resource', 's_menu_platform_security']);
    expect(out.modules.tree[0].modules[0].url).toBe('/resource');
  });
});

describe('hca_bb_call', () => {
  it('refuses a denied family without touching the network', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    await expect(runTool('hca_bb_call', { path: 'Platform/V0/Maintenance/Upgrade' }, ctxFor())).rejects.toThrow(/Refused/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('reports a business error as data and marks an unknown route with suggestions', async () => {
    stub({ 'Platform/V0/License/TimeInfo': { code: 216 } });
    const out = (await runTool('hca_bb_call', { path: 'Platform/V0/License/TimeInfo' }, ctxFor())) as {
      known: boolean;
      module: string | null;
      code: number;
      codeMeaning: string;
      method: string;
    };
    expect(out.known).toBe(true);
    expect(out.module).toBe('Platform');
    expect(out.method).toBe('GET');
    expect(out.code).toBe(216);
    expect(out.codeMeaning).toMatch(/not authenticated or no permission/);

    const miss = (await runTool('hca_bb_call', { path: 'Platform/V0/License/TimeInfoTypo' }, ctxFor())) as {
      known: boolean;
      code: number;
      suggest: string[];
    };
    expect(miss.known).toBe(false);
    expect(miss.code).toBe(1);
    expect(Array.isArray(miss.suggest)).toBe(true);
  });

  it('redacts secret-bearing keys of the payload it returns', async () => {
    stub({ 'Platform/V0/License/TimeInfo': { data: { LicenseTimeInfo: { PlatformStatus: 1, Password: 'leak', AesSourceKey: 'k' } } } });
    const out = (await runTool('hca_bb_call', { path: 'Platform/V0/License/TimeInfo' }, ctxFor())) as { data: Record<string, Record<string, unknown>> };
    expect(out.data.LicenseTimeInfo.PlatformStatus).toBe(1);
    expect(out.data.LicenseTimeInfo.Password).toBe('***');
    expect(out.data.LicenseTimeInfo.AesSourceKey).toBe('***');
  });
});

describe('hca_doctor', () => {
  it('answers without credentials and without the network', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const ctx: RunContext = {
      env: {} as NodeJS.ProcessEnv,
      cfg: () => {
        throw new Error('the doctor must not resolve credentials');
      },
    };
    const out = (await runTool('hca_doctor', { probe: false }, ctx)) as {
      errors: number;
      findings: { code: string }[];
    };
    expect(out.errors).toBeGreaterThan(0);
    expect(out.findings.map((f) => f.code)).toContain('HCA_NO_CREDENTIALS');
    expect(spy).not.toHaveBeenCalled();
  });

  it('flags a declared-but-empty variable and disabled TLS', async () => {
    const env = {
      HIKCENTRAL_WEB_HOST: '127.0.0.1',
      HIKCENTRAL_WEB_USER: '',
      HIKCENTRAL_WEB_PASS: 'p',
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
    } as unknown as NodeJS.ProcessEnv;
    const out = (await runTool('hca_doctor', { probe: false }, { env, cfg: () => ({}) as BbConfig })) as {
      findings: { code: string }[];
    };
    const codes = out.findings.map((f) => f.code);
    expect(codes).toContain('HCA_BLANK_VALUE');
    expect(codes).toContain('HCA_TLS_DISABLED');
  });
});
