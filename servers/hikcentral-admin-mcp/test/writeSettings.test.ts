import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BbConfig } from '@hikmcp/shared';
import { runTool, type RunContext } from '../src/tools.js';

// hca_write setting_set + record_sync. Nothing here touches the network: fetch
// is stubbed and every test asserts what was (or was not) sent. The settings are
// read-modify-write like NTPSettings: the whole record goes back under the same
// wrapper key, and only the curated fields may change. The dangerous ones also
// need the exact phrase the user approved.

interface Call { url: string; body: string }

const OBJECT_DISK = {
  DiskPartition: 'C:\\',
  DiskType: 1,
  Enable: 1,
  LimitSpace: 5,
  EnableLimitSpace: 0,
  EnableCover: 0,
};

/** route fragment -> the `Data` object the GET answers with. */
function stub(records: Record<string, unknown>) {
  const calls: Call[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const call = { url: String(input), body: String((init as RequestInit | undefined)?.body ?? '') };
    calls.push(call);
    const headers = new Headers({ 'content-type': 'application/json' });
    let payload: unknown = { ResponseStatus: { ErrorModule: 0, ErrorCode: 1 } };
    if (call.url.includes('Platform/V1/Security/Crypto')) {
      headers.append('set-cookie', 'CRYPTO=crypto; Path=/');
      payload = { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: { CryptoResponse: { Salt: 's'.repeat(64), Challenge: 'c'.repeat(32), Iterations1: 1, Iterations2: 1 } } } };
    } else if (call.url.includes('Platform/V1/Login')) {
      headers.append('set-cookie', 'SID=sid; Path=/');
      payload = { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: { Login: { UserName: 'admin', SoftVersion: 'V3.1.0.0', WebSessionValidityTime: 30 } } } };
    } else if (call.url.includes('MT=GET')) {
      const hit = Object.entries(records).find(([route]) => call.url.includes(route));
      payload = hit
        ? { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: hit[1] } }
        : { ResponseStatus: { ErrorModule: 0, ErrorCode: 217 } };
    } else if (call.url.includes('MT=')) {
      payload = { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: {} } };
    }
    return new Response(JSON.stringify(payload), { status: 200, headers });
  });
  return calls;
}

let hostSeq = 0;
const ctxFor = (): RunContext => {
  hostSeq += 1;
  const host = `set-${hostSeq}.test`;
  const cfg: BbConfig = { host, user: 'admin', pass: 'x', timeoutMs: 2000, loginAddress: host };
  return { env: {} as NodeJS.ProcessEnv, cfg: () => cfg };
};

const writes = (calls: Call[]): Call[] =>
  calls.filter((c) => /MT=(POST|PUT|DELETE)/.test(c.url) && !c.url.includes('Platform/V1/Login'));

const bodyOf = (value: unknown): Record<string, unknown> =>
  (typeof value === 'string' ? JSON.parse(value) : (value ?? {})) as Record<string, unknown>;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('hca_write setting_set', () => {
  it('refuses a field that is not curated for the setting', async () => {
    stub({});
    await expect(runTool('hca_write', { action: 'setting_set', setting: 'mask_config', fields: { Nope: 1 } }, ctxFor()))
      .rejects.toThrow(/no permitido/);
  });

  it('refuses an empty patch', async () => {
    stub({});
    await expect(runTool('hca_write', { action: 'setting_set', setting: 'mask_config', fields: {} }, ctxFor()))
      .rejects.toThrow(/al menos un campo/);
  });

  it('refuses a setting that is not curated (the 217-on-GET routes stay out)', async () => {
    stub({});
    await expect(runTool('hca_write', { action: 'setting_set', setting: 'gb_config', fields: { Enable: 1 } }, ctxFor()))
      .rejects.toThrow();
  });

  it('refuses a value outside the documented range', async () => {
    stub({ 'SystemConfig/WeekSchedule': { WeekScheduleConfig: { FirstDay: 0 } } });
    await expect(runTool('hca_write', { action: 'setting_set', setting: 'week_schedule', fields: { FirstDay: 9 } }, ctxFor()))
      .rejects.toThrow(/mayor que 6/);
  });

  it('refuses a non-boolean for a switch', async () => {
    stub({ 'SystemConfig/MaskConfig': { MaskConfig: { Enable: 1 } } });
    await expect(runTool('hca_write', { action: 'setting_set', setting: 'mask_config', fields: { Enable: 'yes' } }, ctxFor()))
      .rejects.toThrow(/true\/false/);
  });

  it('previews on a dry run without sending anything', async () => {
    const calls = stub({ 'SystemConfig/MaskConfig': { MaskConfig: { Enable: 1 } } });
    const out = (await runTool('hca_write', {
      action: 'setting_set',
      setting: 'mask_config',
      fields: { Enable: false },
      confirmed: true,
    }, ctxFor())) as { sent: boolean; blocked: string; request: { body: unknown } };
    expect(out.sent).toBe(false);
    expect(out.blocked).toBe('dry_run');
    expect(writes(calls)).toHaveLength(0);
    expect(bodyOf(out.request.body).MaskConfig).toEqual({ Enable: 0 });
  });

  it('sends a safe setting without any extra acknowledgement', async () => {
    const calls = stub({ 'SystemConfig/MaskConfig': { MaskConfig: { Enable: 1 } } });
    const out = (await runTool('hca_write', {
      action: 'setting_set',
      setting: 'mask_config',
      fields: { Enable: false },
      confirmed: true,
      dry_run: false,
    }, ctxFor())) as { sent: boolean };
    expect(out.sent).toBe(true);
    const sent = writes(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('SystemConfig/MaskConfig');
    expect(sent[0].url).toContain('MT=PUT');
    expect(JSON.parse(sent[0].body)).toEqual({ MaskConfig: { Enable: 0 } });
  });

  it('wraps a flat record under the write wrapper (MultiLogin)', async () => {
    const calls = stub({ 'SystemConfig/MultiLogin': { MultiLoginConfig: 1 } });
    const out = (await runTool('hca_write', {
      action: 'setting_set',
      setting: 'multi_login',
      fields: { MultiLoginConfig: 0 },
      confirmed: true,
      dry_run: false,
    }, ctxFor())) as { sent: boolean };
    expect(out.sent).toBe(true);
    expect(JSON.parse(writes(calls)[0].body)).toEqual({ SysRequest: { MultiLoginConfig: 0 } });
  });

  it('blocks a dangerous setting until the user approves it with the exact phrase', async () => {
    const calls = stub({ 'Storage/ObjectDiskConfig': { ObjectDiskConfig: OBJECT_DISK } });
    const out = (await runTool('hca_write', {
      action: 'setting_set',
      setting: 'object_disk_config',
      fields: { EnableCover: true },
      confirmed: true,
      dry_run: false,
    }, ctxFor())) as { sent: boolean; blocked: string; requiresUserConfirmation: { phrase: string } };
    expect(out.sent).toBe(false);
    expect(out.blocked).toBe('user_ack_required');
    expect(out.requiresUserConfirmation.phrase).toBe('CAMBIA object_disk_config');
    expect(writes(calls)).toHaveLength(0);
  });

  it('keeps blocking when the phrase is not the one printed', async () => {
    const calls = stub({ 'Storage/ObjectDiskConfig': { ObjectDiskConfig: OBJECT_DISK } });
    const out = (await runTool('hca_write', {
      action: 'setting_set',
      setting: 'object_disk_config',
      fields: { EnableCover: true },
      confirmed: true,
      dry_run: false,
      danger_ack: 'sí, dale',
    }, ctxFor())) as { sent: boolean; blocked: string };
    expect(out.sent).toBe(false);
    expect(out.blocked).toBe('user_ack_required');
    expect(writes(calls)).toHaveLength(0);
  });

  it('sends the whole record back, patched, once the phrase matches', async () => {
    const calls = stub({ 'Storage/ObjectDiskConfig': { ObjectDiskConfig: OBJECT_DISK } });
    const out = (await runTool('hca_write', {
      action: 'setting_set',
      setting: 'object_disk_config',
      fields: { EnableCover: true },
      confirmed: true,
      dry_run: false,
      danger_ack: 'CAMBIA object_disk_config',
    }, ctxFor())) as { sent: boolean; danger: { acknowledged: boolean } };
    expect(out.sent).toBe(true);
    expect(out.danger.acknowledged).toBe(true);
    const sent = writes(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('Storage/ObjectDiskConfig');
    expect(sent[0].url).toContain('MT=POST');
    const body = JSON.parse(sent[0].body) as { ObjectDiskConfig: Record<string, unknown> };
    expect(body.ObjectDiskConfig.EnableCover).toBe(1);
    // untouched: everything the GET returned that is not curated
    expect(body.ObjectDiskConfig.DiskPartition).toBe('C:\\');
    expect(body.ObjectDiskConfig.DiskType).toBe(1);
    expect(body.ObjectDiskConfig.LimitSpace).toBe(5);
    expect(body.ObjectDiskConfig.EnableLimitSpace).toBe(0);
  });

  it('never sends a field the GET did not return as part of the record', async () => {
    const calls = stub({ 'SystemConfig/SystemProperties': { SystemProperties: { SystemName: 'HikCentral Professional', NameConfiged: 0, SystemGUID: 'ABC' } } });
    await runTool('hca_write', {
      action: 'setting_set',
      setting: 'system_properties',
      fields: { SystemName: 'Lab' },
      confirmed: true,
      dry_run: false,
    }, ctxFor());
    const body = JSON.parse(writes(calls)[0].body) as { SystemProperties: Record<string, unknown> };
    expect(body.SystemProperties.SystemName).toBe('Lab');
    expect(body.SystemProperties.SystemGUID).toBe('ABC');
    expect(body.SystemProperties.NameConfiged).toBe(0);
  });
});

describe('hca_write record_sync', () => {
  it('needs the user phrase, because it pushes the plan to the devices', async () => {
    const calls = stub({});
    const out = (await runTool('hca_write', {
      action: 'record_sync',
      cameraElementIds: [322],
      confirmed: true,
      dry_run: false,
    }, ctxFor())) as { sent: boolean; blocked: string; requiresUserConfirmation: { phrase: string } };
    expect(out.sent).toBe(false);
    expect(out.blocked).toBe('user_ack_required');
    expect(out.requiresUserConfirmation.phrase).toBe('CAMBIA record_sync');
    expect(writes(calls)).toHaveLength(0);
  });

  it('sends the id list as the string the web client uses', async () => {
    const calls = stub({});
    const out = (await runTool('hca_write', {
      action: 'record_sync',
      cameraElementIds: [322, 323],
      confirmed: true,
      dry_run: false,
      danger_ack: 'CAMBIA record_sync',
    }, ctxFor())) as { sent: boolean };
    expect(out.sent).toBe(true);
    const sent = writes(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('BaseVideo/V0/RecordSetting/Rule/SyncDeviceRecordings');
    expect(sent[0].url).toContain('MT=POST');
    expect(JSON.parse(sent[0].body)).toEqual({ SyncDeviceRecordingRequest: { CameraElementIDs: '322,323' } });
  });

  it('refuses without camera ids', async () => {
    stub({});
    await expect(runTool('hca_write', { action: 'record_sync', confirmed: true, dry_run: false, danger_ack: 'CAMBIA record_sync' }, ctxFor()))
      .rejects.toThrow();
  });
});
