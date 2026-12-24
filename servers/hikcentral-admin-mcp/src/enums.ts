// Translations for the Bumblebee enums the web client itself renders.
//
// Rule of the repo: the agent never sees a raw code alone. Every numeric status
// below was read from the HikCentral V3.1.0.0 web client bundles (maintenance
// module) or measured in the lab; the code is kept next to its meaning so a new
// firmware value can be recognised instead of silently guessed.

export interface Coded { code: number | string | null; label: string; }

type Table = Record<string, string>;

const NET_STATUS: Table = {
  '0': 'offline',
  '1': 'online',
  '2': 'could not read the device status',
};

const SIGNAL_STATUS: Table = {
  '-1': 'no signal',
  '0': 'exception',
  '1': 'normal',
  '2': 'could not read the signal status',
  '3': 'not supported',
};

const PICTURE_STATUS: Table = {
  '-1': 'unknown',
  '0': 'normal',
  '1': 'exception',
  '2': 'not supported',
};

const ARMING_STATUS: Table = {
  '-1': 'unknown',
  '0': 'armed',
  '1': 'arming failed',
  '2': 'could not read the arming status',
  '3': 'not supported',
  '4': 'no arming state',
};

const RECORDING_STATUS: Table = {
  '-1': 'no recording plan',
  '0': 'recording',
  '1': 'planned but not recording',
  '2': 'abnormal',
  '3': 'could not read the recording status',
  '4': 'configured',
  '5': 'not supported',
  '6': 'configured but not supported',
  '7': 'not supported (other)',
  '8': 'vendor status 8 (unlabelled in the web client)',
  '9': 'recording',
  '10': 'abnormal',
  '11': 'vendor status 11 (unlabelled in the web client)',
  '12': 'vendor status 12 (unlabelled in the web client)',
};

const WAKEUP_STATUS: Table = {
  '0': 'awake',
  '1': 'waking up',
  '2': 'asleep',
};

// Measured: StorageType 2 with a StorageID equal to the encoder id is the
// device's own storage. -1 (with StorageID -1) means "no central recording
// server", which is what makes HikMCP report NO_DISK_TELEMETRY.
const STORAGE_TYPE: Table = {
  '-1': 'none',
  '2': 'device local storage',
};

const RESOURCE_TYPE: Table = {
  '1000': 'physical resource',
  '1001': 'camera',
  '1002': 'door',
  '1003': 'alarm input',
  '1004': 'alarm output',
  '1005': 'elevator',
  '1006': 'radar',
  '1008': 'subsystem',
  '1009': 'card reader',
  '1010': 'area',
  '1011': 'floor',
  '1012': 'smart wall',
  '1026': 'focsign resource',
  '1027': 'broadcast terminal',
  '1030': 'fire detection',
  '1033': 'central control',
  '1035': 'bacnet',
  '1048': 'modbus',
  '2000': 'device',
  '2001': 'encoder',
  '2002': 'access controller',
  '2003': 'decoder',
  '2004': 'uvss',
  '2005': 'alarm host',
  '2006': 'elevator controller',
  '2007': 'led screen',
  '2008': 'video intercom',
  '2009': 'dock station',
  '2010': 'network transmission device',
  '2012': 'focsign device',
  '2019': 'security device',
  '2020': 'broadcast device',
  '2022': 'visitor device',
  '2023': 'induction manager',
  '2025': 'entry/exit device',
  '2026': 'vehicle device',
  '2028': 'fire fighting device',
  '2029': 'conference tablet',
  '2030': 'central control device',
  '2032': 'bacnet device',
  '2044': 'body camera device',
  '2046': 'led control',
  '2050': 'pda device',
  '2052': 'modbus device',
  '3000': 'server',
  '3001': 'storage server',
  '3002': 'streaming server',
  '3003': 'audit system',
  '3004': 'face recognition server',
  '3005': 'behavior server',
  '11001': 'remote site',
};

const PROTOCOL: Table = {
  '0': 'unknown',
  '1': 'hik net sdk',
  '2': 'dahua',
  '3': 'hik ehome',
  '4': 'hik-connect',
  '5': 'onvif',
  '6': 'car check sdk',
  '21': 'ezviz p2p',
  '23': 'oem broadcast',
  '24': 'isapi',
  '29': 'otap',
};

const HOT_SPARE: Table = {
  '0': 'unknown',
  '1': 'hot spare host',
  '2': 'hot spare standby',
};

const coded = (table: Table, raw: unknown): Coded => {
  if (raw === null || raw === undefined) return { code: null, label: 'not reported' };
  const key = String(raw);
  return { code: typeof raw === 'number' ? raw : key, label: table[key] ?? `unmapped code ${key}` };
};

export const netStatus = (v: unknown): Coded => coded(NET_STATUS, v);
export const signalStatus = (v: unknown): Coded => coded(SIGNAL_STATUS, v);
export const pictureStatus = (v: unknown): Coded => coded(PICTURE_STATUS, v);
export const armingStatus = (v: unknown): Coded => coded(ARMING_STATUS, v);
export const recordingStatus = (v: unknown): Coded => coded(RECORDING_STATUS, v);
export const wakeupStatus = (v: unknown): Coded => coded(WAKEUP_STATUS, v);
export const storageType = (v: unknown): Coded => coded(STORAGE_TYPE, v);
export const resourceType = (v: unknown): Coded => coded(RESOURCE_TYPE, v);
export const protocolType = (v: unknown): Coded => coded(PROTOCOL, v);
export const hotSpareRole = (v: unknown): Coded => coded(HOT_SPARE, v);

/**
 * `OverallStatus` of a camera element. The web client has a `cameraStatus` map
 * (1 normal, 2 exception, 3 warning, 4 offline) but the call site could not be
 * confirmed in the captured bundles, so the code is reported with its likely
 * meaning and the certainty is explicit instead of pretending.
 */
export function overallStatus(v: unknown): Coded & { confirmed: boolean } {
  const base = coded({ '1': 'normal', '2': 'exception', '3': 'warning', '4': 'offline' }, v);
  return { ...base, confirmed: false };
}

/** Device types worth probing when nothing is known about a site (measured set + common ones). */
export const DEVICE_TYPE_PROBE: readonly number[] = [2001, 2002, 2003, 2005, 2006, 2007, 2008, 2009, 2010, 2012, 2020, 2022, 2025, 2026, 2028, 2030, 2044, 2050, 3001, 3002, 3004];

/** Element types the Area page offers as tabs (measured through SubMenus). */
export const ELEMENT_TYPE_TABS: readonly number[] = [1001, 1002, 1003, 1004, 1027, 1026];
