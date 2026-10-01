#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadEnvFile, readProfiles, redact, VERSION, type HcProfile } from '@hikmcp/shared';
import { TOOL_DEFS, formatSnapshot, knowledgeBody, runTool, siteHealthBody, visibleTools } from './tools.js';

// MCP clients spawn us with their own environment, which usually lacks operator
// secrets. Fall back to a .env file; real process env always wins.
const envLoad = loadEnvFile(process.env, process.cwd(), process.env.HIKCENTRAL_ENV_FILE);
if (envLoad.file) console.error(`hikcentral-mcp: config .env loaded from ${envLoad.file} (${envLoad.loaded.length} vars, values hidden)`);

const profiles = readProfilesSafe(process.env);
if (!profiles.length) {
  console.error('hikcentral-mcp unconfigured (no HIKCENTRAL_HOST/APPKEY/APPSECRET): serving the full catalog, calls fail naming the missing vars until env is provided.');
}

// Boot must reach tools/list even with zero operator secrets (clients and CI
// spawn us unconfigured). Config resolves per call, so adding a .env later
// works without restarting the client. A CONFIG error here is expected and
// swallowed; anything else still fails fast.
function readProfilesSafe(env: NodeJS.ProcessEnv): HcProfile[] {
  try {
    return readProfiles(env);
  } catch (e) {
    if ((e as { code?: string })?.code !== 'CONFIG') throw e;
    return [];
  }
}
const resolveProfiles = (): HcProfile[] => (profiles.length ? profiles : readProfiles(process.env));

// Private-CA gateways: the CA bundle must be visible to Node at process boot,
// so it travels via NODE_EXTRA_CA_CERTS (set in the MCP client env). Fail fast
// here if the operator declared HIKCENTRAL_CA_FILE but forgot the wiring.
if (profiles.length && profiles[0].caFile) {
  const caFile = profiles[0].caFile;
  if (!existsSync(caFile)) {
    console.error(`HIKCENTRAL_CA_FILE points to a missing file: ${caFile}`);
    process.exit(1);
  }
  if (!process.env.NODE_EXTRA_CA_CERTS) {
    console.error('HIKCENTRAL_CA_FILE is set but NODE_EXTRA_CA_CERTS is empty: TLS verification will fail. Set NODE_EXTRA_CA_CERTS to the same PEM file in the MCP client env.');
    process.exit(1);
  }
}

const server = new McpServer({ name: 'hikcentral-mcp', version: VERSION });
// `gateway` selects a named profile from HIKCENTRAL_PROFILES (alias only, never
// credentials). With a single gateway it is accepted and ignored (default).
const gw = { gateway: z.string().optional() };
// `description` is optional: the catalogue is built from one list, so most
// tools carry their name alone. The few where the model must choose between
// options (stream protocols) spell the choice out, so that a client which never
// reads AGENTS.md still gets it right.
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>, description?: string) =>
  server.tool(name, description ?? `${name} (HikCentral)`, shape, async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, resolveProfiles())), null, 2) }],
  }));
// Offline manual search needs no gateway, so it must not resolve a profile:
// registering it through `wrap` would make it fail alongside the gateway tools
// on an unconfigured install, which defeats its purpose. runTool early-returns
// for it, so the empty profile list is never resolved.
const wrapLocal = (name: string, description: string, shape: Record<string, z.ZodTypeAny>) =>
  server.tool(name, description, shape, async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, [])), null, 2) }],
  }));

// Unconfigured boot serves the whole catalog (call-time config + call-time
// READONLY refusal in runTool keep the posture exact once env appears).
const visible = new Set(profiles.length ? visibleTools(profiles[0]) : TOOL_DEFS.map((t) => t.name));
if (visible.has('hc_version')) wrap('hc_version', { ...gw });
if (visible.has('hc_device_list')) wrap('hc_device_list', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), ...gw });
if (visible.has('hc_camera_list')) wrap('hc_camera_list', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), ...gw });
// The composed health answer. Start here when something looks wrong: it
// correlates the platform, the recorders and the cameras in one call and names
// the endpoint it could not read instead of pretending the site is fine.
if (visible.has('hc_site_health')) wrap('hc_site_health', { ...siteHealthBody.shape, ...gw });
// The composed health answer. Start here when something looks wrong: it
// correlates the platform, the recorders and the cameras in one call and names
// the endpoint it could not read instead of pretending the site is fine.
if (visible.has('hc_preview_urls')) wrap('hc_preview_urls', { cameraIds: z.array(z.string()).min(1).max(500), protocol: z.enum(['rtsp', 'websocket', 'hls', 'rtmp']).default('rtsp'), streamType: z.union([z.literal(0), z.literal(1)]).default(0), transmode: z.union([z.literal(0), z.literal(1)]).default(1), ...gw }, 'hc_preview_urls (HikCentral) — URLs de stream de una o varias camaras, para un reproductor nativo. El default "rtsp" NO lo abre ningun navegador: si el objetivo es VER la camara en el navegador pide protocol "hls" o usa hc_view_camera. Cada resultado trae browser y opens_with diciendo con que se abre.');
if (visible.has('hc_view_camera')) wrap('hc_view_camera', { cameraId: z.string().min(1), protocol: z.enum(['rtsp', 'websocket', 'hls', 'rtmp']).default('hls'), streamType: z.union([z.literal(0), z.literal(1)]).default(0), transmode: z.union([z.literal(0), z.literal(1)]).default(1), open: z.boolean().default(false), confirmed: z.boolean().default(false), ...gw }, 'hc_view_camera (HikCentral) — genera la pagina del reproductor y la sirve en 127.0.0.1 para ver la camara en el navegador (HLS por defecto; Safari nativo, Chrome/Edge/Firefox con hls.js). Devuelve playerUrl (se apaga sola) y playerFile. Con protocol rtsp/rtmp/websocket el navegador no reproduce: la pagina trae la URL y los comandos para VLC/VSPlayer/ffmpeg. open:true exige confirmed:true.');
if (visible.has('hc_preset_list')) wrap('hc_preset_list', { cameraId: z.string(), ...gw });
if (visible.has('hc_snapshot')) {
  server.tool('hc_snapshot', 'hc_snapshot (HikCentral)', { cameraId: z.string(), ...gw }, async (args) =>
    formatSnapshot(await runTool('hc_snapshot', args, resolveProfiles())));
}
if (visible.has('hc_door_list')) wrap('hc_door_list', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), ...gw });
if (visible.has('hc_ptz_control')) wrap('hc_ptz_control', { cameraId: z.string(), direction: z.enum(['up', 'down', 'left', 'right', 'zoomIn', 'zoomOut']), stop: z.boolean().default(false), speed: z.number().int().min(20).max(60).default(40), confirmed: z.boolean(), dry_run: z.boolean().default(false), ...gw });
if (visible.has('hc_door_control')) wrap('hc_door_control', { doorIndexCodes: z.array(z.string()).min(1).max(10), controlType: z.number().int().min(0).max(3), controlDirection: z.number().int().min(0).max(1).default(0), confirmed: z.boolean(), dry_run: z.boolean().default(false), ...gw });
if (visible.has('hc_alarm_trigger')) wrap('hc_alarm_trigger', { ruleIndexCodes: z.string().min(1).max(32), description: z.string().min(1).max(128), alarmPriority: z.number().int().min(1).max(3), triggerPopupWindows: z.number().int().min(0).max(1).default(0), linkCameraList: z.array(z.object({ cameraIndexCode: z.string(), recordType: z.number().int().optional() })).default([]), confirmed: z.boolean(), dry_run: z.boolean().default(false), ...gw });
if (visible.has('hc_person_search')) wrap('hc_person_search', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), ...gw });
if (visible.has('hc_vehicle_search')) wrap('hc_vehicle_search', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), vehicleGroupIndexCode: z.string(), ...gw });
if (visible.has('hc_vehicle_group_list')) wrap('hc_vehicle_group_list', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), ...gw });
if (visible.has('hc_video_playback_urls')) wrap('hc_video_playback_urls', { cameraIndexCode: z.string(), beginTime: z.string(), endTime: z.string(), recordType: z.enum(['0', '1']).default('0'), protocol: z.enum(['rtsp', 'websocket', 'hls', 'rtmp']).default('rtsp'), transmode: z.enum(['0', '1']).default('1'), uuid: z.string().optional(), ...gw });
if (visible.has('hc_video_download')) wrap('hc_video_download', { url: z.string(), authentication: z.string(), beginTime: z.string(), endTime: z.string(), videoType: z.number().int().min(0).max(1).default(1), confirmed: z.boolean(), dry_run: z.boolean().default(false), ...gw });
if (visible.has('hc_video_download_status')) wrap('hc_video_download_status', { downloadID: z.union([z.string(), z.number()]), ...gw });
if (visible.has('hc_region_list')) wrap('hc_region_list', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), siteIndexCode: z.string().optional(), ...gw });
if (visible.has('hc_region_cameras')) wrap('hc_region_cameras', { regionId: z.string().min(1), pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), siteIndexCode: z.string().optional(), deviceType: z.enum(['encodeDevice', 'camera', 'acsDevice', 'door']).optional(), ...gw });
if (visible.has('hc_site_list')) wrap('hc_site_list', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), ...gw });
if (visible.has('hc_record_server_list')) wrap('hc_record_server_list', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), ...gw });
if (visible.has('hc_event_search')) wrap('hc_event_search', { eventTypes: z.string().min(1), srcType: z.enum(['region', 'acsDevice', 'door', 'encodeDevice', 'camera']), srcIndexs: z.string().min(1).optional(), startTime: z.string(), endTime: z.string(), pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), sortField: z.enum(['TriggeringTime']).default('TriggeringTime'), orderType: z.union([z.literal(0), z.literal(1)]).default(1), subSrcType: z.string().optional(), subSrcIndexs: z.string().optional(), ...gw });
if (visible.has('hc_event_subscribe')) wrap('hc_event_subscribe', { eventTypes: z.array(z.number().int().min(100000).max(2147483647)).min(1).max(256), eventDest: z.string().url(), token: z.string().min(1), passBack: z.number().int().min(0).max(1).default(0), confirmed: z.boolean(), dry_run: z.boolean().default(false), ...gw });
if (visible.has('hc_event_unsubscribe')) wrap('hc_event_unsubscribe', { eventTypes: z.array(z.number().int().min(100000).max(2147483647)).min(1).max(256), confirmed: z.boolean(), dry_run: z.boolean().default(false), ...gw });
if (visible.has('hc_knowledge_search')) wrapLocal('hc_knowledge_search', 'hc_knowledge_search (HikCentral) — offline lexical search over the local HikCentral manual corpus (.knowledge/raw). No gateway, no credentials. Answers platform concepts, menus, endpoint names and error codes from the official docs.', knowledgeBody.shape);

if (profiles.length > 1) console.error(`hikcentral-mcp gateways: ${profiles.map((p) => p.name).join(', ')}`);
if (profiles.length && profiles[0].readOnly) console.error(`hikcentral-mcp in READONLY mode: ${TOOL_DEFS.filter((t) => t.write).map((t) => t.name).join(', ')} disabled.`);

export { TOOL_DEFS };

await server.connect(new StdioServerTransport());
