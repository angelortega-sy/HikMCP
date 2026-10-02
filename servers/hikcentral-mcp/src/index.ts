#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadEnvFile, readProfiles, redact, VERSION, type HcProfile } from '@hikmcp/shared';
import { TOOL_DEFS, doctorBody, formatSnapshot, knowledgeBody, runTool, siteHealthBody, visibleTools } from './tools.js';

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
// Tool annotations (MCP spec): clients use these hints for UX (read-only badge,
// destructive warning). Derived from TOOL_DEFS so they can never drift.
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
// `description` is optional: the catalogue is built from one list, so most
// tools carry their name alone. The few where the model must choose between
// options (stream protocols) spell the choice out, so that a client which never
// reads AGENTS.md still gets it right.
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>, description?: string) =>
  server.tool(name, description ?? `${name} (HikCentral)`, shape, annFor(name), async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, resolveProfiles())), null, 2) }],
  }));
// Offline manual search needs no gateway, so it must not resolve a profile:
// registering it through `wrap` would make it fail alongside the gateway tools
// on an unconfigured install, which defeats its purpose. runTool early-returns
// for it, so the empty profile list is never resolved.
const wrapLocal = (name: string, description: string, shape: Record<string, z.ZodTypeAny>) =>
  server.tool(name, description, shape, annFor(name), async (args) => ({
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
if (visible.has('hc_preview_urls')) wrap('hc_preview_urls', { cameraIds: z.array(z.string()).min(1).max(500), protocol: z.enum(['rtsp', 'websocket', 'hls', 'rtmp']).default('rtsp'), streamType: z.union([z.literal(0), z.literal(1)]).default(0), transmode: z.union([z.literal(0), z.literal(1)]).default(1), ...gw }, 'hc_preview_urls (HikCentral) — URLs de stream de una o varias camaras, para un reproductor nativo. El default "rtsp" NO lo abre ningun navegador: si el objetivo es VER la camara en el navegador pide protocol "hls" o usa hc_view_camera. Cada resultado trae cameraIndexCode, browser y opens_with diciendo con que se abre, mas state (online/offline/unknown) y warning si la camara esta caida: una URL de una camara offline NO reproduce.');
if (visible.has('hc_view_camera')) wrap('hc_view_camera', { cameraId: z.string().min(1), protocol: z.enum(['rtsp', 'websocket', 'hls', 'rtmp']).default('hls'), streamType: z.union([z.literal(0), z.literal(1)]).default(0), transmode: z.union([z.literal(0), z.literal(1)]).default(1), open: z.boolean().default(false), confirmed: z.boolean().default(false), ...gw }, 'hc_view_camera (HikCentral) — GENERA LA PAGINA DEL REPRODUCTOR para ver la camara EN VIVO en el navegador. OJO: este es el preview EN DIRECTO, no una grabacion; para un tramo ya grabado usa hc_video_playback_urls (que tambien acepta protocol:"hls" y es la unica via a HLS de este server). Sirve la pagina desde 127.0.0.1 (HLS por defecto; Safari nativo, Chrome/Edge/Firefox con hls.js). Devuelve playerUrl (se apaga sola) y playerFile. Con protocol rtsp/rtmp/websocket el navegador no reproduce: la pagina trae la URL y los comandos para VLC/VSPlayer/ffmpeg. open:true exige confirmed:true.');
if (visible.has('hc_preset_list')) wrap('hc_preset_list', { cameraId: z.string(), ...gw });
if (visible.has('hc_snapshot')) {
  server.tool('hc_snapshot', 'hc_snapshot (HikCentral)', { cameraId: z.string(), ...gw }, annFor('hc_snapshot'), async (args) =>
    formatSnapshot(await runTool('hc_snapshot', args, resolveProfiles())));
}
if (visible.has('hc_door_list')) wrap('hc_door_list', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), ...gw });
if (visible.has('hc_ptz_control')) wrap('hc_ptz_control', { cameraId: z.string(), direction: z.enum(['up', 'down', 'left', 'right', 'zoomIn', 'zoomOut']), stop: z.boolean().default(false), speed: z.number().int().min(20).max(60).default(40), confirmed: z.boolean(), dry_run: z.boolean().default(false), ...gw });
if (visible.has('hc_door_control')) wrap('hc_door_control', { doorIndexCodes: z.array(z.string()).min(1).max(10), controlType: z.number().int().min(0).max(3), controlDirection: z.number().int().min(0).max(1).default(0), confirmed: z.boolean(), dry_run: z.boolean().default(false), ...gw });
if (visible.has('hc_alarm_trigger')) wrap('hc_alarm_trigger', { ruleIndexCodes: z.string().min(1).max(32), description: z.string().min(1).max(128), alarmPriority: z.number().int().min(1).max(3), triggerPopupWindows: z.number().int().min(0).max(1).default(0), linkCameraList: z.array(z.object({ cameraIndexCode: z.string(), recordType: z.number().int().optional() })).default([]), confirmed: z.boolean(), dry_run: z.boolean().default(false), ...gw });
if (visible.has('hc_person_search')) wrap('hc_person_search', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), ...gw });
if (visible.has('hc_vehicle_search')) wrap('hc_vehicle_search', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), vehicleGroupIndexCode: z.string(), ...gw });
if (visible.has('hc_vehicle_group_list')) wrap('hc_vehicle_group_list', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100), ...gw });
if (visible.has('hc_video_playback_urls')) wrap('hc_video_playback_urls', { cameraIndexCode: z.string(), beginTime: z.string(), endTime: z.string(), recordType: z.enum(['0', '1']).default('0'), protocol: z.enum(['rtsp', 'websocket', 'hls', 'rtmp']).default('rtsp'), transmode: z.enum(['0', '1']).default('1'), uuid: z.string().optional(), ...gw }, 'hc_video_playback_urls (HikCentral) — TRAMO YA GRABADO (a diferencia de hc_view_camera, que es el preview EN VIVO). MEDIDO 2026-10-02 CON curl: el m3u8 de lo GRABADO da 404 en esta instalacion del gateway (misma URL cacheada para ventanas distintas); el HLS EN VIVO del mismo media server da 200 con CORS *. Es un defecto del gateway, no de esta tool. SIEMPRE entrega el campo list (tramos, horas y sizes), que SI es correcto y coincide con el grabador: reportalo como evidencia y di que el stream no esta disponible, NUNCA entregues la url muerta como si funcionara. Para ver EN VIVO en el navegador, usa hc_view_camera, que si funciona. Other notes: el default es protocol:"rtsp" y ningun navegador reproduce un rtsp://; cameraIndexCode es el id del GATEWAY (de hc_camera_list), NO el canal del grabador; los tiempos van sin Z ni ms; pide ventana ~20 min mas ancha que la de hd_video_search (gateway y grabador marcan el mismo archivo con ~17 min de diferencia). Detalle: docs/GUIA-VISIONADO.md y LIMITACIONES.md secciones 13 y 14.');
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
if (visible.has('hc_doctor')) wrapLocal('hc_doctor', 'hc_doctor (HikCentral) — por que este server no contesta. Solo lectura, no necesita credenciales: cada check devuelve un finding con code, severity, message y fix (que hacer), nunca lanza. Revisa variables declaradas pero vacias, perfil de gateway, host, HIKCENTRAL_CA_FILE sin NODE_EXTRA_CA_CERTS (la CA queda puesta y nunca se usa), NODE_TLS_REJECT_UNAUTHORIZED=0, ausencia de audit file (las escrituras se van a stderr y el cliente nunca las ve), HIKCENTRAL_TIMEOUT_MS ausente (10s por defecto es poco en on-prem) y el modo HIKCENTRAL_READONLY. Con probe:true anade tcpProbe al 443 y firma una peticion real contra /api/common/v1/version, que separa "config mal" de "red caida" y es lo unico que detecta un reloj desfasado (la firma HMAC incluye el timestamp). Nunca imprime valores de secretos: la salida es pegable en un ticket.', doctorBody.shape);

// Prompts — flujos guiados (no ejecutan nada, solo instruyen al agente como usar bien las tools).
server.prompt('diagnostico-sitio', 'Diagnostica un sitio HikCentral: ordena que tools llamar y como interpretar el resultado.', { gateway: z.string().optional().describe('alias de gateway (HIKCENTRAL_PROFILES); omitir si solo hay uno') }, async ({ gateway }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Diagnostica el sitio HikCentral${gateway ? ` (gateway: ${gateway})` : ''}.\n\n1) Llama hc_site_health${gateway ? ' con gateway:"' + gateway + '"' : ''} — es la unica fuente compuesta. No llames hc_device_list/hc_camera_list antes.\n2) Interpreta: status ok|warning|critical; findings ya viene ordenado worst-first. Cada finding trae code, severity y drill_into (que tool profundiza).\n3) degraded[] = endpoint que fallo (no lista vacia). \"unknown\" nunca es offline. Si ves NO_DISK_TELEMETRY el gateway no expone disco local: haz handoff a hd_storage_checks/hd_storage_mounts en hikdevice-mcp (pasa las IPs que trae el finding).\n4) Usa gatewayState()/channelState() via los campos state ya resueltos; no compares status:2 a mano.\n5) Reporta en español: resumen, hallazgos criticos primero, y proximos pasos con la tool exacta.` } }],
}));
server.prompt('ver-camara', 'Ver una camara en el navegador o obtener su URL: elige el protocolo y la tool correcta.', { cameraId: z.string().min(1).describe('cameraIndexCode'), gateway: z.string().optional() }, async ({ cameraId, gateway }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Objetivo: ver la camara ${cameraId}${gateway ? ` (gateway: ${gateway})` : ''}.\n\nRegla de protocolo (verificada live):\n- Para VER en el navegador usa hc_view_camera con protocol:\"hls\" (default). Devuelve playerUrl (http://127.0.0.1:xxxx, se apaga sola) y playerFile. En Chrome/Edge/Firefox file:// NO reproduce HLS (hls.js necesita XHR) — usa playerUrl.\n- Para VLC/ffmpeg/RTSP usa hc_preview_urls con protocol:\"rtsp\"/\"websocket\"/\"rtmp\". La respuesta trae browser y opens_with — respeta ese campo.\n- open:true en hc_view_camera exige confirmed:true (abre el browser local).\n\nPasos: 1) hc_view_camera cameraId:\"${cameraId}\" protocol:\"hls\"${gateway ? ' gateway:\"' + gateway + '\"' : ''} si es para navegador. 2) Si el usuario pidio RTSP explicito, usa hc_preview_urls en su lugar y explica con que se abre.` } }],
}));
server.prompt('investigar-grabacion', 'Ver una grabacion YA HECHA en el navegador: el arbol LIVE vs GRABADO y cuando hace falta instalar un puente.', { cameraId: z.string().min(1).describe('cameraIndexCode del GATEWAY (no el canal del grabador)'), channelId: z.coerce.number().int().min(1).optional().describe('canal del grabador, si lo que se tiene es el RTSP del NVR'), beginTime: z.string().min(1).describe('inicio "yyyy-MM-dd HH:mm:ss", sin Z ni ms'), endTime: z.string().min(1).describe('fin "yyyy-MM-dd HH:mm:ss", sin Z ni ms'), gateway: z.string().optional() }, async ({ cameraId, channelId, beginTime, endTime, gateway }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Objetivo: ver una GRABACION (no en vivo) entre ${beginTime} y ${endTime}.${cameraId ? ` Camara del gateway: ${cameraId}.` : ''}${channelId ? ` Canal del grabador: ${channelId}.` : ''}${gateway ? ` (gateway: ${gateway})` : ''}

REGLA (esto es lo que mas se confunde): EN VIVO es hc_view_camera. UNA GRABACION es hc_video_playback_urls. Si el usuario pide "la grabacion de las HH:MM" y le das el player de en vivo, estas respondiendo otra cosa.

LO QUE ESTA MEDIDO (2026-10-02, con curl; no re-lo prometas):
- El grabador NO tiene HLS: cero m3u8 en todos los manuales ISAPI. hd_video_search devuelve RTSP y seguira siendo RTSP.
- El HLS EN VIVO del gateway FUNCIONA: curl a la live.m3u8 da 200 con Access-Control-Allow-Origin: *. hc_view_camera lo abre en el navegador.
- El HLS GRABADO del gateway da 404 en esta instalacion: devuelve la MISMA url cacheada para ventanas distintas. Es un defecto del gateway, no de la tool. Su campo list SI es correcto (tramos, horas y sizes coinciden con el grabador).
- El puente go2rtc abre el RTSP EN VIVO del grabador (sin errores) pero NO el de playback grabado en este firmware: /Streaming/tracks/<n> se queda en bucle "size 1400 < 2564: RTP header size insufficient for extension". No es red ni el codec H.265 (el vivo tambien es H.265 y negocia bien).

Que hacer, en orden:
1) hd_video_search channel:${channelId ?? '<canal>'} primero: te dice si hay video en esa ventana y te da el playback_uri. Es la evidencia.
2) Si la camara esta en el gateway, hc_video_playback_urls cameraId beginTime endTime protocol:"hls" recordType:"0" transmode:1 te da los TRAMOS correctos. Entrega esa lista como respuesta y di explicitamente que el stream no esta disponible. NO entregues la url como si fuera a reproducirse.
3) Para ver en el navegador, hoy solo hay via verificada para lo que esta EN VIVO (hc_view_camera). Para un tramo grabado no hay ruta verificada en esta instalacion: hace falta un reproductor nativo (VLC, ffmpeg, VSPlayer) o el cliente del grabador.
4) No prometas instalar el puente como si arreglara el grabado: funciona para el vivo, no para el playback de este grabador.

Trampas medidas:
- cameraIndexCode es el id del GATEWAY (hc_camera_list), NO el numero de canal del grabador. hd_video_search devuelve track x100+1, no sirve como cameraIndexCode.
- Los tiempos van SIN Z y SIN milisegundos (el gateway los rechaza).
- Pide una ventana ~20 min MAS ANCHA que la de hd_video_search: gateway y NVR marcan el mismo archivo con horas distintas (~17 min medidos el 2026-10-01).
- Si hd_video_search devuelve 0 matches, no es que no haya grabacion hasta que lo compruebes: puede ser zona horaria (mira searched_window_utc vs recorder_clock_at_query), retencion, o que el canal no grabe. Sus next_steps lo explican.
- Detalle completo: docs/GUIA-VISIONADO.md y LIMITACIONES.md secciones 13 y 14.` } }],
}));
server.prompt('investigar-eventos', 'Investiga eventos/alarmas en una ventana de tiempo: arma hc_event_search correctamente.', { eventTypes: z.string().min(1).describe('CSV de ids, ej \"131329\" o \"131329,131330\"'), srcType: z.enum(['region', 'acsDevice', 'door', 'encodeDevice', 'camera']), srcIndexs: z.string().optional().describe('CSV de indexCodes del srcType; omitir para todos'), startTime: z.string().describe('inicio, ej \"2026-09-30 14:00:00\"'), endTime: z.string().describe('fin, ej \"2026-09-30 15:00:00\"'), gateway: z.string().optional() }, async ({ eventTypes, srcType, srcIndexs, startTime, endTime, gateway }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Investiga eventos ${eventTypes} (${srcType}${srcIndexs ? '/' + srcIndexs : ''}) entre ${startTime} y ${endTime}${gateway ? ` gateway:${gateway}` : ''}.\n\n1) Normaliza fechas a yyyy-MM-ddTHH:mm:ss±HH:MM sin ms ni Z (el gateway rechaza Z/ms). Llama hc_event_search con eventTypes:\"${eventTypes}\" srcType:\"${srcType}\"${srcIndexs ? ' srcIndexs:\"' + srcIndexs + '\"' : ''} startTime/endTime normalizados, pageNo:1 pageSize:100${gateway ? ' gateway:\"' + gateway + '\"' : ''}.\n2) Si necesitas el significado de un eventType usa hc_knowledge_search query:\"event ${eventTypes}\".\n3) Para video asociado usa hc_video_playback_urls (streaming sin limite) o hc_video_download solo si la ventana es <=60s (DOWNLOAD_MAX_WINDOW_MS).` } }],
}));

if (profiles.length > 1) console.error(`hikcentral-mcp gateways: ${profiles.map((p) => p.name).join(', ')}`);
if (profiles.length && profiles[0].readOnly) console.error(`hikcentral-mcp in READONLY mode: ${TOOL_DEFS.filter((t) => t.write).map((t) => t.name).join(', ')} disabled.`);

export { TOOL_DEFS };

await server.connect(new StdioServerTransport());
