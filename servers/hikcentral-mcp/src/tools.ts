import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { auditLog, blankDeclaredValues, describeProtocol, Findings, hostProblem, hcPost, hcPostPaged, isOrderedWindow, normalizeGatewayTime, readonlyFinding, renderPlayerHtml, readConfig, readProfiles, resolveProfile, searchManuals, servePlayerHtml, tcpProbe, type HcConfig, type HcProfile, type ServedPlayer } from '@hikmcp/shared';
import { runSiteHealth, siteHealthBody, gatewayState } from './siteHealth.js';

export { siteHealthBody };

// Single source of truth for what this server exposes. `write:true` tools move
// physical state (PTZ, doors, alarms...) and require confirmed:true + dry_run
// support; with HIKCENTRAL_READONLY=1 they are not registered at all.
export const TOOL_DEFS = [
  { name: 'hc_version', write: false },
  { name: 'hc_device_list', write: false },
  { name: 'hc_camera_list', write: false },
  { name: 'hc_site_health', write: false },
  { name: 'hc_preview_urls', write: false },
  { name: 'hc_view_camera', write: false },
  { name: 'hc_preset_list', write: false },
  { name: 'hc_snapshot', write: false },
  { name: 'hc_door_list', write: false },
  { name: 'hc_ptz_control', write: true },
  { name: 'hc_door_control', write: true },
  { name: 'hc_alarm_trigger', write: true },
  { name: 'hc_person_search', write: false },
  { name: 'hc_vehicle_group_list', write: false },
  { name: 'hc_vehicle_search', write: false },
  { name: 'hc_video_playback_urls', write: false },
  { name: 'hc_video_download_status', write: false },
  { name: 'hc_video_download', write: true },
  { name: 'hc_region_list', write: false },
  { name: 'hc_region_cameras', write: false },
  { name: 'hc_site_list', write: false },
  { name: 'hc_record_server_list', write: false },
  { name: 'hc_event_search', write: false },
  { name: 'hc_event_subscribe', write: true },
  { name: 'hc_event_unsubscribe', write: true },
  { name: 'hc_knowledge_search', write: false },
  { name: 'hc_doctor', write: false },
] as const;

export type ToolName = (typeof TOOL_DEFS)[number]['name'];

export const WRITE_TOOL_NAMES = TOOL_DEFS.filter((t) => t.write).map((t) => t.name);

export function visibleTools(cfg: HcConfig): ToolName[] {
  const names = TOOL_DEFS.map((t) => t.name);
  return ((cfg.readOnly ? names.filter((n) => !(WRITE_TOOL_NAMES as readonly string[]).includes(n)) : names)) as ToolName[];
}

// The gateway reports liveness as a bare `status` number with no label, and the
// same field name means the OPPOSITE thing for mobile devices (0=online there).
// An agent reading `status: 2` has no way to know that means "offline" unless it
// read AGENTS.md, which a client connecting this MCP will never see. So every
// row gets a self-describing `state`. The raw `status` is preserved untouched:
// an agent may need it, and hiding the device's own value would be its own lie.
const withState = (rows: unknown): unknown => {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return row;
    if (!('status' in row)) return row;
    return { ...(row as Record<string, unknown>), state: gatewayState((row as Record<string, unknown>).status) };
  });
};

const DIRECTIONS = ['up', 'down', 'left', 'right', 'zoomIn', 'zoomOut'] as const;
const COMMANDS: Record<(typeof DIRECTIONS)[number], string> = {
  up: 'UP', down: 'DOWN', left: 'LEFT', right: 'RIGHT', zoomIn: 'ZOOM_IN', zoomOut: 'ZOOM_OUT',
};

export const ptzBody = z.object({
  cameraId: z.string(),
  direction: z.enum(DIRECTIONS),
  stop: z.boolean().default(false),
  speed: z.number().int().min(20).max(60).default(40),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(false),
});

// YAML /api/acs/v1/door/doControl: up to 10 doors per call.
// controlType: 0-remain open, 1-close, 2-open, 3-remain closed.
// controlDirection: 0-entry, 1-exit (regular doors: 0 only).
export const doorBody = z.object({
  doorIndexCodes: z.array(z.string()).min(1).max(10),
  controlType: z.number().int().min(0).max(3),
  controlDirection: z.number().int().min(0).max(1).default(0),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(false),
});

// YAML /api/eventService/v1/generalEventRule/triggerAlarm (minVersion V2.0.0).
// Fires a configured generic event rule: use for tests/drills, never silently.
export const alarmBody = z.object({
  ruleIndexCodes: z.string().min(1).max(32),
  description: z.string().min(1).max(128),
  alarmPriority: z.number().int().min(1).max(3),
  triggerPopupWindows: z.number().int().min(0).max(1).default(0),
  linkCameraList: z.array(z.object({ cameraIndexCode: z.string(), recordType: z.number().int().optional() })).default([]),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(false),
});

// YAML /api/resource/v1/person/personList (pageSize 1-500, PII in results:
// live-verify and logs must only print counts, never records).
export const personBody = z.object({
  pageNo: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
});

// YAML /api/resource/v1/vehicle/vehicleList. vehicleGroupIndexCode is
// REQUIRED by the gateway (verified live: code 2 without it). Discover it
// via vehicleGroupList first.
export const vehicleBody = z.object({
  pageNo: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
  vehicleGroupIndexCode: z.string(),
});

// YAML /api/video/v1/cameras/previewURLs. Live stream URLs only — the MCP
// never fetches or proxies the stream itself.
// protocol was verified live against V3.1.0.0: rtsp, websocket, hls and rtmp
// are all accepted; "ws" is NOT (code 2 [protocol parameter error]).
// hls returns http:// and websocket returns ws://, which is what browsers can
// play; rtsp needs an external player (ffmpeg/VLC) on the client machine.
// Renders a local, self-contained player page for one camera so a human (or an
// agent driving a browser) can actually watch it instead of copying an RTSP URL.
// The page is written to a temp dir and the live stream token inside it expires
// on its own, so we clear stale players on every call. `open` spawns the OS
// browser, which is a local side effect, so it needs confirmed:true.
export const viewCameraBody = z.object({
  cameraId: z.string().min(1),
  protocol: z.enum(['rtsp', 'websocket', 'hls', 'rtmp']).default('hls'),
  streamType: z.union([z.literal(0), z.literal(1)]).default(0),
  transmode: z.union([z.literal(0), z.literal(1)]).default(1),
  open: z.boolean().default(false),
  confirmed: z.boolean().default(false),
});

// Players hold a short-lived stream token: keep only the newest few around.
const PLAYER_DIR = process.env.HIKCENTRAL_PLAYER_DIR || join(tmpdir(), 'hikmcp-players');
const PLAYER_KEEP = 5;
const SAFE_ID = /[^a-zA-Z0-9_-]/g;

function writePlayer(html: string, cameraId: string): string {
  mkdirSync(PLAYER_DIR, { recursive: true });
  // Drop older players so tokens don't pile up on disk.
  const stale = readdirSync(PLAYER_DIR)
    .filter((f) => f.startsWith('cam-') && f.endsWith('.html'))
    .sort();
  for (const f of stale.slice(0, Math.max(0, stale.length - PLAYER_KEEP + 1))) {
    try { unlinkSync(join(PLAYER_DIR, f)); } catch { /* best effort */ }
  }
  const file = join(PLAYER_DIR, `cam-${cameraId.replace(SAFE_ID, '_')}-${Date.now()}.html`);
  writeFileSync(file, html, 'utf8');
  return file;
}

export const previewUrlsBody = z.object({
  cameraIds: z.array(z.string()).min(1).max(500),
  protocol: z.enum(['rtsp', 'websocket', 'hls', 'rtmp']).default('rtsp'),
  streamType: z.union([z.literal(0), z.literal(1)]).default(0),
  transmode: z.union([z.literal(0), z.literal(1)]).default(1),
});

// YAML /api/video/v1/cameras/playbackURLs. Returns {url, authentication} per
// segment — URLs only, the MCP never fetches streams. uuid pages segments.
// beginTime/endTime are normalized to the gateway's strict format
// (see shared/hikTime.ts): callers may pass naive local timestamps.
export const playbackUrlsBody = z.object({
  cameraIndexCode: z.string(),
  beginTime: z.string(),
  endTime: z.string(),
  recordType: z.enum(['0', '1']).default('0'),
  protocol: z.enum(['rtsp', 'websocket', 'hls', 'rtmp']).default('rtsp'),
  transmode: z.enum(['0', '1']).default('1'),
  uuid: z.string().optional(),
});

// YAML /api/eventService/v1/eventRecords/page (minVersion V1.5.0).
// Live-verified 2026-09-29 on V3.1.0.0:
//   * ALL of eventTypes, srcType, srcIndexs, startTime, endTime, pageNo, pageSize
//     are mandatory. Omitting pageSize -> code 2 [pageSize parameter error];
//     eventType (singular) -> code 2 [eventTypes parameter error].
//   * subSrcType/subSrcIndexs are ONLY for ANPR blacklist/whitelist lookups.
//   * 24h and 30d windows both return total:0, i.e. the endpoint answers
//     correctly on a box that simply has no events recorded.
// /api/resource/v1/regions (minVersion V1.5.0). Live: returns 7 top-level
// regions (parentIndexCode "-1") with LOWERCASE keys (indexCode/name), while the
// YAML resDemo shows "IndexCode"/"Name". siteIndexCode is marked required:true in
// the YAML but the gateway answers fine without it, so it stays optional here.
export const regionListBody = z.object({
  pageNo: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
  siteIndexCode: z.string().optional(),
});

export const regionCamerasBody = z.object({
  regionId: z.string().min(1),
  pageNo: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
  siteIndexCode: z.string().optional(),
  deviceType: z.enum(['encodeDevice', 'camera', 'acsDevice', 'door']).optional(),
});

export const eventSearchBody = z.object({
  eventTypes: z.string().min(1, 'CSV of event type ids, e.g. "131329"'),
  srcType: z.enum(['region', 'acsDevice', 'door', 'encodeDevice', 'camera']),
  srcIndexs: z.string().min(1).optional(),
  startTime: z.string(),
  endTime: z.string(),
  pageNo: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
  sortField: z.enum(['TriggeringTime']).default('TriggeringTime'),
  orderType: z.union([z.literal(0), z.literal(1)]).default(1),
  subSrcType: z.string().optional(),
  subSrcIndexs: z.string().optional(),
});

// YAML /api/video/v1/download + /downloadURL (minVersion V2.4). Two-step:
// hc_video_download starts the task (returns downloadID, valid 10 min),
// hc_video_download_status polls {percent, url}. Start is the action.
//
// The gateway rejects windows longer than 1 minute with the SAME code 2 /
// "beginTime and endTime parameter error" it uses for malformed dates
// (verified live 2026-09-29: 30s and 1min OK, 2min+ rejected). Guarding the
// span here turns an opaque gateway error into an actionable message.
export const DOWNLOAD_MAX_WINDOW_MS = 60_000;

export const downloadBody = z.object({
  url: z.string(),
  authentication: z.string(),
  beginTime: z.string(),
  endTime: z.string(),
  videoType: z.number().int().min(0).max(1).default(1),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(false),
});

// YAML /api/eventService/v1/eventSubscriptionByEventTypes. The gateway pushes
// to eventDest (REST callback): the host running this server must expose that
// URL, otherwise events queue server-side unseen. token travels in args and is
// redacted from audit logs by shared redact().
export const subscribeBody = z.object({
  eventTypes: z.array(z.number().int().min(100000).max(2147483647)).min(1).max(256),
  eventDest: z.string().url(),
  token: z.string().min(1),
  passBack: z.number().int().min(0).max(1).default(0),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(false),
});

// YAML /api/eventService/v1/eventUnSubscriptionByEventTypes.
export const unsubscribeBody = z.object({
  eventTypes: z.array(z.number().int().min(100000).max(2147483647)).min(1).max(256),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(false),
});

// Snapshot captures come back as data-uri JPEGs (YAML resDemo). Return them
// as MCP image blocks instead of JSON text so they don't blow up the context.
export function formatSnapshot(data: unknown): CallToolResult {
  if (typeof data === 'string') {
    const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(data.trim());
    if (m) return { content: [{ type: 'image', data: m[2], mimeType: `image/${m[1]}` }] };
  }
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

// hc_knowledge_search: offline lexical search over the local HikCentral manual
// corpus (.knowledge/raw, built by scripts/extract-manuals.py). It does NOT
// touch the gateway, so unlike every other tool it works with zero credentials.
// Scoped to the HikCentral docs so the agent gets platform answers.
export const knowledgeBody = z.object({
  query: z.string().min(2).max(300),
  topK: z.number().int().min(1).max(20).default(5),
});

// hc_doctor: same shape as hd_doctor, and for the same reason. The question a
// client asks when nothing works is "why is this not connecting", and the answer
// is almost never a single fact: a blank var, a gateway host with a scheme, a CA
// file that never reaches Node, an audit trail going to stderr. probe is OFF by
// default because the most common question is answerable without the network,
// and a 10s timeout in front of it hides the diagnosis behind the symptom.
export const doctorBody = z.object({
  probe: z.boolean().default(false),
  gateway: z.string().optional(),
});

const DOCTOR_NOTE = 'This tool never contacts the gateway unless probe:true, and never prints a secret value. Its output is safe to paste into a ticket.';

/**
 * hc_doctor: why does this server not answer? Every check is a finding, never a
 * throw, because a doctor that crashes on the broken configuration is useless
 * exactly when it is needed. The report names variables, files and hosts but
 * never a value, so it can be pasted into a ticket as-is.
 */
async function centralDoctor(probe: boolean, wanted: string | undefined): Promise<unknown> {
  const f = new Findings('hikcentral-mcp');
  const env = process.env;

  // --- credentials ---------------------------------------------------------
  for (const blank of blankDeclaredValues(env, ['HIKCENTRAL_HOST', 'HIKCENTRAL_APPKEY', 'HIKCENTRAL_APPSECRET'], /^$/)) {
    f.error('HC_BLANK_VALUE', `${blank} is declared but empty.`,
      `Copy .env.example to .env and fill it, or delete the empty line: an empty ${blank} is worse than a missing one because it looks configured.`);
  }
  let profiles: HcProfile[] = [];
  try {
    profiles = readProfiles(env);
  } catch (e) {
    f.error('HC_NO_CREDENTIALS', `No gateway credentials resolved: ${(e as Error).message}`,
      'Run: pnpm add-device --central (it writes HIKCENTRAL_HOST/APPKEY/APPSECRET and checks the HMAC signature against the live gateway).');
  }
  if (profiles.length) {
    f.ok('HC_PROFILES', `${profiles.length} gateway profile(s) resolved: ${profiles.map((p) => p.name).join(', ')}.`);
    if (profiles.length > 1) {
      f.info('HC_MULTI_GATEWAY', `${profiles.length} gateways are configured, so a call that omits "gateway" uses "${profiles[0].name}".`,
        `Pass gateway explicitly (${profiles.map((p) => `"${p.name}"`).join(', ')}) when you meant another one.`);
    }
    const target = wanted ? profiles.find((p) => p.name === wanted) : undefined;
    if (wanted && !target) {
      f.error('HC_UNKNOWN_GATEWAY', `gateway "${wanted}" is not one of: ${profiles.map((p) => p.name).join(', ')}.`, 'Use one of the listed names, or omit "gateway".');
    } else {
      const t = target ?? profiles[0];
      const problem = hostProblem(t.host);
      if (problem) {
        f.error('HC_HOST', `Host ${t.host} is not usable: ${problem}.`,
          'Use the bare host without scheme or path, e.g. 192.168.10.10. hcPost always speaks https:// + /artemis, so including them here breaks the signature path.');
      } else {
        f.ok('HC_HOST', `Host ${t.host} is a usable address.`);
      }
    }
  }

  // --- TLS: the two variables that must agree, and the one that must not exist
  const caFile = env.HIKCENTRAL_CA_FILE;
  const extraCa = env.NODE_EXTRA_CA_CERTS;
  if (caFile && !extraCa) {
    // Caught at boot in index.ts, but a doctor that cannot name it is a doctor
    // that gets ignored: the config "looks set" and TLS still fails.
    f.error('HC_CA_FILE_UNUSED', 'HIKCENTRAL_CA_FILE is set but NODE_EXTRA_CA_CERTS is empty, so the CA is never used and TLS verification will fail.',
      'Node only reads NODE_EXTRA_CA_CERTS at startup. Point both at the same PEM: set HIKCENTRAL_CA_FILE=... and NODE_EXTRA_CA_CERTS=... (the path as seen by the MCP process, absolute), then restart the MCP service.');
  } else if (caFile) {
    f.ok('HC_CA_FILE', 'HIKCENTRAL_CA_FILE and NODE_EXTRA_CA_CERTS are both set, so the private CA can be trusted.');
  }
  if (/^(1|true|yes|0)$/i.test(env.NODE_TLS_REJECT_UNAUTHORIZED ?? '')) {
    f.error('HC_TLS_DISABLED', `NODE_TLS_REJECT_UNAUTHORIZED=${env.NODE_TLS_REJECT_UNAUTHORIZED}: certificate validation is off for this process.`,
      'Fine for a lab with a self-signed gateway, not for anything else. Remove it and use HIKCENTRAL_CA_FILE + NODE_EXTRA_CA_CERTS with the real CA.');
  }

  // --- audit: silent by default, which is the worst possible default
  if (!env.HIKCENTRAL_AUDIT_FILE && !env.MCP_AUDIT_FILE) {
    f.warn('HC_NO_AUDIT_FILE', 'No audit file is configured, so every tool call is logged to stderr and the MCP client never sees it.',
      'Set HIKCENTRAL_AUDIT_FILE to a writable path (append mode). PTZ, doors and alarm triggers are physical actions; without this there is no record of who moved what.');
  } else {
    f.ok('HC_AUDIT_FILE', 'An audit file is configured, so tool calls are recorded to disk.');
  }

  // --- timeouts: on-prem gateways are slow and the 10s default is a real trap
  if (!env.HIKCENTRAL_TIMEOUT_MS) {
    f.warn('HC_DEFAULT_TIMEOUT', 'HIKCENTRAL_TIMEOUT_MS is not set, so every call is capped at 10s.',
      'On-prem gateways routinely answer site-wide reports slower than that. Set HIKCENTRAL_TIMEOUT_MS=60000 before concluding a call "hangs".');
  }

  if (!env.HIKCENTRAL_USERID) {
    f.info('HC_NO_USERID', 'HIKCENTRAL_USERID is not set.',
      'Only some endpoints need it (person/vehicle search). If those return an empty or forbidden result, this is the first thing to check.');
  }

  // --- safety posture ------------------------------------------------------
  f.add(readonlyFinding('HIKCENTRAL', 'the gateway', /^(1|true|yes)$/i.test(env.HIKCENTRAL_READONLY ?? ''),
    WRITE_TOOL_NAMES.length,
    `Registered reads: ${TOOL_DEFS.length - WRITE_TOOL_NAMES.length} of ${TOOL_DEFS.length} tools.`,
    'The same appKey also opens doors and moves PTZ on real sites.'));

  // --- optional live probe -------------------------------------------------
  let probeResult: Record<string, unknown> | null = null;
  if (probe && profiles.length) {
    const t = (wanted ? profiles.find((p) => p.name === wanted) : undefined) ?? profiles[0];
    let cfg: HcConfig;
    try {
      cfg = readConfig(env);
    } catch (e) {
      f.error('HC_PROBE_NO_CONFIG', `Cannot build a request: ${(e as Error).message}`, 'Fill the variables listed above and retry.');
      return { ...f.report(), probed: probe, probe: null, note: DOCTOR_NOTE };
    }
    try {
      const tcp = await tcpProbe(t.host, 443);
      f.ok('HC_TCP', `Port 443 answered on ${t.host} (${tcp.latencyMs} ms).`);
    } catch (e) {
      f.error('HC_TCP', `Cannot open a TCP connection to ${t.host}:443 — ${(e as Error).message}`,
        'ECONNREFUSED means the host is alive but nothing serves HTTPS there (wrong port, or that IP is not a gateway). ETIMEDOUT means no route: firewall, VLAN or wrong IP.');
    }
    try {
      // The cheapest signed call there is, and the same one hc_version uses, so
      // a pass here means the HMAC key, the clock and the network are all fine.
      // El gateway devuelve la version con el nombre del producto, no con una
      // clave `version`: medido en vivo, /api/common/v1/version responde
      // {produceName, softVersion} y NO {version}. Leer `version` daria siempre
      // null y el hallazgo diria "unknown" con la llamada teniendo exito.
      const version = await hcPost(cfg, '/api/common/v1/version', {}) as Record<string, unknown>;
      const label = String(version?.softVersion ?? version?.version ?? 'unknown');
      f.ok('HC_AUTH', `Signed a request and the gateway accepted it (version ${label}).`);
      probeResult = { authenticated: true, version: label };
    } catch (e) {
      const code = (e as { code?: string })?.code ?? 'UNKNOWN';
      f.error('HC_AUTH', `Credentials were sent but the gateway refused the call (${code}): ${(e as Error).message}`,
        /sign|key|timestamp|appkey/i.test((e as Error).message)
          ? 'The signature is HMAC over appKey + nonce + timestamp, so check HIKCENTRAL_APPKEY/HIKCENTRAL_APPSECRET AND the clock: a gateway that drifts more than a few minutes rejects every call. Describe the code with hc_knowledge_search.'
          : 'Check HIKCENTRAL_HOST and that the profile is allowed to call the Artemis API for that site. hc_knowledge_search explains the gateway error code.');
    }
  } else if (!probe) {
    f.info('HC_PROBE_SKIPPED', 'No network check was made.', 'Pass probe:true to test port 443 and sign one request. It separates "config is wrong" from "network is down", and it is the only check that can catch a clock drift.');
  }

  return { ...f.report(), probed: probe, probe: probeResult, note: DOCTOR_NOTE };
}

export async function runTool(name: string, args: Record<string, unknown>, cfg: HcConfig | HcProfile[]): Promise<unknown> {
  const start = Date.now();
  try {
    // hc_knowledge_search answers from the local manual corpus, not from the
    // gateway: it must work with zero credentials (docs are useful before any
    // gateway is even reachable), so it never resolves a profile.
    if (name === 'hc_knowledge_search') {
      const p = knowledgeBody.parse(args);
      const data = searchManuals(p.query, { docPrefix: 'Hikcentral', topK: p.topK });
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return data;
    }
    // Same reasoning one step further, and it has to come before resolveProfile:
    // a doctor that needs a working profile cannot report that the profile is
    // what is broken. It reads the env itself and turns every problem into a
    // finding, so it answers on a half-configured install instead of throwing.
    if (name === 'hc_doctor') {
      const p = doctorBody.parse(args);
      const data = await centralDoctor(p.probe, args.gateway as string | undefined);
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return data;
    }
    const target = Array.isArray(cfg) ? resolveProfile(cfg, args.gateway as string | undefined) : { ...cfg, name: 'default' };
    if (target.readOnly && (WRITE_TOOL_NAMES as readonly string[]).includes(name)) {
      throw new Error(`Refused: server runs with HIKCENTRAL_READONLY=1, write tool '${name}' is disabled.`);
    }
    const data = await runInner(name, args, target);
    auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
    return data;
  } catch (e) {
    auditLog({ tool: name, ok: false, ms: Date.now() - start, args, error: (e as Error).message });
    throw e;
  }
}

async function runInner(name: string, args: Record<string, unknown>, cfg: HcConfig): Promise<unknown> {
  switch (name) {
    case 'hc_version': return hcPost(cfg, '/api/common/v1/version', {});
    case 'hc_site_health': return runSiteHealth(args, cfg);
    case 'hc_device_list': {
      // Physical inventory: NVRs/encoders, not cameras. Returns the whole inventory
      // (pageNo/pageSize bound the per-page request only; pages are aggregated).
      const { pageNo = 1, pageSize = 100 } = args as { pageNo?: number; pageSize?: number };
      return withState(await hcPostPaged(cfg, '/api/resource/v1/encodeDevice/encodeDeviceList', { pageNo, pageSize }));
    }
    case 'hc_camera_list': {
      const { pageNo = 1, pageSize = 100 } = args as { pageNo?: number; pageSize?: number };
      return withState(await hcPostPaged(cfg, '/api/resource/v1/cameras', { pageNo, pageSize }));
    }
    case 'hc_preview_urls': {
      // YAML contract is single-camera per request: fan out client-side.
      const p = previewUrlsBody.parse(args);
      // A bare URL is not enough: `rtsp://…` reads like "here is your video" to
      // an agent that has no way to know no browser opens it (observed live
      // 2026-10-01). The gateway payload stays untouched; we add what opens it,
      // the same rule `state` follows for camera rows.
      //
      // Second blind spot (fixed here): the gateway hands back a URL even for
      // a camera that is DOWN, so a bare URL also reads as "the camera works".
      // One inventory read maps every requested id to its translated state
      // (gatewayState: 1-online, 2-offline, else unknown); a failed lookup
      // degrades to the old shape instead of failing the whole call.
      const info = describeProtocol(p.protocol);
      let stateOf: Map<string, string> | null = null;
      try {
        const cams = await hcPostPaged(cfg, '/api/resource/v1/cameras', { pageNo: 1, pageSize: 100 });
        if (Array.isArray(cams)) {
          stateOf = new Map(
            (cams as Record<string, unknown>[])
              .filter((c) => c && typeof c === 'object' && typeof c.cameraIndexCode === 'string')
              .map((c) => [c.cameraIndexCode as string, gatewayState(c.status)]),
          );
        }
      } catch { /* degraded: URLs without state */ }
      const out: unknown[] = [];
      for (const cameraIndexCode of p.cameraIds) {
        const data = await hcPost(cfg, '/api/video/v1/cameras/previewURLs', {
          cameraIndexCode, streamType: p.streamType, protocol: p.protocol, transmode: p.transmode,
        });
        const base = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
        const state = stateOf?.get(cameraIndexCode);
        out.push({
          cameraIndexCode,
          ...base,
          ...(state ? { state } : {}),
          ...(state === 'offline' ? { warning: 'Camera is offline (status 2): this URL will not play until the camera is back. Check hc_site_health / hc_camera_list for the cause.' } : {}),
          ...(state === 'unknown' ? { warning: 'Camera state is unknown (no documented status): this URL may not play. Check hc_site_health before trusting it.' } : {}),
          protocol: p.protocol, browser: info.browser, opens_with: info.opens_with, advice: info.advice,
        });
      }
      return out;
    }
    case 'hc_view_camera': {
      const p = viewCameraBody.parse(args);
      const data = await hcPost(cfg, '/api/video/v1/cameras/previewURLs', {
        cameraIndexCode: p.cameraId, streamType: p.streamType, protocol: p.protocol, transmode: p.transmode,
      }) as { url?: string } | null;
      if (!data?.url) throw new Error('Gateway returned no stream URL for this camera.');
      // Best effort: a friendlier title, but never fail the whole call on it.
      // The same row also carries the camera's liveness (status 2 = offline):
      // the gateway returns a URL even for a down camera, so the state rides
      // along instead of letting a dead URL read as "here is your video".
      let name: string | undefined;
      let state: string | null = null;
      try {
        const cams = await hcPostPaged(cfg, '/api/resource/v1/cameras', { pageNo: 1, pageSize: 100 });
        const hit = (cams as { cameraIndexCode?: string; cameraName?: string; status?: unknown }[] | undefined)
          ?.find((c) => c.cameraIndexCode === p.cameraId);
        if (hit?.cameraName) name = hit.cameraName;
        if (hit) state = gatewayState(hit.status);
      } catch { /* name/state are cosmetic */ }
      const html = renderPlayerHtml({ cameraId: p.cameraId, cameraName: name, url: data.url, protocol: p.protocol, live: true });
      const playerFile = writePlayer(html, p.cameraId);
      // Serve the same page over loopback as well: a file:// page cannot pull
      // an HLS playlist in Chrome/Firefox (hls.js needs XHR), so the file alone
      // would load but never play there. Best effort: the file stays the fallback.
      let served: ServedPlayer | undefined;
      try { served = await servePlayerHtml(html); } catch { /* file fallback */ }
      const target = served?.url ?? playerFile;
      const info = describeProtocol(p.protocol);
      let opened = false;
      let note: string | undefined;
      if (p.open) {
        if (!p.confirmed) {
          note = 'Set confirmed:true to open the browser window.';
        } else {
          const { spawn } = await import('node:child_process');
          const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
          const argv = process.platform === 'win32' ? ['/c', 'start', '', target] : [target];
          spawn(cmd, argv, { detached: true, stdio: 'ignore' }).unref();
          opened = true;
        }
      }
      return {
        cameraId: p.cameraId, cameraName: name ?? null, protocol: p.protocol,
        ...(state ? { state } : {}),
        ...(state === 'offline' ? { warning: 'Camera is offline (status 2): the player will load but the stream will not play until the camera is back.' } : {}),
        ...(state === 'unknown' ? { warning: 'Camera state is unknown (no documented status): the stream may not play. Check hc_site_health before trusting it.' } : {}),
        browser: info.browser, opens_with: info.opens_with, advice: info.advice,
        playerFile,
        playerUrl: served?.url ?? null,
        playerUrlExpiresInMs: served?.expiresInMs ?? null,
        opened,
        ...(note ? { note } : {}),
        hint: info.browser
          ? (served
            ? 'Abre playerUrl en el navegador para ver la camara en vivo. Se sirve desde 127.0.0.1 y se apaga solo; playerFile es la copia en disco.'
            : 'Abre playerFile en un navegador para ver la camara en vivo.')
          : `El protocolo ${p.protocol} no se reproduce en el navegador. ${info.advice}`,
      };
    }
    case 'hc_preset_list': return hcPost(cfg, '/api/video/v1/presets/searches', { cameraIndexCode: args.cameraId });
    case 'hc_snapshot': return hcPost(cfg, '/api/video/v1/camera/capture', { cameraIndexCode: args.cameraId });
    case 'hc_ptz_control': {
      const p = ptzBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval.');
      const body = { cameraIndexCode: p.cameraId, command: COMMANDS[p.direction], action: p.stop ? 1 : 0, speed: p.speed };
      if (p.dry_run) return { dry_run: true, path: '/api/video/v1/ptzs/controlling', body };
      return hcPost(cfg, '/api/video/v1/ptzs/controlling', body);
    }
    case 'hc_door_list': {
      const { pageNo = 1, pageSize = 100 } = args as { pageNo?: number; pageSize?: number };
      return hcPostPaged(cfg, '/api/resource/v1/acsDoor/acsDoorList', { pageNo, pageSize });
    }
    case 'hc_door_control': {
      const p = doorBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval.');
      const body = { doorIndexCodes: p.doorIndexCodes, controlType: p.controlType, controlDirection: p.controlDirection };
      if (p.dry_run) return { dry_run: true, path: '/api/acs/v1/door/doControl', body };
      return hcPost(cfg, '/api/acs/v1/door/doControl', body);
    }
    case 'hc_alarm_trigger': {
      const p = alarmBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval.');
      const body = {
        generalEventRuleIndexCodes: p.ruleIndexCodes,
        description: p.description,
        alarmPriority: p.alarmPriority,
        triggerPopupWindows: p.triggerPopupWindows,
        ...(p.linkCameraList.length ? { linkCameraList: p.linkCameraList } : {}),
      };
      if (p.dry_run) return { dry_run: true, path: '/api/eventService/v1/generalEventRule/triggerAlarm', body };
      return hcPost(cfg, '/api/eventService/v1/generalEventRule/triggerAlarm', body);
    }
    case 'hc_person_search': {
      const p = personBody.parse(args);
      return hcPostPaged(cfg, '/api/resource/v1/person/personList', { pageNo: p.pageNo, pageSize: p.pageSize });
    }
    case 'hc_vehicle_search': {
      const p = vehicleBody.parse(args);
      return hcPostPaged(cfg, '/api/resource/v1/vehicle/vehicleList', {
        pageNo: p.pageNo, pageSize: p.pageSize, vehicleGroupIndexCode: p.vehicleGroupIndexCode,
      });
    }
    case 'hc_vehicle_group_list': {
      const { pageNo = 1, pageSize = 100 } = args as { pageNo?: number; pageSize?: number };
      return hcPostPaged(cfg, '/api/resource/v1/vehicleGroup/vehicleGroupList', { pageNo, pageSize });
    }
    case 'hc_video_playback_urls': {
      const p = playbackUrlsBody.parse(args);
      // The gateway only accepts yyyy-MM-ddTHH:mm:ss±HH:mm (no ms, numeric
      // offset). Callers pass loose local times, so normalize before signing.
      const beginTime = normalizeGatewayTime(p.beginTime);
      const endTime = normalizeGatewayTime(p.endTime);
      if (!isOrderedWindow(beginTime, endTime)) {
        throw new Error(`Invalid window: beginTime (${beginTime}) is after endTime (${endTime}).`);
      }
      return hcPost(cfg, '/api/video/v1/cameras/playbackURLs', {
        cameraIndexCode: p.cameraIndexCode, beginTime, endTime,
        recordType: p.recordType, protocol: p.protocol, transmode: p.transmode,
        // uuid pages segments: omit on first search (gateway rejects uuid:'null',
        // verified live), pass the returned uuid for the next page.
        ...(p.uuid ? { uuid: p.uuid } : {}),
      });
    }
    case 'hc_video_download': {
      const p = downloadBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval.');
      const body = {
        url: p.url, authentication: p.authentication,
        beginTime: normalizeGatewayTime(p.beginTime), endTime: normalizeGatewayTime(p.endTime),
        videoType: p.videoType,
      };
      if (!isOrderedWindow(body.beginTime, body.endTime)) {
        throw new Error(`Invalid window: beginTime (${body.beginTime}) is after endTime (${body.endTime}).`);
      }
      const span = new Date(body.endTime).getTime() - new Date(body.beginTime).getTime();
      if (span > DOWNLOAD_MAX_WINDOW_MS) {
        throw new Error(
          `Window too long: /api/video/v1/download accepts at most ${DOWNLOAD_MAX_WINDOW_MS / 60_000} minute `
          + `per call (requested ${Math.round(span / 1000)}s). Split the range into consecutive <=60s `
          + `downloads, or use hc_video_playback_urls (no such limit) for streaming.`,
        );
      }
      if (p.dry_run) return { dry_run: true, path: '/api/video/v1/download', body };
      return hcPost(cfg, '/api/video/v1/download', body);
    }
    case 'hc_video_download_status': {
      const { downloadID } = z.object({ downloadID: z.union([z.string(), z.number()]) }).parse(args);
      return hcPost(cfg, '/api/video/v1/downloadURL', { downloadID });
    }
    case 'hc_region_list': {
      const p = regionListBody.parse(args);
      return hcPostPaged(cfg, '/api/resource/v1/regions', { pageNo: p.pageNo, pageSize: p.pageSize, ...(p.siteIndexCode ? { siteIndexCode: p.siteIndexCode } : {}) });
    }
    case 'hc_region_cameras': {
      const p = regionCamerasBody.parse(args);
      return hcPostPaged(cfg, '/api/resource/v1/regions/regionIndexCode/cameras', {
        pageNo: p.pageNo, pageSize: p.pageSize, regionIndexCode: p.regionId,
        ...(p.siteIndexCode ? { siteIndexCode: p.siteIndexCode } : {}),
        ...(p.deviceType ? { deviceType: p.deviceType } : {}),
      });
    }
    case 'hc_site_list': {
      const { pageNo = 1, pageSize = 100 } = args as { pageNo?: number; pageSize?: number };
      return hcPostPaged(cfg, '/api/resource/v1/site/siteList', { pageNo, pageSize });
    }
    case 'hc_record_server_list': {
      const { pageNo = 1, pageSize = 100 } = args as { pageNo?: number; pageSize?: number };
      return hcPostPaged(cfg, '/api/resource/v1/recordServer/recordServerList', { pageNo, pageSize });
    }
    case 'hc_event_search': {
      const p = eventSearchBody.parse(args);
      const body = {
        eventTypes: p.eventTypes, srcType: p.srcType, startTime: normalizeGatewayTime(p.startTime), endTime: normalizeGatewayTime(p.endTime),
        pageNo: p.pageNo, pageSize: p.pageSize, sortField: p.sortField, orderType: p.orderType,
        ...(p.srcIndexs ? { srcIndexs: p.srcIndexs } : {}),
        ...(p.subSrcType ? { subSrcType: p.subSrcType } : {}),
        ...(p.subSrcIndexs ? { subSrcIndexs: p.subSrcIndexs } : {}),
      };
      if (!isOrderedWindow(body.startTime, body.endTime)) throw new Error('Refused: startTime must be before endTime.');
      return hcPost(cfg, '/api/eventService/v1/eventRecords/page', body);
    }
    case 'hc_event_subscribe': {
      const p = subscribeBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval.');
      const body = { eventTypes: p.eventTypes, eventDest: p.eventDest, token: p.token, passBack: p.passBack };
      if (p.dry_run) return { dry_run: true, path: '/api/eventService/v1/eventSubscriptionByEventTypes', body };
      return hcPost(cfg, '/api/eventService/v1/eventSubscriptionByEventTypes', body);
    }
    case 'hc_event_unsubscribe': {
      const p = unsubscribeBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval.');
      const body = { eventTypes: p.eventTypes };
      if (p.dry_run) return { dry_run: true, path: '/api/eventService/v1/eventUnSubscriptionByEventTypes', body };
      return hcPost(cfg, '/api/eventService/v1/eventUnSubscriptionByEventTypes', body);
    }
    default: throw new Error(`Unknown tool: ${name}`);
  }
}
