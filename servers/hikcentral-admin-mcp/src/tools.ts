// hikcentral-admin-mcp: read-only access to Bumblebee, the internal API the
// HikCentral web client itself calls (/ISAPI/Bumblebee/<Module>/<V>/<path>).
//
// Why a separate server: the documented Artemis OpenAPI (hc_* in
// hikcentral-mcp) has 234 routes and almost no administration surface. The
// internal API has 535 routes and covers devices, areas CRUD, recording plans,
// storage/disk telemetry, users, system configuration, licenses and alarms —
// but it is also total control of the platform, so it gets its own blast
// radius, its own credentials (a web account, not an app key) and a client that
// can only issue MT=GET (packages/shared/src/bbClient.ts).
//
// Rules this file follows, inherited from the rest of the repo:
//   - the agent never sees a raw code alone: every enum comes back as
//     { code, label } (enums.ts), and an unmapped code says so;
//   - a field the server did not send is null/unknown, never "offline";
//   - a section that failed is reported in degraded[] with its Bumblebee code,
//     never as an empty list;
//   - secrets never leave: raw payloads go through redactBb() and the
//     normalizers only copy whitelisted fields (device lists answer with
//     `Password` and `StreamSecretKey`).
import { z } from 'zod';
import { guide } from './guide.js';
import { runWrite, writeBody } from './write.js';
import { runTour, tourBody } from './tour.js';
import {
  BB_ENDPOINTS,
  PASSTHROUGH_MAX_CHARS,
  bbEnvStatus,
  bbGetEnvelope,
  bbModuleCounts,
  bbSessionInfo,
  bbWritePosture,
  blankDeclaredValues,
  capPayload,
  checkBbRoute,
  describeBbCode,
  doctorNote,
  envFlag,
  findBbEndpoint,
  findingFromError,
  hostProblem,
  isBbError,
  nearestBbRoutes,
  readBbHost,
  redactBb,
  Findings,
  type BbConfig,
  type BbGetOptions,
} from '@hikmcp/shared';
import {
  DEVICE_TYPE_PROBE,
  ELEMENT_TYPE_TABS,
  armingStatus,
  netStatus,
  overallStatus,
  pictureStatus,
  protocolType,
  recordingStatus,
  resourceType,
  signalStatus,
  storageType,
  wakeupStatus,
} from './enums.js';
import {
  ARTEMIS_TO_BUMBLEBEE,
  BUMBLEBEE_TO_ARTEMIS,
  R,
  alarmLogBody,
  areasBody,
  cameraStatusBody,
  devicesBody,
  elementsBody,
  eventTypesBody,
  navigationMenuBody,
  storageServersBody,
  subMenusBody,
  utcRange,
} from './routes.js';

// ---------------------------------------------------------------------------
// Tool catalogue
// ---------------------------------------------------------------------------

export interface ToolDef {
  name: string;
  /** true for hca_write: the only tool that can change the platform. */
  write: boolean;
  description: string;
}

export const TOOL_DEFS: ToolDef[] = [
  {
    name: 'hca_platform_map',
    write: false,
    description:
      'What this HikCentral actually has: the 18 navigation modules, the 277 UI sections with their route, the 606 capability/licence flags and the licence clock. Start here when the question is "where is that setting" or "is this feature available": the whole menu tree comes from the server (no DOM, no browser). The section labels are i18n keys (nameKey), the human Name comes empty. Read-only.',
  },
  {
    name: 'hca_alarms',
    write: false,
    description:
      'Alarms and the event taxonomy, from the same internal log the web client shows: what:"log" (alarms with their source camera/area/device, priority, acknowledged flag and both time bases), "categories" (14 main categories with groups), "types" (569 event types) and "bridge" (the measured Bumblebee<->Artemis id table). Bumblebee event ids (10103 = Intrusion) are NOT Artemis ids (131588); the bridge is a table because the offset is not constant. Times accept UTC with Z here, unlike Artemis. Read-only.',
  },
  {
    name: 'hca_inventory',
    write: false,
    description:
      'Platform inventory the Artemis API cannot give: devices by type (type 2001 encoders, 2002 access controllers, ... — DeviceType is mandatory, an unknown type answers an empty list, not an error), elements by type (1001 cameras, 1002 doors, 1003 alarm inputs, 1004 alarm outputs) and the area tree. Element ids equal the Artemis cameraIndexCode for NVR cameras. Credentials and stream keys are never returned. Read-only.',
  },
  {
    name: 'hca_health',
    write: false,
    description:
      'Richest health source that exists: per-camera network/signal/recording (device-local AND central recording server)/picture storage/arming/wake-up/firmware/last check, plus the global overview, storage servers and disk buckets, server thresholds, the scheduled-check configuration and the recording plan per camera. onlyProblems defaults to true. NO_CENTRAL_RECORDING means every camera stores on its own device (that is what makes HikMCP report NO_DISK_TELEMETRY). Read-only.',
  },
  {
    name: 'hca_system',
    write: false,
    description:
      'System configuration as the web client reads it: NTP and the authoritative platform time zone, password/account security policy (the source of the "password expires" modal), system properties, hot spare, certificate/HTTPS access, OpenAPI settings, storage layout, licence clock, schedules/holidays, third-party integration and the application list. What:"summary" is the digest to read first. what:"guia" is the guided diagnosis for "why does X not work": topic:"wan" (remote access: WAN switch, public IP, port groups, access type, OpenAPI, ISUP), "ntp" (clock: enabled, server, interval, device sync, zone), "almacenamiento" (storage: object/picture disk, local cloud, free space, pools) and "ha" (high availability: standby cluster, deployment type, off-site addresses, service-cluster nodes, NVR spares — this one offers no fix on purpose, because every curated field is meaningless without a paired standby server), "acceso" (how the portal is served: protocol, server and root certificate, SSL domain, default addresses, ISUP, device access way, ONVIF — no fix on purpose, protocol and certificates are not curated), "openapi" (OpenAPI switch, listening address, partner users, third-party integration, applications) and "notificaciones" (SMTP server, sender, encryption and the SSP/SUP licence reminders), plus "multilogin" (concurrent login switch, account and client lock, secondary verification and web session validity: it only ever offers the off switch, because the portal itself warns that enabling it may compromise the account). It translates every setting into words, says what is missing, where it lives in the web client and which hca_write call would fix it — it never writes. No write path exists for any of these. Read-only.',
  },
  {
    name: 'hca_bb_call',
    write: false,
    description:
      'Escape hatch for the internal routes without a curated tool. GET-only by construction: the client has no verb parameter, the path is checked against a hard denylist (upgrade, restore, reset, accounts, credentials, photos, SSH, licence activation) and the 535-route catalogue only adds a known/module hint plus suggestions for a near miss. A Bumblebee business error (code 216/217/2/1) is returned as data with its meaning, not thrown: the status is always HTTP 200. Read-only.',
  },
  {
    name: 'hca_doctor',
    write: false,
    description:
      'Why this server does not answer. Read-only and credential-free by design: findings name variables, hosts and counts, never values, so the report is pasteable in a ticket. Checks the read-only posture, the declared-but-empty variables, the host shape, TLS verification and the CA wiring. With probe:true it calls the public PreLogin route and, if credentials exist, logs in and reports the platform version, the password-expiry reminder and the licence clock. Never throws.',
  },
  {
    name: 'hca_write',
    write: true,
    description:
      'The only tool that changes the platform: areas CRUD (area_add, area_update, area_delete), moving one element to another area (element_move), the NTP settings (ntp_update: ntpEnable, ntpServerAddress, ntpServerPort, ntpSyncIntervalMinutes, ntpLocalSyncToAllDevices) and acknowledging one alarm (alarm_affirm: alarmGuid, affirmContent, alarmHours), patching one curated platform setting (setting_set: setting + fields) and pushing the recording plan to cameras (record_sync: cameraElementIds). Nothing is sent unless confirmed:true AND dry_run:false; the default is a dry run that returns exactly what would be sent (request plus the read-modify-write diff). area_update, element_move, ntp_update, alarm_affirm and setting_set read the record, patch only the requested fields (name/parentAreaId, AreaID/AreaName, the NTP fields, the acknowledgement, or the curated fields of that setting) and send it back, because the server validates the whole record; ntp_update never touches TimeSyncMode (undocumented enum). setting_set refuses any field outside the curated list of the setting, and its bodies were measured on the GET side only (never sent live), so read `request` before confirming. The dangerous ones — access_type_config, hot_spare_config, isup_access_type, device_access_way, hpc_config, openapi_settings, wan_access, scene_config, self_transfer_device, local_cloud_storage, object_disk_config, picture_disk_config and record_sync — additionally need danger_ack with the exact phrase the preview prints ("CAMBIA <setting>"): ask the user, and only resend if they approve it. alarm_affirm looks the alarm up by its Guid in the last alarmHours hours, refuses when it is already acknowledged and sends the whole alarm record under AlarmAffirm.AlarmLogList.AlarmLog. area_delete refuses when the area still has sub-areas or assigned elements. Every decision is audited and the client enforces a curated allowlist on top of the hard denylist. Not registered when HIKCENTRAL_ADMIN_READONLY=1.',
  },
  {
    name: 'hca_tour',
    write: false,
    description:
      'Guided tour: where a thing lives in the web client and which tools touch it. Give a free-text query ("grabación", "área", "alarmas", "personas") and it returns the matching UI sections with their sidebar id (the section ID is the DOM id of the sidebar item, li#<id>), the i18n nameKey, the route, the module they belong to, the permission/capability ids when the plugin exposes them, and the HikMCP tools that read or write that area, plus the measured navigation rules (single-spa: URL navigation breaks the app; module tabs need a real click; sidebar items respond to li.click(); the password-expiry modal blocks real clicks). Read-only and browser-free: it maps the UI, it does not open it.',
  },
];

export const PROMPT_NAMES: string[] = [];

// ---------------------------------------------------------------------------
// Zod bodies
// ---------------------------------------------------------------------------

const what = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values);

export const platformMapBody = z.object({
  what: what(['modules', 'sections', 'capabilities', 'license', 'all']).default('all'),
  /** Case-insensitive substring on id / nameKey / url (sections) or flag id (capabilities). */
  filter: z.string().max(120).optional(),
  limit: z.number().int().min(1).max(500).default(50),
});

export const alarmsBody = z.object({
  what: what(['log', 'categories', 'types', 'bridge', 'all']).default('log'),
  /** Window for what:"log"; ignored by the taxonomy sections. */
  hours: z.number().min(0.1).max(24 * 90).default(24),
  beginTime: z.string().max(40).optional().describe('UTC with Z, e.g. 2026-12-04T06:00:00Z (Bumblebee accepts Z here, Artemis does not)'),
  endTime: z.string().max(40).optional(),
  pageIndex: z.number().int().min(1).max(1000).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
  triggeredOnly: z.boolean().default(true),
  unacknowledgedOnly: z.boolean().default(false),
  /** Substring on the event type name / id (what:"types"). */
  filter: z.string().max(120).optional(),
  /** Keep only alarms whose source carries this Bumblebee event type id. */
  eventType: z.number().int().optional(),
  limit: z.number().int().min(1).max(500).default(50),
});

export const inventoryBody = z.object({
  what: what(['devices', 'elements', 'areas', 'all']).default('all'),
  /** Device type id (2001 encoder, 2002 access controller, ...). Omit to probe the common set. */
  deviceType: z.number().int().optional(),
  /** Element type id (1001 camera, 1002 door, 1003 alarm input, 1004 alarm output). Omit for the Area-page tabs. */
  elementType: z.number().int().optional(),
  pageIndex: z.number().int().min(1).max(1000).default(1),
  pageSize: z.number().int().min(1).max(500).default(50),
  limit: z.number().int().min(1).max(500).default(50),
});

export const healthBody = z.object({
  what: what(['overview', 'cameras', 'storage', 'thresholds', 'check', 'recording', 'all']).default('cameras'),
  onlyProblems: z.boolean().default(true),
  pageIndex: z.number().int().min(1).max(1000).default(1),
  pageSize: z.number().int().min(1).max(500).default(50),
  limit: z.number().int().min(1).max(500).default(50),
});

export const systemBody = z.object({
  what: what(['summary', 'ntp', 'security', 'storage', 'license', 'schedule', 'integrations', 'guia', 'all']).default('summary'),
  /** Only for what:"guia": which guided diagnosis to run. */
  topic: z.enum(['wan', 'ntp', 'almacenamiento', 'ha', 'acceso', 'openapi', 'notificaciones', 'multilogin']).default('wan'),
});

export const bbCallBody = z.object({
  path: z.string().min(3).max(200).describe('Route relative to /ISAPI/Bumblebee, e.g. "Platform/V0/License/TimeInfo". No query: the client builds ?MT=GET.'),
  body: z.record(z.string(), z.unknown()).default({}).describe('Wrapper object of the operation, e.g. {"DevicesRequest":{...}}. Most list routes answer code 2 without it.'),
  timings: z.boolean().default(false).describe('Include the server-side timings of ResponseStatus.'),
  maxChars: z.number().int().min(500).max(PASSTHROUGH_MAX_CHARS).default(20_000),
});

export const doctorBody = z.object({
  probe: z.boolean().default(false),
});

// ---------------------------------------------------------------------------
// Small accessors: Bumblebee answers are untyped JSON, never `any`
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v)
    ? v
    : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))
      ? Number(v)
      : null;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null);
const bool = (v: unknown): boolean | null =>
  typeof v === 'boolean' ? v : v === 1 || v === '1' ? true : v === 0 || v === '0' ? false : null;

const matches = (filter: string | undefined, ...fields: (string | null | undefined)[]): boolean => {
  if (!filter) return true;
  const f = filter.toLowerCase();
  return fields.some((x) => (x ?? '').toLowerCase().includes(f));
};

function capList<T>(items: T[], limit: number): { items: T[]; returned: number; total: number; truncated: boolean } {
  const total = items.length;
  const slice = total > limit ? items.slice(0, limit) : items;
  return { items: slice, returned: slice.length, total, truncated: total > limit };
}

// ---------------------------------------------------------------------------
// Section reader: a failed section is degraded[], never an empty list
// ---------------------------------------------------------------------------

export interface Degraded {
  section: string;
  path: string;
  code: string | number;
  meaning: string;
  extra?: Record<string, unknown>;
}

type ReadResult<T> = { data: T; degraded?: undefined } | { data?: undefined; degraded: Degraded };

async function readSection<T = unknown>(
  cfg: BbConfig,
  label: string,
  path: string,
  body?: unknown,
  opts?: BbGetOptions,
): Promise<ReadResult<T>> {
  try {
    const env = await bbGetEnvelope<T>(cfg, path, body, opts);
    if (env.code !== 0) {
      return {
        degraded: {
          section: label,
          path,
          code: env.code,
          meaning: describeBbCode(env.code),
          ...(env.extra ? { extra: env.extra } : {}),
        },
      };
    }
    return { data: (env.data ?? {}) as T };
  } catch (e) {
    // CONFIG and AUTH are global, not per-section: an unconfigured server must
    // fail the CALL with isError naming the missing variables (repo rule), and a
    // refused login must not look like "this section is unavailable". Everything
    // else (denied route, HTTP error, non-JSON, timeout) degrades only its own
    // section so the rest of the answer still arrives.
    if (isBbError(e) && e.code !== 'CONFIG' && e.code !== 'AUTH') {
      return { degraded: { section: label, path, code: e.code, meaning: e.message } };
    }
    throw e;
  }
}

async function put(
  out: Rec,
  degraded: Degraded[],
  cfg: BbConfig,
  label: string,
  path: string,
  body: unknown,
  normalize: (data: unknown) => unknown,
  opts?: BbGetOptions,
): Promise<void> {
  const r = await readSection(cfg, label, path, body, opts);
  if (r.degraded) {
    degraded.push(r.degraded);
    out[label] = { unreported: true, code: r.degraded.code, meaning: r.degraded.meaning };
    return;
  }
  out[label] = normalize(r.data);
}

// ---------------------------------------------------------------------------
// Normalizers
// ---------------------------------------------------------------------------

function normalizeModules(data: unknown): unknown {
  const items = arr(rec(rec(data).NavigationMenuItemList).MenuItem);
  const categories = items.map((cat) => {
    const c = rec(cat);
    const modules = arr(c.MenuItem).map((m) => {
      const mm = rec(m);
      return {
        id: str(mm.ID),
        nameKey: str(mm.NameKey),
        name: str(mm.Name),
        url: str(mm.Url),
        refId: str(mm.RefID),
        status: num(mm.Status),
      };
    });
    return { id: str(c.ID), nameKey: str(c.NameKey), modules };
  });
  return {
    categories: categories.length,
    modules: categories.reduce((n, c) => n + c.modules.length, 0),
    note: 'The human label is nameKey (an i18n key): the server sends Name empty. The 8 tabs the portal shows are a subset of these modules; the rest are hidden or not licensed on this install.',
    tree: categories,
  };
}

function normalizeSections(data: unknown, filter: string | undefined, limit: number): unknown {
  const items = arr(rec(rec(data).MenuList).MenuItem)
    .map((it) => {
      const i = rec(it);
      return { id: str(i.ID), nameKey: str(i.NameKey), name: str(i.Name), url: str(i.Url), refId: str(i.RefID) };
    })
    .filter((i) => matches(filter, i.id, i.nameKey, i.name, i.url, i.refId));
  const capped = capList(items, limit);
  return {
    ...capped,
    note: 'The route (url) identifies the section; navigating to it by URL breaks the single-spa portal, so use it as a label and reach the section through the UI when a human has to look at it.',
  };
}

function normalizeCapabilities(data: unknown, filter: string | undefined, limit: number): unknown {
  const items = arr(rec(rec(data).ControlItemList).ControlItem)
    .map((it) => {
      const i = rec(it);
      return { id: str(i.ID), type: num(i.Type), value: str(i.Value), stringValue: str(i.StringValue) };
    })
    .filter((i) => matches(filter, i.id, i.stringValue));
  return {
    ...capList(items, limit),
    note: 'A flag answers whether a feature exists/licensed on this install. filter is strongly recommended: there are 606 of them.',
  };
}

function normalizeLicenseTime(data: unknown): unknown {
  const d = rec(data);
  const info = rec(d.LicenseTimeInfo ?? d);
  const will = rec(info.WillExpireActiveCodeInfo);
  return {
    platformStatus: num(info.PlatformStatus),
    notTips: bool(info.NotTips),
    activeCodeTotal: num(will.ActiveCodeTotalNumber),
    activeCodeExpiring: num(will.WillExpireActiveCodeNumber),
  };
}

/** The licence dictionary is ~52 KB; only the shape that matters is returned. */
function normalizeLicenseDetails(data: unknown): unknown {
  const d = rec(data);
  const dict = rec(d.LicenseDictionaryDetails ?? d);
  const maint = rec(dict.MaintenanceInfo);
  return {
    trial: bool(dict.Trial),
    trialEndTime: num(dict.TrialEndTime),
    activeCodeEndTime: num(dict.ActiveCodeEndTime),
    boolFlags: arr(dict.BoolList).length,
    capacities: arr(dict.CapacityList).length,
    customFields: arr(dict.UDFSetList).length,
    activeCodes: arr(dict.ActiveCodeExList).length,
    maintenance: { supTime: num(maint.SUPTime), sspTime: num(maint.SSPTime) },
    note: 'Counts only: the full dictionary is ~52 KB and is not returned. Use hca_bb_call with path Platform/V1/License/GetLicenseDetails if a specific capacity is needed.',
  };
}

function normalizeAlarmLog(data: unknown, limit: number, eventType: number | undefined): unknown {
  const root = rec(rec(data).ResponseAlarmLogList);
  const list = arr(root.AlarmLogList);
  const alarms = list
    .map((a) => {
      const al = rec(a);
      const lt = rec(al.LogTime);
      const prio = rec(al.AlarmPriority);
      const affirmed = num(rec(al.AlarmAffirmInfo).IsAffirmed);
      const sources = arr(al.EventSourceList).map((s) => {
        const sr = rec(s);
        const ek = rec(sr.EventKey);
        const ai = rec(sr.AreaInfo);
        const di = rec(sr.DeviceInfo);
        const si = rec(sr.SourceInfo);
        const bbType = num(ek.EventType);
        return {
          eventType: bbType,
          eventTypeName: str(ek.EventTypeName),
          artemisEventType: bbType === null ? null : (BUMBLEBEE_TO_ARTEMIS[String(bbType)] ?? null),
          sourceType: num(ek.SourceType),
          sourceLogicalId: num(ek.SourceLogicalID),
          sourcePhysicalId: num(ek.SourcePhysicalID),
          sourceName: str(si.SourceName),
          mainCategoryType: num(si.MainCategoryType),
          subCategoryType: num(si.SubCategoryType),
          areaId: num(ai.AreaID),
          areaName: str(ai.AreaName),
          deviceId: num(di.ID),
          deviceName: str(di.Name),
          deviceCategory: num(di.Category),
          deviceSubCategory: num(di.SubCategory),
        };
      });
      return {
        guid: str(al.Guid),
        state: { code: num(al.AlarmState), label: 'unmapped (the captured web client does not label AlarmState)' },
        priority: { id: num(prio.ID), level: num(prio.Level), levelName: str(prio.LevelName), color: str(prio.Color) },
        acknowledged: affirmed === 0 ? false : affirmed === 1 ? true : null,
        affirmedCode: affirmed,
        pushed: bool(al.IsPushAlarm),
        test: bool(al.IsTest),
        passBack: bool(al.IsPassBack),
        marked: num(al.MarkStatus),
        startTimeLocal: str(lt.StartTimeLocal),
        endTimeLocal: str(lt.EndTimeLocal),
        startTime: str(lt.StartTime),
        endTime: str(lt.EndTime),
        sources,
      };
    })
    .filter((a) => (eventType === undefined ? true : a.sources.some((s) => s.eventType === eventType)));
  return {
    pageIndex: num(root.PageIndex),
    pageSize: num(root.PageSize),
    ...capList(alarms, limit),
    countsBySource: arr(root.CountList).map((c) => {
      const cc = rec(c);
      return { count: num(cc.Count), sourceType: num(cc.SourceType), sourceLogicalId: num(cc.SourceLogicalID) };
    }),
    note: 'The log has no TotalNum: total is the number of alarms on this page. acknowledged comes from AlarmAffirmInfo.IsAffirmed (0 = not acknowledged, the filter the web client uses). startTimeLocal carries the platform offset; the platform on this lab is UTC-06:00.',
  };
}

function normalizeEventCategories(data: unknown): unknown {
  const root = rec(rec(data).ResponseMainCategoryDefineList ?? data);
  const cats = arr(root.MainCategoryDefineList).map((c) => {
    const cc = rec(c);
    return {
      type: num(cc.Type),
      name: str(cc.Name),
      pluginName: str(cc.PluginName),
      sourceTypes: arr(cc.RelatedEventSourceTypes).map((n) => num(n)),
      subCategories: arr(cc.SubCategoryDefineList).map((s) => {
        const ss = rec(s);
        return {
          type: num(ss.Type),
          name: str(ss.Name),
          sourceTypes: arr(ss.RelatedEventSourceTypes).map((n) => num(n)),
          groups: arr(ss.EventTypeGroups).map((g) => ({ id: num(rec(g).ID), name: str(rec(g).Name) })),
        };
      }),
    };
  });
  return { total: num(root.TotalNum) ?? cats.length, categories: cats };
}

function normalizeEventTypes(data: unknown, filter: string | undefined, limit: number): unknown {
  const root = rec(rec(data).ResponseEventTypeDefineList ?? data);
  const items = arr(root.EventTypeDefineList)
    .map((t) => {
      const tt = rec(t);
      const id = num(tt.EventType);
      return {
        eventType: id,
        name: str(tt.EventTypeName),
        artemisEventType: id === null ? null : (BUMBLEBEE_TO_ARTEMIS[String(id)] ?? null),
        groupId: num(tt.EventTypeGroupID),
        mainCategoryType: num(tt.MainCategoryType),
        subCategoryType: num(tt.SubCategoryType),
        flags: num(tt.Flags),
        sourceTypes: arr(tt.SourceTypes).map((s) => ({
          sourceType: num(rec(s).SourceType),
          sourceSubType: num(rec(s).SourceSubType),
          flags: num(rec(s).Flags),
        })),
      };
    })
    .filter((t) => matches(filter, t.name, t.eventType === null ? null : String(t.eventType)));
  return {
    pageIndex: num(root.PageIndex),
    pageSize: num(root.PageSize),
    totalNum: num(root.TotalNum),
    ...capList(items, limit),
    note: 'Bumblebee ids (10000-101187 on V3.1.0.0). Artemis uses a different space and there is no Artemis endpoint that lists it: only the 7 measured pairs in what:"bridge" are translated.',
  };
}

function normalizeDevices(data: unknown, deviceType: number, limit: number): unknown {
  const list = rec(rec(data).DeviceList);
  const devices = arr(list.Device).map((d) => {
    const dd = rec(d);
    const b = rec(dd.BaseInfo);
    const s = rec(dd.Status);
    return {
      id: num(b.ID),
      alias: str(b.Alias),
      ip: str(b.IPAddress),
      port: num(b.Port),
      httpsPort: num(b.HttpsPort),
      tls: bool(b.EnableTLS),
      protocol: protocolType(b.ProtocolTypeCategory),
      manufacturer: num(b.Manufacturer),
      category: num(b.DeviceCategory),
      categoryLabel: resourceType(b.DeviceCategory).label,
      deviceClass: num(b.DeviceClass),
      subCategory: num(b.DeviceSubCategory),
      serial: str(b.SerialNumber),
      firmware: str(b.SoftwareVersion),
      loginMode: num(b.LoginMode),
      connectMethod: num(b.DeviceConnetMethod),
      availableCameras: num(b.AvailableCameraNum),
      availableAlarmInputs: num(b.AvailableAlarmInputNum),
      availableAlarmOutputs: num(b.AvailableAlarmOutputNum),
      network: netStatus(s.Network),
      active: bool(s.IsActive),
      errorModule: num(s.ErrorModule),
      errorCode: num(s.ErrorCode),
      abnormalStatus: num(b.AbnormalStatus),
      // The server also answers Password, UserName and StreamSecretKey: they are
      // deliberately not copied here (and redactBb() would blank them anyway).
    };
  });
  return {
    deviceType,
    deviceTypeLabel: resourceType(deviceType).label,
    online: num(list.OnlineDeviceNum),
    ...capList(devices, limit),
  };
}

function normalizeElements(data: unknown, elementType: number, limit: number): unknown {
  const list = rec(rec(data).ElementList);
  const elements = arr(list.Element).map((e) => {
    const ee = rec(e);
    return {
      id: num(ee.ID),
      name: str(ee.Name),
      type: num(ee.Type),
      typeLabel: resourceType(ee.Type).label,
      online: bool(ee.Online),
      areaId: num(ee.AreaID),
      areaName: str(ee.AreaName),
      resourceId: num(ee.ResourceID),
      resourceType: num(ee.ResourceType),
      subResourceType: num(ee.SubResourceType),
      parentId: num(ee.ParentID),
      siteId: num(ee.SiteID),
      siteName: str(ee.SiteName),
      ptz: bool(ee.AbilityPTZ),
      wakeup: wakeupStatus(ee.WakeupState),
      serial: str(ee.ElementSerialNumber),
      collected: bool(ee.Collected),
    };
  });
  return {
    elementType,
    elementTypeLabel: resourceType(elementType).label,
    onlineNum: num(list.OnlineNum),
    altogetherNum: num(list.AltogetherNum),
    ...capList(elements, limit),
  };
}

function normalizeAreas(data: unknown, limit: number): unknown {
  const list = rec(rec(data).AreaList);
  const areas = arr(list.Area).map((a) => {
    const aa = rec(a);
    return {
      id: num(aa.ID),
      name: str(aa.Name),
      parentAreaId: num(aa.ParentAreaID),
      siteId: num(aa.SiteID),
      siteName: str(aa.SiteName),
      isTop: bool(aa.IsTop),
      sequenceIndex: num(aa.SequenceIndex),
      areaType: num(aa.AreaType),
      subAreas: arr(aa.Area).length,
    };
  });
  return {
    totalNum: num(list.TotalNum),
    ...capList(areas, limit),
    note: 'Element ids and area ids are the same numbers the Artemis API reports as cameraIndexCode / regionIndexCode.',
  };
}

interface CameraHealth {
  id: number | null;
  name: string | null;
  problems: string[];
}

function normalizeCameraStatus(data: unknown, onlyProblems: boolean, limit: number): { value: unknown; findings: string[] } {
  const list = rec(rec(data).CameraElementStatusList);
  const raw = arr(list.CameraElementStatus);
  const cameras = raw.map((c) => {
    const cc = rec(c);
    const recStatus = rec(cc.RecordingStatus);
    const detailList = arr(rec(recStatus.RecordingDetailStatusList).RecordingDetailStatus).map((d) => {
      const dd = rec(d);
      return {
        status: recordingStatus(dd.OverallStatus),
        detailStatus: num(dd.DetailStatus),
        storageId: num(dd.StorageID),
        storageName: str(dd.StorageName),
        storageType: storageType(dd.StorageType),
      };
    });
    const rsm = rec(rec(cc.RSMRecordingStatus).RecordingDetailStatus);
    const net = netStatus(cc.NetStatus);
    const sig = signalStatus(cc.SignalStatus);
    const arm = armingStatus(cc.ArmingStatus);
    const local = recordingStatus(recStatus.OverallStatus);
    const central = recordingStatus(rsm.OverallStatus);
    const pic = pictureStatus(rec(cc.PictureStatus).OverallStatus);
    const overall = overallStatus(cc.OverallStatus);
    const problems: string[] = [];
    if (net.label !== 'online') problems.push(`network:${net.label}`);
    if (sig.label !== 'normal') problems.push(`signal:${sig.label}`);
    if (local.label !== 'recording') problems.push(`recording:${local.label}`);
    if (central.label !== 'recording') problems.push(`centralRecording:${central.label}`);
    if (pic.label !== 'normal') problems.push(`pictureStorage:${pic.label}`);
    if (arm.label !== 'armed') problems.push(`arming:${arm.label}`);
    return {
      id: num(cc.ID),
      name: str(cc.Name),
      address: str(cc.Address),
      channel: str(cc.AddressChannel),
      device: str(cc.AddressDevice),
      deviceId: num(cc.DeviceID),
      deviceName: str(cc.DeviceName),
      model: str(cc.DeviceModelName),
      firmware: str(cc.DeviceFirmware),
      deviceType: num(cc.DeviceType),
      deviceTypeLabel: resourceType(cc.DeviceType).label,
      deviceSubCategory: num(cc.DeviceSubCategory),
      areaId: num(cc.AreaID),
      areaName: str(cc.AreaName),
      network: net,
      signal: sig,
      overall,
      recording: local,
      recordingDetail: detailList,
      centralRecording: {
        status: central,
        storageId: num(rsm.StorageID),
        storageName: str(rsm.StorageName),
        storageType: storageType(rsm.StorageType),
      },
      pictureStorage: pic,
      arming: arm,
      wakeupSupported: bool(cc.IsSupportWakeup),
      connectionNum: num(cc.ConnectionNum),
      maxVideoBitrate: num(cc.MaxVideoBitrate),
      lastCheck: str(cc.PatrolTime),
      streamRoute: {
        autoJudge: num(rec(cc.StreamRouteWay).AutoJudge),
        defaultConfig: num(rec(cc.StreamRouteWay).DefaultConfig),
        smsName: str(rec(cc.StreamRouteWay).SMSName),
      },
      problems,
    };
  });

  const centralConfigured = cameras.some((c) => c.centralRecording.storageId !== null && c.centralRecording.storageId > 0);
  const findings: string[] = [];
  if (cameras.length && !centralConfigured) {
    findings.push(
      'NO_CENTRAL_RECORDING_SERVER: every camera reports centralRecording storageId -1, so recordings live on each device. That is what makes HikMCP report NO_DISK_TELEMETRY and what causes Artemis playback code 140 on this install.',
    );
  }
  const online = cameras.filter((c) => c.network.label === 'online').length;
  const recording = cameras.filter((c) => c.recording.label === 'recording').length;
  const filtered = onlyProblems ? cameras.filter((c) => c.problems.length > 0) : cameras;
  const value = {
    summary: {
      total: num(list.TotalNum) ?? cameras.length,
      online,
      offline: cameras.length - online,
      recording,
      withProblems: cameras.filter((c) => c.problems.length > 0).length,
      centralRecordingServer: centralConfigured,
    },
    onlyProblems,
    ...capList(filtered, limit),
    note: 'Every status is {code,label}: a code the web client does not label says "unmapped code N" instead of guessing. overall.confirmed is false because the cameraStatus map could not be tied to its call site in the captured bundles.',
  };
  return { value, findings };
}

function normalizeRecordConfig(data: unknown, limit: number): unknown {
  const list = rec(rec(data).RecordSettingList);
  const items = arr(list.RecordSetting).map((r) => {
    const rr = rec(r);
    return {
      id: num(rr.ID),
      cameraElementId: num(rr.CameraElementID),
      cameraName: str(rr.CameraName),
      cameraType: num(rr.CameraType),
      mainStorage: bool(rr.EnableMainStorage),
      auxStorage: bool(rr.EnableAuxStorage),
      abnormal: bool(rr.RecordSettingAbnormal),
      name: str(rr.RecorddingSettingName),
      siteId: num(rr.SiteID),
      siteName: str(rr.SiteName),
      supportStreamType: num(rr.SupportStreamType),
    };
  });
  return { totalNum: num(list.TotalNum), ...capList(items, limit) };
}

function normalizeStorageServers(data: unknown, limit: number): unknown {
  const list = rec(rec(data).StorageServerStatusList);
  const items = arr(list.StorageServerStatus).map((s) => redactBb(rec(s)));
  return { totalNum: num(list.TotalNum), ...capList(items, limit) };
}

const raw = (data: unknown): unknown => redactBb(data);

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export interface RunContext {
  env: NodeJS.ProcessEnv;
  /** Resolves the web credentials per call, so a .env written later works. */
  cfg: () => BbConfig;
}

async function platformMap(args: z.infer<typeof platformMapBody>, ctx: RunContext): Promise<unknown> {
  const cfg = ctx.cfg();
  const out: Rec = {};
  const degraded: Degraded[] = [];
  const want = args.what;
  const filter = args.filter;

  if (want === 'modules' || want === 'all') {
    await put(out, degraded, cfg, 'modules', R.navigationMenu, navigationMenuBody(), normalizeModules);
  }
  if (want === 'sections' || want === 'all') {
    await put(out, degraded, cfg, 'sections', R.allSubMenu, {}, (d) => normalizeSections(d, filter, args.limit));
    // Only the Device plugin answers SubMenus, but it is the one that carries
    // the permission id and the capability flag of each item.
    await put(out, degraded, cfg, 'deviceMenuPermissions', R.subMenus, subMenusBody('s_menu_devrsc_resource'), (d) => {
      const items = arr(rec(rec(d).MenuItemList).MenuItem).map((m) => {
        const mm = rec(m);
        return {
          id: str(mm.ID),
          nameKey: str(mm.NameKey),
          url: str(mm.Url),
          permissionId: str(mm.ConfiguredPermissionID),
          controlItemId: str(mm.ControlItemID),
          resourceType: num(mm.ResourceType),
        };
      });
      return {
        note: 'Only the Device plugin serves this route (other roots answer code 1). permissionId says whether the current account may open the item; controlItemId is the capability flag that gates it.',
        items,
        subNav: arr(rec(rec(d).SubNavDataList).SubNavData).map((s) => ({
          appName: str(rec(s).AppName),
          exportRouters: arr(rec(s).ExportRouters).length,
        })),
      };
    });
  }
  if (want === 'capabilities' || want === 'all') {
    await put(out, degraded, cfg, 'capabilities', R.controlItem, {}, (d) => normalizeCapabilities(d, filter, args.limit));
  }
  if (want === 'license' || want === 'all') {
    await put(out, degraded, cfg, 'licenseClock', R.licenseTime, {}, normalizeLicenseTime);
    await put(out, degraded, cfg, 'licenseDetails', R.licenseDetails, {}, normalizeLicenseDetails);
  }
  return { what: want, ...out, degraded };
}

async function alarms(args: z.infer<typeof alarmsBody>, ctx: RunContext): Promise<unknown> {
  const cfg = ctx.cfg();
  const out: Rec = {};
  const degraded: Degraded[] = [];
  const want = args.what;

  if (want === 'log' || want === 'all') {
    const range = args.beginTime && args.endTime
      ? { beginTime: args.beginTime, endTime: args.endTime }
      : utcRange(args.hours);
    await put(
      out,
      degraded,
      cfg,
      'log',
      R.alarmLog,
      alarmLogBody({
        beginTime: range.beginTime,
        endTime: range.endTime,
        pageIndex: args.pageIndex,
        pageSize: args.pageSize,
        triggeredOnly: args.triggeredOnly,
        unacknowledgedOnly: args.unacknowledgedOnly,
      }),
      (d) => normalizeAlarmLog(d, args.limit, args.eventType),
    );
    out.window = range;
  }
  if (want === 'categories' || want === 'all') {
    await put(out, degraded, cfg, 'categories', R.eventCategories, {}, normalizeEventCategories);
  }
  if (want === 'types' || want === 'all') {
    await put(out, degraded, cfg, 'types', R.eventTypes, eventTypesBody(), (d) => normalizeEventTypes(d, args.filter, args.limit));
  }
  if (want === 'bridge' || want === 'all') {
    out.bridge = {
      pairs: Object.entries(BUMBLEBEE_TO_ARTEMIS).map(([bumblebee, artemis]) => ({ bumblebee: Number(bumblebee), artemis: Number(artemis) })),
      artemisToBumblebee: ARTEMIS_TO_BUMBLEBEE,
      note: 'Only these 7 pairs are measured (the ids the live event subscription carries). The offset is +121329 for the video group and +121485 for the VCA group, so it is a table, never arithmetic. The Artemis ids that are really subscribed are discoverable with hc_api_call on /api/eventService/v1/eventSubscriptionView.',
    };
  }
  return { what: want, ...out, degraded };
}

async function inventory(args: z.infer<typeof inventoryBody>, ctx: RunContext): Promise<unknown> {
  const cfg = ctx.cfg();
  const out: Rec = {};
  const degraded: Degraded[] = [];
  const want = args.what;

  if (want === 'devices' || want === 'all') {
    const types = args.deviceType !== undefined ? [args.deviceType] : [...DEVICE_TYPE_PROBE];
    const perType: unknown[] = [];
    for (const t of types) {
      const r = await readSection(cfg, `devices:${t}`, R.devices, devicesBody(t, t === 2002));
      if (r.degraded) {
        degraded.push(r.degraded);
        perType.push({ deviceType: t, unreported: true, code: r.degraded.code, meaning: r.degraded.meaning });
        continue;
      }
      const norm = normalizeDevices(r.data, t, args.limit) as { total: number; items: unknown[] };
      // A type with no devices is normal, not a finding: only report what exists.
      if (norm.total > 0 || args.deviceType !== undefined) perType.push(norm);
    }
    out.devices = {
      probedTypes: types,
      note: 'DeviceType is mandatory: an unknown type answers an empty list, not an error. Omitting deviceType probes the common set, which is why this section issues one request per type.',
      byType: perType,
    };
  }

  if (want === 'elements' || want === 'all') {
    const types = args.elementType !== undefined ? [args.elementType] : [...ELEMENT_TYPE_TABS];
    const perType: unknown[] = [];
    for (const t of types) {
      const r = await readSection(cfg, `elements:${t}`, R.elements, elementsBody(t, args.pageIndex, args.pageSize));
      if (r.degraded) {
        degraded.push(r.degraded);
        perType.push({ elementType: t, unreported: true, code: r.degraded.code, meaning: r.degraded.meaning });
        continue;
      }
      const norm = normalizeElements(r.data, t, args.limit) as { total: number; items: unknown[] };
      if (norm.total > 0 || args.elementType !== undefined) perType.push(norm);
    }
    out.elements = { probedTypes: types, byType: perType };
  }

  if (want === 'areas' || want === 'all') {
    await put(out, degraded, cfg, 'areas', R.areas, areasBody(), (d) => normalizeAreas(d, args.limit));
  }
  return { what: want, ...out, degraded };
}

async function health(args: z.infer<typeof healthBody>, ctx: RunContext): Promise<unknown> {
  const cfg = ctx.cfg();
  const out: Rec = {};
  const degraded: Degraded[] = [];
  const findings: string[] = [];
  const want = args.what;

  if (want === 'overview' || want === 'all') {
    await put(out, degraded, cfg, 'overview', R.statusOverview, {}, raw);
    await put(out, degraded, cfg, 'groupOverview', R.statusGroupOverview, {}, raw);
  }
  if (want === 'cameras' || want === 'all') {
    const r = await readSection(cfg, 'cameras', R.cameraStatus, cameraStatusBody(args.pageIndex, args.pageSize));
    if (r.degraded) {
      degraded.push(r.degraded);
      out.cameras = { unreported: true, code: r.degraded.code, meaning: r.degraded.meaning };
    } else {
      const norm = normalizeCameraStatus(r.data, args.onlyProblems, args.limit);
      out.cameras = norm.value;
      findings.push(...norm.findings);
    }
  }
  if (want === 'storage' || want === 'all') {
    await put(out, degraded, cfg, 'storageServers', R.storageServers, storageServersBody(args.pageIndex, args.pageSize), (d) =>
      normalizeStorageServers(d, args.limit));
    await put(out, degraded, cfg, 'pictureDisk', R.pictureDisk, {}, raw);
    await put(out, degraded, cfg, 'localBuckets', R.localBuckets, {}, raw);
    await put(out, degraded, cfg, 'objectDisk', R.objectDisk, {}, raw);
    await put(out, degraded, cfg, 'localCloudStatus', R.localCloudStatus, {}, raw);
  }
  if (want === 'thresholds' || want === 'all') {
    await put(out, degraded, cfg, 'thresholds', R.thresholds, {}, raw);
  }
  if (want === 'check' || want === 'all') {
    await put(out, degraded, cfg, 'scheduledCheck', R.checkFrequency, {}, raw);
  }
  if (want === 'recording' || want === 'all') {
    await put(out, degraded, cfg, 'recordingPlan', R.recordConfig, {}, (d) => normalizeRecordConfig(d, args.limit));
  }
  return { what: want, ...out, findings, degraded };
}

async function system(args: z.infer<typeof systemBody>, ctx: RunContext): Promise<unknown> {
  const cfg = ctx.cfg();
  if (args.what === 'guia') {
    return guide(args.topic, async (label, path, body) => {
      const r = await readSection(cfg, label, path, body);
      return r.degraded ? { degraded: r.degraded } : { data: r.data };
    });
  }
  const out: Rec = {};
  const degraded: Degraded[] = [];
  const want = args.what;
  const all = want === 'all';
  const summary = want === 'summary' || all;

  if (want === 'ntp' || summary) {
    await put(out, degraded, cfg, 'ntp', R.ntp, {}, (d) => {
      const n = rec(rec(d).NTPSettings ?? d);
      return {
        enabled: bool(n.Enable),
        syncMode: num(n.TimeSyncMode),
        server: str(n.NTPServerAddress),
        port: num(n.NTPServerPort),
        intervalMinutes: num(n.SynchronizationIntervaTime),
        syncToDevices: bool(n.LocalSyncToAllManagerDevice),
        timeZone: str(n.CurrentTimeZone),
        localTime: str(n.LocalTime),
        note: 'This is the authoritative platform clock: Artemis times must be built with the same offset.',
      };
    });
  }
  if (want === 'security' || summary) {
    await put(out, degraded, cfg, 'security', R.securitySetting, {}, (d) => {
      const s = rec(rec(d).SecuritySetting ?? d);
      const lock = rec(s.AccountLock);
      const strength = rec(s.PasswordStrength);
      const expiry = rec(s.PasswordExpiry);
      const remind = rec(s.PasswordExpiryRemind);
      // Measured 2026-12-11: ClientLock/ClientLogout/SecondaryAuth are objects on
      // this firmware ({Enable,Config,Duration} / {Enable}); older builds answered
      // a bare number, so both shapes are accepted instead of reporting null.
      const cl = s.ClientLock;
      const co = s.ClientLogout;
      const sa = s.SecondaryAuth;
      const isObj = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v);
      return {
        accountLock: { failCount: num(lock.FailCount), duration: num(lock.Duration) },
        passwordStrength: { enabled: bool(strength.Enable), strength: num(strength.Strength) },
        passwordExpiry: { enabled: bool(expiry.Enable), config: num(expiry.Config), day: num(expiry.Day) },
        passwordExpiryRemind: { day: num(remind.Day), email: bool(remind.Email) },
        clientLock: isObj(cl)
          ? { enabled: bool(cl.Enable), config: num(cl.Config), duration: num(cl.Duration) }
          : num(cl),
        clientLogout: isObj(co) ? { enabled: bool(co.Enable) } : num(co),
        secondaryAuth: isObj(sa) ? { enabled: bool(sa.Enable) } : null,
        sessionValidityTime: num(rec(s.SessionValidityTime).WebSessionValidityTime),
        note: 'The three password blocks are masked by redactBb (any key containing "password"), so the password policy is not readable here; the "your password will expire" modal comes from the per-login PasswordExpiryRemind value (see hca_doctor).',
      };
    });
    await put(out, degraded, cfg, 'systemProperties', R.systemProperties, {}, raw);
    await put(out, degraded, cfg, 'hotSpare', R.hotSpare, {}, raw);
    await put(out, degraded, cfg, 'accessType', R.accessType, {}, raw);
  }
  if (want === 'storage' || summary) {
    await put(out, degraded, cfg, 'pictureDisk', R.pictureDisk, {}, raw);
    await put(out, degraded, cfg, 'localBuckets', R.localBuckets, {}, raw);
    await put(out, degraded, cfg, 'objectDisk', R.objectDisk, {}, raw);
    await put(out, degraded, cfg, 'localCloudStatus', R.localCloudStatus, {}, raw);
  }
  if (want === 'license' || summary) {
    await put(out, degraded, cfg, 'licenseClock', R.licenseTime, {}, normalizeLicenseTime);
    if (!summary) await put(out, degraded, cfg, 'licenseDetails', R.licenseDetails, {}, normalizeLicenseDetails);
    await put(out, degraded, cfg, 'licenseMachines', R.licenseMachine, {}, raw);
  }
  if (want === 'schedule' || summary) {
    await put(out, degraded, cfg, 'weekSchedule', R.weekSchedule, {}, raw);
    await put(out, degraded, cfg, 'holidays', R.holiday, {}, raw);
    await put(out, degraded, cfg, 'calendar', R.calendar, {}, raw);
  }
  if (want === 'integrations' || summary) {
    await put(out, degraded, cfg, 'openApi', R.openApi, {}, raw);
    await put(out, degraded, cfg, 'thirdParty', R.thirdParty, {}, raw);
    await put(out, degraded, cfg, 'isupAccess', R.isupAccess, {}, raw);
    await put(out, degraded, cfg, 'applications', R.applicationConfig, {}, raw);
    await put(out, degraded, cfg, 'certificates', R.certificates, {}, raw);
    await put(out, degraded, cfg, 'sites', R.rsmSites, {}, raw);
    await put(out, degraded, cfg, 'damNoPermission', R.damNoPermission, {}, raw);
  }
  if (all) {
    await put(out, degraded, cfg, 'activeDirectory', R.activeDirectory, {}, raw);
    await put(out, degraded, cfg, 'emailSettings', R.emailSettings, {}, raw);
    await put(out, degraded, cfg, 'adapterInfo', R.adapterInfo, {}, raw);
  }
  return { what: want, ...out, degraded };
}

async function bbCall(args: z.infer<typeof bbCallBody>, ctx: RunContext): Promise<unknown> {
  const path = args.path.trim().replace(/^\/+/, '').replace(/^ISAPI\/Bumblebee\//i, '');
  const gate = checkBbRoute(path);
  if (!gate.ok) throw new Error(`Refused: ${gate.reason}`);
  const known = findBbEndpoint(path);
  const cfg = ctx.cfg();
  const env = await bbGetEnvelope(cfg, path, args.body, { timings: args.timings });
  return {
    path,
    method: 'GET',
    known: known !== undefined,
    module: known?.module ?? null,
    suggest: known ? [] : nearestBbRoutes(path),
    code: env.code,
    codeMeaning: describeBbCode(env.code),
    errorModule: env.errorModule ?? null,
    data: capPayload(redactBb(env.data ?? null), args.maxChars),
    ...(env.extra ? { serverContext: env.extra } : {}),
    ...(env.timings ? { timings: env.timings } : {}),
    note: 'Bumblebee always answers HTTP 200: the real status is code. 216 = no session/permission, 217 = this route does not accept MT=GET, 2 = the wrapper object is missing, 1 = this plugin does not serve the route.',
  };
}

async function doctor(args: z.infer<typeof doctorBody>, env: NodeJS.ProcessEnv): Promise<unknown> {
  const f = new Findings('hikcentral-admin-mcp');

  f.ok(
    'HCA_READ_ONLY',
    'Reads only issue MT=GET: the read client has no verb parameter, and a hard denylist rejects upgrade/restore/reset/account/credential/photo/SSH/licence-activation routes even with GET.',
  );
  if (envFlag(env.HIKCENTRAL_ADMIN_READONLY)) {
    f.ok('HCA_WRITE_DISABLED', 'HIKCENTRAL_ADMIN_READONLY=1: hca_write is not registered, so this server can only read.');
  } else {
    const writable = bbWritePosture().map((route) => `${route.method} ${route.route}`).join('; ');
    f.warn(
      'HCA_WRITE_POSTURE',
      `hca_write is registered and can change the platform, limited to: ${writable}. Every call needs confirmed:true and dry_run:false, is audited, and nothing outside that allowlist can be written.`,
      'Set HIKCENTRAL_ADMIN_READONLY=1 to unregister it, or limit it from the umbrella with HIKROUTER_READONLY=1 / HIKROUTER_WRITE_ALLOW / HIKROUTER_WRITE_BUDGET.',
    );
  }
  f.info(
    'HCA_CATALOG',
    `${BB_ENDPOINTS.length} internal routes across ${bbModuleCounts().length} modules are catalogued as a hint (augmentation, never the gate).`,
  );

  for (const blank of blankDeclaredValues(env, ['HIKCENTRAL_WEB_HOST', 'HIKCENTRAL_WEB_USER', 'HIKCENTRAL_WEB_PASS'], /^$/)) {
    f.error('HCA_BLANK_VALUE', `${blank} is declared but empty.`,
      `Fill ${blank} in .env or secrets/hikcentral.env, or delete the empty line: an empty variable looks configured and fails later.`);
  }
  const st = bbEnvStatus(env);
  if (!st.host || !st.user || !st.pass) {
    f.error('HCA_NO_CREDENTIALS',
      `Missing web credentials: ${[!st.host && 'HIKCENTRAL_WEB_HOST (or HIKCENTRAL_HOST)', !st.user && 'HIKCENTRAL_WEB_USER', !st.pass && 'HIKCENTRAL_WEB_PASS'].filter(Boolean).join(', ')}.`,
      'These are the portal account of the web client (not the Artemis app key). Add them to .env or secrets/hikcentral.env; values are never printed.');
  } else {
    f.ok('HCA_CREDENTIALS', 'Host, user and password are declared (values hidden).');
  }
  const host = readBbHost(env);
  if (host) {
    const problem = hostProblem(host);
    if (problem) f.error('HCA_HOST', `Host ${host} is not usable: ${problem}.`, 'Use host[:port] without scheme or path, e.g. 192.168.10.10 or 127.0.0.1:443.');
  }
  if (st.tlsDisabled) {
    f.error('HCA_TLS_DISABLED', 'NODE_TLS_REJECT_UNAUTHORIZED=0: certificate verification is off, so the session cookie and the admin payload travel unverified.',
      'Lab only. For a real site set NODE_EXTRA_CA_CERTS and HIKCENTRAL_CA_FILE to the same PEM and remove this variable.');
  }
  if (st.caFile && !env.NODE_EXTRA_CA_CERTS) {
    f.error('HCA_CA_NOT_WIRED', 'HIKCENTRAL_CA_FILE is set but NODE_EXTRA_CA_CERTS is empty: Node only reads the CA bundle at process boot.',
      'Set NODE_EXTRA_CA_CERTS to the same PEM file in the MCP client environment, then restart the MCP service.');
  }

  if (args.probe) {
    if (!host) {
      f.error('HCA_PROBE_SKIPPED', 'probe:true needs a host; without HIKCENTRAL_WEB_HOST/HIKCENTRAL_HOST there is nothing to reach.');
    } else {
      const cfg: BbConfig = {
        host,
        user: env.HIKCENTRAL_WEB_USER ?? '',
        pass: env.HIKCENTRAL_WEB_PASS ?? '',
        timeoutMs: Number(env.HIKCENTRAL_WEB_TIMEOUT_MS ?? 15_000) || 15_000,
        caFile: st.caFile,
        loginAddress: host.split(':')[0],
      };
      try {
        const pre = await bbGetEnvelope(cfg, R.preLogin, {}, { anonymous: true });
        if (pre.code === 0) {
          // Measured: the fields live under Data.PreLogin, not at the root of Data.
          const root = rec(pre.data);
          const d = Object.keys(rec(root.PreLogin)).length ? rec(root.PreLogin) : root;
          f.ok('HCA_PRELOGIN', `Portal reachable: public PreLogin answered (firstUseSystem=${num(d.FirstUseSystem)}, supportLoginType=${str(d.SupportLoginType)}, isLocalIp=${num(d.IsLocalIp)}, showInitFrame=${num(d.ShowInitFrame)}).`);
        } else {
          f.error('HCA_PRELOGIN', `Public PreLogin answered code ${pre.code}: ${describeBbCode(pre.code)}.`, 'The host answers but is not a HikCentral portal, or the path moved in this version.');
        }
      } catch (e) {
        f.add(findingFromError('HCA_PRELOGIN_FAILED', e, 'Check the host, the port and whether the portal is reachable from this machine.'));
      }
      if (st.user && st.pass) {
        try {
          const info = await bbSessionInfo(cfg);
          const l = info.login;
          f.ok('HCA_LOGIN', `Web session established as ${l.userName ?? 'unknown'} (${l.softVersion ?? 'unknown version'}), cookie names: ${info.cookieNames.join(', ')}.`);
          if (typeof l.passwordExpiryRemind === 'number' && l.passwordExpiryRemind > 0) {
            const days = Math.round((l.passwordExpiryRemind / 86_400) * 10) / 10;
            f.warn('HCA_PASSWORD_EXPIRING', `The account password expires in about ${days} day(s) (server value ${l.passwordExpiryRemind}).`,
              'A blocking "password will expire" modal appears in the web client until it is changed or ignored; change it in the portal to avoid a lockout.');
          }
          if (l.haveInnerSuperPermission === false) {
            f.warn('HCA_NOT_SUPER', 'The account does not have inner super permission: some sections will answer code 216.',
              'Use an administrator account if a section is expected to be readable.');
          }
          const lic = await bbGetEnvelope(cfg, R.licenseTime, {});
          if (lic.code === 0) f.ok('HCA_LICENSE', `Licence clock readable (platformStatus=${num(rec(rec(lic.data).LicenseTimeInfo).PlatformStatus)}).`);
          else f.warn('HCA_LICENSE', `Licence clock answered code ${lic.code}: ${describeBbCode(lic.code)}.`);
        } catch (e) {
          f.add(findingFromError('HCA_LOGIN_FAILED', e, 'Check HIKCENTRAL_WEB_USER/HIKCENTRAL_WEB_PASS and whether the account is locked or the password expired.'));
        }
      } else {
        f.info('HCA_PROBE_NO_LOGIN', 'PreLogin was probed anonymously; add the credentials to also verify the login handshake.');
      }
    }
  }

  return { ...f.report(), note: doctorNote('HikCentral portal') };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export async function runTool(name: string, args: Record<string, unknown>, ctx: RunContext): Promise<unknown> {
  switch (name) {
    case 'hca_platform_map':
      return platformMap(platformMapBody.parse(args), ctx);
    case 'hca_alarms':
      return alarms(alarmsBody.parse(args), ctx);
    case 'hca_inventory':
      return inventory(inventoryBody.parse(args), ctx);
    case 'hca_health':
      return health(healthBody.parse(args), ctx);
    case 'hca_system':
      return system(systemBody.parse(args), ctx);
    case 'hca_bb_call':
      return bbCall(bbCallBody.parse(args), ctx);
    case 'hca_doctor':
      return doctor(doctorBody.parse(args), ctx.env);
    case 'hca_write':
      return runWrite(writeBody.parse(args), ctx);
    case 'hca_tour':
      return runTour(tourBody.parse(args), ctx);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
