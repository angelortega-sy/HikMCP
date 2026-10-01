#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createDeviceProfileLoader, loadEnvFile, redact, VERSION, type DeviceProfile } from '@hikmcp/shared';
import { TOOL_DEFS, channelAddBody, channelRemoveBody, channelSearchBody, doctorBody, eventStreamBody, eventSubscribeBody, eventTriggerSetBody, eventWatchBody, healthBody, httpHostSetBody, httpHostTestBody, httpHostsBody, knowledgeBody, netCheckBody, rebootBody, runTool, smartBody, videoSearchBody, visibleTools } from './tools.js';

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
  const isWrite = def?.write ?? false;
  const isLocal = name.endsWith('_knowledge_search');
  return {
    title: name,
    readOnlyHint: !isWrite,
    destructiveHint: isWrite,
    idempotentHint: !isWrite,
    openWorldHint: !isLocal,
  };
};
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>, description?: string) =>
  server.tool(name, description ?? `${name} (Hikvision device / ISAPI)`, shape, annFor(name), async (args) => {
    profiles = loader.load();
    return { content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, loader)), null, 2) }] };
  });
// Offline manual search needs no device, so it must not resolve a profile:
// registering it through `wrap` would make it fail alongside the device tools
// on an unconfigured install, which defeats its purpose.
const wrapLocal = (name: string, description: string, shape: Record<string, z.ZodTypeAny>) =>
  server.tool(name, description, shape, annFor(name), async (args) => ({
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
if (visible.has('hd_channel_search')) wrap('hd_channel_search', { ...channelSearchBody.shape, ...dev }, 'hd_channel_search (Hikvision device / ISAPI) — Busca camaras IP en la LAN del grabador que todavia se pueden anadir (GET /ContentMgmt/InputProxy/search). Es el paso previo a hd_channel_add. Una lista vacia es una respuesta valida: significa que no hay ninguna camara sin adoptar, no que el endpoint falle (medido en vivo en V4.90.310: responde 200 incluso con cuenta de invitado). Nunca devuelve usuario ni contrasena del candidato. Si esperabas ver camaras y no aparecen, usa hd_net_check para separar cable caido de camara viva no adoptada.');
if (visible.has('hd_network_interfaces')) wrap('hd_network_interfaces', { ...dev });
if (visible.has('hd_net_check')) wrap('hd_net_check', { ...netCheckBody.shape, ...dev });
if (visible.has('hd_knowledge_search')) wrapLocal('hd_knowledge_search', 'hd_knowledge_search (Hikvision device / ISAPI) — offline lexical search over the local ISAPI manual corpus (.knowledge/raw). No device, no credentials. Answers error codes, endpoint names and enums from the official guide.', knowledgeBody.shape);
if (visible.has('hd_storage_mounts')) wrap('hd_storage_mounts', { ...dev });
if (visible.has('hd_record_tracks')) wrap('hd_record_tracks', { ...dev });
if (visible.has('hd_doctor')) wrapLocal('hd_doctor', 'hd_doctor (ISAPI) — diagnostico de por que este server no conecta, en la version de configuracion que el proceso TENIA de verdad (no la del .env en disco). No necesita credenciales: un doctor que las necesita no puede decir que ese es el problema. Comprueba perfiles y HIKDEVICE_PROFILES, forma del host, y si HIKDEVICE_READONLY=1 esta ocultando las escrituras. Con probe:true anade una conexion TCP al 80 y un deviceInfo autenticado, que separa "tu config esta mal" de "tu red esta caida"; distingue 403 (la cuenta existe, faltan permisos) de 401 (credenciales). Nunca imprime un valor de secreto: la salida es pegable en un ticket. No escribe nada.', doctorBody.shape);

if (visible.has('hd_video_search')) wrap('hd_video_search', { ...videoSearchBody.shape, ...dev }, 'hd_video_search (ISAPI) — busca el VIDEO grabado de un canal en una ventana horaria y devuelve un playbackURI RTSP por segmento. Es como se investiga un incidente cuando no hay registro del evento: ISAPI no guarda historial de alarmas (su capitulo /ISAPI/Event es solo push y streaming), asi que se pregunta por la ventana, no por la alarma. Lee: no escribe nada. channelId se traduce solo al track del grabador (canal x 100 + 1, medido: canal 8 es el track 801; mandar el id de canal crudo responde 400 Invalid track id); usa trackId en vez de channelId solo para una camara suelta. startTime/endTime en ISO 8601: sin zona se interpretan en la hora local del grabador, leyendo antes su /System/time, y con Z o offset se convierten igual a UTC antes de enviarse (este firmware ignora el offset, medido), asi que la respuesta trae searched_window_utc, time_interpreted_as y recorder_clock_at_query con la aritmetica a la vista. Mezclar un timestamp con zona y otro sin ella se rechaza por ambiguo, y timeZone fuerza el criterio. Si total_matches es 0 la respuesta trae finding y los siguientes pasos, porque un 0 por desfase horario es indistinguible de un 0 por falta de grabacion. Ojo: hd_record_tracks reporta Enable=false y Size=1 en este firmware aunque SI haya video, asi que no prueba ausencia. Pagina con offset leyendo next_offset. playback_uri es RTSP: lo abren VLC, ffmpeg, VSPlayer o go2rtc/MediaMTX, ningun navegador.');
if (visible.has('hd_event_capabilities')) wrap('hd_event_capabilities', { ...dev });
if (visible.has('hd_event_stream')) wrap('hd_event_stream', { ...eventStreamBody.shape, ...dev });
if (visible.has('hd_event_http_hosts')) wrap('hd_event_http_hosts', { ...httpHostsBody.shape, ...dev }, 'hd_event_http_hosts (Hikvision device / ISAPI) — Read the recorder\'s "Listening Mode" hosts: the HTTP servers the device pushes alarms to by itself. Read-only. Each host is labelled configured or empty, because an empty slot is not an error and a bare `url: ""` reads like a broken one. Push needs a machine the DEVICE can reach (LAN/VPN, never 127.0.0.1); for polling alarms without that, use hd_event_stream.');
if (visible.has('hd_event_watch')) wrap('hd_event_watch', { ...eventWatchBody.shape, ...dev }, 'hd_event_watch (Hikvision device / ISAPI) — Bounded receiver: opens the port the recorder ALREADY pushes alarms to, waits budgetMs (default 15s, max 30s), and returns the alarms that arrived. Read-only — it never rewrites the recorder config, because pointing the device at a receiver is hd_event_http_set (a write). It binds the portNo read from the listening slot, not a free port, because the POST target is fixed on the device. Before waiting it reports whether that address is one of this machine\'s own: if it is not, the device is posting into the void and no wait will help. On timeout it returns a finding plus the next steps (fix the slot, check the firewall, link a trigger with hd_event_trigger_set) instead of an empty list. Snapshots are counted, never returned as bytes. If the port is busy (usually a running pnpm listen-events) it says so instead of failing obscurely.');
if (visible.has('hd_event_http_test')) wrap('hd_event_http_test', { ...httpHostTestBody.shape, ...dev }, 'hd_event_http_test (Hikvision device / ISAPI) — Ask the recorder to send one test notification to the listening host it is configured with. Changes no device state and is the only end-to-end proof that push works: run the receiver (pnpm listen-events) first, then call this and watch it arrive. A PUT that returned 200 proves nothing about reachability; this does.');
if (visible.has('hd_site_health')) wrap('hd_site_health', { ...healthBody.shape, ...dev });
if (visible.has('hd_event_subscribe')) wrap('hd_event_subscribe', { ...eventSubscribeBody.shape, ...dev });
if (visible.has('hd_event_http_set')) wrap('hd_event_http_set', { ...httpHostSetBody.shape, ...dev }, 'hd_event_http_set (Hikvision device / ISAPI) — WRITE: point the recorder at an HTTP server (Listening Mode) so it pushes alarms instead of being polled. Give exactly one of ipAddress or host, plus port. Replaces the recorder\'s whole list of listening hosts, so it needs confirmed:true and runs as dry_run (prints the exact body) by default. The address must be reachable FROM the device, so never 127.0.0.1: start the receiver with pnpm listen-events, then verify with hd_event_http_test.');
if (visible.has('hd_event_trigger_set')) wrap('hd_event_trigger_set', { ...eventTriggerSetBody.shape, ...dev }, 'hd_event_trigger_set (Hikvision device / ISAPI) — WRITE: agrega acciones al linkage de un trigger (PUT /Event/triggers/<id>, p. ej. VMD-8) sin quitar las que ya tiene: lee el trigger, conserva sus notificaciones y solo suma las pedidas. Sirve para activar center (notificar al centro de vigilancia, que es lo que empuja la alarma al host HTTP de hd_event_http_set) manteniendo record. Exige confirmed:true y por defecto va como dry_run: devuelve el XML exacto que enviaria, sin enviarlo.');
if (visible.has('hd_channel_add')) wrap('hd_channel_add', { ...channelAddBody.shape, ...dev }, 'hd_channel_add (Hikvision device / ISAPI) — WRITE: da de alta una camara IP en un canal del grabador (PUT /ContentMgmt/InputProxy/channels/<id> de un solo nodo XML_InputProxyChannel: los canales del NVR son slots fijos, asi que se edita un canal sin tocar los demas; no POST ni lista completa) indicando el id del canal y, de la camara, o bien ipAddress o bien host (exactamente uno), su puerto de gestion, su usuario y su contrasena (estos tres ultimos solo en manual). Con connMode plugplay se devuelve el slot a la adopcion propia del grabador (sin direccion ni credenciales: las rellena el al adoptar). Cambia la configuracion del NVR (ese canal pasa a grabar esa camara), asi que exige confirmed:true y por defecto va como dry_run: devuelve el XML exacto que enviaria, sin enviarlo. La contrasena nunca se devuelve en el resultado. Antes de inventar la IP, usa hd_channel_search; para comprobar la red, hd_net_check. PUT por canal verificado en vivo 2026-10-01 con admin (ch15 reapuntado a 192.168.1.83: statusCode 1 OK, canal online). El DELETE da 403 incluso como admin en este firmware.');
if (visible.has('hd_channel_remove')) wrap('hd_channel_remove', { ...channelRemoveBody.shape, ...dev }, 'hd_channel_remove (Hikvision device / ISAPI) — WRITE: elimina un canal del grabador (DELETE /ContentMgmt/InputProxy/channels/<id>). El canal deja de existir en el NVR y sus grabaciones quedan sin canal asociado, asi que exige confirmed:true y por defecto va como dry_run: dice que path borraria, sin borrarlo. Util para deshacer una prueba de hd_channel_add o para retirar una camara que ya no esta.');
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
