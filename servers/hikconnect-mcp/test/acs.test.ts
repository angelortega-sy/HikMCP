// Contratos de las tools ACS de Hik-Connect for Teams.
// Los bodies son LITERALES de la guia OpenAPI V2.15.500 (seccion de cada
// ruta): si la guia cambia, este test es el que falla, y por eso los bodies
// se comparan enteros y no "aproximadamente".
import { describe, expect, it } from 'vitest';
import { createHkcClient } from '@hikmcp/shared';
import { runTool } from '../src/tools.js';
import { BASE, fakeFetch } from './fixtures.js';

const CONFIG = { appKey: 'ak', secretKey: 'sk', areaDomain: BASE };

function clientWith(routes: Record<string, unknown>, calls: { url: string; init?: RequestInit }[] = []) {
  return createHkcClient(CONFIG, fakeFetch(routes, calls), () => Date.now(), 0);
}

const bodyOf = (call: { init?: RequestInit }): Record<string, unknown> =>
  JSON.parse(String(call.init?.body ?? '{}')) as Record<string, unknown>;

const lastCall = (calls: { url: string; init?: RequestInit }[]) => calls[calls.length - 1];

// Respuestas con la forma REAL de la plataforma: unas envuelven la coleccion
// en un nodo (accessLevelResponse) y otras la dejan en la raiz.
const LEVELS_DATA = {
  accessLevelResponse: {
    pageIndex: 1,
    pageSize: 20,
    totalNum: 2,
    accessLevelList: [
      { id: 'al-1', name: 'Personal', remark: '', timeSchedule: { id: 'tpl-1' } },
      { id: 'al-2', name: 'Directivos', remark: '', timeSchedule: { id: 'tpl-2' } },
    ],
  },
};

const TEMPLATES_DATA = {
  templateResponse: {
    pageIndex: 1,
    pageSize: 20,
    totalNum: 1,
    templateList: [{ id: 'tpl-1', name: 'Laborables', remark: '' }],
  },
};

const PERSON_LIST_DATA = {
  pageIndex: 1,
  pageSize: 10,
  totalCount: 1,
  personList: [{ personId: 'p-1', firstName: 'Ana', lastName: 'Diaz' }],
};

const SWIPE_DATA = {
  pageIndex: 1,
  pageSize: 20,
  totalCount: 1,
  certificateRecordList: [{ id: 'r-1', cardNumber: '0001', elementID: 'door-1' }],
};

const DOOR_DATA = {
  pageIndex: 1,
  pageSize: 10,
  totalCount: 1,
  door: [{ id: 'door-1', name: 'Puerta principal', areaID: 'area-1' }],
};

const TEMPAUTH_DATA = {
  pageNum: 0,
  pageSize: 0,
  tempAuthList: [{ id: 'ta-1', name: 'Visita', openCount: 3 }],
};

describe('hkc_acs_access', () => {
  it('lists access levels with the page INSIDE accessLevelSearchRequest', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acspm/v1/accesslevel/list': LEVELS_DATA }, calls);
    const out = await runTool('hkc_acs_access', { action: 'levels', accessLevelName: 'Personal' }, { client }) as Record<string, unknown>;
    expect(bodyOf(lastCall(calls))).toEqual({
      accessLevelSearchRequest: {
        pageIndex: 1,
        pageSize: 50,
        searchCriteria: { accessLevelName: 'Personal', associateResInfoList: [] },
      },
    });
    expect(out.total).toBe(2);
    expect(out.returned).toBe(2);
    expect(out.access_levels).toHaveLength(2);
  });

  it('finds the collection even when the platform wraps it in a node', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acspm/v1/template/list': TEMPLATES_DATA }, calls);
    const out = await runTool('hkc_acs_access', { action: 'templates' }, { client }) as Record<string, unknown>;
    expect(bodyOf(lastCall(calls))).toEqual({ pageIndex: 1, pageSize: 50 });
    expect(out.templates).toHaveLength(1);
    expect(out.total).toBe(1);
  });

  it('creates an access level with the guide body', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acspm/v1/access/level/add': {} }, calls);
    const out = await runTool('hkc_acs_access', {
      action: 'level_add', name: 'Personal', remark: 'planta', timeScheduleId: 'tpl-1', resourceIds: ['res-1'],
      confirmed: true, dry_run: false,
    }, { client }) as Record<string, unknown>;
    expect(bodyOf(lastCall(calls))).toEqual({
      accessLevel: {
        name: 'Personal',
        remark: 'planta',
        timeSchedule: { id: 'tpl-1' },
        associateResList: [{ id: 'res-1' }],
      },
    });
    expect(out.applied).toBe(true);
  });

  it('updates with the id inside accessLevel', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acspm/v1/access/level/update': {} }, calls);
    await runTool('hkc_acs_access', { action: 'level_update', id: 'al-1', name: 'Nuevo', confirmed: true, dry_run: false }, { client });
    expect(bodyOf(lastCall(calls))).toEqual({
      accessLevel: { id: 'al-1', name: 'Nuevo', remark: '', timeSchedule: { id: '' }, associateResList: [] },
    });
  });

  it('deletes with accessLevelIdList', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acspm/v1/access/level/delete': {} }, calls);
    await runTool('hkc_acs_access', { action: 'level_delete', accessLevelIds: ['al-1', 'al-2'], confirmed: true, dry_run: false }, { client });
    expect(bodyOf(lastCall(calls))).toEqual({ accessLevelIdList: ['al-1', 'al-2'] });
  });

  it('adds resources to a level with associateResList', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acspm/v1/access/level/al-1/res/add': {} }, calls);
    await runTool('hkc_acs_access', { action: 'level_resources_add', id: 'al-1', resourceIds: ['res-1'], confirmed: true, dry_run: false }, { client });
    expect(lastCall(calls).url).toContain('/api/hccgw/acspm/v1/access/level/al-1/res/add');
    expect(bodyOf(lastCall(calls))).toEqual({ associateResList: [{ id: 'res-1' }] });
  });

  it('associates people with personList', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acspm/v1/accesslevel/person/add': {} }, calls);
    await runTool('hkc_acs_access', {
      action: 'level_persons_add', personIds: ['p-1'], accessLevelIds: ['al-1'], confirmed: true, dry_run: false,
    }, { client });
    expect(bodyOf(lastCall(calls))).toEqual({
      personList: [{ personId: 'p-1', accessLevelIdList: ['al-1'] }],
    });
  });

  it('refuses a write without confirmed and never touches the network', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acspm/v1/access/level/add': {} }, calls);
    const before = calls.length;
    await expect(runTool('hkc_acs_access', { action: 'level_add', name: 'X' }, { client })).rejects.toThrow(/confirmed/);
    expect(calls.length).toBe(before);
  });

  it('refuses a write when the server runs READONLY', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acspm/v1/access/level/add': {} }, calls);
    await expect(runTool('hkc_acs_access', { action: 'level_add', name: 'X', confirmed: true }, { client, readOnly: true }))
      .rejects.toThrow(/READONLY/);
  });

  it('sends nothing by default: dry_run returns the body', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acspm/v1/access/level/add': {} }, calls);
    const before = calls.length;
    const out = await runTool('hkc_acs_access', { action: 'level_add', name: 'X', confirmed: true }, { client }) as Record<string, unknown>;
    expect(out.dry_run).toBe(true);
    expect(calls.length).toBe(before);
  });
});

describe('hkc_acs_persons', () => {
  it('lists people with the NESTED filter of the guide', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/person/v1/persons/list': PERSON_LIST_DATA }, calls);
    const out = await runTool('hkc_acs_persons', { action: 'list', name: 'Ana' }, { client }) as Record<string, unknown>;
    expect(bodyOf(lastCall(calls))).toEqual({
      pageIndex: 1, pageSize: 50, filter: { name: 'Ana' },
    });
    expect(out.persons).toHaveLength(1);
  });

  it('reads one person', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/person/v1/persons/get': { personId: 'p-1' } }, calls);
    await runTool('hkc_acs_persons', { action: 'get', personId: 'p-1' }, { client });
    expect(bodyOf(lastCall(calls))).toEqual({ personId: 'p-1' });
  });

  it('asks for a dynamic QR with clientLocalTime and no Z', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/person/v1/persons/qrcode': { qrCode: 'x' } }, calls);
    await runTool('hkc_acs_persons', { action: 'qrcode', personId: 'p-1' }, { client });
    const body = bodyOf(lastCall(calls));
    expect(body.personId).toBe('p-1');
    // Offset numerico, nunca "Z": la plataforma compara con su reloj.
    expect(String(body.clientLocalTime)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  });

  it('creates a person with the guide body, aceessLevelList with the double "e"', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/person/v1/persons/quick/add': {} }, calls);
    await runTool('hkc_acs_persons', {
      action: 'quick_add', firstName: 'Ana', lastName: 'Diaz', gender: 1, phone: '555',
      accessLevelIds: ['al-1'], personCode: 'C1', confirmed: true, dry_run: false,
    }, { client });
    const body = bodyOf(lastCall(calls));
    expect(body.personInfo).toEqual({
      firstName: 'Ana', lastName: 'Diaz', gender: 1, phone: '555', personCode: 'C1',
    });
    expect(body.aceessLevelList).toEqual(['al-1']);
  });

  it('deletes a person by id', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/person/v1/persons/delete': {} }, calls);
    await runTool('hkc_acs_persons', { action: 'delete', personId: 'p-1', confirmed: true, dry_run: false }, { client });
    expect(bodyOf(lastCall(calls))).toEqual({ personId: 'p-1' });
  });

  it('creates a department', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/person/v1/groups/add': {} }, calls);
    await runTool('hkc_acs_persons', { action: 'group_add', groupName: 'Finanzas', description: 'Dpto', confirmed: true, dry_run: false }, { client });
    expect(bodyOf(lastCall(calls))).toEqual({ description: 'Dpto', groupName: 'Finanzas' });
  });
});

describe('hkc_acs_events', () => {
  it('searches swipes with the nested searchCriteria', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acs/v1/event/certificaterecords/search': SWIPE_DATA }, calls);
    const out = await runTool('hkc_acs_events', {
      action: 'swipes', beginTime: '2026-10-01T00:00:00+08:00', endTime: '2026-10-21T23:59:59+08:00', personName: 'Ana',
    }, { client }) as Record<string, unknown>;
    expect(bodyOf(lastCall(calls))).toEqual({
      pageIndex: 1,
      pageSize: 50,
      searchCriteria: {
        beginTime: '2026-10-01T00:00:00+08:00',
        endTime: '2026-10-21T23:59:59+08:00',
        type: 0, swipeAuthResult: 0, searchType: 0, temperatureStatus: 0, maskStatus: 0,
        personCondition: { personName: 'Ana' },
      },
    });
    expect(out.swipes).toHaveLength(1);
  });

  it('lists the doors of an area with includeSubArea as a string', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/resource/v1/areas/doors/get': DOOR_DATA }, calls);
    const out = await runTool('hkc_acs_events', { action: 'doors' }, { client }) as Record<string, unknown>;
    expect(bodyOf(lastCall(calls))).toEqual({
      pageIndex: 1, pageSize: 50, filter: { areaID: '-1', includeSubArea: '1' },
    });
    expect(out.doors).toHaveLength(1);
  });

  it('lists temporary passes with pageNum (not pageIndex)', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/vims/v1/tempauth/list': TEMPAUTH_DATA }, calls);
    const out = await runTool('hkc_acs_events', { action: 'tempauth_list' }, { client }) as Record<string, unknown>;
    const body = bodyOf(lastCall(calls));
    expect(body.pageNum).toBe(1);
    expect(body.pageSize).toBe(50);
    expect(body.pageIndex).toBeUndefined();
    expect(body.searchRequest).toEqual({ filter: { name: '' } });
    expect(out.total).toBeNull();
  });

  it('opens a door remotely with the remoteControl body', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/acs/v1/remote/control': {} }, calls);
    await runTool('hkc_acs_events', { action: 'remote_control', actionType: 1, confirmed: true, dry_run: false }, { client });
    expect(bodyOf(lastCall(calls))).toEqual({
      remoteControl: { actionType: 1, elementlist: [], direction: 0, areaId: '', depthTraversal: 0 },
    });
  });

  it('refuses the remote control without confirmed', async () => {
    const client = clientWith({ '/api/hccgw/acs/v1/remote/control': {} }, []);
    await expect(runTool('hkc_acs_events', { action: 'remote_control' }, { client })).rejects.toThrow(/confirmed/);
  });
});

describe('hkc_acs_vehicles', () => {
  it('lists the vehicles of an area', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({
      '/api/hccgw/resource/v1/areas/vehicles/get': { pageIndex: 1, pageSize: 10, totalCount: 1, vehicle: [{ id: 'v-1', licensePlateNo: 'ABC' }] },
    }, calls);
    const out = await runTool('hkc_acs_vehicles', { action: 'list' }, { client }) as Record<string, unknown>;
    expect(bodyOf(lastCall(calls))).toEqual({
      pageIndex: 1, pageSize: 50, filter: { areaID: '-1', includeSubArea: '1', vehicleID: [] },
    });
    expect(out.total).toBe(1);
  });

  it('adds a vehicle with the guide body', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/resource/v1/areas/vehicles/add': {} }, calls);
    await runTool('hkc_acs_vehicles', {
      action: 'add', areaId: 'area-1', licensePlateNo: 'ABC', driverFirstName: 'Ana', driverLastName: 'Diaz',
      confirmed: true, dry_run: false,
    }, { client, });
    const body = bodyOf(lastCall(calls));
    expect(body.areaId).toBe('area-1');
    expect(body.licensePlateNo).toBe('ABC');
  });

  it('deletes drivers in batch with driverIdList', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const client = clientWith({ '/api/hccgw/vehicle/v1/driver/batchdel': {} }, calls);
    await runTool('hkc_acs_vehicles', { action: 'driver_delete', driverIds: ['d-1'], confirmed: true, dry_run: false }, { client });
    expect(bodyOf(lastCall(calls))).toEqual({ driverIdList: ['d-1'] });
  });
});
