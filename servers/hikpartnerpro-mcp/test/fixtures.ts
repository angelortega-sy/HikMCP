// Shapes captured from the live HPP gateway (V2.15.500). These are the ONLY
// source of truth: the third-party docs contradict the gateway on 7 points.
export const TOKEN_DATA = {
  accessToken: 'tok-abc',
  // Relative, not a fixed date: `hpp_whoami` reports validity against the real
  // clock, so a hardcoded expiry would silently rot into "expired" assertions.
  expireTime: Date.now() + 7 * 24 * 60 * 60 * 1000,
  areaDomain: 'https://apiius.hik-partner.com',
};

export const SITE_SEARCH_DATA = {
  page: 1, pageSize: 2, total: 1, totalPage: 1,
  rows: [{ siteID: '8a748950a0c82d9a01a0ee2138b63739', siteName: 'mcp-lab', timeZone: 'America/Mexico_City' }],
};

export const DEVICE_LIST_DATA = {
  page: 1, pageSize: 50, total: 1, totalPage: 1,
  rows: [{
    id: 'dev-1', deviceName: 'grabador-lab', deviceSerial: 'GR7399999',
    deviceOnlineStatus: 1, deviceVersion: 'V4.90.310 build 260128',
    deviceCategory: 'NVR', deviceType: 'DS-7616NXI-K2/16P/VPro', deviceSubCategory: 'NVR',
    isSubscribed: 1, deviceAddTime: '2026-01-01 10:00:00',
    siteID: '8a748950a0c82d9a01a0ee2138b63739', siteName: 'mcp-lab', deviceShareFlag: 0,
  }],
};

// device/camera/list returns a FLAT ARRAY, not rows/total. Do not "fix" this.
export const CAMERA_LIST_DATA = [
  { deviceSerial: 'GR7399999', ipcSerial: 'IPC0001', channelNo: 1, deviceName: 'grabador-lab', channelName: 'Cam-01', status: 1, isShared: 0, isEncrypt: 1, videoLevel: 0, relatedIpc: 0 },
  { deviceSerial: 'GR7399999', ipcSerial: 'IPC0002', channelNo: 2, deviceName: 'grabador-lab', channelName: 'Cam-02', status: 1, isShared: 0, isEncrypt: 0, videoLevel: 0, relatedIpc: 0 },
];

export const DEVICE_INFO_DATA = {
  ...DEVICE_LIST_DATA.rows[0],
  deviceModel: 'DS-7616NXI-K2/16P/VPro',
  upgradeState: 'idle', upgradeProgress: 0, latestVersion: 'V4.90.310',
};

// site_health aggregation: 2 sites, every status bucket (1 online, 0 offline,
// 2 unknown, missing field -> unknown per repo rule).
export const HEALTH_LIST_DATA = {
  page: 1, pageSize: 100, total: 4, totalPage: 1,
  rows: [
    { deviceSerial: 'ON0000001', deviceOnlineStatus: 1, siteID: 'site-a', siteName: 'taller' },
    { deviceSerial: 'OFF000001', deviceOnlineStatus: 0, siteID: 'site-a', siteName: 'taller' },
    { deviceSerial: 'UNK000001', deviceOnlineStatus: 2, siteID: 'site-b', siteName: 'oficina' },
    { deviceSerial: 'MIS000001', siteID: 'site-b', siteName: 'oficina' },
  ],
};
