import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';
import type { HcConfig, HcProfile } from '@hikmcp/shared';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost, hcPostPaged } from '@hikmcp/shared';

const dummyCfg: HcConfig = { host: 'dummy', appKey: 'k', appSecret: 's' };
const profiles: HcProfile[] = [
  { ...dummyCfg, name: 'default' },
  { host: 'lab-host', appKey: 'k2', appSecret: 's2', name: 'lab' },
];

const doorArgs = { doorIndexCodes: ['d1'], controlType: 2, controlDirection: 0, confirmed: true, dry_run: true };
const alarmArgs = { ruleIndexCodes: '1', description: 'drill', alarmPriority: 1, triggerPopupWindows: 0, confirmed: true, dry_run: true };

describe('door tools', () => {
  it('hc_door_list pages /api/resource/v1/acsDoor/acsDoorList', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([{ doorIndexCode: 'd1' }]);
    expect(await runTool('hc_door_list', { pageNo: 1, pageSize: 5 }, dummyCfg)).toEqual([{ doorIndexCode: 'd1' }]);
    expect(vi.mocked(hcPostPaged).mock.calls[0][1]).toBe('/api/resource/v1/acsDoor/acsDoorList');
  });
  it('hc_door_control dry_run returns path+body with zero traffic', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const out = await runTool('hc_door_control', doorArgs, dummyCfg) as { dry_run: boolean; path: string; body: unknown };
    expect(out).toEqual({ dry_run: true, path: '/api/acs/v1/door/doControl', body: { doorIndexCodes: ['d1'], controlType: 2, controlDirection: 0 } });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('hc_door_control refuses without confirmed and caps at 10 doors', async () => {
    await expect(runTool('hc_door_control', { ...doorArgs, confirmed: false }, dummyCfg)).rejects.toThrow(/confirmed/);
    await expect(runTool('hc_door_control', { ...doorArgs, doorIndexCodes: Array.from({ length: 11 }, (_, i) => `d${i}`) }, dummyCfg)).rejects.toThrow();
  });
});

describe('alarm tools', () => {
  it('hc_alarm_trigger dry_run omits empty linkCameraList', async () => {
    const out = await runTool('hc_alarm_trigger', alarmArgs, dummyCfg) as { body: Record<string, unknown> };
    expect(out.body).toEqual({ generalEventRuleIndexCodes: '1', description: 'drill', alarmPriority: 1, triggerPopupWindows: 0 });
  });
  it('hc_alarm_trigger validates priority range and confirmed', async () => {
    await expect(runTool('hc_alarm_trigger', { ...alarmArgs, alarmPriority: 5 }, dummyCfg)).rejects.toThrow();
    await expect(runTool('hc_alarm_trigger', { ...alarmArgs, confirmed: false }, dummyCfg)).rejects.toThrow(/confirmed/);
  });
});

describe('gateway selector', () => {
  it('dispatches to the named profile host', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ version: 'V3' });
    await runTool('hc_version', { gateway: 'lab' }, profiles);
    expect(vi.mocked(hcPost).mock.calls[0][0]).toMatchObject({ host: 'lab-host', name: 'lab' });
  });
  it('unknown gateway names available aliases only', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(runTool('hc_version', { gateway: 'nope' }, profiles)).rejects.toThrow(/Available: default, lab/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('single-config calls keep working (back-compat)', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ version: 'V3' });
    await runTool('hc_version', {}, dummyCfg);
    expect(vi.mocked(hcPost).mock.calls[0][0]).toMatchObject({ host: 'dummy', name: 'default' });
  });
});
