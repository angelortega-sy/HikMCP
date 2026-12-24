import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';
import type { HcConfig } from '@hikmcp/shared';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost } from '@hikmcp/shared';

const dummyCfg: HcConfig = { host: 'dummy', appKey: 'k', appSecret: 's' };
const roCfg: HcConfig = { host: 'dummy', appKey: 'k', appSecret: 's', readOnly: true };

// The shared mock accumulates calls across tests in this file, so read the most
// recent one instead of calls[0].
function lastCall(): [string, Record<string, unknown>] {
  const calls = vi.mocked(hcPost).mock.calls;
  const call = calls[calls.length - 1] as unknown as [unknown, string, Record<string, unknown>];
  return [call[1], call[2]];
}
const page = (rows: unknown[] = []) => ({ total: rows.length, list: rows });

describe('hc_acs_events (gateway access log)', () => {
  it('refuses a swipe query without the doors, because the gateway does', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    await expect(runTool('hc_acs_events', { action: 'swipes', startTime: '2026-10-20 00:00:00', endTime: '2026-10-21 00:00:00', eventType: 197151 }, dummyCfg)).rejects.toThrow(/doorIndexCodes/);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it('refuses a swipe query that cannot narrow anything down', async () => {
    await expect(runTool('hc_acs_events', { action: 'swipes', startTime: '2026-10-20 00:00:00', endTime: '2026-10-21 00:00:00', doorIndexCodes: ['341'] }, dummyCfg)).rejects.toThrow(/eventType/);
  });
  it('posts door/events with the strict gateway window', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce(page([{ personName: 'Tony' }]));
    const out = await runTool('hc_acs_events', { action: 'swipes', startTime: '2026-10-20 00:00:00', endTime: '2026-10-21 00:00:00', doorIndexCodes: ['341'], eventType: 197151, pageSize: 10 }, dummyCfg);
    const [path, body] = lastCall();
    expect(path).toBe('/api/acs/v1/door/events');
    expect(body.startTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(body.doorIndexCodes).toEqual(['341']);
    expect(body.eventType).toBe(197151);
    expect(body.sortField).toBe('SwipeTime');
    expect((out as { count: number }).count).toBe(1);
  });
  it('reads the event picture only with the picUri of a swipe', async () => {
    await expect(runTool('hc_acs_events', { action: 'pictures' }, dummyCfg)).rejects.toThrow(/picUri/);
    vi.mocked(hcPost).mockResolvedValueOnce({ url: 'x' });
    await runTool('hc_acs_events', { action: 'pictures', picUri: '/pic?a' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/acs/v1/event/pictures');
  });
  it('reads the access application result', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce(page([]));
    await runTool('hc_acs_events', { action: 'application_result' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/acs/v1/auth/applicationResult');
  });
});

describe('hc_acs_groups (access levels)', () => {
  it('lists the groups', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce(page([{ privilegeGroupId: '1' }]));
    const out = await runTool('hc_acs_groups', { action: 'list' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/acs/v1/privilege/group');
    expect((out as { count: number }).count).toBe(1);
  });
  it('needs the group id to list its people', async () => {
    await expect(runTool('hc_acs_groups', { action: 'persons' }, dummyCfg)).rejects.toThrow(/privilegeGroupId/);
  });
  it('refuses a write without confirmed and without touching the network', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    await expect(runTool('hc_acs_groups', { action: 'add', privilegeGroupId: 'g1', privilegeGroupName: 'x' }, dummyCfg)).rejects.toThrow(/confirmed:true/);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it('refuses a write in readonly mode', async () => {
    await expect(runTool('hc_acs_groups', { action: 'add', privilegeGroupId: 'g1', privilegeGroupName: 'x', confirmed: true }, roCfg)).rejects.toThrow(/READONLY/);
  });
  it('builds the group body the vendor expects and dry-runs it', async () => {
    const out = await runTool('hc_acs_groups', { action: 'add', privilegeGroupId: 'g1', privilegeGroupName: 'Turno dia', elementIds: ['7'], confirmed: true }, dummyCfg);
    const dry = out as { dry_run: boolean; path: string; body: Record<string, unknown> };
    expect(dry.dry_run).toBe(true);
    expect(dry.path).toBe('/api/acs/v1/privilege/group/add');
    const list = dry.body.list as Record<string, unknown>[];
    expect(list[0].privilegeGroupId).toBe('g1');
    expect(list[0].privilegeGroupName).toBe('Turno dia');
    expect(list[0].ElementList).toEqual([{ ID: '7' }]);
  });
  it('deletes a group with the list envelope', async () => {
    const out = await runTool('hc_acs_groups', { action: 'delete', privilegeGroupId: 'g1', confirmed: true }, dummyCfg);
    const dry = out as { path: string; body: { list: unknown[] } };
    expect(dry.path).toBe('/api/acs/v1/privilege/group/delete');
    expect(dry.body.list).toEqual([{ privilegeGroupId: 'g1' }]);
  });
  it('adds people to a group with the id envelope', async () => {
    const out = await runTool('hc_acs_groups', { action: 'add_persons', privilegeGroupId: 'g1', personIds: ['11'], confirmed: true }, dummyCfg);
    const dry = out as { path: string; body: { list: unknown[] } };
    expect(dry.path).toBe('/api/acs/v1/privilege/group/single/addPersons');
    expect(dry.body.list).toEqual([{ id: '11' }]);
  });
});

describe('hc_acs_persons', () => {
  it('lists people and falls back to the advanced list when filtering', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce(page([]));
    await runTool('hc_acs_persons', { action: 'list' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/resource/v1/person/personList');
    vi.mocked(hcPost).mockResolvedValueOnce(page([]));
    await runTool('hc_acs_persons', { action: 'list', personName: 'Ton' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/resource/v1/person/advance/personList');
  });
  it('reads one person by id or by code', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({});
    await runTool('hc_acs_persons', { action: 'info', personId: '11' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/resource/v1/person/personId/personInfo');
    vi.mocked(hcPost).mockResolvedValueOnce({});
    await runTool('hc_acs_persons', { action: 'info', personCode: 'C1' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/resource/v1/person/personCode/personInfo');
  });
  it('needs the person code to enroll somebody', async () => {
    await expect(runTool('hc_acs_persons', { action: 'add', confirmed: true }, dummyCfg)).rejects.toThrow(/personCode/);
  });
  it('enrolls a person with the vendor body', async () => {
    const out = await runTool('hc_acs_persons', { action: 'add', personCode: 'C1', personGivenName: 'Ana', personFamilyName: 'Ruiz', cards: [{ cardNo: '123' }], confirmed: true }, dummyCfg);
    const dry = out as { path: string; body: Record<string, unknown> };
    expect(dry.path).toBe('/api/resource/v1/person/single/add');
    expect(dry.body.personCode).toBe('C1');
    expect(dry.body.cards).toEqual([{ cardNo: '123' }]);
  });
  it('updates the face and the fingerprints on their own routes', async () => {
    const face = await runTool('hc_acs_persons', { action: 'face', personId: '11', faceData: 'BASE64', confirmed: true }, dummyCfg) as { path: string };
    expect(face.path).toBe('/api/resource/v1/person/face/update');
    const fp = await runTool('hc_acs_persons', { action: 'fingerprint', personId: '11', fingerPrints: [{ fingerPrintData: 'X' }], confirmed: true }, dummyCfg) as { path: string };
    expect(fp.path).toBe('/api/resource/v1/person/fingerPrints/update');
  });
  it('has no delete: the gateway asks for the admin password and that never travels by chat', async () => {
    await expect(runTool('hc_acs_persons', { action: 'delete' } as never, dummyCfg)).rejects.toThrow();
  });
  it('reads the static QR of a card', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({});
    await runTool('hc_acs_persons', { action: 'static_qrcode', cardNo: '123' }, dummyCfg);
    const [path, body] = lastCall();
    expect(path).toBe('/api/resource/v1/person/staticqrcode/get');
    expect(body.data).toEqual({ cardNo: '123' });
  });
});

describe('hc_acs_devices', () => {
  it('lists the ACS devices and the doors', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce(page([]));
    await runTool('hc_acs_devices', { action: 'devices' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/resource/v1/acsDevice/acsDeviceList');
    vi.mocked(hcPost).mockResolvedValueOnce(page([]));
    await runTool('hc_acs_devices', { action: 'doors' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/resource/v1/acsDoor/acsDoorList');
  });
  it('uses the advanced door list only when a region is given: the gateway rejects it otherwise', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce(page([]));
    await runTool('hc_acs_devices', { action: 'doors', regionIndexCode: '15' }, dummyCfg);
    const [path, body] = lastCall();
    expect(path).toBe('/api/resource/v1/acsDoor/advance/acsDoorList');
    expect(body.regionIndexCode).toBe('15');
  });
  it('needs the ids for the detail routes', async () => {
    await expect(runTool('hc_acs_devices', { action: 'device_info' }, dummyCfg)).rejects.toThrow(/acsDevIndexCode/);
    await expect(runTool('hc_acs_devices', { action: 'door_info' }, dummyCfg)).rejects.toThrow(/doorIndexCode/);
    vi.mocked(hcPost).mockResolvedValueOnce({});
    await runTool('hc_acs_devices', { action: 'device_info', acsDevIndexCode: '48' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/resource/v1/acsDevice/indexCode/acsDeviceInfo');
    vi.mocked(hcPost).mockResolvedValueOnce({});
    await runTool('hc_acs_devices', { action: 'door_info', doorIndexCode: '341' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/resource/v1/acsDoor/indexCode/acsDoorInfo');
  });
});

describe('hc_acs_visitors', () => {
  it('lists the visitors with the search criteria', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce(page([]));
    await runTool('hc_acs_visitors', { action: 'visitors', visitorName: 'Ana' }, dummyCfg);
    const [path, body] = lastCall();
    expect(path).toBe('/api/visitor/v1/visitor/visitorinfo');
    expect((body.searchCriteria as Record<string, unknown>).personName).toBe('Ana');
  });
  it('demands the window on the appointments and on the registers', async () => {
    await expect(runTool('hc_acs_visitors', { action: 'appointments' }, dummyCfg)).rejects.toThrow(/appointStartTime/);
    await expect(runTool('hc_acs_visitors', { action: 'registers' }, dummyCfg)).rejects.toThrow(/visitStartTime/);
  });
  it('sends the sort fields the register route insists on', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce(page([]));
    await runTool('hc_acs_visitors', { action: 'registers', visitStartTime: '2026-10-01T00:00:00+00:00', visitEndTime: '2026-10-02T00:00:00+00:00' }, dummyCfg);
    const [path, body] = lastCall();
    expect(path).toBe('/api/visitor/v1/register/getVistorRegisterRecord');
    expect(body.sortField).toBe('visitingTime');
    expect(body.orderType).toBe(0);
  });
  it('does not send a sort field the appointment list rejects', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce(page([]));
    await runTool('hc_acs_visitors', { action: 'appointments', appointStartTime: '2026-10-01T00:00:00+00:00', appointEndTime: '2026-10-02T00:00:00+00:00' }, dummyCfg);
    const [, body] = lastCall();
    expect('sortField' in body).toBe(false);
  });
  it('reads the QR and the group list', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({});
    await runTool('hc_acs_visitors', { action: 'qr', visitorId: '3' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/visitor/v1/visitor/qr/get');
    vi.mocked(hcPost).mockResolvedValueOnce({});
    await runTool('hc_acs_visitors', { action: 'groups' }, dummyCfg);
    const [path, body] = lastCall();
    expect(path).toBe('/api/visitor/v1/visitorgroups');
    expect(body.SearchCriteria).toEqual({ visitorGroupName: '' });
  });
  it('signs a visitor out with the appointment id, not with the visitor id', async () => {
    const out = await runTool('hc_acs_visitors', { action: 'check_out', appointRecordId: '9', confirmed: true }, dummyCfg) as { path: string; body: Record<string, unknown> };
    expect(out.path).toBe('/api/visitor/v1/visitor/out');
    expect(out.body).toEqual({ appointRecordId: '9' });
  });
  it('books an appointment with the visitor info envelope', async () => {
    const out = await runTool('hc_acs_visitors', { action: 'appointment_add', visitStartTime: '2026-10-22T10:00:00+00:00', visitEndTime: '2026-10-22T11:00:00+00:00', visitorGivenName: 'Ana', visitorFamilyName: 'Ruiz', confirmed: true }, dummyCfg) as { path: string; body: Record<string, unknown> };
    expect(out.path).toBe('/api/visitor/v1/appointment');
    const list = out.body.visitorInfoList as { VisitorInfo: Record<string, unknown> }[];
    expect(list[0].VisitorInfo.visitorGivenName).toBe('Ana');
    expect(list[0].VisitorInfo.accessInfo).toEqual({ electrostaticDetectionType: 0, qrCodeValidNum: 0 });
  });
  it('deletes an appointment by its record id', async () => {
    const out = await runTool('hc_acs_visitors', { action: 'appointment_delete', appointRecordId: '9', confirmed: true }, dummyCfg) as { path: string; body: Record<string, unknown> };
    expect(out.path).toBe('/api/visitor/v1/appointment/single/delete');
    expect(out.body).toEqual({ appointRecordId: '9' });
  });
});

describe('hc_acs_vehicles', () => {
  it('needs the vehicle group to list the vehicles', async () => {
    await expect(runTool('hc_acs_vehicles', { action: 'list' }, dummyCfg)).rejects.toThrow(/vehicleGroupIndexCode/);
    vi.mocked(hcPost).mockResolvedValueOnce(page([]));
    await runTool('hc_acs_vehicles', { action: 'list', vehicleGroupIndexCode: 'g1' }, dummyCfg);
    expect(lastCall()[0]).toBe('/api/resource/v1/vehicle/vehicleList');
  });
  it('paginates the blocklist with pageIndex, not pageNo', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce(page([]));
    await runTool('hc_acs_vehicles', { action: 'blocklist', pageIndex: 1, pageSize: 10 }, dummyCfg);
    const [path, body] = lastCall();
    expect(path).toBe('/api/vehicle/v1/vehicle/blocklist/get');
    expect(body.pageIndex).toBe(1);
    expect(body.pageSize).toBe(10);
  });
  it('adds a plate to the blocklist with the plate field', async () => {
    const out = await runTool('hc_acs_vehicles', { action: 'blocklist_add', plateNo: '1234ABC', confirmed: true }, dummyCfg) as { path: string; body: Record<string, unknown> };
    expect(out.path).toBe('/api/vehicle/v1/vehicle/blocklist/add');
    expect(out.body.plateLicense).toBe('1234ABC');
  });
  it('removes plates with the comma separated list', async () => {
    const out = await runTool('hc_acs_vehicles', { action: 'blocklist_delete', vehicleIndexCodes: '1,2,3', confirmed: true }, dummyCfg) as { path: string; body: Record<string, unknown> };
    expect(out.path).toBe('/api/vehicle/v1/vehicle/blocklist/delete');
    expect(out.body).toEqual({ vehicleIndexCodes: '1,2,3' });
  });
});
