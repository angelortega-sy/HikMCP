import { describe, expect, it, vi } from 'vitest';
import { createHkcClient, HkcError, putOnboardSecret, readOnboardSecret } from '@hikmcp/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTool, resolveApiCall, HKC_WRITE_TOOLS, hkcReadOnlyEnv } from '../src/tools.js';
import { TOOL_NAMES } from '../src/toolNames.js';
import {
  AREA_DATA, BASE, CAMERA_DATA, DEVICE_DATA, LIVE_ADDRESS_DATA, MQ_MESSAGES_DATA,
  ALARM_LOG_DATA, PLATFORM_DOMAIN, RECORD_SEARCH_DATA, SYSTEM_DATA, TOKEN_DATA, WEBHOOK_CONFIG_DATA,
  fakeFetch,
} from './fixtures.js';

const CONFIG = { appKey: 'ak', secretKey: 'sk', areaDomain: BASE };

function clientWith(routes: Record<string, unknown>, calls: { url: string; init?: RequestInit }[] = []) {
  const fetchFn = fakeFetch(routes, calls);
  return createHkcClient(CONFIG, fetchFn, () => Date.now(), 0);
}

const bodyOf = (call: { init?: RequestInit }): Record<string, unknown> =>
  JSON.parse(String(call.init?.body ?? '{}')) as Record<string, unknown>;

describe('tool registry', () => {
  it('exposes exactly the 26 tools: four writes, three hybrid tools and the four ACS readers/writers', () => {
    expect(TOOL_NAMES).toEqual([
      'hkc_whoami', 'hkc_system_info', 'hkc_area_list', 'hkc_area_detail',
      'hkc_area_create', 'hkc_area_add_resource', 'hkc_area_remove_resource',
      'hkc_device_list', 'hkc_device_detail', 'hkc_device_manage', 'hkc_camera_list',
      'hkc_camera_capture',
      'hkc_live_address', 'hkc_record_search', 'hkc_alarm_log', 'hkc_alarm_poll',
      'hkc_webhook_query', 'hkc_knowledge_search', 'hkc_webhook_save',
      'hkc_isapi_passthrough', 'hkc_api_call', 'hkc_doctor',
      'hkc_acs_access', 'hkc_acs_persons', 'hkc_acs_events', 'hkc_acs_vehicles',
    ]);
  });
  it('has no write-looking tool other than the two area writes and hkc_webhook_save', () => {
    // Anchored to name segments: an unanchored /arm/ also matches "alarm".
    // The passthroughs ARE writes too, but their names carry no write segment,
    // so their real gate is confirmed+dry_run in runTool (see below).
    // hkc_area_create carries no write segment either ('create' is not in the
    // list), so it is asserted through HKC_WRITE_TOOLS below instead.
    expect(TOOL_NAMES.filter((n) => /(^|_)(add|delete|update|set|arm|disarm|upload|send|control|save)(_|$)/.test(n))).toEqual(['hkc_area_add_resource', 'hkc_webhook_save']);
  });
  it('HIKCONNECT_READONLY parses like the other three servers', () => {
    expect(hkcReadOnlyEnv({} as NodeJS.ProcessEnv)).toBe(false);
    expect(hkcReadOnlyEnv({ HIKCONNECT_READONLY: '0' } as NodeJS.ProcessEnv)).toBe(false);
    expect(hkcReadOnlyEnv({ HIKCONNECT_READONLY: '' } as NodeJS.ProcessEnv)).toBe(false);
    expect(hkcReadOnlyEnv({ HIKCONNECT_READONLY: '1' } as NodeJS.ProcessEnv)).toBe(true);
    expect(hkcReadOnlyEnv({ HIKCONNECT_READONLY: 'true' } as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe('HIKCONNECT_READONLY', () => {
  it('lists the write tool it must gate, and leaves passthrough out (its GET is a read)', () => {
    expect([...HKC_WRITE_TOOLS]).toEqual(['hkc_area_create', 'hkc_area_add_resource', 'hkc_area_remove_resource', 'hkc_webhook_save']);
  });
  it('runTool refuses every write without touching the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const d = { client: null, readOnly: true };
    for (const name of HKC_WRITE_TOOLS) {
      await expect(runTool(name, { confirmed: true, dry_run: false }, d)).rejects.toThrow(/READONLY/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('runTool limits hkc_isapi_passthrough to GET but still allows it', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const d = { client: null, readOnly: true };
    for (const method of ['PUT', 'POST', 'DELETE']) {
      await expect(runTool('hkc_isapi_passthrough', { deviceId: 'dev-1', method, isapiUri: 'ISAPI/System/time', confirmed: true, dry_run: false }, d))
        .rejects.toThrow(/READONLY/);
    }
    // GET reaches the auth check (it is allowed past the gate) and then fails on
    // the missing client: proof the gate is a method filter, not a tool block.
    await expect(runTool('hkc_isapi_passthrough', { deviceId: 'dev-1', isapiUri: 'ISAPI/System/time' }, d))
      .rejects.toThrow(/HIKCONNECT_APP_KEY/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('runTool lets hkc_api_call read but refuses its writes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const d = { client: null, readOnly: true };
    await expect(runTool('hkc_api_call', { path: '/api/hccgw/webhook/v1/config/save', confirmed: true, dry_run: false }, d)).rejects.toThrow(/READONLY/);
    await expect(runTool('hkc_api_call', { path: '/api/hccgw/resource/v1/areas/get' }, d)).rejects.toThrow(/HIKCONNECT_APP_KEY/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('client', () => {
  it('asks for the token with the AK/SK and uses the Token header afterwards', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/resource/v1/areas/get': AREA_DATA }, calls);
    await client.hkcPost('/api/hccgw/resource/v1/areas/get', { pageIndex: 1 });
    const tokenCall = calls[0];
    expect(tokenCall.url).toBe(`${BASE}/api/hccgw/platform/v1/token/get`);
    expect(bodyOf(tokenCall)).toEqual({ appKey: 'ak', secretKey: 'sk' });
    const dataCall = calls[1];
    // The guide says the domain comes back from the token call: never hardcode it.
    expect(dataCall.url.startsWith(PLATFORM_DOMAIN)).toBe(true);
    const headers = dataCall.init?.headers as Record<string, string>;
    expect(headers.Token).toBe(TOKEN_DATA.accessToken);
    expect(headers.Authorization).toBeUndefined();
  });

  it('converts the epoch SECONDS of expireTime into millis', async () => {
    const client = clientWith({});
    const auth = await client.ensureAuth();
    expect(auth.expireTime).toBeGreaterThan(Date.now());
    expect(auth.areaDomain).toBe(PLATFORM_DOMAIN);
    expect(auth.bootstrapDomain).toBe(BASE);
  });

  it('rejects a bad AK/SK with the vendor code', async () => {
    const fetchFn = async () => new Response(JSON.stringify({ errorCode: 'OPEN300002', message: 'SECRET_KEY_NOT_EQUALS', data: null }), { status: 200 });
    const client = createHkcClient(CONFIG, fetchFn, () => Date.now(), 0);
    await expect(client.ensureAuth()).rejects.toThrow(/OPEN300002/);
  });

  it('names the missing env vars without printing their values', async () => {
    const { readHkcConfig } = await import('@hikmcp/shared');
    expect(() => readHkcConfig({} as NodeJS.ProcessEnv)).toThrow(/HIKCONNECT_APP_KEY/);
    expect(() => readHkcConfig({ HIKCONNECT_APP_KEY: 'x' } as NodeJS.ProcessEnv)).toThrow(/HIKCONNECT_SECRET_KEY/);
    expect(() => readHkcConfig({ HIKCONNECT_APP_KEY: 'x', HIKCONNECT_SECRET_KEY: 'y' } as NodeJS.ProcessEnv)).toThrow(/HIKCONNECT_AREA_DOMAIN/);
  });
});

describe('tools', () => {
  it('hkc_whoami reports the platform domain and a remaining validity', async () => {
    const client = clientWith({});
    const out = await runTool('hkc_whoami', {}, { client }) as Record<string, unknown>;
    expect(out.areaDomain).toBe(PLATFORM_DOMAIN);
    expect(typeof out.validity_ms).toBe('number');
    // The key must not contain 'token': redact() would mask it.
    expect(Object.keys(out).some((k) => k.includes('token'))).toBe(false);
  });

  it('hkc_area_list pages with pageIndex and reads totalCount', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/resource/v1/areas/get': AREA_DATA }, calls);
    const out = await runTool('hkc_area_list', { pageIndex: 2, pageSize: 10 }, { client }) as Record<string, unknown>;
    expect(bodyOf(calls[1])).toMatchObject({ pageIndex: 2, pageSize: 10 });
    expect(out.total).toBe(2);
    expect(out.returned).toBe(2);
    expect(Array.isArray(out.rows)).toBe(true);
  });

  it('hkc_device_list and hkc_camera_list use the guide field names', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({
      '/api/hccgw/resource/v1/devices/get': DEVICE_DATA,
      '/api/hccgw/resource/v1/areas/cameras/get': CAMERA_DATA,
    }, calls);
    await runTool('hkc_device_list', { matchKey: 'matriz', deviceCategory: 'encodingDevice', areaId: 'area-1' }, { client });
    // deviceCategory/areaId van en la raiz; filter solo lleva matchKey/jobNumber.
    expect(bodyOf(calls[1])).toMatchObject({ deviceCategory: 'encodingDevice', areaId: 'area-1' });
    expect(bodyOf(calls[1]).filter).toEqual({ matchKey: 'matriz' });
    await runTool('hkc_camera_list', { areaID: 'area-1' }, { client });
    // The token is cached: the second call is the second request, not the third.
    expect(bodyOf(calls[2]).filter).toEqual({ areaID: 'area-1' });
  });

  it('hkc_camera_capture posts deviceSerial/channelNo and reports encryption honestly', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({
      '/api/hccgw/resource/v1/device/capturePic': { captureUrl: 'https://example.test/cap.jpeg', isEncrypted: 1 },
    }, calls);
    const out = await runTool('hkc_camera_capture', { deviceSerial: 'GR7399999', channelNo: 2 }, { client }) as Record<string, unknown>;
    expect(calls[1].url).toContain('/api/hccgw/resource/v1/device/capturePic');
    expect(bodyOf(calls[1])).toEqual({ deviceSerial: 'GR7399999', channelNo: 2 });
    expect(out.captureUrl).toBe('https://example.test/cap.jpeg');
    expect(out.isEncrypted).toBe(1);
    expect(out.viewable).toBe(false);
    expect(String(out.note)).toMatch(/cifrada/);
    expect(Array.isArray(out.next)).toBe(true);
    const next = out.next as string[];
    expect(next.join(' ')).toMatch(/Cifrado de transmision/);
    expect(next.join(' ')).toMatch(/codeRef/);
    const clear = await runTool('hkc_camera_capture', { deviceSerial: 'GR7399999', channelNo: 2 }, {
      client: clientWith({ '/api/hccgw/resource/v1/device/capturePic': { captureUrl: 'https://example.test/cap.jpeg', isEncrypted: 0 } }, []),
    }) as Record<string, unknown>;
    expect(clear.next).toBeUndefined();
    expect(clear.viewable).toBe(true);
  });

  it('hkc_device_detail sends deviceSerialNo (not deviceSerial)', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/resource/v1/devicedetail/get': { device: { baseInfo: { serialNo: 'GR7399999' } } } }, calls);
    await runTool('hkc_device_detail', { deviceSerialNo: 'GR7399999' }, { client });
    expect(bodyOf(calls[1])).toEqual({ deviceSerialNo: 'GR7399999' });
  });

  it('hkc_device_manage action timezones is a read and lists the platform zones', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({
      '/api/hccgw/resource/v1/timezone/get': { systemTimeZoneID: '8', timeZone: [{ id: '8', displayName: 'UTC+08:00', bias: 480, dst: 0 }] },
    }, calls);
    const out = await runTool('hkc_device_manage', { action: 'timezones' }, { client }) as Record<string, unknown>;
    expect(calls[1].url).toContain('/api/hccgw/resource/v1/timezone/get');
    expect(out.systemTimeZoneID).toBe('8');
    expect(out.timeZones).toHaveLength(1);
  });

  it('hkc_device_manage add needs confirmed, dry_runs by default and hides the verify code', async () => {
    const args = {
      action: 'add', deviceCategory: 'encodingDevice', name: 'NVR nave', serialNo: 'GR7399999',
      verifyCode: '654321', timeZoneId: '8', importToArea: true, areaID: 'area-1',
    } as const;
    const client = clientWith({});
    await expect(runTool('hkc_device_manage', args, { client })).rejects.toThrow(/confirmed/);
    const calls: { url: string; init?: RequestInit }[] = [];
    const dryClient = clientWith({}, calls);
    const dry = await runTool('hkc_device_manage', { ...args, confirmed: true }, { client: dryClient }) as Record<string, unknown>;
    expect(dry.dry_run).toBe(true);
    expect(calls).toHaveLength(0);
    // The code must not come back in the dry_run body either.
    expect(JSON.stringify(dry)).not.toContain('654321');
    expect((dry.body as { deviceInfo: { ezvizVerifyCode: string } }).deviceInfo.ezvizVerifyCode).toBe('***');
    expect((dry.body as { importToArea: unknown }).importToArea).toEqual({ areaID: 'area-1', enable: '1' });
  });

  it('hkc_device_manage add posts the guide body and keeps the code out of the result', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({
      '/api/hccgw/resource/v1/devices/add': { addDeviceResponse: { failed: 0, succeeded: 1, total: 1, deviceList: [{ deviceId: 'dev-1', errorCode: '0' }] } },
    }, calls);
    const out = await runTool('hkc_device_manage', {
      action: 'add', deviceCategory: 'encodingDevice', name: 'NVR nave', serialNo: 'GR7399999',
      verifyCode: '654321', timeZoneId: '8', confirmed: true, dry_run: false,
    }, { client }) as Record<string, unknown>;
    expect(out.applied).toBe(true);
    const sent = bodyOf(calls[1]);
    expect(sent.deviceCategory).toBe('encodingDevice');
    expect(sent.deviceInfo).toMatchObject({ name: 'NVR nave', ezvizSerialNo: 'GR7399999', ezvizVerifyCode: '654321' });
    expect(sent.timeZone).toEqual({ id: '8', applyToDevice: '1' });
    expect(JSON.stringify(out)).not.toContain('654321');
  });

  it('add translates per-device failures instead of trusting the "0" envelope', async () => {
    const client = clientWith({
      '/api/hccgw/resource/v1/devices/add': {
        addDeviceResponse: {
          failed: 1, succeeded: 0, total: 1,
          deviceList: [{ deviceSerial: 'GR7399999', errorCode: 'EVZ20010' }],
        },
      },
    });
    const out = await runTool('hkc_device_manage', {
      action: 'add', deviceCategory: 'encodingDevice', name: 'NVR nave', serialNo: 'GR7399999',
      verifyCode: '654321', timeZoneId: '8', confirmed: true, dry_run: false,
    }, { client }) as Record<string, any>;
    const summary = out.add_device;
    expect(summary.failed).toBe(1);
    expect(summary.results[0]).toMatchObject({ errorCode: 'EVZ20010', added: false, fix_by: 'operator' });
    expect(summary.results[0].meaning).toMatch(/verificaci/i);
    expect(summary.next[0]).toContain('EVZ20010');
    // The raw payload is translated too: no code reaches the agent alone.
    expect(out.data.addDeviceResponse.deviceList[0].errorExplanation).toContain('EVZ20010');
  });

  it('add accepts a one-time verifyCodeRef: dry_run leaves it, the real send consumes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hkc-onboard-'));
    const old = process.env.HIKMCP_ONBOARD_DIR;
    process.env.HIKMCP_ONBOARD_DIR = dir;
    try {
      const put = await putOnboardSecret('ref-code-12345', { deviceRef: 'nvr', ttlSeconds: 120 });
      const calls: { url: string; init?: RequestInit }[] = [];
      const client = clientWith({
        '/api/hccgw/resource/v1/devices/add': { addDeviceResponse: { failed: 0, succeeded: 1, total: 1, deviceList: [] } },
      }, calls);
      const args = {
        action: 'add', deviceCategory: 'encodingDevice', name: 'NVR nave', serialNo: 'GR7399999',
        verifyCodeRef: put.verifyCodeRef, timeZoneId: '8', confirmed: true,
      } as const;
      const dry = await runTool('hkc_device_manage', args, { client }) as Record<string, unknown>;
      expect(dry.dry_run).toBe(true);
      expect(dry.verifyCodeSource).toBe('verifyCodeRef');
      expect(JSON.stringify(dry)).not.toContain('ref-code-12345');
      // The preview must not spend the ref.
      await expect(readOnboardSecret(put.verifyCodeRef, { consume: false })).resolves.toMatchObject({ code: 'ref-code-12345' });

      const real = await runTool('hkc_device_manage', { ...args, dry_run: false }, { client }) as Record<string, unknown>;
      expect(real.applied).toBe(true);
      expect(bodyOf(calls[1]).deviceInfo).toMatchObject({ ezvizVerifyCode: 'ref-code-12345' });
      expect(JSON.stringify(real)).not.toContain('ref-code-12345');
      await expect(readOnboardSecret(put.verifyCodeRef)).rejects.toThrow(/not found|already used/);
    } finally {
      if (old === undefined) delete process.env.HIKMCP_ONBOARD_DIR;
      else process.env.HIKMCP_ONBOARD_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('add refuses verifyCode and verifyCodeRef together', async () => {
    const put = await putOnboardSecret('x');
    const client = clientWith({});
    await expect(runTool('hkc_device_manage', {
      action: 'add', deviceCategory: 'encodingDevice', name: 'NVR', serialNo: 'GR7399999',
      verifyCode: '654321', verifyCodeRef: put.verifyCodeRef, timeZoneId: '8', confirmed: true,
    }, { client })).rejects.toThrow(/not both/);
  });

  it('hkc_device_manage updates, deletes and refreshes with the guide field names', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({
      '/api/hccgw/resource/v1/devices/update': {},
      '/api/hccgw/resource/v1/devices/delete': {},
      '/api/hccgw/resource/v1/device/dev-1/refresh': { deviceId: 'dev-1', status: 0 },
    }, calls);
    await runTool('hkc_device_manage', { action: 'update', deviceId: 'dev-1', name: 'NVR 2', timeZoneId: '8', confirmed: true, dry_run: false }, { client });
    expect(bodyOf(calls[1])).toEqual({ deviceInfo: { id: 'dev-1', name: 'NVR 2' }, timeZone: { id: '8', applyToDevice: '1' } });
    await runTool('hkc_device_manage', { action: 'delete', deviceCategory: 'encodingDevice', deviceIds: ['dev-1', 'dev-2'], deleteVehicle: true, confirmed: true, dry_run: false }, { client });
    expect(bodyOf(calls[2])).toEqual({ deviceID: ['dev-1', 'dev-2'], deviceCategory: 'encodingDevice', deleteVehicle: 1 });
    await runTool('hkc_device_manage', { action: 'refresh', deviceId: 'dev-1', confirmed: true, dry_run: false }, { client });
    expect(calls[3].url).toContain('/api/hccgw/resource/v1/device/dev-1/refresh');
    expect(bodyOf(calls[3])).toEqual({});
  });

  it('hkc_device_manage keeps the current time zone when update omits timeZoneId', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({
      '/api/hccgw/resource/v1/devices/get': { device: [{ id: 'dev-1', timeZone: '25' }] },
      '/api/hccgw/resource/v1/devices/update': {},
    }, calls);
    await runTool('hkc_device_manage', { action: 'update', deviceId: 'dev-1', name: 'NVR 2', confirmed: true, dry_run: false }, { client });
    const listCall = calls.find((c) => c.url.includes('/api/hccgw/resource/v1/devices/get'));
    const updateCall = calls.find((c) => c.url.includes('/api/hccgw/resource/v1/devices/update'));
    expect(listCall).toBeTruthy();
    expect(updateCall).toBeTruthy();
    expect(bodyOf(listCall!)).toMatchObject({ pageIndex: 1, pageSize: 500 });
    expect(bodyOf(updateCall!)).toEqual({
      deviceInfo: { id: 'dev-1', name: 'NVR 2' },
      timeZone: { id: '25', applyToDevice: '1' },
    });
  });

  it('hkc_device_manage gates its writes in READONLY but leaves timezones readable', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const client = clientWith({});
    await expect(runTool('hkc_device_manage', {
      action: 'add', deviceCategory: 'encodingDevice', name: 'NVR', serialNo: 'GR7399999', verifyCode: 'x', timeZoneId: '8', confirmed: true, dry_run: false,
    }, { client, readOnly: true })).rejects.toThrow(/READONLY/);
    // Not blocked by READONLY: it goes on to fail because there is no client.
    await expect(runTool('hkc_device_manage', { action: 'timezones' }, { client: null, readOnly: true }))
      .rejects.toThrow(/HIKCONNECT_APP_KEY/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('hkc_device_manage refuses an update name longer than the guide limit', async () => {
    const client = clientWith({});
    await expect(runTool('hkc_device_manage', { action: 'update', deviceId: 'dev-1', name: 'x'.repeat(33), confirmed: true }, { client }))
      .rejects.toThrow(/32 characters/);
  });

  it('hkc_live_address returns the URL, not the video', async () => {
    const client = clientWith({ '/api/hccgw/video/v1/live/address/get': LIVE_ADDRESS_DATA });
    const out = await runTool('hkc_live_address', { resourceId: 'cam-1', deviceSerial: 'GR7399999', type: 1 }, { client }) as Record<string, unknown>;
    expect(out.url).toBe(LIVE_ADDRESS_DATA.url);
    expect(out.url).toContain('rtmp://');
  });

  it('hkc_live_address resolves a one-time codeRef without echoing the code', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hkc-live-'));
    const old = process.env.HIKMCP_ONBOARD_DIR;
    process.env.HIKMCP_ONBOARD_DIR = dir;
    try {
      const put = await putOnboardSecret('stream-code-123', { deviceRef: 'nvr', ttlSeconds: 120 });
      const calls: { url: string; init?: RequestInit }[] = [];
      const client = clientWith({ '/api/hccgw/video/v1/live/address/get': LIVE_ADDRESS_DATA }, calls);
      const out = await runTool('hkc_live_address', {
        resourceId: 'cam-1', deviceSerial: 'GR7399999', type: 1, codeRef: put.verifyCodeRef,
      }, { client }) as Record<string, unknown>;
      expect(out.url).toBe(LIVE_ADDRESS_DATA.url);
      expect(bodyOf(calls[1]).code).toBe('stream-code-123');
      expect(JSON.stringify(out)).not.toContain('stream-code-123');
      // The live-view preview does not consume the ref.
      await expect(readOnboardSecret(put.verifyCodeRef, { consume: false })).resolves.toMatchObject({ code: 'stream-code-123' });
    } finally {
      if (old === undefined) delete process.env.HIKMCP_ONBOARD_DIR;
      else process.env.HIKMCP_ONBOARD_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hkc_live_address refuses code and codeRef together', async () => {
    const put = await putOnboardSecret('x');
    const client = clientWith({});
    await expect(runTool('hkc_live_address', {
      resourceId: 'cam-1', deviceSerial: 'GR7399999', type: 1,
      code: '123456', codeRef: put.verifyCodeRef,
    }, { client })).rejects.toThrow(/not both/);
  });

  it('hkc_record_search nests the window in filter', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/video/v1/record/element/search': RECORD_SEARCH_DATA }, calls);
    const out = await runTool('hkc_record_search', { cameraId: 'cam-1', beginTime: '2026-10-12T14:25:00+08:00', endTime: '2026-10-12T14:26:00+08:00' }, { client }) as Record<string, unknown>;
    expect(bodyOf(calls[1]).filter).toEqual({ timeType: 0, beginTime: '2026-10-12T14:25:00+08:00', endTime: '2026-10-12T14:26:00+08:00', targetType: 0 });
    expect(out.elements).toEqual(RECORD_SEARCH_DATA.recordList);
    expect(out.total).toBe(1);
  });

  it('hkc_alarm_log sends timeRange as an object, as the guide requires', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/alarm/v1/alarmlog': ALARM_LOG_DATA }, calls);
    const out = await runTool('hkc_alarm_log', {
      pageIndex: 1,
      pageSize: 5,
      timeRange: { beginTime: '2026-10-30 00:00:00', endTime: '2026-10-30 23:59:59' },
      areaID: 'area-1',
    }, { client }) as Record<string, unknown>;
    expect(bodyOf(calls[1]).timeRange).toEqual({ beginTime: '2026-10-30 00:00:00', endTime: '2026-10-30 23:59:59' });
    expect(out.total).toBe(1);
    expect(out.elements).toEqual(ALARM_LOG_DATA.alarmLogList);
  });

  it('hkc_webhook_query is a read and hkc_webhook_save needs confirmed', async () => {
    const client = clientWith({ '/api/hccgw/webhook/v1/config/query': WEBHOOK_CONFIG_DATA });
    const out = await runTool('hkc_webhook_query', {}, { client }) as Record<string, unknown>;
    expect(out.callbackUrl).toBe(WEBHOOK_CONFIG_DATA.callbackUrl);
    await expect(runTool('hkc_webhook_save', { callbackUrl: 'https://ops.example.com/hook' }, { client })).rejects.toThrow(/confirmed/);
  });

  it('hkc_webhook_save runs as dry_run by default and sends nothing', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({}, calls);
    const out = await runTool('hkc_webhook_save', { callbackUrl: 'https://ops.example.com/hook', confirmed: true }, { client }) as Record<string, unknown>;
    expect(out.dry_run).toBe(true);
    // Not even a token request: the dry_run never touches the network.
    expect(calls).toHaveLength(0);
  });

  it('hkc_area_create needs confirmed, dry_runs by default and posts the guide body', async () => {
    const client = clientWith({ '/api/hccgw/resource/v1/areas/add': { areaID: 'new-area-1' } });
    await expect(runTool('hkc_area_create', { parentAreaID: '-1', areaName: 'Nave 3' }, { client })).rejects.toThrow(/confirmed/);
    const dryCalls: { url: string; init?: RequestInit }[] = [];
    const dryClient = clientWith({}, dryCalls);
    const dry = await runTool('hkc_area_create', { parentAreaID: '-1', areaName: 'Nave 3', confirmed: true }, { client: dryClient }) as Record<string, unknown>;
    expect(dry.dry_run).toBe(true);
    expect(dryCalls).toHaveLength(0);
    const calls: { url: string; init?: RequestInit }[] = [];
    const realClient = clientWith({ '/api/hccgw/resource/v1/areas/add': { areaID: 'new-area-1' } }, calls);
    const out = await runTool('hkc_area_create', { parentAreaID: '-1', areaName: 'Nave 3', confirmed: true, dry_run: false }, { client: realClient }) as Record<string, unknown>;
    expect(out.created).toBe(true);
    expect(calls[1].url).toContain('/api/hccgw/resource/v1/areas/add');
    expect(bodyOf(calls[1])).toEqual({ parentAreaID: '-1', areaName: 'Nave 3' });
  });

  it('hkc_area_add_resource needs confirmed, dry_runs by default and maps resources to devChannel', async () => {
    const res = { resourceName: 'Cam 1', resourceType: 'camera', channelID: 'ch-node-1' };
    const client = clientWith({});
    await expect(runTool('hkc_area_add_resource', { areaID: 'area-1', resources: [res] }, { client })).rejects.toThrow(/confirmed/);
    const dryCalls: { url: string; init?: RequestInit }[] = [];
    const dryClient = clientWith({}, dryCalls);
    const dry = await runTool('hkc_area_add_resource', { areaID: 'area-1', resources: [res], confirmed: true }, { client: dryClient }) as Record<string, unknown>;
    expect(dry.dry_run).toBe(true);
    expect(dryCalls).toHaveLength(0);
    const calls: { url: string; init?: RequestInit }[] = [];
    const realClient = clientWith({ '/api/hccgw/resource/v1/areas/resources/add': { areaID: 'area-1', devChannel: [] } }, calls);
    const out = await runTool('hkc_area_add_resource', { areaID: 'area-1', resources: [res], confirmed: true, dry_run: false }, { client: realClient }) as Record<string, unknown>;
    expect(out.applied).toBe(true);
    expect(calls[1].url).toContain('/api/hccgw/resource/v1/areas/resources/add');
    expect(bodyOf(calls[1])).toEqual({ areaID: 'area-1', devChannel: [res] });
  });

  it('hkc_area_remove_resource needs confirmed, dry_runs by default and sends resource ids (not area ids)', async () => {
    const client = clientWith({});
    await expect(runTool('hkc_area_remove_resource', { resourceIds: ['cam-1'] }, { client })).rejects.toThrow(/confirmed/);
    const dryCalls: { url: string; init?: RequestInit }[] = [];
    const dryClient = clientWith({}, dryCalls);
    const dry = await runTool('hkc_area_remove_resource', { resourceIds: ['cam-1', 'cam-2'], confirmed: true }, { client: dryClient }) as Record<string, unknown>;
    expect(dry.dry_run).toBe(true);
    expect(dryCalls).toHaveLength(0);
    expect(dry.body).toEqual({ ids: ['cam-1', 'cam-2'] });
    const calls: { url: string; init?: RequestInit }[] = [];
    const realClient = clientWith({ '/api/hccgw/resource/v1/areas/resources/delete': {} }, calls);
    const out = await runTool('hkc_area_remove_resource', { resourceIds: ['cam-1', 'cam-2'], confirmed: true, dry_run: false }, { client: realClient }) as Record<string, unknown>;
    expect(out.removed).toBe(true);
    expect(calls[1].url).toContain('/api/hccgw/resource/v1/areas/resources/delete');
    expect(bodyOf(calls[1])).toEqual({ ids: ['cam-1', 'cam-2'] });
  });

  it('readonly blocks the area writes and their errors name fields, never secrets', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const d = { client: null, readOnly: true };
    for (const [tool, params] of [
      ['hkc_area_create', { parentAreaID: '-1', areaName: 'Nave 3', confirmed: true, dry_run: false }],
      ['hkc_area_add_resource', { areaID: 'area-1', resources: [{ resourceName: 'Cam 1', resourceType: 'camera', channelID: 'ch-1' }], confirmed: true, dry_run: false }],
      ['hkc_area_remove_resource', { resourceIds: ['cam-1'], confirmed: true, dry_run: false }],
    ] as const) {
      await expect(runTool(tool, params, d)).rejects.toThrow(/READONLY/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    // Refusals name the gate/fields (confirmed, areaName, channelID...), never
    // the AK/SK values or the platform token.
    const client = clientWith({});
    const msgs: string[] = [];
    for (const p of [
      runTool('hkc_area_create', { parentAreaID: '-1', areaName: 'x' }, { client }),
      runTool('hkc_area_add_resource', { areaID: 'a', resources: [] }, { client }),
      runTool('hkc_area_create', {}, { client }),
    ]) {
      try { await p; } catch (e) { msgs.push((e as Error).message); }
    }
    expect(msgs).toHaveLength(3);
    for (const m of msgs) {
      expect(m).not.toContain(TOKEN_DATA.accessToken);
      expect(m).toMatch(/confirmed|resources|areaName|parentAreaID/i);
    }
  });

  it('hkc_api_call refuses a path that is not in the catalogue', () => {
    expect(() => resolveApiCall('/api/hccgw/does/not/exist')).toThrow(/not a documented/);
    expect(() => resolveApiCall('/api/hccgw/alarm/v1/mq/messages')).toThrow(/hkc_alarm_poll/);
    expect(() => resolveApiCall('/api/hccgw/platform/v1/token/get')).toThrow(/handled by the client/);
  });

  it('hkc_api_call sends a documented read route', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/resource/v1/areas/get': AREA_DATA }, calls);
    const out = await runTool('hkc_api_call', { path: '/api/hccgw/resource/v1/areas/get', body: { pageIndex: 1 } }, { client }) as Record<string, unknown>;
    expect((out.endpoint as { path: string }).path).toBe('/api/hccgw/resource/v1/areas/get');
    expect(calls[1].url).toContain('/api/hccgw/resource/v1/areas/get');
  });

  it('hkc_api_call demands confirmed for a write route', async () => {
    const client = clientWith({});
    await expect(runTool('hkc_api_call', { path: '/api/hccgw/webhook/v1/config/save', body: {} }, { client })).rejects.toThrow(/confirmed/);
  });

  it('hkc_isapi_passthrough forwards the raw ISAPI body', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/proxy/v1/isapi/proxypass': '<ResponseStatus/>' }, calls);
    const out = await runTool('hkc_isapi_passthrough', { deviceId: 'dev-1', isapiUri: 'ISAPI/System/time' }, { client }) as Record<string, unknown>;
    expect(bodyOf(calls[1])).toMatchObject({ method: 'GET', url: '/ISAPI/System/time', id: 'dev-1', contentType: 'application/xml' });
    expect(out.raw).toBe(true);
  });

  it('hkc_isapi_passthrough refuses a non-ISAPI uri', async () => {
    const client = clientWith({});
    await expect(runTool('hkc_isapi_passthrough', { deviceId: 'dev-1', isapiUri: '/System/time' }, { client })).rejects.toThrow(/ISAPI\//);
  });

  it('validates the arguments before touching the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const client = clientWith({});
    await expect(runTool('hkc_device_detail', {}, { client })).rejects.toThrow();
    await expect(runTool('hkc_live_address', { resourceId: 'cam-1', deviceSerial: 'X', type: 9 }, { client })).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('hkc_knowledge_search works with no client at all', async () => {
    const out = await runTool('hkc_knowledge_search', { query: 'token', topK: 2 }, { client: null });
    expect(out).toHaveProperty('hits');
    // 30 s, not the vitest default of 5 s: with a FRESH embeddings index the
    // first search loads the local ONNX encoder and embeds the query, which is
    // seconds on its own and blows the default budget when the whole monorepo
    // runs its suites in parallel. The search itself needs no credentials.
  }, 30000);

  it('knowledge search translates an exact code even without the corpus', async () => {
    const out = await runTool('hkc_knowledge_search', { query: 'el portal me da EVZ20013', topK: 1 }, { client: null }) as Record<string, any>;
    expect(out.hits).toBeDefined();
    expect(out.error_lookup[0]).toMatchObject({ code: 'EVZ20013', fix_by: 'operator', live: true });
    expect(out.error_lookup[0].meaning).toMatch(/otra cuenta/i);
    // Two codes, one unknown: both come back, the unknown one is not invented.
    const multi = await runTool('hkc_knowledge_search', { query: 'EVZ20010 y ZZZ9999', topK: 1 }, { client: null }) as Record<string, any>;
    expect(multi.error_lookup).toHaveLength(1);
  }, 30000);

  it('an unknown tool name is refused', async () => {
    const client = clientWith({});
    await expect(runTool('hkc_nope', {}, { client })).rejects.toThrow(/Unknown tool/);
  });
});

describe('events', () => {
  it('drains the queue and ACKs the batch', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({
      '/api/hccgw/alarm/v1/mq/subscribe': {},
      '/api/hccgw/alarm/v1/mq/messages': MQ_MESSAGES_DATA,
      '/api/hccgw/alarm/v1/mq/messages/complete': {},
    }, calls);
    const out = await runTool('hkc_alarm_poll', {}, { client }) as Record<string, unknown>;
    expect(out.count).toBe(1);
    expect(out.acked).toBe(true);
    expect(out.duplicate_risk).toBe(false);
    const paths = calls.map((c) => c.url);
    expect(paths.some((p) => p.endsWith('/alarm/v1/mq/subscribe'))).toBe(true);
    expect(paths.some((p) => p.endsWith('/alarm/v1/mq/messages'))).toBe(true);
    expect(paths.some((p) => p.endsWith('/alarm/v1/mq/messages/complete'))).toBe(true);
  });
});
