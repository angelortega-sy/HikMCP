#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createDeviceProfileLoader, loadEnvFile, redact, VERSION, type DeviceProfile } from '@hikmcp/shared';
import { TOOL_DEFS, channelAddBody, channelRemoveBody, channelSearchBody, doctorBody, eventStreamBody, eventSubscribeBody, eventTriggerSetBody, eventWatchBody, healthBody, httpHostSetBody, httpHostTestBody, httpHostsBody, isapiCallBody, knowledgeBody, netCheckBody, rebootBody, runTool, smartBody, videoSearchBody, visibleTools } from './tools.js';

// MCP clients spawn us with their own environment, which usually lacks operator
// secrets. Fall back to a .env file; real process env always wins.
const envLoad = loadEnvFile(process.env, process.cwd(), process.env.HIKDEVICE_ENV_FILE);
if (envLoad.file) console.error(`hikdevice-mcp: config .env loaded from ${envLoad.file} (${envLoad.loaded.length} vars, values hidden)`);

// One secret file per device (HIKDEVICE_SECRET_DIR, default ./secrets): a leak
// exposes one device, not the fleet. load() re-reads only when a file changes,
// so rotating host/user/password takes effect on the next call, no restart.
const loader = createDeviceProfileLoader(process.env);
// Boot must reach tools/list with zero operator secrets (clients and CI spawn
// us unconfigured). runTool already resolves the loader per call with hot
// reload, so calls fail naming the missing vars until config appears. A CONFIG
// error here is expected and swallowed; anything else still fails fast.
let profiles: DeviceProfile[] = [];
try {
  profiles = loader.load();
} catch (e) {
  if ((e as { code?: string })?.code !== 'CONFIG') throw e;
  console.error('hikdevice-mcp unconfigured (no HIKDEVICE_HOST/USER/PASS, profiles or secret files): serving the full catalog, calls fail naming the missing vars until config is provided.');
}
console.error(`hikdevice-mcp: ${loader.describe()}`);
if (profiles.length > 1) console.error(`hikdevice-mcp devices: ${profiles.map((p) => p.name).join(', ')}`);

const server = new McpServer({ name: 'hikdevice-mcp', version: VERSION });
// `device` selects a named profile (alias only, never credentials). With a
// single device it is accepted and ignored (default).
const dev = { device: z.string().optional() };
const annFor = (name: string) => {
  const def = TOOL_DEFS.find((t) => t.name === name);
  // A hybrid tool reads or writes depending on the request, so it must not
  // advertise readOnlyHint: clients use that hint to skip the approval prompt.
  const isWrite = (def?.write ?? false) || (def as { hybrid?: boolean } | undefined)?.hybrid === true;
  const isLocal = name.endsWith('_knowledge_search');
  return {
    title: name,
    readOnlyHint: !isWrite,
    destructiveHint: isWrite,
    idempotentHint: !isWrite,
    openWorldHint: !isLocal,
  };
};
// `description` defaults to the one in TOOL_DEFS, so the catalogue text lives in
// the same list as the write flag and cannot drift from it. Passing one here is
// only for the rare tool whose inline text must override it.
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>, description?: string) =>
  server.tool(name, description ?? TOOL_DEFS.find((t) => t.name === name)?.description ?? `${name} (Hikvision device / ISAPI)`, shape, annFor(name), async (args) => {
    profiles = loader.load();
    return { content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, loader)), null, 2) }] };
  });
// Offline manual search needs no device, so it must not resolve a profile:
// registering it through `wrap` would make it fail alongside the device tools
// on an unconfigured install, which defeats its purpose.
const wrapLocal = (name: string, shape: Record<string, z.ZodTypeAny>, description?: string) =>
  server.tool(name, description ?? TOOL_DEFS.find((t) => t.name === name)?.description ?? `${name} (Hikvision device / ISAPI)`, shape, annFor(name), async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, loader)), null, 2) }],
  }));

// Unconfigured boot serves the whole catalog (call-time loader + call-time
// READONLY refusal in runTool keep the posture exact once config appears).
const visible = new Set(profiles.length ? visibleTools(profiles[0]) : TOOL_DEFS.map((t) => t.name));
if (visible.has('hd_device_info')) wrap('hd_device_info', { ...dev });
if (visible.has('hd_system_info')) wrap('hd_system_info', { ...dev });
if (visible.has('hd_storage_checks')) wrap('hd_storage_checks', { ...dev });
if (visible.has('hd_input_channels')) wrap('hd_input_channels', { ...dev });
if (visible.has('hd_channel_status')) wrap('hd_channel_status', { ...dev });
if (visible.has('hd_channel_search')) wrap('hd_channel_search', { ...channelSearchBody.shape, ...dev });
if (visible.has('hd_network_interfaces')) wrap('hd_network_interfaces', { ...dev });
if (visible.has('hd_net_check')) wrap('hd_net_check', { ...netCheckBody.shape, ...dev });
if (visible.has('hd_knowledge_search')) wrapLocal('hd_knowledge_search', knowledgeBody.shape);
if (visible.has('hd_storage_mounts')) wrap('hd_storage_mounts', { ...dev });
if (visible.has('hd_record_tracks')) wrap('hd_record_tracks', { ...dev });
if (visible.has('hd_doctor')) wrapLocal('hd_doctor', doctorBody.shape);

if (visible.has('hd_video_search')) wrap('hd_video_search', { ...videoSearchBody.shape, ...dev });
if (visible.has('hd_event_capabilities')) wrap('hd_event_capabilities', { ...dev });
if (visible.has('hd_event_stream')) wrap('hd_event_stream', { ...eventStreamBody.shape, ...dev });
if (visible.has('hd_event_http_hosts')) wrap('hd_event_http_hosts', { ...httpHostsBody.shape, ...dev });
if (visible.has('hd_event_watch')) wrap('hd_event_watch', { ...eventWatchBody.shape, ...dev });
if (visible.has('hd_event_http_test')) wrap('hd_event_http_test', { ...httpHostTestBody.shape, ...dev });
if (visible.has('hd_isapi_call')) wrap('hd_isapi_call', { ...isapiCallBody.shape, ...dev });
if (visible.has('hd_site_health')) wrap('hd_site_health', { ...healthBody.shape, ...dev });
if (visible.has('hd_event_subscribe')) wrap('hd_event_subscribe', { ...eventSubscribeBody.shape, ...dev });
if (visible.has('hd_event_http_set')) wrap('hd_event_http_set', { ...httpHostSetBody.shape, ...dev });
if (visible.has('hd_event_trigger_set')) wrap('hd_event_trigger_set', { ...eventTriggerSetBody.shape, ...dev });
if (visible.has('hd_channel_add')) wrap('hd_channel_add', { ...channelAddBody.shape, ...dev });
if (visible.has('hd_channel_remove')) wrap('hd_channel_remove', { ...channelRemoveBody.shape, ...dev });
if (visible.has('hd_smart_test')) wrap('hd_smart_test', { ...smartBody.shape, ...dev });
if (visible.has('hd_reboot')) wrap('hd_reboot', { ...rebootBody.shape, ...dev });

server.prompt('salud-equipo', 'Salud completa del grabador: discos, canales y montajes en un orden correcto.', { device: z.string().optional().describe('alias del equipo (HIKDEVICE_PROFILES); omitir si solo hay uno'), diskWarnPercent: z.coerce.number().optional().describe('umbral warning % disco, default 80'), diskCriticalPercent: z.coerce.number().optional().describe('umbral critico % disco, default 90'), includeEvents: z.boolean().optional().describe('true = incluye ventana de alarmas via Arming Mode') }, async ({ device, diskWarnPercent, diskCriticalPercent, includeEvents }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Evalua la salud del grabador${device ? ` ${device}` : ''}.\n\n1) Llama hd_site_health${device ? ' device:\"' + device + '\"' : ''}${diskWarnPercent !== undefined || diskCriticalPercent !== undefined || includeEvents ? ' con ' + JSON.stringify({ ...(diskWarnPercent !== undefined ? { diskWarnPercent } : {}), ...(diskCriticalPercent !== undefined ? { diskCriticalPercent } : {}), ...(includeEvents !== undefined ? { includeEvents } : {}) }) : ''} — ya correlaciona discos/canales/montajes.\n2) Interpreta: status critical si algun finding critical; degraded[] = endpoint fallido (STORAGE_UNREPORTED/CHANNEL_STATUS_UNREPORTED = UNKNOWN, no \"sin discos\"). channel.state es \"online\"|\"offline\"|\"unknown\" (isapi devuelve string \"true\"/\"false\" — nunca compares truthy). Cada offline trae detect + advice accionable.\n3) Si hay DISK_FULL/DISK_HEALTH profundiza con hd_storage_checks / hd_smart_test; si NO_STORAGE_MOUNTS revisa hd_storage_mounts / hd_record_tracks.` } }],
}));
server.prompt('diagnostico-canales', 'Diagnostica camaras offline: separa cable/power de credenciales/protocolo.', { device: z.string().optional() }, async ({ device }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Diagnostica canales del grabador${device ? ` ${device}` : ''}.\n\n1) hd_channel_status${device ? ' device:\"' + device + '\"' : ''} — lee state ya resuelto (online/offline/unknown) y detect/advice por canal. \"unknown\" = campo ausente, no offline.\n2) hd_net_check${device ? ' device:\"' + device + '\" discover:true' : ' discover:true'} — correlaciona reachability: host_up = algo respondio, ports_closed = IP viva sin servicio, host_down = sin ruta/power. Un ECONNREFUSED no es host caido.\n3) Cruza: offline + host_down = cable/PoE/power; offline + host_up = credenciales/protocolo (revisa chanDetectResult=userLocked/protocol). Si no hay candidatas, hd_channel_search lista camaras adoptables.\n4) Reporta por canal: id/ip/state/detect/advice + veredicto de red.` } }],
}));
server.prompt('inspeccionar-almacenamiento', 'Inspecciona discos y donde se esta grabando.', { device: z.string().optional() }, async ({ device }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Inspecciona almacenamiento${device ? ` de ${device}` : ''}.\n\n1) hd_storage_checks${device ? ' device:\"' + device + '\"' : ''} — capacidad/freeSpace en MB (tambien GB/usedPercent derivados). /ContentMgmt/Storage/hdd es el unico path valido (/Storage/checks da 403).\n2) hd_storage_mounts + hd_record_tracks — confirman donde se escribe realmente; un disco healthy sin mount no graba.\n3) Si un disco reporta status != ok usa hd_smart_test hddId + action:\"status\" (read) y solo con confirmed:true + dry_run:false para action:\"start\".` } }],
}));

if (profiles.length && profiles[0].readOnly) console.error(`hikdevice-mcp in READONLY mode: ${TOOL_DEFS.filter((t) => t.write).map((t) => t.name).join(', ')} disabled.`);

export { TOOL_DEFS };

await server.connect(new StdioServerTransport());
