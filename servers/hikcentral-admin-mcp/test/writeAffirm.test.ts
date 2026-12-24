import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BbConfig } from '@hikmcp/shared';
import { runTool, type RunContext } from '../src/tools.js';

// hca_write alarm_affirm: read-modify-write of the alarm record. The Affirm
// body was captured from the web client: the server validates the whole alarm
// record, so the item read from AlarmLog/Sort is mapped (Guid -> AlarmGUID)
// and sent back inside AlarmAffirm.AlarmLogList.AlarmLog. Nothing here touches
// the network: fetch is stubbed and every test asserts what was (or was not) sent.

interface Call { url: string; body: string }

const GUID = 'BBC3085A1BA44BFD94820BBD1F8CDF4D';

function alarmItem(affirmed = 0, guid = GUID): Record<string, unknown> {
  return {
    Guid: guid,
    AlarmState: 0,
    IsPushAlarm: 1,
    LogTime: {
      StartTime: '2026-11-27 05:48:49',
      EndTime: '2026-11-27 05:49:04',
      StartTimeLocal: '2026-11-26T23:48:49-06:00',
      EndTimeLocal: '2026-11-26T23:49:04-06:00',
    },
    AlarmConfigInfo: { ID: 8, Name: 'All Sources - Intrusion', Description: '', ConfigColor: '#ff0000' },
    AlarmPriority: { ID: 1, Level: 1, LevelName: '', Color: '#fa3239' },
    MarkStatus: 0,
    EventSourceList: [
      {
        EventKey: {
          SourceType: 1001,
          SourceLogicalID: 329,
          SourcePhysicalID: 248,
          EventType: 10103,
          EventTypeName: 'Intrusion',
          SiteID: 0,
          SourceSubType: -1,
        },
        AreaInfo: { AreaID: 16, AreaName: '192.168.10.164' },
        DeviceInfo: { ID: 47, Name: '192.168.10.164', Category: 2001, SubCategory: 3 },
        SourceInfo: { MainCategoryType: 1, SubCategoryType: 1, SourceName: 'IPCamera 15' },
      },
    ],
    AlarmAffirmInfo: {
      IsAffirmed: affirmed,
      ...(affirmed ? { AffirmTime: '2026-12-11T08:59:19-06:00', AffirmUserID: 1, AffirmUserName: 'admin' } : {}),
      AlarmCategory: { ID: 0, CategoryName: '', CategoryNum: 0 },
    },
  };
}

function stub(alarm: Record<string, unknown> = alarmItem()) {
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
    } else if (call.url.includes('AlarmLog/Sort') && call.url.includes('MT=GET')) {
      payload = { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: { ResponseAlarmLogList: { AlarmLogList: [alarm], PageIndex: 1, PageSize: 100 } } } };
    } else if (call.url.includes('MT=')) {
      // any real write that got this far
      payload = { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: {} } };
    }
    return new Response(JSON.stringify(payload), { status: 200, headers });
  });
  return calls;
}

let hostSeq = 0;
const ctxFor = (): RunContext => {
  hostSeq += 1;
  const host = `affirm-${hostSeq}.test`;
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

describe('hca_write alarm_affirm', () => {
  it('asks for confirmation first and sends nothing', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'alarm_affirm', alarmGuid: GUID }, ctxFor())) as { sent: boolean; blocked: string };
    expect(out.sent).toBe(false);
    expect(out.blocked).toBe('not_confirmed');
    // Reads may happen to build the read-modify-write preview; no write may be sent.
    expect(writes(calls)).toHaveLength(0);
  });

  it('previews the Affirm body on a dry run without sending it', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'alarm_affirm', alarmGuid: GUID, affirmContent: 'revisado', confirmed: true }, ctxFor())) as {
      sent: boolean;
      blocked: string;
      request: { body: unknown };
    };
    expect(out.sent).toBe(false);
    expect(out.blocked).toBe('dry_run');
    expect(writes(calls)).toHaveLength(0);
    const affirm = bodyOf(out.request.body).AlarmAffirm as Record<string, unknown>;
    const alarm = (affirm.AlarmLogList as { AlarmLog: Array<Record<string, unknown>> }).AlarmLog[0];
    expect(alarm.AlarmGUID).toBe(GUID);
    expect(affirm.AffirmContent).toBe('revisado');
  });

  it('sends the whole alarm record mapped into the Affirm wrapper', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'alarm_affirm', alarmGuid: GUID, confirmed: true, dry_run: false }, ctxFor())) as { sent: boolean };
    expect(out.sent).toBe(true);
    const sent = writes(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('AlarmLog/Affirm');
    expect(sent[0].url).toContain('MT=PUT');
    const affirm = (JSON.parse(sent[0].body) as { AlarmAffirm: Record<string, unknown> }).AlarmAffirm;
    expect(affirm.AlarmPriorityID).toBe(0);
    expect(affirm.AlarmCategoryID).toBe(0);
    expect(affirm.AffirmContent).toBe('');
    const alarm = (affirm.AlarmLogList as { AlarmLog: Array<Record<string, unknown>> }).AlarmLog[0];
    expect(alarm.AlarmGUID).toBe(GUID);
    expect(alarm.AlarmConfigID).toBe(8);
    expect(alarm.AlarmConfigName).toBe('All Sources - Intrusion');
    expect(alarm.SourceType).toBe(1001);
    expect(alarm.SourceLogicalID).toBe(329);
    // no category on the alarm: the web client sends "--"
    expect(alarm.CategoryName).toBe('--');
    expect(alarm.AlarmPriorityID).toBe(1);
    expect(alarm.PriorityLevel).toBe(1);
    expect(alarm.PriorityColor).toBe('#fa3239');
    expect(alarm.SourceName).toBe('IPCamera 15');
    expect(alarm.LogTime).toEqual({
      StartTime: '2026-11-27 05:48:49',
      EndTime: '2026-11-27 05:49:04',
      StartTimeLocal: '2026-11-26T23:48:49-06:00',
      EndTimeLocal: '2026-11-26T23:49:04-06:00',
    });
  });

  it('refuses an alarm that is already acknowledged', async () => {
    const calls = stub(alarmItem(1));
    await expect(
      runTool('hca_write', { action: 'alarm_affirm', alarmGuid: GUID, confirmed: true, dry_run: false }, ctxFor()),
    ).rejects.toThrow(/ya está reconocida/);
    expect(writes(calls)).toHaveLength(0);
  });

  it('needs the alarm GUID', async () => {
    const calls = stub();
    await expect(
      runTool('hca_write', { action: 'alarm_affirm', confirmed: true, dry_run: false }, ctxFor()),
    ).rejects.toThrow(/alarmGuid/);
    expect(writes(calls)).toHaveLength(0);
  });

  it('fails when the alarm is not in the window', async () => {
    const calls = stub(alarmItem(0, 'OTHER-GUID'));
    await expect(
      runTool('hca_write', { action: 'alarm_affirm', alarmGuid: GUID, confirmed: true, dry_run: false }, ctxFor()),
    ).rejects.toThrow(/No se encontró la alarma/);
    expect(writes(calls)).toHaveLength(0);
  });
});
