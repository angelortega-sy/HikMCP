import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BbConfig } from '@hikmcp/shared';
import { runTool, type RunContext } from '../src/tools.js';

// hca_write ntp_update: read-modify-write of Data.NTPSettings. Nothing here
// touches the network: fetch is stubbed and every test asserts what was (or
// was not) sent. The server validates the whole record, so the PUT must carry
// it back wrapped in the same key the GET returns.

interface Call { url: string; body: string }

const NTP = {
  Enable: 1,
  TimeSyncMode: 2,
  NTPServerAddress: '',
  NTPServerPort: 123,
  SynchronizationIntervaTime: 60,
  LocalSyncToAllManagerDevice: 0,
  CurrentTimeZone: 'Asia/shanghai',
  LocalTime: '2026-12-11 10:00:00',
};

function stub() {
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
    } else if (call.url.includes('SystemConfig/NTPSettings') && call.url.includes('MT=GET')) {
      payload = { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: { NTPSettings: { ...NTP } } } };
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
  const host = `ntp-${hostSeq}.test`;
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

describe('hca_write ntp_update', () => {
  it('asks for confirmation first and sends nothing', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'ntp_update', ntpServerAddress: '10.0.0.5' }, ctxFor())) as { sent: boolean; blocked: string };
    expect(out.sent).toBe(false);
    expect(out.blocked).toBe('not_confirmed');
    // Reads may happen to build the read-modify-write preview; no write may be sent.
    expect(writes(calls)).toHaveLength(0);
  });

  it('previews on a dry run without sending the PUT', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'ntp_update', ntpServerAddress: '10.0.0.5', confirmed: true }, ctxFor())) as {
      sent: boolean;
      blocked: string;
      request: { body: unknown };
      context: { diff: Record<string, unknown> };
    };
    expect(out.sent).toBe(false);
    expect(out.blocked).toBe('dry_run');
    expect(writes(calls)).toHaveLength(0);
    const preview = bodyOf(out.request.body).NTPSettings as Record<string, unknown>;
    expect(preview.NTPServerAddress).toBe('10.0.0.5');
    // the diff must show the change without depending on the key spelling
    expect(JSON.stringify(out.context.diff)).toContain('10.0.0.5');
  });

  it('sends the whole record wrapped in NTPSettings and leaves the rest untouched', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', {
      action: 'ntp_update',
      ntpServerAddress: '10.0.0.5',
      ntpServerPort: 124,
      ntpSyncIntervalMinutes: 30,
      confirmed: true,
      dry_run: false,
    }, ctxFor())) as { sent: boolean };
    expect(out.sent).toBe(true);
    const sent = writes(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('SystemConfig/NTPSettings');
    expect(sent[0].url).toContain('MT=PUT');
    const body = JSON.parse(sent[0].body) as { NTPSettings: Record<string, unknown> };
    expect(body.NTPSettings.NTPServerAddress).toBe('10.0.0.5');
    expect(body.NTPSettings.NTPServerPort).toBe(124);
    expect(body.NTPSettings.SynchronizationIntervaTime).toBe(30);
    // untouched: the undocumented TimeSyncMode enum and the read-only fields
    expect(body.NTPSettings.TimeSyncMode).toBe(2);
    expect(body.NTPSettings.Enable).toBe(1);
    expect(body.NTPSettings.CurrentTimeZone).toBe('Asia/shanghai');
  });

  it('maps ntpEnable to the 0/1 flag', async () => {
    const calls = stub();
    await runTool('hca_write', { action: 'ntp_update', ntpEnable: false, confirmed: true, dry_run: false }, ctxFor());
    const body = JSON.parse(writes(calls)[0].body) as { NTPSettings: Record<string, unknown> };
    expect(body.NTPSettings.Enable).toBe(0);
  });

  it('refuses when no field is given', async () => {
    stub();
    await expect(runTool('hca_write', { action: 'ntp_update', confirmed: true, dry_run: false }, ctxFor()))
      .rejects.toThrow(/al menos un campo/);
  });
});
