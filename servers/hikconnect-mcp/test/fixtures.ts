// Shapes taken from the Hik-Connect for Teams OpenAPI guide V2.15.500 (the
// request/response examples of each section). These are the ONLY source of
// truth for the tests: if a shape changes, the guide changed.
export const BASE = 'https://hkc.test';
export const PLATFORM_DOMAIN = 'https://hkc.platform.test';

export const TOKEN_DATA = {
  accessToken: 'hcc.testtoken',
  // The guide returns epoch SECONDS.
  expireTime: Math.floor(Date.now() / 1000) + 7 * 86400,
  userId: 'c1f0a2b3',
  areaDomain: PLATFORM_DOMAIN,
};

export const SYSTEM_DATA = { systemGUID: '0c1d2e3f-4567-89ab-cdef-0123456789ab' };

export const SERVICE_PACKAGE_DATA = {
  packageType: 'professional',
  totalCount: 3,
  packageList: [{ packageName: 'video', totalCount: 10, usedCount: 4 }],
};

export const AREA_DATA = {
  pageIndex: 1,
  pageSize: 50,
  totalCount: 2,
  area: [
    { id: 'area-root', name: 'Matriz', parentAreaID: '0', existSubArea: true },
    { id: 'area-1', name: 'Sucursal norte', parentAreaID: 'area-root', existSubArea: false },
  ],
};

export const AREA_DETAIL_DATA = {
  area: [
    { id: 'area-1', name: 'Sucursal norte', parentAreaID: 'area-root', existSubArea: false, areaPath: 'area-root->area-1' },
    { id: 'area-nope', name: '', parentAreaID: '0', existSubArea: false, message: 'Area is not exist([id=area-nope]){VMS021101}', errorCode: 'VMS021101' },
  ],
};

export const DEVICE_DATA = {
  pageIndex: 1,
  pageSize: 50,
  totalCount: 1,
  device: [
    {
      id: '85cff214670c4bc69a8d7436fb93576c',
      name: 'Grabador matriz',
      category: 'encodingDevice',
      type: 'NVR',
      serialNo: 'GR7399999',
      version: 'V4.90.310',
      timeZone: 'GMT+08:00',
      onlineStatus: 1,
      addTime: '2026-08-01T10:00:00+08:00',
    },
  ],
};

export const DEVICE_DETAIL_DATA = {
  device: {
    baseInfo: {
      id: '85cff214670c4bc69a8d7436fb93576c',
      name: 'Grabador matriz',
      category: 'encodingDevice',
      serialNo: 'GR7399999',
      version: 'V4.90.310',
      type: 'NVR',
      streamEncryptEnable: false,
      availableCameraChannelNum: 16,
      availableAlarmInputChannelNum: 4,
      availableAlarmOutputChannelNum: 4,
    },
    cameraChannel: [{ id: 'ch1', name: 'Camara 1', no: 1, online: true, area: { id: 'area-1', name: 'Sucursal norte' } }],
    alarmInputChannel: [{ id: 'ai1', name: 'Entrada 1', no: 1, online: true }],
  },
};

export const CAMERA_DATA = {
  pageIndex: 1,
  pageSize: 50,
  totalCount: 1,
  camera: [
    {
      id: 'cam-1',
      name: 'Camara 1',
      abilitySet: '1,21,22,2002,2021',
      // The guide types this as a STRING.
      online: '1',
      area: { id: 'area-1', name: 'Sucursal norte' },
      device: {
        devInfo: { id: '85cff214670c4bc69a8d7436fb93576c', category: 'encodingDevice', serialNo: 'GR7399999', streamSecretKey: '***' },
        channelInfo: { id: 'ch1', no: 1 },
      },
    },
  ],
};

export const LIVE_ADDRESS_DATA = {
  id: '786192075142131712',
  url: 'rtmp://vtmsgpzl.ezvizlife.com:1935/v3/openlive/L26577519_1_2?expire=1733720797',
};

export const RECORD_SEARCH_DATA = {
  pageIndex: 1,
  pageSize: 50,
  recordList: [{ beginTime: '2026-10-12T14:25:00+08:00', endTime: '2026-10-12T14:26:00+08:00', targetType: 0 }],
};

export const ALARM_LOG_DATA = {
  pageIndex: 1,
  pageSize: 50,
  totalCount: 1,
  alarmLogList: [{ id: 'a1', eventType: 'VMD', deviceSerialNo: 'GR7399999' }],
};

export const MQ_MESSAGES_DATA = {
  batchId: 'ebd5a32a518c423f91d4f889a9d5e841',
  remainingNumber: 12,
  list: [{ id: 'e1', eventType: 'VMD', deviceSerialNo: 'GR7399999' }],
};

export const WEBHOOK_CONFIG_DATA = {
  callbackUrl: 'https://ops.example.com/hook',
  retryTimes: 3,
  retryDelay: 1000,
};

export const ISAPI_PASS_DATA = '<?xml version="1.0" encoding="UTF-8" ?><ResponseStatus version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema"><statusCode>1</statusCode></ResponseStatus>';

/** A fetch that answers the token call and then the routes in `routes`. */
export function fakeFetch(routes: Record<string, unknown>, calls: { url: string; init?: RequestInit }[] = []) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const envelope = (data: unknown) => new Response(JSON.stringify({ errorCode: '0', message: 'OK', data }), { status: 200 });
    if (url.endsWith('/api/hccgw/platform/v1/token/get')) return envelope(TOKEN_DATA);
    const key = Object.keys(routes).find((k) => url.endsWith(k));
    if (key) return envelope(routes[key]);
    return new Response(JSON.stringify({ errorCode: 'VMS021101', message: 'not found', data: null }), { status: 200 });
  };
}
