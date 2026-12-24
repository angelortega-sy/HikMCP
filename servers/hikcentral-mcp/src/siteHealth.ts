import { z } from 'zod';
import { hcPost, hcPostPaged, type HcConfig, type HcProfile } from '@hikmcp/shared';

// `hc_site_health` correlates what a gateway can answer about itself and about
// the installation it fronts, and returns one verdict instead of four tool
// calls that an agent has to reconcile.
//
// The design rule is the same one hd_site_health follows: a partial failure is
// never dressed up as an absence. A denied or failing endpoint becomes
// *_UNREPORTED (critical, with the endpoint named) and never NO_CAMERAS or
// NO_RECORDERS, because those two readings would send an agent to fix a
// site that is actually fine.

export const siteHealthBody = z.object({
  cameraPageSize: z.number().int().min(1).max(500).default(200),
  // Cameras are inventoried through /api/resource/v1/cameras. A big install
  // can exceed the page, and a truncated list must not read as a small site.
  maxReportedOffline: z.number().int().min(0).max(500).default(50),
});

type Severity = 'critical' | 'warning' | 'info';
interface Finding {
  severity: Severity;
  code: string;
  message: string;
  drill_into?: string;
  [k: string]: unknown;
}
const SEVERITY_RANK: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const listOf = (v: unknown, key: string): Record<string, unknown>[] => {
  if (Array.isArray(v)) return v.map(asRecord).filter((x): x is Record<string, unknown> => !!x);
  const r = asRecord(v);
  const inner = r ? r[key] : undefined;
  if (Array.isArray(inner)) return inner.map(asRecord).filter((x): x is Record<string, unknown> => !!x);
  return r ? [r] : [];
};

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));

/**
 * The gateway's `status` is 0-unknown, 1-online, 2-OFFLINE (V3.1.0.0, and the
 * vendor's own openapi-api.yaml agrees). `2` reads as "better than 1" to a
 * human or a model skimming the payload, so the obvious `status === 1 ?
 * 'online' : 'offline'` is exactly backwards on any camera that is down, and
 * `status >= 1` calls every camera online. The mobile-device endpoint in the
 * same YAML uses the opposite convention (0-online, 1-offline), so this cannot
 * be generalised either. Treat an unrecognised value as unknown, never offline.
 */
// Shared with hc_camera_list / hc_device_list. The gateway's `status` is a bare
// number with no label: 1=online, 2=OFFLINE (verified against the live recorder
// and cross-checked with ISAPI). Anything else is `unknown`, never guessed.
// The raw value is kept in the response next to this one; never overwrite it.
export const gatewayState = (status: unknown): 'online' | 'offline' | 'unknown' => {
  const n = typeof status === 'number' ? status : Number(status);
  if (n === 1) return 'online';
  if (n === 2) return 'offline';
  return 'unknown';
};

interface Degraded {
  endpoint: string;
  error: string;
}

const collect = (r: PromiseSettledResult<unknown>, endpoint: string, degraded: Degraded[]): unknown => {
  if (r.status === 'fulfilled') return r.value;
  degraded.push({ endpoint, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
  return null;
};

export async function runSiteHealth(args: unknown, cfg: HcConfig | HcProfile): Promise<unknown> {
  const p = siteHealthBody.parse(args);
  const degraded: Degraded[] = [];

  // Four reads, no writes, no state touched. allSettled so that one dead
  // endpoint cannot take the whole report down with it.
  const [versionR, devicesR, camerasR, recServersR] = await Promise.allSettled([
    hcPost(cfg, '/api/common/v1/version', {}),
    hcPostPaged(cfg, '/api/resource/v1/encodeDevice/encodeDeviceList', { pageNo: 1, pageSize: 100 }),
    hcPostPaged(cfg, '/api/resource/v1/cameras', { pageNo: 1, pageSize: p.cameraPageSize }),
    hcPostPaged(cfg, '/api/resource/v1/recordServer/recordServerList', { pageNo: 1, pageSize: 100 }),
  ]);

  const versionRaw = asRecord(collect(versionR, '/api/common/v1/version', degraded));
  const devicesRaw = collect(devicesR, '/api/resource/v1/encodeDevice/encodeDeviceList', degraded);
  const camerasRaw = collect(camerasR, '/api/resource/v1/cameras', degraded);
  const recServersRaw = collect(recServersR, '/api/resource/v1/recordServer/recordServerList', degraded);
  const platform = versionRaw
    ? { product: str(versionRaw.produceName) || null, version: str(versionRaw.softVersion) || null }
    : null;

  const findings: Finding[] = [];
  if (!platform) {
    findings.push({
      severity: 'critical',
      code: 'PLATFORM_UNREPORTED',
      message: 'Could not read the platform version, so nothing below is confirmed against it.',
      drill_into: 'hc_version',
    });
  }

  // --- recorders -------------------------------------------------------------
  // An endpoint that failed is not an empty list. `deviceFailed` is what keeps
  // a 403 from being reported as a site with no recorders.
  const deviceFailed = devicesRaw === null;
  const recorders = listOf(devicesRaw, 'list').map((d) => {
    const state = gatewayState(d.status);
    return {
      indexCode: str(d.encodeDevIndexCode),
      name: str(d.encodeDevName) || null,
      ip: str(d.encodeDevIp) || null,
      // encodeDevCode is "<model><serial>" with no separator, so it is useful
      // for a human reading it but not something to parse.
      modelAndSerial: str(d.encodeDevCode) || null,
      state,
    };
  });
  const onlineRecorders = recorders.filter((r) => r.state === 'online');
  const offlineRecorders = recorders.filter((r) => r.state === 'offline');
  const unknownRecorders = recorders.filter((r) => r.state === 'unknown');

  if (deviceFailed) {
    findings.push({
      severity: 'critical',
      code: 'RECORDERS_UNREPORTED',
      message: 'The recorder inventory could not be read. This is a permissions or connectivity problem, NOT an empty installation.',
      drill_into: 'hc_device_list',
    });
  } else if (!recorders.length) {
    findings.push({
      severity: 'critical',
      code: 'NO_RECORDERS',
      message: 'The gateway reports zero recorders. Nothing is recording anywhere through it.',
      drill_into: 'hc_device_list',
    });
  } else if (offlineRecorders.length) {
    findings.push({
      severity: onlineRecorders.length ? 'warning' : 'critical',
      code: 'RECORDER_OFFLINE',
      message: `${offlineRecorders.length} of ${recorders.length} recorders offline${onlineRecorders.length ? '' : ' — every recorder is down'}.`,
      drill_into: 'hc_device_list',
      offline_recorders: offlineRecorders.slice(0, p.maxReportedOffline),
    });
  }
  if (unknownRecorders.length) {
    findings.push({
      severity: 'info',
      code: 'RECORDER_STATUS_UNKNOWN',
      message: `${unknownRecorders.length} recorder(s) reported a status this gateway version does not document. Not counted as online.`,
      drill_into: 'hc_device_list',
    });
  }

  // --- cameras ---------------------------------------------------------------
  const cameraFailed = camerasRaw === null;
  const cameras = listOf(camerasRaw, 'list').map((c) => ({
    indexCode: str(c.cameraIndexCode),
    name: str(c.cameraName) || null,
    recorder: str(c.encodeDevIndexCode) || null,
    region: str(c.regionIndexCode) || null,
    state: gatewayState(c.status),
  }));
  const onlineCams = cameras.filter((c) => c.state === 'online');
  const offlineCams = cameras.filter((c) => c.state === 'offline');
  const unknownCams = cameras.filter((c) => c.state === 'unknown');

  if (cameraFailed) {
    findings.push({
      severity: 'critical',
      code: 'CAMERAS_UNREPORTED',
      message: 'The camera inventory could not be read. This is a permissions or connectivity problem, NOT a site with no cameras.',
      drill_into: 'hc_camera_list',
    });
  } else if (!cameras.length) {
    findings.push({
      severity: 'critical',
      code: 'NO_CAMERAS',
      message: 'The gateway reports zero cameras. No video can exist through it.',
      drill_into: 'hc_camera_list',
    });
  } else if (offlineCams.length) {
    findings.push({
      severity: onlineCams.length ? 'warning' : 'critical',
      code: 'CAMERAS_OFFLINE',
      message: `${offlineCams.length} of ${cameras.length} cameras offline${onlineCams.length ? '' : ' — every camera is down'}.`,
      drill_into: 'hc_camera_list',
      offline_cameras: offlineCams.slice(0, p.maxReportedOffline),
      truncated: offlineCams.length > p.maxReportedOffline,
    });
  }
  if (unknownCams.length) {
    findings.push({
      severity: 'info',
      code: 'CAMERA_STATUS_UNKNOWN',
      message: `${unknownCams.length} camera(s) reported an undocumented status. Not counted as offline.`,
      drill_into: 'hc_camera_list',
    });
  }
  if (!cameraFailed && cameras.length >= p.cameraPageSize) {
    findings.push({
      severity: 'warning',
      code: 'CAMERA_LIST_TRUNCATED',
      message: `The camera list filled the page (${p.cameraPageSize}), so these totals are a floor, not the real count. Raise cameraPageSize.`,
      drill_into: 'hc_camera_list',
    });
  }

  // --- the gap this tool cannot close ----------------------------------------
  // The gateway has no endpoint for free space on a recorder's own disk. That
  // is a platform limit, not a bug here, and the honest move is to say so out
  // loud and point at the server that can answer it. An empty
  // recordServerList next to a non-empty encoder list is the signature of
  // local-disk storage: recordServerList only ever lists centralized servers.
  const recServers = recServersRaw === null ? [] : listOf(recServersRaw, 'list');
  const localDisk = recorders.length > 0 && recServers.length === 0;
  if (recorders.length > 0 && localDisk) {
    findings.push({
      severity: 'info',
      code: 'NO_DISK_TELEMETRY',
      message:
        'This gateway cannot report disk space: recordServerList is empty while recorders are present, so the recording lives on each recorder local disk. Use the hikdevice server (hd_storage_checks) against the recorder IP instead.',
      drill_into: 'hd_storage_checks',
      recorders: recorders.map((r) => ({ name: r.name, ip: r.ip })),
      why: 'recordServerList only enumerates centralized storage servers; a recorder with a local disk never appears there.',
    });
  }

  findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  const status: Severity | 'ok' = findings.some((f) => f.severity === 'critical')
    ? 'critical'
    : findings.some((f) => f.severity === 'warning')
      ? 'warning'
      : 'ok';

  const summaryParts = [
    cameras.length
      ? `${onlineCams.length}/${cameras.length} camaras en linea`
      : cameraFailed
        ? 'cameras no reportadas'
        : 'sin camaras',
    recorders.length ? `${recorders.length} grabador(es)` : deviceFailed ? 'grabadores no reportados' : 'sin grabadores',
  ];
  if (offlineCams.length) summaryParts.push(`${offlineCams.length} caida(s)`);
  if (degraded.length) summaryParts.push(`${degraded.length} endpoint(s) sin respuesta`);

  return {
    status,
    summary: summaryParts.join('; '),
    platform,
    host: cfg.host,
    profile: (cfg as HcProfile).name ?? 'default',
    recorders: {
      total: recorders.length,
      online: onlineRecorders.length,
      offline: offlineRecorders.length,
      unknown: unknownRecorders.length,
      detail: recorders,
    },
    cameras: {
      total: cameras.length,
      online: onlineCams.length,
      offline: offlineCams.length,
      unknown: unknownCams.length,
      pageSize: p.cameraPageSize,
      offline_cameras: offlineCams.slice(0, p.maxReportedOffline),
    },
    storage: {
      // What the gateway can and cannot tell you about disk, stated positively
      // so a reader does not have to infer an absence from a missing field.
      disk_telemetry: localDisk ? 'unavailable_on_this_gateway' : recServers.length ? 'centralized_only' : 'unknown',
      record_servers: recServers.length,
      local_disk_recorders: localDisk ? recorders.map((r) => r.ip).filter(Boolean) : [],
      see_also: 'hd_storage_checks (hikdevice server) for local disk space',
    },
    findings,
    degraded,
    hint:
      "Read-only. status 1=online and 2=OFFLINE in the gateway's camera list. Alarms are not included: hc_event_search requires explicit event type ids and srcType, and this tool will not guess them. Disk space needs the hikdevice server.",
  };
}
