// Measured Bumblebee routes and the exact bodies the HikCentral V3.1.0.0 web
// client sends for them. Everything here was verified with a plain HTTP login
// (no browser): a list route answers code 2 (invalid body) unless the wrapper
// object of the operation is present, so the bodies are part of the contract.

export const R = {
  // public (no session)
  preLogin: 'Platform/V0/PreLogin',

  // navigation / capabilities
  controlItem: 'Platform/V1/ControlItem',
  navigationMenu: 'Platform/V1/NavigationMenu',
  allSubMenu: 'Platform/V1/Portal/AllSubMenu',
  subMenus: 'DeviceResource/V1/SubMenus',

  // inventory
  devices: 'DeviceResource/V1/PhysicalResource/Devices',
  elements: 'DeviceResource/V1/LogicalResource/Elements',
  areas: 'DeviceResource/V1/LogicalResource/Areas',
  // writes: the only routes hca_write may touch (curated allowlist in bbClient)
  areaById: (id: number): string => `DeviceResource/V1/LogicalResource/Areas/${id}`,
  elementById: (id: number): string => `DeviceResource/V1/LogicalResource/Elements/${id}`,

  // writes: the recording plan pushed to the devices (captured from the web client)
  syncRecordings: 'BaseVideo/V0/RecordSetting/Rule/SyncDeviceRecordings',

  // health / status monitor
  statusOverview: 'ResourceMaintain/V0/StatusMonitor/OverView',
  statusGroupOverview: 'ResourceMaintain/V0/StatusMonitor/GroupOverView',
  cameraStatus: 'ResourceMaintain/V0/StatusMonitor/CameraElements',
  storageServers: 'ResourceMaintain/V0/StatusMonitor/StorageServers',
  thresholds: 'ResourceMaintain/V0/StatusMonitor/ServerStatusThreshold',
  checkFrequency: 'ResourceMaintain/V0/StatusMonitor/CheckFrequency',
  recordConfig: 'BaseVideo/V0/RecordSetting/RecordConfig',

  // alarms / event taxonomy
  alarmLog: 'AlarmPlugin/V1/Alarm/AlarmLog/Sort',
  alarmAffirm: 'AlarmPlugin/V1/Alarm/AlarmLog/Affirm',
  eventCategories: 'AlarmPlugin/V1/EventDefine/MainCategoryDefine',
  eventTypes: 'AlarmPlugin/V1/EventDefine/EventTypeDefine',

  // system configuration (reads)
  ntp: 'Platform/V0/SystemConfig/NTPSettings',
  securitySetting: 'Platform/V0/Permission/SecuritySetting',
  systemProperties: 'Platform/V0/SystemConfig/SystemProperties',
  adapterInfo: 'Platform/V0/SystemConfig/AdapterInfo',
  hotSpare: 'Platform/V0/SystemConfig/HotSpareConfig',
  accessType: 'Platform/V0/SystemConfig/AccessTypeConfig',
  openApi: 'Platform/V0/SystemConfig/Open/OpenAPISettings',
  pictureDisk: 'Platform/V0/SystemConfig/Storage/PictureDiskInfo',
  localCloudStatus: 'Platform/V1/SystemConfig/Storage/LocalCloudStorageStatus',
  localCloudConfig: 'Platform/V1/Storage/LocalCloudStorageConfig',
  objectDisk: 'Platform/V1/SystemConfig/Storage/ObjectDiskConfig',
  localBuckets: 'Platform/V1/SystemConfig/Storage/LocalStorageBucket',
  licenseTime: 'Platform/V0/License/TimeInfo',
  licenseDetails: 'Platform/V1/License/GetLicenseDetails',
  licenseMachine: 'Platform/V1/License/Machine',
  weekSchedule: 'Platform/V0/SystemConfig/WeekSchedule',
  holiday: 'Platform/V0/SystemConfig/Holiday',
  calendar: 'Platform/V0/SystemConfig/CalendarConfig',
  activeDirectory: 'Platform/V0/SystemConfig/ActiveDirectory',
  emailSettings: 'Platform/V0/SystemConfig/Emails/EmailSettings',
  isupAccess: 'Platform/V0/SystemConfig/ISUPAccessType',
  applicationConfig: 'Platform/V1/SystemConfig/ApplicationConfig',
  certificates: 'Platform/V1/SystemConfig/Certificates',
  rsmSites: 'Platform/V0/RSM/Sites',
  rsmSitesAndGroups: 'Platform/V0/RSM/SitesAndGroups',
  thirdParty: 'Integration/V0/ThirdParty/ThirdPartySettings',
  damNoPermission: 'Platform/V1/DAM/Devices/NoPermission',
} as const;

export const navigationMenuBody = (): Record<string, unknown> => ({
  NavigationMenuRequest: { Type: 0, FilterNotDisplayed: '' },
});

/** `ParentID` is a menu id (`s_menu_devrsc_resource`); only the Device plugin answers this route. */
export const subMenusBody = (parentId: string): Record<string, unknown> => ({
  MenuRequest: { ParentID: parentId },
});

/**
 * `DeviceType` is mandatory: without it (or with -1/2000) the answer is an empty
 * list, not an error. `Field:"Status"` is what the web client asks for on
 * non-ACS devices; ACS devices add "DoorList,CameraList".
 */
export const devicesBody = (deviceType: number, acsFields = false): Record<string, unknown> => ({
  DevicesRequest: {
    DeviceType: deviceType,
    PageIndex: '-1',
    Field: acsFields ? 'DoorList,CameraList,Status' : 'Status',
  },
});

/** `Types` is mandatory (-1 answers an empty list). */
export const elementsBody = (type: number, pageIndex = 1, pageSize = 50): Record<string, unknown> => ({
  ElementsRequest: { Types: type, AreaID: -1, DepthTraversal: 0, PageIndex: pageIndex, PageSize: pageSize },
});

export const areasBody = (): Record<string, unknown> => ({
  AreasRequest: {
    SiteID: -1,
    ParentAreaID: -1,
    SiteGroupID: -1,
    DepthTraversal: 1,
    PageIndex: -1,
    PageSize: -1,
    Field: 'GroupInfo,GroupInfoAreaDetails,CenterInfo',
    SearchCriteria: { Name: '' },
  },
});

// --- write bodies (measured, see write.ts) ---------------------------------

/** POST: the only wrapper the server accepts for a new area (flat ones answer code 5). */
export const areaCreateBody = (name: string, parentAreaId: number, siteId: number): Record<string, unknown> => ({
  AreaList: { Area: [{ Name: name, ParentAreaID: parentAreaId, SiteID: siteId }] },
});

/** PUT: the server validates the whole record (GUID included); `AreaList.Area[]` answers code 55. */
export const areaUpdateBody = (area: Record<string, unknown>): Record<string, unknown> => ({ Area: area });

/** PUT: same read-modify-write contract for elements (a partial body answers code 2). */
export const elementUpdateBody = (element: Record<string, unknown>): Record<string, unknown> => ({ Element: element });

/**
 * PUT: system configuration follows the same shape. The GET returns
 * `Data.NTPSettings` and the PUT has to send the whole record back wrapped in
 * that same key (measured: PUT + `{"NTPSettings": record}` -> code 0).
 */
export const ntpUpdateBody = (settings: Record<string, unknown>): Record<string, unknown> => ({ NTPSettings: settings });

/**
 * PUT: alarm acknowledgement. The wrapper is `AlarmAffirm` and every element of
 * `AlarmLogList.AlarmLog` is the whole alarm record, with `AlarmGUID` (not
 * `Guid`): captured from the web client. A partial body or the wrong wrapper
 * answers code 2, so the caller has to read the alarm first.
 */
export const alarmAffirmBody = (
  alarms: Record<string, unknown>[],
  content = '',
  categoryId = 0,
): Record<string, unknown> => ({
  AlarmAffirm: {
    AlarmPriorityID: 0,
    AlarmCategoryID: categoryId,
    AffirmContent: content,
    AlarmLogList: { AlarmLog: alarms },
  },
});

/**
 * POST: the "Get Recording Schedule" button of Area > Camera really pushes the
 * plan to the devices. Captured from the web client: `CameraElementIDs` is a
 * STRING of comma-separated element ids, not an array (the server answers code
 * 2 with any other wrapper). The answer is a global code plus one entry per
 * camera with its own ErrorCode.
 */
export const syncDeviceRecordingsBody = (cameraElementIds: number[]): Record<string, unknown> => ({
  SyncDeviceRecordingRequest: { CameraElementIDs: cameraElementIds.join(',') },
});

export const cameraStatusBody = (pageIndex = 1, pageSize = 50): Record<string, unknown> => ({
  CameraElementStatusRequest: { PageIndex: pageIndex, PageSize: pageSize },
});

export const storageServersBody = (pageIndex = 1, pageSize = 50): Record<string, unknown> => ({
  StorageServerStatusRequest: { PageIndex: pageIndex, PageSize: pageSize },
});

export interface AlarmLogQuery {
  beginTime: string;
  endTime: string;
  pageIndex?: number;
  pageSize?: number;
  triggeredOnly?: boolean;
  unacknowledgedOnly?: boolean;
}

/**
 * Bumblebee accepts UTC with a trailing `Z` here, while the Artemis OpenAPI
 * demands `±HH:MM` for the same platform. `FilterPermission: 2` is what the web
 * client sends; `NeedAlarmState: 1` asks for the alarm state to be included.
 */
export const alarmLogBody = (q: AlarmLogQuery): Record<string, unknown> => ({
  RequestAlarmLogList: {
    PageSize: q.pageSize ?? 100,
    PageIndex: q.pageIndex ?? 1,
    Filter: {
      TimeRange: { BeginTime: q.beginTime, EndTime: q.endTime, TimeType: 0 },
      ...(q.triggeredOnly === false ? {} : { IsTriggerAlarm: 1 }),
      ...(q.unacknowledgedOnly ? { AlarmAffirmInfo: { IsAffirmed: 0 } } : {}),
      FilterPermission: 2,
    },
    NeedAlarmState: 1,
    Sort: { SortField: 'TriggeringTime', OrderType: 1 },
    Language: 'en',
  },
});

/** PageIndex/PageSize 0 = the whole taxonomy (569 types on V3.1.0.0). */
export const eventTypesBody = (pageIndex = 0, pageSize = 0, except: readonly number[] = [101124]): Record<string, unknown> => ({
  RequestEventTypeDefineList: { PageIndex: pageIndex, PageSize: pageSize, Filter: { ExceptEventTypes: [...except] }, Language: 'en' },
});

/** Last `hours` as the `Z` strings the alarm log expects. */
export function utcRange(hours: number, now = new Date()): { beginTime: string; endTime: string } {
  const end = new Date(now.getTime());
  const begin = new Date(now.getTime() - Math.max(1, hours) * 3_600_000);
  const iso = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return { beginTime: iso(begin), endTime: iso(end) };
}

/**
 * The two event-type id spaces of the same platform. Bumblebee (what the UI and
 * the alarm log use) and Artemis (what hc_event_search / ev_poll use) do NOT
 * share an offset: it is +121329 for the video group and +121485 for the VCA
 * group, so the bridge is a table, never arithmetic. Only these seven pairs are
 * measured; the ids the subscription really carries are discoverable through
 * /api/eventService/v1/eventSubscriptionView.
 */
export const BUMBLEBEE_TO_ARTEMIS: Readonly<Record<string, string>> = {
  '10000': '131329', // Video Loss
  '10001': '131330', // Video Tampering Detection
  '10002': '131331', // Motion Detection
  '10100': '131585', // Line Crossing
  '10101': '131586', // Region Entrance
  '10102': '131587', // Region Exiting
  '10103': '131588', // Intrusion
};

export const ARTEMIS_TO_BUMBLEBEE: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(BUMBLEBEE_TO_ARTEMIS).map(([b, a]) => [a, b]),
);
