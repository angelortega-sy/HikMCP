import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BbError,
  bbWriteEnvelope,
  bbWritePosture,
  checkBbWriteRoute,
  type BbConfig,
} from '../src/bbClient.js';

// Write path of the Bumblebee client: curated allowlist, double gate
// (confirmed + dryRun) and audit. Nothing here touches the network: fetch is
// stubbed and every test asserts how many calls were allowed through.

const cfg = (host: string): BbConfig => ({ host, user: 'admin', pass: 'x', timeoutMs: 2000, loginAddress: host });

interface Call { url: string; body: string }

function stubFetch(handler: (call: Call) => { body: unknown; cookies?: string[] } | undefined) {
  const calls: Call[] = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const call = { url: String(input), body: String((init as RequestInit | undefined)?.body ?? '') };
    calls.push(call);
    const out = handler(call);
    const headers = new Headers({ 'content-type': 'application/json' });
    for (const c of out?.cookies ?? []) headers.append('set-cookie', c);
    const body = out?.body ?? { ResponseStatus: { ErrorModule: 0, ErrorCode: 1 } };
    return new Response(JSON.stringify(body), { status: 200, headers });
  });
  return { calls, spy };
}

const ok = (data: unknown = {}) => ({ ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: data } });

/** Answers the login handshake (Crypto + Login) and delegates the rest. */
function withLogin(rest: (call: Call) => { body: unknown; cookies?: string[] } | undefined) {
  return (call: Call) => {
    if (call.url.includes('Platform/V1/Security/Crypto')) {
      return {
        body: ok({ CryptoResponse: { Salt: 's'.repeat(64), Challenge: 'c'.repeat(32), Iterations1: 1, Iterations2: 1, EncryMode: 1 } }),
        cookies: ['CRYPTO=crypto-value; Path=/'],
      };
    }
    if (call.url.includes('Platform/V1/Login')) {
      return {
        body: ok({ Login: { UserName: 'admin', SoftVersion: 'V3.1.0.0', WebSessionValidityTime: 30, PasswordExpiryRemind: 0, HaveInnerSuperPermission: true } }),
        cookies: ['SID=sid-value; Path=/'],
      };
    }
    return rest(call);
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('checkBbWriteRoute', () => {
  it('allows the six measured operations', () => {
    expect(checkBbWriteRoute('DeviceResource/V1/LogicalResource/Areas', 'POST')).toEqual({ ok: true, what: 'create area' });
    expect(checkBbWriteRoute('DeviceResource/V1/LogicalResource/Areas/16', 'PUT')).toEqual({ ok: true, what: 'update area' });
    expect(checkBbWriteRoute('DeviceResource/V1/LogicalResource/Areas/16', 'DELETE')).toEqual({ ok: true, what: 'delete area' });
    expect(checkBbWriteRoute('DeviceResource/V1/LogicalResource/Elements/315', 'PUT')).toEqual({ ok: true, what: 'move element to an area' });
    // System configuration is the same read-modify-write shape, measured with
    // PUT + {"NTPSettings": <record of the GET>} -> code 0.
    expect(checkBbWriteRoute('Platform/V0/SystemConfig/NTPSettings', 'PUT')).toEqual({ ok: true, what: 'update NTP settings' });
    // Alarms are read-modify-write too, captured from the web client:
    // PUT + {"AlarmAffirm": {..., AlarmLogList: {AlarmLog: [<whole record>]}}} -> 200.
    expect(checkBbWriteRoute('AlarmPlugin/V1/Alarm/AlarmLog/Affirm', 'PUT')).toEqual({ ok: true, what: 'acknowledge alarms' });
    expect(checkBbWriteRoute('/ISAPI/Bumblebee/DeviceResource/V1/LogicalResource/Areas', 'POST').ok).toBe(false);
  });

  it('allows the curated settings with the verb the web client uses', () => {
    // GET-measured on 2026-12-11 (code 0) and the verb read from the web client
    // bundle; the write bodies themselves were never sent live, so the dry run
    // stays the only honest preview.
    expect(checkBbWriteRoute('Platform/V1/SystemConfig/MultiLogin', 'PUT')).toEqual({ ok: true, what: 'multi-login policy' });
    expect(checkBbWriteRoute('Platform/V0/SystemConfig/MaskConfig', 'PUT')).toEqual({ ok: true, what: 'mask sensitive information' });
    expect(checkBbWriteRoute('Platform/V0/SystemConfig/Storage/PictureDiskConfig', 'POST')).toEqual({ ok: true, what: 'picture disk config' });
    expect(checkBbWriteRoute('Platform/V1/SystemConfig/Storage/ObjectDiskConfig', 'POST')).toEqual({ ok: true, what: 'object disk config' });
    expect(checkBbWriteRoute('BaseVideo/V0/RecordSetting/Rule/SyncDeviceRecordings', 'POST')).toEqual({ ok: true, what: 'push recording plan to devices' });
  });

  it('keeps out the routes that answer 217 to MT=GET: no readable record, no read-modify-write', () => {
    for (const route of [
      'Platform/V0/SystemConfig/GBConfig',
      'Platform/V0/SystemConfig/DataBaseMode',
      'Platform/V0/SystemConfig/NetworkingParam',
      'Platform/V0/SystemConfig/PortChange',
      'Platform/V0/SystemConfig/StreamSettings',
      'Platform/V1/SystemConfig/ManuallyTimeSync',
      'Platform/V1/SystemConfig/RDLogDebuggingMode',
    ]) {
      expect(checkBbWriteRoute(route, 'PUT').ok).toBe(false);
    }
  });

  it('refuses the same routes with the wrong verb', () => {
    expect(checkBbWriteRoute('DeviceResource/V1/LogicalResource/Areas', 'DELETE').ok).toBe(false);
    expect(checkBbWriteRoute('DeviceResource/V1/LogicalResource/Areas', 'PUT').ok).toBe(false);
    expect(checkBbWriteRoute('DeviceResource/V1/LogicalResource/Elements/315', 'DELETE').ok).toBe(false);
    expect(checkBbWriteRoute('Platform/V0/SystemConfig/NTPSettings', 'POST').ok).toBe(false);
    expect(checkBbWriteRoute('Platform/V0/SystemConfig/NTPSettings', 'DELETE').ok).toBe(false);
    expect(checkBbWriteRoute('AlarmPlugin/V1/Alarm/AlarmLog/Affirm', 'POST').ok).toBe(false);
    expect(checkBbWriteRoute('AlarmPlugin/V1/Alarm/AlarmLog/Affirm', 'DELETE').ok).toBe(false);
  });

  it('refuses anything outside the allowlist, including the readable routes', () => {
    expect(checkBbWriteRoute('Platform/V0/SystemConfig/Emails/EmailSettings', 'PUT').ok).toBe(false);
    expect(checkBbWriteRoute('BaseVideo/V0/RecordSetting/RecordConfig', 'PUT').ok).toBe(false);
    expect(checkBbWriteRoute('DeviceResource/V1/PhysicalResource/Devices', 'POST').ok).toBe(false);
  });

  it('keeps the hard denylist on top, whatever the verb', () => {
    expect(checkBbWriteRoute('Platform/V0/Maintenance/Upgrade', 'POST').ok).toBe(false);
    expect(checkBbWriteRoute('Platform/V0/Permission/Security/Users', 'POST').ok).toBe(false);
    expect(checkBbWriteRoute('Platform/V0/SystemConfig/SecretKey', 'PUT').ok).toBe(false);
    expect(checkBbWriteRoute('DeviceResource/V1/LogicalResource/Areas/../../Platform/V0/Logout', 'POST').ok).toBe(false);
  });

  it('publishes its posture for the doctor', () => {
    const posture = bbWritePosture();
    // 6 measured operations + 22 curated settings + the recording-plan push.
    expect(posture).toHaveLength(29);
    expect(posture.slice(0, 6).map((p) => p.method)).toEqual(['POST', 'PUT', 'DELETE', 'PUT', 'PUT', 'PUT']);
    expect(posture[5]?.what).toBe('acknowledge alarms');
    expect(posture.at(-1)?.what).toBe('push recording plan to devices');
    expect(posture.every((p) => p.what.length > 0)).toBe(true);
  });
});

describe('bbWriteEnvelope', () => {
  it('sends nothing without confirmation', async () => {
    const { calls } = stubFetch(() => undefined);
    const res = await bbWriteEnvelope(cfg('w1.test'), 'DeviceResource/V1/LogicalResource/Areas', 'POST', { AreaList: { Area: [{ Name: 'x' }] } }, { confirmed: false, dryRun: false, tool: 'hca_write' });
    expect(res.sent).toBe(false);
    expect(res.blocked).toBe('not_confirmed');
    expect(calls).toHaveLength(0);
    expect(res.request.url).toContain('?MT=POST');
  });

  it('sends nothing on a dry run but returns the preview', async () => {
    const { calls } = stubFetch(() => undefined);
    const res = await bbWriteEnvelope(cfg('w2.test'), 'DeviceResource/V1/LogicalResource/Areas/16', 'PUT', { Area: { ID: 16, Name: 'x' } }, { confirmed: true, tool: 'hca_write' });
    expect(res.sent).toBe(false);
    expect(res.blocked).toBe('dry_run');
    expect(res.what).toBe('update area');
    expect(calls).toHaveLength(0);
    expect(res.request.body).toEqual({ Area: { ID: 16, Name: 'x' } });
  });

  it('redacts secrets in the preview it returns', async () => {
    const { calls } = stubFetch(() => undefined);
    const res = await bbWriteEnvelope(cfg('w3.test'), 'DeviceResource/V1/LogicalResource/Elements/315', 'PUT', { Element: { ID: 315, Password: 'hunter2', token: 'abc' } }, { confirmed: true, tool: 'hca_write' });
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(res.request.body)).not.toContain('hunter2');
  });

  it('throws DENIED for a route outside the allowlist, without touching the network', async () => {
    const { calls } = stubFetch(() => undefined);
    await expect(
      bbWriteEnvelope(cfg('w4.test'), 'Platform/V0/SystemConfig/Emails/EmailSettings', 'PUT', {}, { confirmed: true, dryRun: false, tool: 'hca_write' }),
    ).rejects.toBeInstanceOf(BbError);
    expect(calls).toHaveLength(0);
  });

  it('sends the write when confirmed and dryRun is false', async () => {
    const { calls } = stubFetch(withLogin(() => ({ body: ok({}) })));
    const res = await bbWriteEnvelope(cfg('w5.test'), 'DeviceResource/V1/LogicalResource/Areas', 'POST', { AreaList: { Area: [{ Name: 'x', ParentAreaID: -1, SiteID: 0 }] } }, { confirmed: true, dryRun: false, tool: 'hca_write' });
    expect(res.sent).toBe(true);
    expect(res.envelope?.code).toBe(0);
    const write = calls.find((c) => c.url.includes('LogicalResource/Areas'));
    expect(write?.url).toContain('?MT=POST');
    expect(write?.body).toContain('AreaList');
  });

  it('reports a business error without throwing', async () => {
    const { calls } = stubFetch(withLogin(() => ({ body: { ResponseStatus: { ErrorModule: 0, ErrorCode: 900 } } })));
    const res = await bbWriteEnvelope(cfg('w6.test'), 'DeviceResource/V1/LogicalResource/Areas/999999', 'DELETE', {}, { confirmed: true, dryRun: false, tool: 'hca_write' });
    expect(res.sent).toBe(true);
    expect(res.envelope?.code).toBe(900);
    expect(calls.some((c) => c.url.includes('MT=DELETE'))).toBe(true);
  });

  it('re-logs in once when the session expired (code 216)', async () => {
    let firstWrite = true;
    const { calls } = stubFetch(withLogin(() => {
      if (firstWrite) {
        firstWrite = false;
        return { body: { ResponseStatus: { ErrorModule: 0, ErrorCode: 216 } } };
      }
      return { body: ok({}) };
    }));
    const res = await bbWriteEnvelope(cfg('w7.test'), 'DeviceResource/V1/LogicalResource/Areas', 'POST', { AreaList: { Area: [] } }, { confirmed: true, dryRun: false, tool: 'hca_write' });
    expect(res.envelope?.code).toBe(0);
    expect(calls.filter((c) => c.url.includes('Platform/V1/Login')).length).toBe(2);
  });
});
