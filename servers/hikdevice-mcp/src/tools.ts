import { z } from 'zod';
import { networkInterfaces } from 'node:os';
import { lookup } from 'node:dns/promises';
import { auditLog, bridgeAssetFor, bridgeExeName, capPayload, checkIsapiRoute, explainIsapiResponse, findBridge, getGuide, HcError, Findings, isapiDelete, isapiGet, isapiPost, isapiPut, isapiRequest, isapiStream, listGuides, matchGuides, hostProblem, normalizeAuthMode, normalizeDeviceKind, putOnboardSecret, readonlyFinding, resolveDeviceProfile, searchManualsHybrid, tcpProbe, type DeviceConfig, type DeviceProfile, type DeviceProfileLoader } from '@hikmcp/shared';
import { correlateOnboard, lanScan, type OnboardProfile } from './lanScan.js';
import { buildActivateXml, buildSetNetworkXml, normalizeMac, redactSadpXml, sadpActivate, sadpScan, sadpSetNetwork } from './sadp.js';
import { onvifDiscover, onvifInfo, onvifProfiles, onvifPtz, onvifSnapshotUri, onvifStreamUri } from './onvif.js';
import { receiveEvents } from './eventReceiver.js';

// ISAPI (Hikvision's native REST API on the device itself) is a different API
// from the HikCentral artemis gateway, and it is deliberately a different MCP
// server: different auth (HTTP Digest, not HMAC), different blast radius (a
// device-level user can wipe disks, reconfigure the network or reboot), and
// a different network position (the NVR, not the management platform).
//
// Single source of truth for what this server exposes. `write:true` tools
// change device state and require confirmed:true + dry_run; with
// HIKDEVICE_READONLY=1 they are not registered at all.
//
// Every entry also carries `description`, and that is load-bearing rather than
// decoration. A description IS the tool documentation for every MCP client: a
// client only ever sees the catalogue, so if the text is not here the model has
// nothing to go on and falls back to guessing which tool to call. Measured
// 2026-10-02: 15 of 26 tools were reaching the client as the bare name
// "hd_x (ISAPI)". Keep each one to a single operational line carrying the trap
// that actually bites (a firmware quirk, a wrong default, a unit mistake); the
// rivers of prose are in the README and the manual, not in the catalogue.
// NOT `token`/`secret` in these strings: redact() masks any key containing
// those substrings, and these are not secrets.
export const TOOL_DEFS = [
  { name: 'hd_device_info', write: false, description: 'hd_device_info (Hikvision device / ISAPI) - modelo, firmware y serie del grabador. La primera llamada para confirmar a que equipo hablas.' },
  { name: 'hd_hikconnect_info', write: false, description: 'hd_hikconnect_info (Hikvision device / ISAPI) - datos para dar de alta el equipo en Hik-Connect: modelo, serie corta (la que pide la plataforma) y estado del acceso EZVIZ. Si el equipo tiene codigo de verificacion, devuelve un verifyCodeRef temporal (10 min) para hkc_device_manage add: el codigo NUNCA sale en la respuesta, el chat ni el audit.' },
  { name: 'hd_system_info', write: false, description: 'hd_system_info (Hikvision device / ISAPI) — hora del equipo y estado general. En este firmware /System/info da 403, asi que la tool compone la respuesta con otros endpoints y lo dice con _fallback.' },
  { name: 'hd_storage_checks', write: false, description: 'hd_storage_checks (Hikvision device / ISAPI) — salud fisica del disco (S.M.A.R.T.) y capacidad en MB. OJO: /ISAPI/Storage/checks da 403; la capacidad sale de /ContentMgmt/Storage/hdd.' },
  { name: 'hd_input_channels', write: false, description: 'hd_input_channels (Hikvision device / ISAPI) — lista de entradas y como esta configurada cada una. Base para hd_channel_status.' },
  { name: 'hd_channel_status', write: false, description: 'hd_channel_status (Hikvision device / ISAPI) — estado de cada camara conectada: online, offline o unknown (unknown = el equipo no reporta el campo, no es lo mismo que caida). Es el primer paso del diagnostico de camaras.' },
  { name: 'hd_channel_search', write: false, description: 'hd_channel_search (Hikvision device / ISAPI) — busca camaras en la red local para conectarlas. Tarda 6-7 s; sube HIKDEVICE_TIMEOUT_MS si caduca.' },
  { name: 'hd_network_interfaces', write: false, description: 'hd_network_interfaces (Hikvision device / ISAPI) — interfaces de red del grabador con su IP, la que handoff te da para conectar por ISAPI.' },
  { name: 'hd_net_check', write: false, description: 'hd_net_check (Hikvision device / ISAPI) — separa "la camara esta caida" de "no llego a la camara": host_down es cable/PoE, host_up con puerto cerrado es que la camara no sirve ISAPI. Un ECONNREFUSED NO es host caido.' },
  { name: 'hd_lan_scan', write: false, description: 'hd_lan_scan (Hikvision device / ISAPI) — barre una subred privada (/24 max, ej. 192.168.10.0/24) por TCP en 80/8000/554 y dice que hosts responden. Sin credenciales: es el "que ves" antes del alta. hikvision_candidate = 80+8000 abiertos (pista, no prueba). Solo rangos privados; 192.168.254.x (PoE interno del NVR) no se ve desde la PC.' },
  { name: 'hd_onboard_status', write: false, description: 'hd_onboard_status (Hikvision device / ISAPI) — cruza el barrido con tus perfiles: seen/already_added/new_candidates/configured_not_seen. La vista estilo hiktools para decidir que dar de alta con pnpm add-device. Funciona sin credenciales: sin perfiles, todo lo visto sale como nuevo.' },
  { name: 'hd_sadp_scan', write: false, description: 'hd_sadp_scan (Hikvision device / ISAPI) — descubre equipos Hikvision por SADP (UDP 37020, multicast/broadcast), incluso con IP equivocada o sin configurar. Devuelve IP, MAC, serie, modelo, firmware, puertos y si esta activado. Sin credenciales y solo LAN privada.' },
  { name: 'hd_sadp_activate', write: true, description: 'hd_sadp_activate (Hikvision device / ISAPI) — WRITE: activa por SADP un equipo nuevo (MAC + password). Exige confirmed:true y viene en dry_run por defecto. La password no se devuelve ni se audita.' },
  { name: 'hd_sadp_set_network', write: true, description: 'hd_sadp_set_network (Hikvision device / ISAPI) — WRITE: cambia IP/mascara/gateway/DHCP/puertos por SADP. Exige confirmed:true y dry_run por defecto. Puede desconectar el equipo si la IP nueva no es alcanzable: verifica antes.' },
  { name: 'hd_onvif_discover', write: false, description: 'hd_onvif_discover (camaras de terceros / ONVIF) — descubre camaras ONVIF en la LAN por WS-Discovery (UDP 3702) y devuelve IP, UUID, scopes y el XAddr del servicio. No necesita credenciales ni perfil. Solo LAN privada.' },
  { name: 'hd_onvif_info', write: false, description: 'hd_onvif_info (camaras de terceros / ONVIF) — fabricante, modelo, firmware, serial, XAddr de device/media/PTZ y perfiles (token, resolucion, encoding, fps, si soporta PTZ). Acepta xaddr o ip.' },
  { name: 'hd_onvif_stream', write: false, description: 'hd_onvif_stream (camaras de terceros / ONVIF) — URL RTSP del perfil indicado (main/sub) via GetStreamUri. Devuelve la URL, no el video: usala en tu player o en hd_video_search-style.' },
  { name: 'hd_onvif_snapshot', write: false, description: 'hd_onvif_snapshot (camaras de terceros / ONVIF) — URL de snapshot del perfil via GetSnapshotUri; con download:true la guarda en un archivo temporal y devuelve solo la ruta y el tamano (nunca la imagen al chat).' },
  { name: 'hd_onvif_ptz', write: true, description: 'hd_onvif_ptz (camaras de terceros / ONVIF) — WRITE: PTZ por ONVIF (status/stop/continuous/absolute). Exige confirmed:true y viene en dry_run por defecto; HIKDEVICE_READONLY=1 lo rechaza. Solo si el perfil tiene PTZ.' },
  { name: 'hd_fleet_health', write: false, description: 'hd_fleet_health (Hikvision device / ISAPI) — ronda del NOC: corre hd_site_health en TODOS tus perfiles y devuelve un veredicto por equipo + rollup de flota. Un equipo inalcanzable no tumba la ronda: sale como unreachable y la flota marca critical (sitio ciego). Sin perfiles devuelve finding, no error.' },
  { name: 'hd_knowledge_search', write: false, description: 'hd_knowledge_search (Hikvision device / ISAPI) — busca en los manuales ISAPI de forma offline (BM25), sin tocar el equipo. Acepta preguntas en espanol o ingles y codigos exactos. endpoints[] trae las rutas /ISAPI/... citadas en el manual (con los metodos vistos) para hd_isapi_call.' },
  { name: 'hd_doctor', write: false, description: 'hd_doctor (Hikvision device / ISAPI) — por que este server no contesta. Solo lectura y NO necesita credenciales: cada hallazgo trae su fix. probe:true ademas prueba el puerto 80 y autentica una vez.' },
  { name: 'hd_guide', write: false, description: 'hd_guide (Hikvision device / ISAPI) — traduce un error o un sintoma a un plan: causa probable, comprobaciones de solo lectura, ruta exacta en la UI del NVR y la escritura gateada que lo arregla. Acepta HTTP/statusCode/subStatusCode o texto libre ("canal offline", "no graba", "403"). Offline: no necesita credenciales ni toca el equipo.' },
  { name: 'hd_storage_mounts', write: false, description: 'hd_storage_mounts (Hikvision device / ISAPI) — puntos de montaje y particiones del disco. Util para saber si el disco esta montado antes de culpar al SMART.' },
  { name: 'hd_record_tracks', write: false, description: 'hd_record_tracks (Hikvision device / ISAPI) — pistas de grabacion. OJO: en este firmware reporta Enable="false" y Size=1 aunque SI haya video grabado, asi que no sirve para probar que no se grabo.' },
  { name: 'hd_video_search', write: false, description: 'hd_video_search (Hikvision device / ISAPI) — busca video grabado en una ventana de tiempo. Es la unica forma de investigar una alarma pasada: ISAPI no guarda historial de eventos. El track de un canal es canal x 100 + 1. Devuelve RTSP.' },
  { name: 'hd_event_capabilities', write: false, description: 'hd_event_capabilities (Hikvision device / ISAPI) — que tipos de evento soporta este equipo y con que formato. Da 403 con operator y con admin en este firmware: es limitacion del equipo, no de tus credenciales.' },
  { name: 'hd_event_stream', write: false, description: 'hd_event_stream (Hikvision device / ISAPI) — eventos en vivo del grabador (Arming Mode): tu pides y te los dan. Ventana acotada (budgetMs default 12 s — cubre el heartbeat de ~10 s; con menos suele dar 0 eventos — max 30 s) y despues se cierra.' },
  { name: 'hd_event_http_hosts', write: false, description: 'hd_event_http_hosts (Hikvision device / ISAPI) — a que direccion manda el grabador sus alarmas push (Listening Mode). El destino esta en el equipo, por eso 127.0.0.1 no vale.' },
  { name: 'hd_event_watch', write: false, description: 'hd_event_watch (Hikvision device / ISAPI) — escucha las alarmas push durante unos segundos sin script ni terminal. Acepta el puerto configurado en el equipo y devuelve lo que llega. No reescribe la configuracion.' },
  { name: 'hd_event_http_test', write: false, description: 'hd_event_http_test (Hikvision device / ISAPI) — pide al grabador que pruebe si alcanza tu direccion. Da 403 con operator Y con admin en este firmware: la prueba real es una alarma de verdad con hd_event_watch.' },
  { name: 'hd_isapi_call', write: false, hybrid: true, description: 'hd_isapi_call (Hikvision device / ISAPI) — llama CUALQUIER ruta ISAPI del grabador o camara que no tenga tool propia (ANPR, control de acceso, imagen, streaming, eventos...). Busca la ruta en hd_knowledge_search. uri empieza por ISAPI/. GET (y unos pocos POST de busqueda) corren directo; PUT/POST/DELETE exigen confirmed:true, corren en dry_run por defecto y HIKDEVICE_READONLY=1 los rechaza. Bloqueado siempre: formateo de disco, factory reset, firmware, reboot (usa hd_reboot), usuarios y export de configuracion. OJO: ISAPI responde XML aunque pidas JSON.' },
  { name: 'hd_site_health', write: false, description: 'hd_site_health (Hikvision device / ISAPI) — salud del grabador por ISAPI: disco real, SMART, causa de cada camara caida. Complementa a hc_site_health: el gateway no ve el disco y ISAPI no sabe la IP.' },
  { name: 'hd_acs_doors', write: false, description: 'hd_acs_doors (Hikvision device / ISAPI) — puertas del terminal de acceso (que hay y como estan). Solo responde un terminal ACS/intercom: un NVR contesta 400/404 y eso es equipo equivocado, no credencial mal.' },
  { name: 'hd_acs_workstatus', write: false, description: 'hd_acs_workstatus (Hikvision device / ISAPI) — estado vivo de puerta y lector del terminal (lock/magnetic/online). En el DS-K1T342MFWX-E1 hd_acs_doors da []: el estado real sale de AcsWorkStatus, no de AcsCfg.' },
  { name: 'hd_acs_events', write: false, description: 'hd_acs_events (Hikvision device / ISAPI) — historial de accesos del terminal (quien, que puerta, cuando). Los terminales ACS si guardan historial (el NVR no). maxResults default 10 (lo que pide el manual); pagina con offset. No todos los modelos lo soportan.' },
  { name: 'hd_acs_users', write: false, hybrid: true, description: 'hd_acs_users (Hikvision device / ISAPI) — personas dadas de alta en el terminal (employeeNo/nombre). Sin employeeNo lista todas, paginado. Huella/cara van por FDLib, no salen aqui. Con action=modify/delete edita o borra la ficha (confirmed:true).' },
  { name: 'hd_acs_user_add', write: true, description: 'hd_acs_user_add (Hikvision device / ISAPI) — da de alta una persona en el terminal (ficha: nombre/employeeNo/puerta). La cara/huella se capturan en el equipo, la ficha viaja por API.' },
  { name: 'hd_acs_door_open', write: true, description: 'hd_acs_door_open (Hikvision device / ISAPI) — abre la puerta del terminal de acceso en remoto (relais). Exige confirmed:true y viene en dry_run por defecto. Accion irreversible: deja pasar a quien este delante.' },
  { name: 'hd_acs_capabilities', write: false, description: 'hd_acs_capabilities (Hikvision device / ISAPI) — que soporta este terminal de acceso: plantillas de horario, grupos de festivos, tarjetas, lectura de tarjeta, stream termico. Es la precondicion de todo lo demas en AccessControl: un isSupport* en false es un 403 que te espera.' },
  { name: 'hd_acs_rights', write: false, hybrid: true, description: 'hd_acs_rights (Hikvision device / ISAPI) — quien puede abrir y cuando: plantilla de permiso, plan semanal y grupo de festivos. Con set: los configura (confirmed:true). OJO: el terminal NO deja crear plantillas, solo configurarlas: scan:true te dice que ids existen de verdad.' },
  { name: 'hd_acs_policy', write: false, hybrid: true, description: 'hd_acs_policy (Hikvision device / ISAPI) — politica del terminal: estrategia de mascara (recordar y abrir / recordar y no abrir / ni una cosa) y umbrales termicos (temperatura maxima y minima, puerta termica). Con set: los cambia (confirmed:true). Tambien trae el modo de verificacion remota.' },
  { name: 'hd_acs_cards', write: false, hybrid: true, description: 'hd_acs_cards (Hikvision device / ISAPI) — tarjetas del terminal: cuantas hay, cuales (search) y capture:true lee la que acabas de pasar. Con add/remove da de alta o borra una tarjeta (confirmed:true): el manual documenta el endpoint pero no el cuerpo, asi que manda el veredicto del terminal.' },
  { name: 'hd_acs_biometrics', write: false, hybrid: true, description: 'hd_acs_biometrics (Hikvision device / ISAPI) — biometria del terminal: huellas (cuantas hay, subir, bajar, borrar) y biblioteca de rostros FDLib (contar, buscar, borrar). Con action escribe (confirmed:true). OJO: bajar una huella al terminal exige el fingerData en base64, que solo se captura en el equipo.' },
  { name: 'hd_acs_readers', write: false, hybrid: true, description: 'hd_acs_readers (Hikvision device / ISAPI) — lector de tarjetas del terminal: como verifica (defaultVerifyMode), sensibilidad de huella y de rostro, timeout de presion y antifuga por lector. Con set los cambia (confirmed:true). cardReaderNo 1..2 segun el equipo.' },
  { name: 'hd_acs_doors_config', write: false, hybrid: true, description: 'hd_acs_doors_config (Hikvision device / ISAPI) — parametros de la puerta del terminal (nombre, magnetico, boton, duracion de apertura, alarma de puerta abierta) y su plantilla de estado. Con set los cambia (confirmed:true). Las passwords de puerta (stress/super) no se devuelven.' },
  { name: 'hd_acs_groups', write: false, hybrid: true, description: 'hd_acs_groups (Hikvision device / ISAPI) — grupos de personas (GroupCfg) y plantillas de verificacion (VerifyPlanTemplate) del terminal: quien esta en cada grupo y con que horario de verificacion. Con set los configura (confirmed:true).' },
  { name: 'hd_acs_intercom', write: false, description: 'hd_acs_intercom (Hikvision device / ISAPI) — videoportero del terminal: capacidades, llamante, estado de llamada, estado de los cerrojos, teclas virtuales y registro SIP. Solo lectura (la password SIP no se devuelve).' },
  { name: 'hd_acs_voice', write: false, hybrid: true, description: 'hd_acs_voice (Hikvision device / ISAPI) — prompts de voz y audios del terminal (stranger / authenticationSuccess / authenticationFailed y los nueve tipos de audio). Con set los cambia (confirmed:true). El texto del prompt admite 16 caracteres.' },
  { name: 'hd_event_subscribe', write: true, description: 'hd_event_subscribe (Hikvision device / ISAPI) — WRITE: subscribe el listening server de HikCentral para recibir alarmas. Exige confirmed:true y viene en dry_run por defecto. Da 403 con admin en este firmware.' },
  { name: 'hd_event_http_set', write: true, description: 'hd_event_http_set (Hikvision device / ISAPI) — WRITE: apunta el push de alarmas a tu direccion IP. Exige confirmed:true y dry_run por defecto. Manda tu IP de LAN, nunca localhost.' },
  { name: 'hd_event_trigger_set', write: true, description: 'hd_event_trigger_set (Hikvision device / ISAPI) — WRITE: enlaza un evento (por ejemplo VMD) con el centro de(center-8) que lo publica. Exige confirmed:true. Hace merge: conserva lo que ya habia.' },
  { name: 'hd_channel_add', write: true, description: 'hd_channel_add (Hikvision device / ISAPI) — WRITE: conecta una camara a un canal del grabador. Exige confirmed:true y dry_run por defecto. Es un PUT por canal: los canales son slots fijos y no se puede tocar la lista entera.' },
  { name: 'hd_channel_move', write: true, description: 'hd_channel_move (Hikvision device / ISAPI) — WRITE: mueve una camara de un canal a otro en 3 PUTs (destino a manual, origen liberado, destino a la IP). Exige confirmed:true y dry_run por defecto. Hace la danza sola: dos canales no comparten IP y el PUT directo da 403. La password de la camara NUNCA va en el chat: useRecorderPassword (misma del grabador, no sale del server).' },
  { name: 'hd_channel_remove', write: true, description: 'hd_channel_remove (Hikvision device / ISAPI) — WRITE: borra un canal. Exige confirmed:true y dry_run por defecto. OJO: DELETE da 403 con operator Y con admin en este firmware (limitacion del equipo).' },
  { name: 'hd_smart_test', write: true, description: 'hd_smart_test (Hikvision device / ISAPI) — WRITE: lanza un test S.M.A.R.T. en el disco. Exige confirmed:true. Es la accion con mas capacidad de danio de todo el server.' },
  { name: 'hd_reboot', write: true, description: 'hd_reboot (Hikvision device / ISAPI) — WRITE: reinicia el grabador. Exige confirmed:true y dry_run por defecto. Corta la grabacion de todo el sitio.' },
] as const;

export type ToolName = (typeof TOOL_DEFS)[number]['name'];
export const WRITE_TOOL_NAMES = TOOL_DEFS.filter((t) => t.write).map((t) => t.name);

// Single source of truth for the guided flows, same reasoning as TOOL_DEFS
// above: prompts are part of what a client sees, so their names belong next to
// the tools. They used to live only in a hardcoded array inside
// prompts.test.ts, so deleting a `server.prompt` line passed every gate and the
// client simply lost the flow. `pnpm verify-registration` now diffs
// prompts/list against this list.
export const PROMPT_NAMES = ['salud-equipo', 'diagnostico-canales', 'inspeccionar-almacenamiento', 'descubrir-red', 'agregar-dispositivo'] as const;

export function visibleTools(cfg: DeviceConfig): ToolName[] {
  const names = TOOL_DEFS.map((t) => t.name);
  return (cfg.readOnly ? names.filter((n) => !(WRITE_TOOL_NAMES as readonly string[]).includes(n)) : names) as ToolName[];
}

// ISAPI takes no body for these. Kept as a zod object so the MCP layer
// validates input before anything is sent to the device.
export const infoBody = z.object({});

// hd_hikconnect_info: only metadata and a one-time ref. The code itself is
// never part of this schema, the response or the audit trail.
export const hikconnectInfoBody = z.object({
  codeTtlSeconds: z.number().int().min(60).max(3600).default(600),
  includeCodeRef: z.boolean().default(true),
});

/**
 * Diagnosis, not a probe: it never contacts the device unless `probe` is set.
 * Default false because the common question is "why does this not connect at
 * all?", and answering that with a 10 s TCP timeout would hide the answer
 * behind the symptom.
 */
export const doctorBody = z.object({
  probe: z.boolean().default(false),
  device: z.string().optional(),
});

/**
 * Guia de resolucion: traduce error/sintoma a pasos. Todo el conocimiento es
 * offline (tabla de errores + guias medidas); no resuelve perfil ni toca red.
 */
export const guideBody = z.object({
  action: z.enum(['symptom', 'error', 'list']).default('symptom'),
  symptom: z.string().max(500).optional(),
  guide: z.string().max(80).optional(),
  http_status: z.coerce.number().int().min(100).max(599).optional(),
  status_code: z.union([z.string(), z.number()]).optional(),
  sub_status_code: z.union([z.string(), z.number()]).optional(),
  status_string: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(10).default(3),
});

export const rebootBody = z.object({
  confirmed: z.boolean(),
  dry_run: z.boolean().default(true),
});

export const hddBody = z.object({ hddId: z.coerce.number().int().min(0) });

// hd_isapi_call: the escape hatch for ISAPI routes without a curated tool.
// checkIsapiRoute (shared) decides read vs write and holds the hard denylist;
// the caller's choice of method is the only input to that decision.
export const isapiCallBody = z.object({
  method: z.enum(['GET', 'PUT', 'POST', 'DELETE']).default('GET'),
  uri: z.string().min(7).max(500),
  body: z.string().max(65_536).optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// Chapter 12 Arming Mode. The stream is long-lived, so the caller always sets a
// budget: the tool aborts and returns whatever arrived inside that window.
// Bounds are ceilings on purpose — an MCP call must not hang the client.
// Default 12000 (not 5000): the device heartbeat is ~10 s, so a shorter window
// usually returns zero events and reads as "nothing is happening".
export const eventStreamBody = z.object({
  budgetMs: z.number().int().min(500).max(30_000).default(12000),
  maxParts: z.number().int().min(1).max(100).default(20),
});

export const eventSubscribeBody = z.object({
  eventTypes: z.array(z.string().min(1)).min(1).max(64),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(true),
});

// ISAPI chapter 12 "Listening Mode": the push counterpart of the Arming Mode
// poll. The device uploads each alarm to an HTTP server configured on itself,
// so unlike Arming Mode the DEVICE must be able to reach us: the address below
// has to be a LAN/VPN address of the machine running the receiver (`pnpm
// listen-events`), never 127.0.0.1.
//
// Measured on the lab NVR (DS-7616NXI-K2/16P/VPro, V4.90.310, 2026-10-01):
// GET /Event/notification/httpHosts answers 200 even for a Guest account,
// but GET .../httpHosts/capabilities answers 403, so the capability XML is not
// machine-readable on that firmware and nothing here invents its limits.
//
// No userName/password on purpose: the receiver runs on a trusted LAN and a
// password typed into the chat is a password leaked to the model provider and
// to the session log.
export const httpHostsBody = z.object({
  id: z.coerce.number().int().min(1).max(16).optional(),
});

export const httpHostTestBody = z.object({
  id: z.coerce.number().int().min(1).max(16).default(1),
});

// Bounded receiver. The budget is capped hard on purpose: this is the ONE case
// in the repo where the server opens a port, and the promise to the caller is
// "you get the next N seconds, then the socket closes", never "a daemon".
// 30s is the ceiling because that is already longer than any agent turn should
// block on a wall-clock wait.
export const EVENT_WATCH_MAX_BUDGET_MS = 30_000;
export const eventWatchBody = z.object({
  // Which listening slot to listen FOR. The recorder POSTs to the address
  // stored in that slot, so this decides the port we bind — not a free choice.
  id: z.coerce.number().int().min(1).max(16).default(1),
  budgetMs: z.coerce.number().int().min(1_000).max(EVENT_WATCH_MAX_BUDGET_MS).default(15_000),
  maxEvents: z.coerce.number().int().min(1).max(200).default(20),
  // Por defecto solo la IP del grabador del perfil; true lo relaja.
  any_source: z.coerce.boolean().default(false),
});

export const httpHostSetBody = z
  .object({
    ipAddress: z.string().min(1).max(64).optional(),
    host: z.string().min(1).max(64).optional(),
    port: z.number().int().min(1).max(65535).default(8899),
    url: z.string().min(1).max(64).default('/'),
    protocolType: z.enum(['HTTP', 'HTTPS', 'EHome']).default('HTTP'),
    parameterFormatType: z.enum(['XML', 'JSON']).default('XML'),
    uploadImagesDataType: z.enum(['URL', 'binary']).optional(),
    channels: z.string().max(64).optional(),
    id: z.number().int().min(1).max(16).default(1),
    confirmed: z.boolean().default(false),
    dry_run: z.boolean().default(true),
  })
  .refine((v) => Boolean(v.ipAddress) !== Boolean(v.host), {
    message:
      'Give exactly one of ipAddress (the IPv4 the device should POST to) or host (a hostname): the device has to be told which kind of address it is.',
  });

// ISAPI chapter 11: /ContentMgmt/Storage/hdd/<ID>/SMARTTest/{start,status}.
// Starting a self-test spins a disk up hard, so it is a write with the same
// double gate as reboot.
export const smartBody = z.object({
  hddId: z.coerce.number().int().min(0),
  action: z.enum(['status', 'start']).default('status'),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// hd_net_check: plain TCP connect from the MCP host's network position. No
// credentials, no protocol handshake — read-only by nature, so no new env var
// and no READONLY gating needed. Ports default to the three a Hikvision camera
// normally answers (HTTP, management, RTSP).
export const netCheckBody = z.object({
  hosts: z.array(z.string().min(1)).max(32).default([]),
  ports: z.array(z.number().int().min(1).max(65535)).min(1).max(10).default([80, 8000, 554]),
  timeoutMs: z.number().int().min(250).max(5000).default(2000),
  discover: z.boolean().default(true),
});

// hd_lan_scan / hd_onboard_status: onboarding sweep, hiktools-style. Plain TCP
// from the MCP host: no credentials, no handshake, read-only by nature, so no
// READONLY gating needed. /24 max and private ranges only — the limits live in
// lanScan.ts so the unit tests pin them without touching the network.
export const lanScanBody = z.object({
  subnet: z.string().min(7).max(19),
  ports: z.array(z.number().int().min(1).max(65535)).min(1).max(10).default([80, 8000, 554]),
  timeoutMs: z.number().int().min(250).max(3000).default(1000),
  concurrency: z.number().int().min(8).max(128).default(64),
});

const macBody = z.string().regex(/^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/, 'MAC must look like A4:D5:C2:3F:F6:B6');
const ipv4Body = z.string().regex(/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/, 'IPv4 address expected');

// SADP: link-local UDP discovery/config on port 37020. It needs no device
// profile and no credentials, only the LAN. Scan is read-only; activate and
// set_network are writes with the same confirmed + dry_run contract as the
// rest of the server. Only private LAN targets are used by sadp.ts.
export const sadpScanBody = z.object({
  timeoutMs: z.number().int().min(500).max(15000).default(3000),
  subnet: z.string().min(7).max(19).optional(),
});

export const sadpActivateBody = z.object({
  mac: macBody,
  password: z.string().min(8).max(64),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
  timeoutMs: z.number().int().min(500).max(15000).default(3000),
});

export const sadpSetNetworkBody = z.object({
  mac: macBody,
  password: z.string().min(8).max(64),
  ip: ipv4Body,
  mask: ipv4Body.default('255.255.255.0'),
  gateway: ipv4Body,
  dhcp: z.boolean().default(false),
  commandPort: z.number().int().min(1).max(65535).default(8000),
  httpPort: z.number().int().min(1).max(65535).default(80),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
  timeoutMs: z.number().int().min(500).max(15000).default(3000),
});

// ONVIF (third-party cameras). Discovery needs no profile; the rest accept an
// explicit xaddr/ip plus optional credentials, or fall back to the resolved
// device profile (host + user + pass). PTZ is the only write and follows the
// same confirmed + dry_run contract as SADP.
const onvifTarget = {
  xaddr: z.string().min(8).max(300).optional(),
  ip: ipv4Body.optional(),
  user: z.string().min(1).max(64).optional(),
  password: z.string().min(1).max(128).optional(),
};

export const onvifDiscoverBody = z.object({
  timeoutMs: z.number().int().min(500).max(15000).default(3000),
});

export const onvifInfoBody = z.object({ ...onvifTarget });

export const onvifStreamBody = z.object({
  ...onvifTarget,
  profileToken: z.string().min(1).max(128).optional(),
  subStream: z.boolean().default(false),
});

export const onvifSnapshotBody = z.object({
  ...onvifTarget,
  profileToken: z.string().min(1).max(128).optional(),
  download: z.boolean().default(false),
});

export const onvifPtzBody = z.object({
  ...onvifTarget,
  profileToken: z.string().min(1).max(128),
  action: z.enum(['status', 'stop', 'continuous', 'absolute']).default('status'),
  pan: z.number().min(-1).max(1).optional(),
  tilt: z.number().min(-1).max(1).optional(),
  zoom: z.number().min(-1).max(1).optional(),
  timeoutSeconds: z.number().int().min(1).max(300).optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// hd_knowledge_search: offline lexical search over the local ISAPI manual
// corpus (.knowledge/raw, built by scripts/extract-manuals.py). It does NOT
// touch a device, so unlike every other tool it works with zero credentials.
// Scoped to the ISAPI guide so the agent gets device answers, not cloud ones.
export const knowledgeBody = z.object({
  query: z.string().min(2).max(300),
  topK: z.number().int().min(1).max(20).default(5),
});

// hd_channel_search asks the recorder which network cameras it can still
// adopt (InputProxy, the same list hd_input_channels reads once they are in).
// Read-only and cheap: measured on V4.90.310 it answers 200 even to a guest
// account. An empty list is a valid answer — it means every camera the
// recorder can reach is already on a channel — not a failure.
export const channelSearchBody = z.object({});

// ISAPI has NO event history. Verified on the General manual: all 378
// references to /ISAPI/Event are push (httpHosts) or streaming
// (alertStream/subscribeEvent) — there is no `event/changes` and no
// `Event/notification/alarm` log to query. So "what happened at 14:48?"
// cannot be answered from the alarm record; it has to be answered from the
// VIDEO of that window. That is what this tool does: it finds the recorded
// segments in a time range (manual §A.2.71, XML_VideoPic_CMSearchDescription)
// and returns their playbackURIs, so an agent can reconstruct an incident
// even when the event itself was never stored.
//
// TIME HANDLING — measured, not assumed (V4.90.310).
// The manual says the TimeType query picks UTC or local. On this firmware it
// does not: naive "13:40" and zoned "13:40Z" return the SAME segments, and a
// window carrying an offset returns ZERO (2026-10-01). The firmware ignores
// TimeType and the zone and compares the bare clock digits.
// Against WHAT was settled on 2026-10-02 with the gateway as the reference:
// the recorder's LOCAL wall clock. The gateway listed a segment as
// 09:34:32-06:00..10:53:57-06:00 and the NVR labels the same segment
// 09:34:32Z..10:53:57Z; 10:00Z..10:30Z finds it, 16:00Z (its real UTC) does
// not, and the newest closed segment ended at 12:12Z with the clock at
// 12:48-06:00. So the "Z" in both the request and the reply is a lie: the
// digits are local time. The first reading (digits = UTC) converted local
// windows to real UTC and missed by the offset, which looks exactly like
// "this channel was not recording".
// Therefore: naive input is sent as written; zoned input (or timeZone:"UTC")
// is converted to the recorder's local digits using the offset the device
// reports, and every segment is annotated with its real local and UTC time.
const ISO_LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
const ISO_ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:?\d{2})$/;
// Both notations are accepted; which one it is decides how it is read.
// Validating against ISO_ZONED alone would reject the naive form, which is
// the form a human actually types when they say "a las 14:48".
const ISO_ANY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:?\d{2})?$/;

/** The form the device parses: seconds and a Z (which it ignores). */
function toUtcStamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

function fmtOffset(min: number): string {
  const a = Math.abs(min);
  return `${min < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

/** A device label ("09:34:32Z", really local) as local-with-offset and true UTC. */
function annotateLabel(label: unknown, offset: number | null): { local: string | null; utc: string | null } {
  if (typeof label !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(label) || offset === null) return { local: null, utc: null };
  const digits = label.slice(0, 19);
  return { local: `${digits}${fmtOffset(offset)}`, utc: toUtcStamp(Date.parse(`${digits}Z`) - offset * 60_000) };
}

/** What /System/time reports, in the only field we can trust arithmetic on.
 *  `timeZone` is POSIX-style ("CST+6:00:00", where + means WEST) and
 *  `windowsZone` is prose; `localTime` carries a real offset, so the offset is
 *  derived from it instead of being parsed out of either string. */
interface RecorderClock { localTime: string; timeZone?: string; offsetMinutes: number | null }

async function readRecorderClock(cfg: DeviceConfig): Promise<RecorderClock> {
  try {
    const t = await isapiGet(cfg, '/System/time') as { localTime?: string; timeZone?: string };
    // The offset is read from the string itself. new Date(ms).getTimezoneOffset()
    // would be the offset of the machine running this server, which only
    // matches the recorder when both happen to sit in the same zone.
    const m = typeof t?.localTime === 'string' ? /(Z|([+-])(\d{2}):?(\d{2}))$/.exec(t.localTime) : null;
    if (!m || !Number.isFinite(Date.parse(t!.localTime!))) return { localTime: t?.localTime ?? '', timeZone: t?.timeZone, offsetMinutes: null };
    const offsetMinutes = m[1] === 'Z' ? 0 : (m[2] === '-' ? -1 : 1) * (Number(m[3]) * 60 + Number(m[4]));
    return { localTime: t!.localTime!, timeZone: t!.timeZone, offsetMinutes };
  } catch {
    // Operator accounts can be refused /System/time. Not fatal: we say so and
    // fall back to reading naive input as UTC, flagged in the reply.
    return { localTime: '', offsetMinutes: null };
  }
}

export const videoSearchBody = z
  .object({
    // NVR track ids are channel*100+1 (measured: 16 tracks 101..1601, and
    // record/tracks maps id -> PSIA /Streaming/channels/<same id>). The
    // channel number is what humans and hd_channel_status use, so we take that
    // and translate; trackId is the escape hatch for a standalone camera,
    // whose track is whatever the device says it is.
    channelId: z.coerce.number().int().min(1).max(512).optional(),
    trackId: z.coerce.number().int().min(1).max(65535).optional(),
    startTime: z.string().regex(ISO_ANY, 'startTime must be ISO 8601, e.g. 2026-10-01T14:40:00 (recorder local) or 2026-10-01T20:40:00Z / 2026-10-01T14:40:00-06:00 (an instant)'),
    endTime: z.string().regex(ISO_ANY, 'endTime must be ISO 8601, same format as startTime'),
    // The manual's example uses 40. 20 keeps the reply small enough for an
    // agent to read; paginate with offset + total_matches when there are more.
    maxResults: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
    timeZone: z.enum(['auto', 'UTC', 'local']).default('auto'),
  })
  .superRefine((v, ctx) => {
    if (v.channelId === undefined && v.trackId === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['channelId'], message: 'channelId is required (or trackId for a standalone camera).' });
    }
    const zoned = (s: string) => ISO_ZONED.test(s);
    if (zoned(v.startTime) !== zoned(v.endTime)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endTime'],
        message: 'startTime and endTime must agree on the timezone: either both without a zone (recorder local) or both with Z/offset (UTC). Mixing them is ambiguous.',
      });
      return;
    }
    // Naive timestamps compare lexicographically and that is correct here:
    // every component is zero-padded, so string order is chronological order.
    const a = zoned(v.startTime) ? Date.parse(v.startTime) : v.startTime;
    const b = zoned(v.endTime) ? Date.parse(v.endTime) : v.endTime;
    if (b <= a) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endTime'], message: 'endTime must be after startTime.' });
    }
  });

/** NVR channel N lives on track N*100+1. Verified on the lab unit: channel 8
 *  is track 801, and sending 8 gets `400 statusCode 6: Invalid track id`. */
export function trackIdForChannel(channelId: number): number {
  return channelId * 100 + 1;
}

// ---- Access control (ACS terminals / intercoms, NOT the NVR) ---------------
// Evidence: "Intelligent Security API (Person-Based Access Control)" in the
// local corpus + HPP guide A.5 (full AcsEvent / UserInfo/Search schemas).
// Shaped after hd_video_search: POST-read with searchID + pagination, strict
// about responseStatus, defensive about the payload (door/user shapes vary by
// model, so extraction is best-effort and the raw subtree rides along capped).
// Verified live 2026-10-05 on a DS-K1T342MFWX-E1 face terminal (V4.48.0,
// acs1): doors/users/events/user_add all answered; offset→searchResultPosition
// pagination confirmed (offset 8045 returned serials 8046-8052); local face
// auths appear in history with FaceRect/verifyMode/mask. Replies carry
// verified_live:true with that scope; other models still vary.
export const acsEventsBody = z
  .object({
    startTime: z.string().regex(ISO_ANY, 'startTime must be ISO 8601, e.g. 2026-10-01T14:40:00 or with zone 2026-10-01T14:40:00-06:00').optional(),
    endTime: z.string().regex(ISO_ANY, 'endTime must be ISO 8601, same format as startTime').optional(),
    // AcsEventCond major/minor: event class/subclass filters (0 = all).
    major: z.coerce.number().int().min(0).max(255).default(0),
    minor: z.coerce.number().int().min(0).max(65535).default(0),
    doorNo: z.coerce.number().int().min(1).max(512).optional(),
    employeeNo: z.string().min(1).max(64).optional(),
    cardNo: z.string().min(1).max(64).optional(),
    // The terminal guide recommends maxResults = 10 per page.
    maxResults: z.number().int().min(1).max(100).default(10),
    offset: z.number().int().min(0).default(0),
  })
  .superRefine((v, ctx) => {
    if ((v.startTime === undefined) !== (v.endTime === undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endTime'], message: 'startTime and endTime come as a pair: pass both or neither.' });
    }
    if (v.startTime !== undefined && v.endTime !== undefined && v.endTime <= v.startTime) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endTime'], message: 'endTime must be after startTime.' });
    }
  });

export const acsUsersBody = z.object({
  // Without employeeNo the terminal lists everybody (paginated): that is the
  // documented "search all" (corpus: missing/NULL employeeNo = all persons).
  employeeNo: z.string().min(1).max(64).optional(),
  maxResults: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
  // list = search (read). modify = PUT /AccessControl/UserInfo/Modify with the
  // record read back from the search (there is no GET by id on this firmware:
  // /AccessControl/UserInfo/<id> answers 404, measured 2026-10-21).
  // delete = PUT /AccessControl/UserInfo/Delete with
  // {UserInfoDelCond:{EmployeeNoList:[{employeeNo}]}} (corpus: "ISAPI Control
  // de Acceso" Postman collection).
  action: z.enum(['list', 'modify', 'delete']).default('list'),
  name: z.string().min(1).max(64).optional(),
  userType: z.enum(['normal', 'visitor']).optional(),
  validEnable: z.boolean().optional(),
  validBegin: z.string().min(1).max(64).optional(),
  validEnd: z.string().min(1).max(64).optional(),
  doorRight: z.string().min(1).max(64).optional(),
  planTemplateNo: z.string().min(1).max(64).optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// PUT /AccessControl/UserInfo/SetUp (corpus: Person-Based Access Control
// guide "How to add person", HPP guide A.6.10 UserInfo schema). Field names
// follow the guide: employeeNo required, userType normal|visitor,
// Valid.enable=false means permanent (no begin/end needed) — use it by
// default because a terminal with a wrong clock (measured 2026-10-05: face
// unit at ~7:21am, no NTP) would silently expire a dated validity.
export const acsUserAddBody = z.object({
  employeeNo: z.string().min(1).max(64),
  name: z.string().min(1).max(64).optional(),
  userType: z.enum(['normal', 'visitor']).default('normal'),
  validEnable: z.boolean().default(false),
  doorRight: z.string().min(1).max(64).default('1'),
  planTemplateNo: z.string().min(1).max(64).optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// PUT /ISAPI/AccessControl/RemoteControl/door/<doorNo> (corpus: Person-Based
// Access Control guide, "RemoteControlDoor" schema). Opens the terminal's door
// relay. Verified live 2026-10-05 against a DS-K1T342MFWX-E1 face terminal
// (acs1, 192.168.10.166) with an Administrator account: the body below was
// accepted, the device answered {statusCode:1, statusString:"OK",
// subStatusCode:"ok"}, and the user confirmed physically that the door opened
// (light + "door is open"). That model reports no door list
// (hd_acs_doors -> []), so doorNo follows the convention door 1; the whole node
// is fixed (`cmd=open`), only the path carries the door number. The body is
// exactly the one measured: namespace http://www.isapi.org/ver20, no
// /XMLSchema suffix, no XML declaration.
export const acsDoorOpenBody = z.object({
  doorNo: z.coerce.number().int().min(1).default(1),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// --- ACS rights (schedules) -------------------------------------------------
// GET|PUT /ISAPI/AccessControl/UserRightPlanTemplate/<id>,
// /UserRightWeekPlanCfg/<id> and /UserRightHolidayGroupCfg/<id>
// (corpus: "ISAPI Face Recognition Terminals - Value Series", ch. 10.18 and
// 14.6.9, which carry the JSON schemas field by field).
//
// The terminal cannot CREATE a template or a group: the manual says outright
// that "configuring schedule template of persons' access permission control
// for the device is not supported". So the only honest contract is read +
// configure the ids that already exist, and say which ones those are — which
// is exactly the hole that let hd_acs_user_add accept a planTemplateNo nobody
// could check.
export const acsRightsBody = z.object({
  planTemplateNo: z.coerce.number().int().min(1).max(64).optional(),
  weekPlanNo: z.coerce.number().int().min(1).max(64).optional(),
  holidayGroupNo: z.coerce.number().int().min(1).max(64).optional(),
  // UserRightHolidayPlanCfg is a DIFFERENT resource from
  // UserRightHolidayGroupCfg: the group is the set ("groupName" +
  // "holidayPlanNo"), the plan holds the dates and the 8 holiday slots.
  // Measured live 2026-10-21 (acs1): both exist and both answer 200.
  holidayPlanNo: z.coerce.number().int().min(1).max(64).optional(),
  // Probe the template ids the terminal advertises and report which ones are
  // really configured. Cheap on a local terminal, and it is the only way to
  // answer "puedo referring a la plantilla 3?".
  scan: z.boolean().default(false),
  // How many ids to probe at most. The capabilities advertise templateNo
  // 1..1024, but this terminal answers 200 with a default template for EVERY
  // id, so a full sweep is 1024 round-trips (43 s measured) that prove
  // nothing. The cap is the number of ids actually worth asking about.
  scanMax: z.coerce.number().int().min(1).max(128).default(16),
  set: z
    .object({
      // PUT /AccessControl/UserRightPlanTemplate/<planTemplateNo>
      planTemplate: z
        .object({
          enable: z.boolean().optional(),
          templateName: z.string().min(1).max(64).optional(),
          weekPlanNo: z.coerce.number().int().min(1).max(64).optional(),
          holidayGroupNo: z.string().min(1).max(64).optional(),
          operateType: z.enum(['byTerminal', 'byOrg', 'byTerminalOrg']).optional(),
          terminalNoList: z.array(z.coerce.number().int().min(1).max(4096)).optional(),
          orgNoList: z.array(z.coerce.number().int().min(1).max(4096)).optional(),
        })
        .optional(),
      // PUT /AccessControl/UserRightWeekPlanCfg/<weekPlanNo>
      weekPlan: z
        .object({
          enable: z.boolean().optional(),
          WeekPlanCfg: z
            .array(
              z.object({
                week: z.enum(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']),
                id: z.coerce.number().int().min(1).max(8).optional(),
                enable: z.boolean().optional(),
                TimeSegment: z
                  .object({
                    beginTime: z.string().regex(/^\d{2}:\d{2}:\d{2}$/, 'beginTime is HH:MM:SS'),
                    endTime: z.string().regex(/^\d{2}:\d{2}:\d{2}$/, 'endTime is HH:MM:SS'),
                  })
                  .optional(),
              }),
            )
            .optional(),
        })
        .optional(),
      // PUT /AccessControl/UserRightHolidayGroupCfg/<holidayGroupNo>
      holidayGroup: z
        .object({
          enable: z.boolean().optional(),
          groupName: z.string().min(1).max(64).optional(),
          holidayPlanNo: z.string().min(1).max(64).optional(),
        })
        .optional(),
      // PUT /AccessControl/UserRightHolidayPlanCfg/<holidayPlanNo>
      // (corpus: "ISAPI Control de Acceso" collection, UserRightHolidayPlanCfg)
      holidayPlan: z
        .object({
          enable: z.boolean().optional(),
          beginDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'beginDate is YYYY-MM-DD').optional(),
          endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'endDate is YYYY-MM-DD').optional(),
          HolidayPlanCfg: z
            .array(
              z.object({
                id: z.coerce.number().int().min(1).max(8).optional(),
                enable: z.boolean().optional(),
                TimeSegment: z
                  .object({
                    beginTime: z.string().regex(/^\d{2}:\d{2}:\d{2}$/, 'beginTime is HH:MM:SS'),
                    endTime: z.string().regex(/^\d{2}:\d{2}:\d{2}$/, 'endTime is HH:MM:SS'),
                  })
                  .optional(),
              }),
            )
            .optional(),
        })
        .optional(),
    })
    .optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// --- ACS policy (mask + thermal) -------------------------------------------
// GET|PUT /ISAPI/AccessControl/AcsCfg?format=json carries the temperature
// strategy and /ISAPI/AccessControl/maskDetection?format=json the mask one
// (corpus: "How to Integrate with Temperature Screen Terminal via ISAPI" for
// the mask commands, "Value Series" for the thermal field names).
export const acsPolicyBody = z.object({
  set: z
    .object({
      // maskDetection
      maskEnable: z.boolean().optional(),
      maskStrategy: z.enum(['tipsAndNotOpenDoor', 'tipsAndOpenDoor', 'noTipsAndOpenDoor']).optional(),
      // AcsCfg thermal fields (names as the Value Series manual spells them)
      thermalEnabled: z.boolean().optional(),
      highestThermalThreshold: z.coerce.number().optional(),
      highestThermalThresholdF: z.coerce.number().optional(),
      lowestThermalThreshold: z.coerce.number().optional(),
      lowestThermalThresholdF: z.coerce.number().optional(),
      thermalCompensation: z.coerce.number().optional(),
      thermalDoorEnabled: z.boolean().optional(),
      thermalMode: z.string().min(1).max(32).optional(),
      thermalUnit: z.string().min(1).max(16).optional(),
      thermalPictureEnabled: z.boolean().optional(),
    })
    .optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// --- ACS cards --------------------------------------------------------------
// /AccessControl/CardInfo/{Count,Search,Record,Delete} and
// /AccessControl/CaptureCardInfo (corpus: Value Series ch. 10.6, which
// documents the paths and the card enum but not the request bodies of
// Record/Delete/Search — so those bodies are best effort and the terminal's
// own answer is the truth).
export const acsCardsBody = z.object({
  employeeNo: z.string().min(1).max(64).optional(),
  capture: z.boolean().default(false),
  maxResults: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
  action: z.enum(['list', 'add', 'remove']).default('list'),
  cardNo: z.string().min(1).max(32).optional(),
  cardType: z.string().min(1).max(32).optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// --- ACS biometrics (fingerprints + face library) ----------------------------
// Measured live 2026-10-21 on a DS-K1T342MFWX-E1 (acs1):
//   GET  /AccessControl/FingerPrint/Count        -> {FingerPrintCountList:[{numberOfFP}]}
//   GET  /AccessControl/FingerPrintCfg/capabilities -> {FingerPrintCfg:{...}}
//   GET  /AccessControl/FingerPrint/Delete/capabilities -> {FingerPrintDelete:{mode,...}}
//   GET  /AccessControl/CaptureFingerPrint/capabilities -> flat root
//   GET  /AccessControl/CaptureFaceData/capabilities -> flat root (the bare
//        /CaptureFaceData/capabilities answers 404: the route lives under
//        /AccessControl/)
//   GET  /Intelligent/FDLib/Count                -> flat root {statusCode,...,
//        FDRecordDataInfo:[{FDID,faceLibType,name,recordDataNumber}]}
//   POST /Intelligent/FDLib/FDSearch             -> flat root with MatchList
// Bodies (corpus: "ISAPI Control de Acceso" Postman collection):
//   POST /AccessControl/FingerPrintUpload   {FingerPrintCond:{searchID,employeeNo,fingerPrintID}}
//   POST /AccessControl/FingerPrintDownload {FingerPrintCfg:{employeeNo,enableCardReader:[1],fingerPrintID,fingerType,fingerData}}
//   PUT  /AccessControl/FingerPrint/Delete   {FingerPrintDelete:{mode:'byEmployeeNo',EmployeeNoDetail:{employeeNo}}}
//   PUT  /Intelligent/FDLib/FDSearch/Delete?format=json&FDID=&faceLibType= {FPID:[{value}]}
export const acsBiometricsBody = z.object({
  action: z
    .enum(['status', 'search_faces', 'upload_fingerprint', 'download_fingerprint', 'delete_fingerprint', 'delete_face'])
    .default('status'),
  employeeNo: z.string().min(1).max(64).optional(),
  fingerPrintID: z.coerce.number().int().min(1).max(10).optional(),
  fingerType: z.string().min(1).max(32).default('normalFP'),
  // fingerData is base64 of the template captured on the terminal: it cannot
  // be synthesised, it can only be carried from a capture to a download.
  fingerData: z.string().min(1).max(2_000_000).optional(),
  faceLibType: z.string().min(1).max(32).default('blackFD'),
  FDID: z.string().min(1).max(32).optional(),
  FPID: z.string().min(1).max(64).optional(),
  maxResults: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// --- ACS readers (card reader behaviour) -------------------------------------
// GET /AccessControl/CardReaderCfg/<no>            -> {CardReaderCfg:{...}}
// GET /AccessControl/CardReaderCfg/capabilities    -> {CardReaderCfg:{cardReaderNo,...,defaultVerifyMode}}
// GET /AccessControl/CardReaderPlan/<no>           -> {CardReaderPlan:{templateNo}}
// GET /AccessControl/CardVerificationRule/capabilities -> {CardVerificationRuleCap:{...}}
// GET /AccessControl/CardReaderAntiSneakCfg/<no>   -> {CardReaderAntiSneakCfg:{enable,followUpCardReader}}
// GET /AccessControl/WiegandCfg/wiegandNo/<no>    -> flat root
export const acsReadersBody = z.object({
  cardReaderNo: z.coerce.number().int().min(1).max(8).default(1),
  action: z.enum(['status', 'card_reader', 'anti_sneak']).default('status'),
  set: z
    .object({
      card_reader: z
        .object({
          enable: z.boolean().optional(),
          cardReaderName: z.string().min(1).max(64).optional(),
          okLedPolarity: z.enum(['anode', 'cathode']).optional(),
          errorLedPolarity: z.enum(['anode', 'cathode']).optional(),
          swipeInterval: z.coerce.number().int().min(0).max(65535).optional(),
          enableFailAlarm: z.boolean().optional(),
          maxReadCardFailNum: z.coerce.number().int().min(0).max(255).optional(),
          pressTimeout: z.coerce.number().int().min(0).max(255).optional(),
          enableTamperCheck: z.boolean().optional(),
          offlineCheckTime: z.coerce.number().int().min(0).max(65535).optional(),
          fingerPrintCheckLevel: z.coerce.number().int().min(0).max(15).optional(),
          faceMatchThresholdN: z.coerce.number().int().min(0).max(100).optional(),
          faceMatchThreshold1: z.coerce.number().int().min(0).max(100).optional(),
          faceRecogizeTimeOut: z.coerce.number().int().min(0).max(255).optional(),
          faceRecogizeInterval: z.coerce.number().int().min(0).max(255).optional(),
          livingBodyDetect: z.boolean().optional(),
          enableLiveDetAntiAttack: z.boolean().optional(),
          liveDetAntiAttackCntLimit: z.coerce.number().int().min(0).max(255).optional(),
        })
        .optional(),
      anti_sneak: z
        .object({
          enable: z.boolean().optional(),
          followUpCardReader: z.coerce.number().int().min(1).max(8).optional(),
        })
        .optional(),
    })
    .optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// --- ACS door configuration --------------------------------------------------
// GET /AccessControl/Door/param/<no>  -> FLAT root (measured live 2026-10-21:
//   the door config is not wrapped in a node, unlike almost every other ISAPI
//   resource). enableDoorLock/enableLeaderCard/doorNotClosedAlarmEnabled come
//   back as the STRINGS "true"/"false".
// GET /AccessControl/Door/param/capabilities -> flat root + doorNo
// GET /AccessControl/DoorStatusPlan/<no> -> {DoorStatusPlan:{templateNo}}
// stressPassword/superPassword are door secrets: they are never returned.
export const acsDoorsConfigBody = z.object({
  doorNo: z.coerce.number().int().min(1).max(8).default(1),
  action: z.enum(['status', 'door', 'status_plan']).default('status'),
  set: z
    .object({
      door: z
        .object({
          doorName: z.string().min(1).max(64).optional(),
          magneticType: z.enum(['alwaysClose', 'alwaysOpen']).optional(),
          openButtonType: z.enum(['alwaysOpen', 'alwaysClose']).optional(),
          openDuration: z.coerce.number().int().min(0).max(65535).optional(),
          disabledOpenDuration: z.coerce.number().int().min(0).max(65535).optional(),
          magneticAlarmTimeout: z.coerce.number().int().min(0).max(65535).optional(),
          enableDoorLock: z.boolean().optional(),
          enableLeaderCard: z.boolean().optional(),
          leaderCardMode: z.enum(['disable', 'card', 'password']).optional(),
          leaderCardOpenDuration: z.coerce.number().int().min(0).max(65535).optional(),
          doorNotClosedAlarmEnabled: z.boolean().optional(),
          doorNotClosedAlarmText: z.string().min(1).max(128).optional(),
        })
        .optional(),
      statusPlan: z.object({ templateNo: z.coerce.number().int().min(0).max(8).optional() }).optional(),
    })
    .optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// --- ACS groups and verification templates -----------------------------------
// GET /AccessControl/GroupCfg/<no> -> {GroupCfg:{enable,ValidPeriodCfg:{enable,beginTime,endTime},groupName}}
// GET /AccessControl/GroupCfg/capabilities -> {GroupCfg:{groupNo,...}}
// GET /AccessControl/VerifyPlanTemplate/<no> -> {VerifyPlanTemplate:{enable,templateName,weekPlanNo,holidayGroupNo}}
// GET /AccessControl/VerifyHolidayGroupCfg/<no> -> {VerifyHolidayGroupCfg:{enable,groupName,holidayPlanNo}}
export const acsGroupsBody = z.object({
  groupNo: z.coerce.number().int().min(1).max(64).default(1),
  verifyTemplateNo: z.coerce.number().int().min(1).max(8).optional(),
  holidayGroupNo: z.coerce.number().int().min(1).max(8).optional(),
  action: z.enum(['status', 'group', 'verify_plan']).default('status'),
  set: z
    .object({
      group: z
        .object({
          enable: z.boolean().optional(),
          groupName: z.string().min(1).max(64).optional(),
          validPeriodEnabled: z.boolean().optional(),
          validPeriodBegin: z.string().min(1).max(64).optional(),
          validPeriodEnd: z.string().min(1).max(64).optional(),
        })
        .optional(),
      verifyPlan: z
        .object({
          enable: z.boolean().optional(),
          templateName: z.string().min(1).max(64).optional(),
          weekPlanNo: z.coerce.number().int().min(1).max(128).optional(),
          holidayGroupNo: z.string().min(1).max(64).optional(),
        })
        .optional(),
    })
    .optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// --- ACS intercom (video door station) ---------------------------------------
// Read-only. /VideoIntercom/capabilities is a flat root of isSupport* flags;
// /VideoIntercom/callSignal answers 404 on this firmware (not offered);
// /VideoIntercom/deviceCommunication answers WITHOUT regPassword on a read.
export const acsIntercomBody = z.object({
  section: z
    .enum(['capabilities', 'caller', 'call_status', 'work_status', 'keys', 'sip'])
    .default('capabilities'),
});

// --- ACS voice (prompts and custom audio) ------------------------------------
// GET /AccessControl/customPrompt -> FLAT root {enabled,PromptList:[...]}
// GET /AccessControl/AccessControlCustomAudioMgr/CustomAudioParams -> FLAT root {customAudioList:[...]}
// The corpus (Postman collection) shows the same flat shape on the PUT, so
// there is no root key to wrap the body in.
export const acsVoiceBody = z.object({
  action: z.enum(['status', 'prompt', 'audio']).default('status'),
  set: z
    .object({
      prompt: z
        .object({
          enabled: z.boolean().optional(),
          PromptList: z
            .array(
              z.object({
                promptType: z.enum(['stranger', 'authenticationSuccess', 'authenticationFailed']),
                promptContent: z.string().min(1).max(16).optional(),
              }),
            )
            .optional(),
        })
        .optional(),
      audio: z
        .object({
          customAudioList: z
            .array(
              z.object({
                customAudioType: z.enum([
                  'callCenter',
                  'centerBusy',
                  'centerOverTime',
                  'pleaseTalk',
                  'thanks',
                  'verifyFailed',
                  'doorOpened',
                  'wearMask',
                  'doorNotClosed',
                ]),
                enabled: z.boolean().optional(),
              }),
            )
            .optional(),
        })
        .optional(),
    })
    .optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

/** A 401 is credentials; anything else on an ACS-only route usually means the
 *  profile points at a non-ACS unit (NVR/camera/switch). Say so explicitly so
 *  a 404 is never read as "no doors" or "nobody enrolled".
 *  Measured 2026-10-05 on DS-7616NXI-K2/16P/VPro V4.90.310: a definitively
 *  nonexistent route (/ISAPI/NoExiste/XYZ) also answers 403, so a 403 on an
 *  ACS route cannot tell "not an ACS terminal" from "account without
 *  permission" — report the ambiguity instead of guessing. */
function acsWrongDevice(e: unknown, route: string): HcError {
  if (e instanceof HcError && (e.code === 'AUTH' || e.code === 'NETWORK')) return e;
  const msg = e instanceof Error ? e.message : String(e);
  const m404 = /404|not found|statusCode 4\b/i.test(msg);
  if (m404) {
    return new HcError(
      e instanceof HcError ? e.code : 'DEVICE',
      `${route} failed: ${msg} This usually means the profile is not an ACS terminal (NVR/camera/switch answer 404 here); check hd_device_info deviceType and the profile kind.`,
    );
  }
  const m403 = /403|forbidden|denied/i.test(msg);
  return new HcError(
    e instanceof HcError ? e.code : 'DEVICE',
    `${route} failed: ${msg}${m403 ? ' A 403 here is ambiguous: on this firmware a nonexistent route also answers 403 (measured on DS-7616NXI-K2/16P/VPro V4.90.310), so this alone cannot tell "not an ACS terminal" from "account without permission". Retry with an Administrator-level account; if an admin still gets 403 here, the unit does not expose ACS.' : ' Not every terminal model supports this route.'}`,
  );
}

/** Best-effort door extraction: AcsCfg door shapes vary by terminal model, so
 *  try the known containers and return [] (with shape_note upstream) rather
 *  than inventing doors. */
function extractAcsDoors(acsCfg: Record<string, unknown>): Record<string, unknown>[] {
  for (const key of ['DoorInfos', 'doorInfos', 'DoorInfoList', 'doors']) {
    const items = listOf(acsCfg, key);
    if (items.length) return items.map((d) => ({ door_no: d.doorNo ?? d.id ?? d.no ?? null, name: d.doorName ?? d.name ?? null, raw: capPayload(d) }));
  }
  const single = asRecord(acsCfg.DoorInfo ?? acsCfg.doorInfo);
  if (single) return [{ door_no: single.doorNo ?? single.id ?? null, name: single.doorName ?? single.name ?? null, raw: capPayload(single) }];
  return [];
}

/** An AcsEvent InfoList item carries at least a time or a major/minor pair;
 *  anything else under InfoList is a wrapper, not an event. */
function isAcsEventItem(it: Record<string, unknown>): boolean {
  return typeof it.time === 'string' || it.major !== undefined || it.minor !== undefined;
}

/** ISAPI answers XML (or JSON) with the configuration under a root node named
 *  after the resource: `<AcsCfg>`, `<maskDetection>`, `<UserRightPlanTemplate>`.
 *  xmlToObject keeps the root as a key, so the node has to be unwrapped before
 *  anything can be read — and before it can be written back the way it came. */
function acsRoot(raw: unknown, ...keys: string[]): { key: string; obj: Record<string, unknown> } {
  const root = asRecord(raw) ?? {};
  for (const key of keys) {
    const obj = asRecord(root[key]);
    if (obj) return { key, obj };
  }
  // Fall back to the first object-valued child that is not the response
  // envelope: that is where a terminal puts a config it names differently.
  for (const [key, value] of Object.entries(root)) {
    if (key === 'ResponseStatus') continue;
    const obj = asRecord(value);
    if (obj) return { key, obj };
  }
  return { key: '', obj: root };
}

/** ISAPI serialises booleans as "true"/"false" strings when the body is XML
 *  and as real booleans when it is JSON. Never compare a value with a
 *  truthy check: "false" is truthy as a string. */
function acsBool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes') return true;
    if (s === 'false' || s === '0' || s === 'no') return false;
  }
  return null;
}

/** The terminal answers a write with a ResponseStatus envelope; "ok" is
 *  statusCode 1 / statusString "OK" (measured live 2026-10-05 on the
 *  DS-K1T342MFWX-E1). */
function acsStatus(raw: unknown): { ok: boolean; status: Record<string, unknown> } {
  const root = asRecord(raw) ?? {};
  const status = asRecord(root.ResponseStatus) ?? root;
  const code = status.statusCode;
  const statusString = String(status.statusString ?? '');
  const ok = (String(code) === '1' || /^(ok|success)$/i.test(statusString)) && !/fail|error/i.test(statusString);
  return { ok, status };
}

/** The door config carries two passwords (stressPassword / superPassword).
 *  They are secrets of the terminal: they must not travel to a chat, so they
 *  are stripped from anything this server returns about the door. */
function acsStripSecrets(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/password|passwd|secret/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/** ISAPI mixes booleans and the strings "true"/"false" for the same field
 *  (the door config answers enableDoorLock as a STRING, the reader config as a
 *  real boolean). When a value is merged into a config we keep the type the
 *  terminal itself used, otherwise the PUT carries a field of another shape
 *  and the terminal answers with an error nobody can explain. */
function acsTypedLike(current: unknown, next: unknown): unknown {
  if (typeof current === 'string' && typeof next === 'boolean') return String(next);
  if (typeof current === 'boolean' && typeof next === 'string') return next === 'true';
  return next;
}

/** The mask strategy lives in a field the terminal names itself: the TPP guide
 *  documents the three COMMAND VALUES (tipsAndNotOpenDoor, tipsAndOpenDoor,
 *  noTipsAndOpenDoor) but not the key that carries them. Read the current
 *  config and reuse the key the device already uses instead of guessing. */
function acsStrategyKey(obj: Record<string, unknown>): string | null {
  const known = new Set(['tipsAndNotOpenDoor', 'tipsAndOpenDoor', 'noTipsAndOpenDoor']);
  for (const [key, value] of Object.entries(obj)) {
    if (known.has(String(value))) return key;
    if (/strategy/i.test(key)) return key;
  }
  return null;
}

/** The request the manual documents, byte for byte in structure. Note the
 *  element is `searchResultPostion` (one P) — that is the schema's real name,
 *  not a typo of ours, and a corrected `searchResultPosition` is ignored. */
function videoSearchXml(trackId: number, startTime: string, endTime: string, maxResults: number, offset: number): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<CMSearchDescription>',
    `  <searchID>${crypto.randomUUID()}</searchID>`,
    '  <trackIDList>',
    `    <trackID>${trackId}</trackID>`,
    '  </trackIDList>',
    '  <timeSpanList>',
    '    <timeSpan>',
    `      <startTime>${xmlEscape(startTime)}</startTime>`,
    `      <endTime>${xmlEscape(endTime)}</endTime>`,
    '    </timeSpan>',
    '  </timeSpanList>',
    `  <maxResults>${maxResults}</maxResults>`,
    `  <searchResultPostion>${offset}</searchResultPostion>`,
    '  <metadataList>',
    '    <metadataDescriptor>//recordType.meta.std-cgi.com</metadataDescriptor>',
    '  </metadataList>',
    '</CMSearchDescription>',
  ].join('\n');
}

// hd_channel_add binds a network camera to one of the recorder's channels.
// This firmware wants XML for writes (a JSON body is answered with
// `statusCode 5 Invalid XML Format`, measured on POST sourceCapability).
// The edit travels as a single XML_InputProxyChannel node via
// PUT /ContentMgmt/InputProxy/channels/<id> (manual §15.2.8, Table 15-12):
// NVR channels are fixed slots, so there is nothing to "add" to a list —
// editing one channel must never touch the others.
// connMode is the plug&play flag the recorder itself returns inside
// sourceInputPortDescriptor (measured live 2026-10-01: "plugplay" on the
// PoE-adopted channels, "manual" on the hand-configured one). Sending it
// back steers the mode: 'manual' binds the given address, 'plugplay' hands
// the slot back to the recorder's own adoption (address/user/password then
// optional and omitted when absent — the recorder fills them on adoption).
// srcInputPort defaults to the channel id; pass srcInputPort:1 when the camera
// side is a single-channel unit (every plug&play row on V4.90.310 uses 1).
// password is 8..16 chars because the recorder's own
// capabilities say so; a 1-char password is rejected as invalid XML content.
export const channelAddBody = z
  .object({
    id: z.coerce.number().int().min(1).max(512),
    connMode: z.enum(['manual', 'plugplay']).optional(),
    name: z.string().min(1).max(64).optional(),
    ipAddress: z.string().min(7).max(64).optional(),
    host: z.string().min(1).max(64).optional(),
    managePortNo: z.coerce.number().int().min(1).max(65535).default(8000),
    srcInputPort: z.coerce.number().int().min(1).max(64).optional(),
    protocol: z.enum(['HIKVISION', 'SONY', 'ISAPI', 'ONVIF']).default('HIKVISION'),
    user: z.string().min(1).max(64).optional(),
    password: z.string().min(8).max(64).optional(),
    confirmed: z.boolean().default(false),
    dry_run: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    if (v.connMode === 'plugplay') {
      if (v.ipAddress !== undefined && v.host !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'give at most one of ipAddress or host when handing the slot back to plug&play',
          path: ['ipAddress'],
        });
      }
      return;
    }
    if ((v.ipAddress === undefined) === (v.host === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'give exactly one of ipAddress (IPv4) or host (a name the recorder itself can resolve), never both and never none',
        path: ['ipAddress'],
      });
    }
    if (v.user === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'user is required for a manual bind', path: ['user'] });
    }
    if (v.password === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'password is required for a manual bind',
        path: ['password'],
      });
    }
  });

// hd_channel_move runs the verified 3-PUT dance that relocates one camera
// from channel `from` to channel `to` (measured live 2026-10-02, ch2→ch12 on
// V4.90.310 with an Administrator profile). A single PUT of the camera IP on
// `to` answers 403 while `from` still holds it — two channels never share an
// IP — so the tool frees the address first instead of sending the model into
// a 30-prompt discovery of that rule:
//   A) `to` to manual keeping its own IP (only if it is not manual already;
//      the filler credentials are overwritten by step C, so they never stick).
//   B) `from` back to plug&play with a free 192.168.254.x placeholder the tool
//      picks by scanning the channel list (never .1, never an IP in use); the
//      recorder substitutes its own PoE address on adoption.
//   C) `to` to manual with the camera address and credentials.
// Refusals happen BEFORE anything is sent: a camera IP sitting on a third
// channel, or `from` holding a different camera, is an explicit error naming
// the channel, not a 403 to decode. Recordings stay bound to the channel
// number, so history up to the move remains reachable under `from`.
export const channelMoveBody = z
  .object({
    from: z.coerce.number().int().min(1).max(512),
    to: z.coerce.number().int().min(1).max(512),
    ipAddress: z.string().min(7).max(64),
    user: z.string().min(1).max(64),
    // Camera password, optional on purpose: a password typed into the chat is
    // a password leaked to the model provider (see the note at the top of
    // this file). The no-chat source is useRecorderPassword (server reuses
    // cfg.pass); `password` stays as a programmatic escape hatch and is
    // always masked in dry_run output.
    password: z.string().min(8).max(64).optional(),
    useRecorderPassword: z.boolean().default(false),
    protocol: z.enum(['HIKVISION', 'SONY', 'ISAPI', 'ONVIF']).default('HIKVISION'),
    managePortNo: z.coerce.number().int().min(1).max(65535).default(8000),
    srcInputPort: z.coerce.number().int().min(1).max(64).optional(),
    name: z.string().min(1).max(64).optional(),
    confirmed: z.boolean().default(false),
    dry_run: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    if (v.from === v.to) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['to'], message: 'from and to are the same channel: there is nothing to move.' });
    }
  });

/** First 192.168.254.x address (never .1, the recorder itself) that no
 *  channel row claims. The plug&play revert needs a concrete address and the
 *  recorder replaces it on adoption, so any free one is a correct placeholder. */
function freePoePlaceholder(rows: { ip?: string }[]): string {
  const used = new Set(rows.map((r) => r.ip).filter((ip): ip is string => typeof ip === 'string'));
  for (let last = 2; last <= 254; last++) {
    const candidate = `192.168.254.${last}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new HcError('BAD_CONFIG', 'No free 192.168.254.x address for the plug&play placeholder: every address in the range is claimed by a channel.');
}

// hd_channel_remove takes a camera off a channel. Destructive: the channel
// disappears from the recorder's UI and its recordings become unreachable, so
// it is a write behind the same double gate as the rest.
export const channelRemoveBody = z.object({
  id: z.coerce.number().int().min(1).max(512),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// ISAPI writes want XML and there is no JSON schema to lean on. Values here
// carry user input (hostnames, and a camera password), so every one is escaped
// before it goes into the document.
function xmlEscape(value: string): string {
  const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
  return value.replace(/[&<>"']/g, (c) => map[c] as string);
}

// XML_InputProxyChannel, element order as the manual describes it (§16.2.169),
// sent as a bare node to PUT /ContentMgmt/InputProxy/channels/<id> (§15.2.8).
// No List wrapper here: the list endpoint sets ALL channels, so a one-entry
// list risks clearing the other slots; the per-channel endpoint edits exactly
// one. Element values follow the recorder's own output: the namespace
// is hikvision.com/ver20 and password must be 8..16 chars (capabilities).
// The XML declaration is deliberately absent: the device counts it as a root tag
// and answers "Tag 11 is invalid (two root tags)".
function channelXml(p: {
  id: number;
  protocol: string;
  connMode?: 'manual' | 'plugplay';
  name?: string;
  ipAddress?: string;
  host?: string;
  managePortNo: number;
  srcInputPort: number;
  user?: string;
  password?: string;
}): string {
  const address =
    p.ipAddress !== undefined
      ? `<addressingFormatType>ipaddress</addressingFormatType><ipAddress>${xmlEscape(p.ipAddress)}</ipAddress>`
      : p.host !== undefined
        ? `<addressingFormatType>hostname</addressingFormatType><hostName>${xmlEscape(p.host)}</hostName>`
        : '';
  const credentials =
    `${p.user !== undefined ? `<userName>${xmlEscape(p.user)}</userName>` : ''}` +
    `${p.password !== undefined ? `<password>${xmlEscape(p.password)}</password>` : ''}` +
    `${p.connMode !== undefined ? `<connMode>${p.connMode}</connMode>` : ''}`;
  const channel = [
    '<InputProxyChannel version="1.0" xmlns="http://www.hikvision.com/ver20/XMLSchema">',
    `<id>${p.id}</id>`,
    `${p.name !== undefined ? `<name>${xmlEscape(p.name)}</name>` : ''}`,
    '<sourceInputPortDescriptor>',
    `<proxyProtocol>${p.protocol}</proxyProtocol>`,
    address,
    `<managePortNo>${p.managePortNo}</managePortNo>`,
    `<srcInputPort>${p.srcInputPort}</srcInputPort>`,
    credentials,
    '<streamType>auto</streamType>',
    '<model/>',
    '<serialNumber/>',
    '<firmwareVersion/>',
    '<deviceID/>',
    '</sourceInputPortDescriptor>',
    '<certificateValidationEnabled>false</certificateValidationEnabled>',
    '<defaultAdminPortEnabled>false</defaultAdminPortEnabled>',
    '</InputProxyChannel>',
  ].join('');
  return channel;
}

// HttpHostNotification write, element order as the manual describes it
// (§16.2.156/158), namespace http://www.isapi.org/ver20/XMLSchema per the
// guide (unlike InputProxy, which the firmware wants under hikvision.com).
//
// Measured live on V4.90.310 (2026-10-01): this endpoint sets ALL listening
// servers, so it wants the List wrapper, not the bare node (bare answers
// HTTP 400); and the `eventMode` element the tool used to send is not part
// of the manual schema. JSON instead of XML also answers HTTP 400.
function httpHostXml(p: {
  id: number;
  url: string;
  protocolType: string;
  parameterFormatType: string;
  ipAddress?: string;
  host?: string;
  port: number;
  channels?: string;
  uploadImagesDataType?: string;
}): string {
  const address =
    p.ipAddress !== undefined
      ? `<addressingFormatType>ipaddress</addressingFormatType><ipAddress>${xmlEscape(p.ipAddress)}</ipAddress>`
      : `<addressingFormatType>hostname</addressingFormatType><hostName>${xmlEscape(p.host ?? '')}</hostName>`;
  const node = [
    '<HttpHostNotification>',
    `<id>${p.id}</id>`,
    `<url>${xmlEscape(p.url)}</url>`,
    `<protocolType>${p.protocolType}</protocolType>`,
    `<parameterFormatType>${p.parameterFormatType}</parameterFormatType>`,
    address,
    `<portNo>${p.port}</portNo>`,
    '<userName></userName>',
    '<httpAuthenticationMethod>none</httpAuthenticationMethod>',
    ...(p.channels ? [`<channels>${xmlEscape(p.channels)}</channels>`] : []),
    ...(p.uploadImagesDataType ? [`<uploadImagesDataType>${p.uploadImagesDataType}</uploadImagesDataType>`] : []),
    '</HttpHostNotification>',
  ].join('');
  return `<HttpHostNotificationList version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">${node}</HttpHostNotificationList>`;
}

// ISAPI chapter 15.3.18: the linkage of one trigger (which actions fire when
// the event happens). PUT replaces the whole trigger document, so this tool
// never builds the document from scratch: it GETs the current trigger, keeps
// every notification already there, and only adds the requested ones. That is
// what makes re-running it idempotent and what keeps e.g. the `record`
// linkage alive while adding `center` (notify the surveillance center, which
// is what pushes the alarm to the HTTP host from hd_event_http_set).
export const eventTriggerSetBody = z.object({
  triggerId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, 'triggerId travels in the URL path, so only letters, digits, dash and underscore'),
  notifications: z
    .array(
      z.object({
        id: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[A-Za-z0-9_-]+$/, 'notification id travels inside XML, so only letters, digits, dash and underscore'),
        notificationMethod: z.enum(['center', 'record', 'email', 'beep', 'IO', 'monitorAlarm', 'FTP', 'HTTP']),
        // Dependent fields (§16.2.134): only record needs a channel, only IO
        // needs a port. center/email/beep need nothing else.
        dynVideoInputID: z.coerce.number().int().min(1).optional(),
        videoInputID: z.coerce.number().int().min(1).optional(),
        outputIOPortID: z.coerce.number().int().min(1).optional(),
        dynOutputIOPortID: z.coerce.number().int().min(1).optional(),
      }),
    )
    .min(1)
    .max(16),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

function triggerNotificationXml(n: {
  id: string;
  notificationMethod: string;
  dynVideoInputID?: number;
  videoInputID?: number;
  outputIOPortID?: number;
  dynOutputIOPortID?: number;
}): string {
  const opt = (tag: string, v: number | undefined) => (v === undefined ? '' : `<${tag}>${v}</${tag}>`);
  return [
    '<EventTriggerNotification>',
    `<id>${xmlEscape(n.id)}</id>`,
    `<notificationMethod>${xmlEscape(n.notificationMethod)}</notificationMethod>`,
    opt('dynVideoInputID', n.dynVideoInputID),
    opt('videoInputID', n.videoInputID),
    opt('outputIOPortID', n.outputIOPortID),
    opt('dynOutputIOPortID', n.dynOutputIOPortID),
    '</EventTriggerNotification>',
  ].join('');
}

function eventTriggerXml(
  t: { id: string; eventType: string; dynVideoInputChannelID?: unknown; videoInputChannelID?: unknown; intervalBetweenEvents?: unknown },
  notifications: string[],
): string {
  const opt = (tag: string, v: unknown) =>
    v === undefined || v === null || v === '' ? '' : `<${tag}>${xmlEscape(String(v))}</${tag}>`;
  return [
    '<EventTrigger version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">',
    `<id>${xmlEscape(t.id)}</id>`,
    `<eventType>${xmlEscape(t.eventType)}</eventType>`,
    opt('dynVideoInputChannelID', t.dynVideoInputChannelID),
    opt('videoInputChannelID', t.videoInputChannelID),
    opt('intervalBetweenEvents', t.intervalBetweenEvents),
    `<EventTriggerNotificationList>${notifications.join('')}</EventTriggerNotificationList>`,
    '</EventTrigger>',
  ].join('');
}

// A camera the recorder offers to adopt. userName/password are dropped on
// purpose: they are the camera's own credentials, and nothing good comes from
// handing them back to the agent.
function describeCandidate(raw: unknown): Record<string, unknown> {
  const c = asRecord(raw) ?? {};
  const ip = typeof c.ipAddress === 'string' && c.ipAddress ? c.ipAddress : undefined;
  const host = typeof c.hostName === 'string' && c.hostName ? c.hostName : undefined;
  return {
    id: c.id ?? null,
    address: ip ?? host ?? 'unknown',
    protocol: c.proxyProtocol ?? 'unknown',
    managePort: c.managePortNo ?? null,
    srcInputPortNums: c.srcInputPortNums ?? null,
    serial: c.serialNumber ?? null,
    model: c.deviceModel ?? null,
    firmware: c.firmwareVersion ?? null,
    mac: c.macAddress ?? null,
  };
}

// hd_site_health composes the read tools above into one verdict. Thresholds are
// inputs because "full" is a site policy, not a firmware fact.
export const healthBody = z
  .object({
    diskWarnPercent: z.number().int().min(1).max(100).default(80),
    diskCriticalPercent: z.number().int().min(1).max(100).default(90),
    // Reading the alarm stream is a poll, so it costs real seconds. Off by
    // default: the fast path must stay fast.
    includeEvents: z.boolean().default(false),
    eventBudgetMs: z.number().int().min(500).max(30_000).default(2000),
  })
  .refine((v) => v.diskWarnPercent < v.diskCriticalPercent, {
    message: 'diskWarnPercent must be below diskCriticalPercent, otherwise a disk is both warning and critical at once',
    path: ['diskWarnPercent'],
  });

type Severity = 'critical' | 'warning' | 'info';

interface Finding {
  severity: Severity;
  code: string;
  message: string;
  /** Which tool answers this specific finding, so the agent does not have to
   *  guess which of the tools drills into it. */
  drill_into?: string;
  [k: string]: unknown;
}

const SEVERITY_RANK: Record<Severity, number> = { critical: 3, warning: 2, info: 1 };

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** A repeated ISAPI tag arrives as an array as soon as there is more than one
 *  child and as a bare object when there is exactly one. xmlToObject does not
 *  normalise that, so every reader must handle both shapes. */
function listOf(source: unknown, key: string): Record<string, unknown>[] {
  const value = asRecord(source)?.[key];
  if (Array.isArray(value)) return value.map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
  const one = asRecord(value);
  return one ? [one] : [];
}

/** One vocabulary for a listening host, shared so an agent never sees a bare
 *  `{ url: "", portNo: 80 }` and has to guess whether alarm push is configured.
 *  `empty` is not an error: a fresh recorder ships with one blank slot. */
function describeNotificationHost(raw: Record<string, unknown>): Record<string, unknown> {
  const url = typeof raw.url === 'string' ? raw.url : '';
  const ip = typeof raw.ipAddress === 'string' ? raw.ipAddress : '';
  const name = typeof raw.hostName === 'string' ? raw.hostName : '';
  const target = url || ip || name;
  return {
    ...raw,
    state: target ? 'configured' : 'empty',
    target: target || null,
    advice: target
      ? `The device POSTs each alarm to ${url || `${ip || name}:${String(raw.portNo ?? '?')}`}; that machine must be reachable from the device.`
      : 'This slot is empty, so the device pushes nothing. Start the receiver (pnpm listen-events) on a machine the device can reach, then configure this host with hd_event_http_set (dry_run:true first). Arming Mode (hd_event_stream) needs none of this.',
  };
}

/** capacity/freeSpace arrive in MB. Keep them as reported but also expose the
 *  derived GB so the agent does not have to guess the unit. Shared with
 *  hd_storage_checks so the two tools can never disagree about a disk. */
function deriveDisks(d: Record<string, unknown>): Record<string, unknown> {
  const mb = (k: string): number | undefined => (typeof d[k] === 'number' ? (d[k] as number) : undefined);
  const cap = mb('capacity');
  const free = mb('freeSpace');
  return {
    ...d,
    ...(cap !== undefined ? { capacityMB: cap, capacityGB: Math.round(cap / 1024) } : {}),
    ...(free !== undefined ? { freeMB: free, freeGB: Math.round(free / 1024) } : {}),
    // cap > 0: a zero-capacity entry would otherwise produce a NaN usedPercent,
    // which serialises to null and reads as "no data".
    ...(cap !== undefined && free !== undefined && cap > 0
      ? { usedPercent: Math.round(((cap - free) / cap) * 100) }
      : {}),
  };
}

/** Verified live on V4.90.310: `online` is the STRING "true"/"false", not a
 *  boolean, so `v === true` would mark every camera offline. An absent field is
 *  `unknown`, never `offline` — a firmware that moves the field would otherwise
 *  invent a site-wide outage. */
function channelState(v: unknown): 'online' | 'offline' | 'unknown' {
  if (v === true || v === 1) return 'online';
  if (v === false || v === 0) return 'offline';
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true' || s === 'online' || s === '1') return 'online';
    if (s === 'false' || s === 'offline' || s === '0') return 'offline';
  }
  return 'unknown';
}

/** chanDetectResult is the device's own diagnosis. Turning it into a next step is
 *  the whole point: "notExist" alone tells an integrator nothing actionable. */
const DETECT_ADVICE: Record<string, string> = {
  notExist: 'Recorder cannot reach the camera at all: check power, cabling/switch port, and that ipAddress still belongs to it.',
  userLocked: 'The camera replied but rejected the credentials: fix the ISAPI/ONVIF user on the camera, or update the proxy password.',
  netUnreachable: 'No route to the camera: wrong subnet, missing gateway, or a firewall between the recorder VLAN and the camera VLAN.',
  connect: 'Connected.',
};

/**
 * One vocabulary for a channel, shared by hd_channel_status and hd_site_health.
 *
 * The raw ISAPI row is unreadable for an agent: `online` is the STRING "true" or
 * "false" (a bare `if (c.online)` marks every camera online), and
 * `chanDetectResult` is a bare code. Both get translated here so the caller never
 * has to know the firmware's encoding. The raw row is not returned: this shape
 * is the tool's own contract and is deliberately self-describing.
 */
function describeChannel(c: Record<string, unknown>) {
  const port = asRecord(c.sourceInputPortDescriptor);
  const detect = c.chanDetectResult as string | undefined;
  const state = channelState(c.online);
  return {
    id: c.id,
    ip: port?.ipAddress as string | undefined,
    managePort: port?.managePortNo as number | undefined,
    protocol: port?.proxyProtocol as string | undefined,
    connMode: port?.connMode as string | undefined,
    state,
    detect,
    advice: state === 'online' ? DETECT_ADVICE.connect : detect ? DETECT_ADVICE[detect] : undefined,
  };
}

/** Alarm types that mean "act now" rather than "log it". Anything else is info. */
const URGENT_EVENT = /diskfull|diskerror|illaccess|videoloss|fireDetection|temperature|IOexception/i;

/**
 * IPv4 addresses of this machine, loopback excluded. `hd_event_watch` compares
 * them against the address stored in the recorder's listening slot: if they do
 * not match, the POST is going somewhere else and no amount of waiting helps.
 * `external` only, because that is the only kind a recorder can reach.
 */
export function localAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const nic of list ?? []) {
      if (nic.family === 'IPv4' && !nic.internal) out.push(nic.address);
    }
  }
  return out;
}

function collect(source: PromiseSettledResult<unknown>, endpoint: string, degraded: { endpoint: string; error: string }[]): unknown {
  if (source.status === 'fulfilled') return source.value;
  degraded.push({ endpoint, error: (source.reason as Error)?.message ?? String(source.reason) });
  return null;
}

/**
 * Accepts the loader so credentials hot-reload per call: a rotated secret file
 * is picked up by the next tool call without restarting the MCP client.
 */
/**
 * Live configuration diagnosis for hikdevice.
 *
 * Reports what THIS process resolved, which is the only version of the answer
 * that matters: the .env on disk can be perfect while the client spawned the
 * server with a different cwd, and vice versa. `probe` adds one TCP connect and
 * one authenticated GET, so a clean report plus a successful probe separates
 * "your config is fine, the network is broken" from the reverse without the
 * caller having to guess.
 */
async function deviceDoctor(
  probe: boolean,
  wanted: string | undefined,
  source: DeviceConfig | DeviceProfile[] | DeviceProfileLoader,
): Promise<unknown> {
  const f = new Findings('hikdevice-mcp');
  const env = process.env;

  // --- credentials and profiles -------------------------------------------
  let profiles: DeviceProfile[] = [];
  try {
    // A bare DeviceConfig has no alias; label it so the rest of the report can
    // name one profile the same way it names several.
    profiles = ('load' in source ? source.load() : Array.isArray(source) ? source : [{ ...source, name: 'default' }]) as DeviceProfile[];
  } catch (e) {
    // CONFIG here is the finding, not a crash: it is the single most common
    // state of a fresh install.
    f.error('HD_NO_CREDENTIALS', `No device credentials resolved: ${(e as Error).message}`,
      'Run: pnpm add-device (it asks for host, user and password in the terminal and writes secrets/<alias>.env), or set HIKDEVICE_HOST / HIKDEVICE_USER / HIKDEVICE_PASS.');
  }
  if (profiles.length) {
    f.ok('HD_PROFILES', `${profiles.length} device profile(s) resolved: ${profiles.map((p) => p.name).join(', ')}.`);
    const kinds = profiles.map((p) => `${p.name} (${normalizeDeviceKind((p as DeviceProfile).kind)})`).join(', ');
    f.info('HD_DEVICE_KINDS', `Device kinds: ${kinds}.`, 'Kind is metadata for onboarding (nvr/camera/acs/intercom/switch/other); it never changes auth. Set HIKDEVICE_TYPE=<kind> in secrets/<alias>.env or HIKDEVICE_PROFILE_<ALIAS>_TYPE in the root .env.');
    const modes = profiles.map((p) => `${p.name} (${normalizeAuthMode(p.auth)})`).join(', ');
    f.info('HD_AUTH_MODE', `ISAPI auth strategy: ${modes}.`, 'auto (default) = HTTP Digest, falling back to an ISAPI web session only when the device offers no Digest challenge. digest = Digest only. session = web session only. Set HIKDEVICE_AUTH=<auto|digest|session> in secrets/<alias>.env or HIKDEVICE_PROFILE_<ALIAS>_AUTH in the root .env.');
    const declared = env.HIKDEVICE_PROFILES?.split(',').map((s) => s.trim()).filter(Boolean);
    if (declared) {
      const have = new Set(profiles.map((p) => p.name.toLowerCase()));
      const missing = declared.filter((d) => !have.has(d.toLowerCase()));
      if (missing.length) {
        f.error('HD_PROFILE_MISSING', `HIKDEVICE_PROFILES lists ${declared.join(', ')} but none resolve for: ${missing.join(', ')}.`,
          `Create secrets/${missing[0]}.env or drop them from HIKDEVICE_PROFILES. A listed-but-missing profile makes every call without "device" fail.`);
      } else {
        f.ok('HD_PROFILE_LIST', `HIKDEVICE_PROFILES (${declared.join(', ')}) all resolve, so a call without "device" is deterministic.`);
      }
    } else if (profiles.length > 1) {
      f.warn('HD_NO_PROFILE_LIST', `${profiles.length} devices found but HIKDEVICE_PROFILES is not set, so a call that omits "device" picks an arbitrary one.`,
        `Set HIKDEVICE_PROFILES=${profiles.slice(0, 2).map((p) => p.name).join(',')} to make the default explicit.`);
    }
    const target = wanted ? profiles.find((p) => p.name === wanted) : undefined;
    if (wanted && !target) {
      f.error('HD_UNKNOWN_DEVICE', `device "${wanted}" is not one of: ${profiles.map((p) => p.name).join(', ')}.`, 'Use one of the listed aliases, or omit "device".');
    } else {
      const t = target ?? profiles[0];
      const problem = hostProblem(t.host);
      if (problem) {
        f.error('HD_HOST', `Host ${t.host} is not usable: ${problem}.`, 'Use the bare host, e.g. 192.168.10.164. A scheme or /ISAPI suffix is tolerated but not needed.');
      } else {
        f.ok('HD_HOST', `Host ${t.host} is a usable address.`);
      }
    }
  }

  // --- playback route -----------------------------------------------------
  // hd_video_search returns RTSP and there is no browser route for it without a
  // bridge (ISAPI has no HLS: zero m3u8 mentions across every official manual).
  // Reporting this as `info` and not `warn` is deliberate: it is only a gap for a
  // recorder channel that is NOT in HikCentral, and hc_video_playback_urls with
  // protocol:'hls' needs nothing installed. A warn here would train people to
  // ignore the warning on every install.
  const bridge = findBridge(process.cwd());
  if (bridge) {
    f.ok('HD_PLAYBACK_BRIDGE', `RTSP bridge found (${bridge.source === 'cache' ? 'installed by pnpm setup-player' : 'in PATH'}): ${bridge.path}.`);
  } else {
    // Naming the exact asset is what makes a manual install possible, and the
    // auto-install decision is the user's: `pnpm setup-player --install` is the
    // only thing in the project that downloads anything.
    const asset = bridgeAssetFor(process.platform, process.arch).file;
    f.info('HD_NO_PLAYBACK_BRIDGE',
      `No RTSP bridge on this machine, so hd_video_search playback_uri values open in VLC/ffmpeg only.`,
      `It only matters for a recorder channel that is not in HikCentral: camaras in the gateway are watchable in a browser with hc_video_playback_urls protocol:"hls" and nothing installed. For a standalone channel run: pnpm setup-player --install (downloads ${bridgeExeName()} to .cache/hikmcp, nothing else). Manual equivalent: asset ${asset} from the go2rtc releases.`);
  }

  // --- safety posture -----------------------------------------------------
  f.add(readonlyFinding('HIKDEVICE', 'ISAPI', /^(1|true|yes)$/i.test(env.HIKDEVICE_READONLY ?? ''),
    WRITE_TOOL_NAMES.length,
    `Registered reads: ${TOOL_DEFS.length - WRITE_TOOL_NAMES.length} of ${TOOL_DEFS.length} tools.`,
    'A device-level user can also wipe disks outside these tools.'));

  // --- optional live probe ------------------------------------------------
  let probeResult: Record<string, unknown> | null = null;
  if (probe && profiles.length) {
    const t = (wanted ? profiles.find((p) => p.name === wanted) : undefined) ?? profiles[0];
    try {
      const tcp = await tcpProbe(t.host, 80);
      f.ok('HD_TCP', `Port 80 answered on ${t.host} (${tcp.latencyMs} ms).`);
    } catch (e) {
      f.error('HD_TCP', `Cannot open a TCP connection to ${t.host}:80 — ${(e as Error).message}`,
        'ECONNREFUSED means the host is alive but nothing serves ISAPI there (wrong port, or that IP is not a recorder). ETIMEDOUT means no route: firewall, VLAN or wrong IP. hd_net_check with discover:true separates the two.');
    }
    try {
      const info = await isapiGet(t, '/System/deviceInfo') as Record<string, unknown>;
      f.ok('HD_AUTH', `Authenticated as ${t.user} and read deviceInfo: model ${info?.model ?? 'unknown'}.`);
      probeResult = { authenticated: true, model: info?.model ?? null, serial_tail: typeof info?.serialNumber === 'string' ? info.serialNumber.slice(-6) : null };
    } catch (e) {
      // A 403 on deviceInfo is a permissions story, not a credentials story,
      // and conflating them sends people to rotate a password that works.
      const code = (e as { code?: string })?.code ?? 'UNKNOWN';
      f.error('HD_AUTH', `Credentials were sent but the device refused the call (${code}): ${(e as Error).message}`,
        code === 'FORBIDDEN'
          ? 'The user exists and the password is fine; the account lacks the permission. Probe real rights with: node servers/hikdevice-mcp/scripts/probe-privileges.mjs <alias>'
          : 'Check HIKDEVICE_USER and the password in secrets/<alias>.env. Remember this is the RECORDER account, not the HikCentral one.');
    }
  } else if (!probe) {
    f.info('HD_PROBE_SKIPPED', 'No network check was made.', 'Pass probe:true to test port 80 and authenticate once. Useful once credentials exist, since it separates "config is wrong" from "network is down".');
  }

  return { ...f.report(), probed: probe, probe: probeResult, note: 'This tool never contacts the device unless probe:true, and never prints a secret value. Its output is safe to paste into a ticket.' };
}

/**
 * Responde `hd_guide` sin red ni credenciales. La guia siempre lleva la ruta de
 * UI y el gate de la escritura, para que el instalador sepa que se puede hacer
 * desde el MCP y que exige confirmacion.
 */
function guideAnswer(p: z.infer<typeof guideBody>): Record<string, unknown> {
  const gate = 'Las escrituras exigen confirmed:true y dry_run:false; con HIKDEVICE_READONLY=1 no se registran.';
  if (p.guide) {
    const g = getGuide(p.guide);
    if (!g) {
      return {
        found: false,
        guide: p.guide,
        available: listGuides().map((x) => ({ id: x.id, title: x.title })),
        note: 'No existe esa guia. Usa action:"list" para ver las disponibles.',
      };
    }
    return { found: true, guide: g, gate };
  }
  if (p.action === 'list') {
    const guides = listGuides().map((g) => ({ id: g.id, title: g.title, fix_by: g.fix_by }));
    return { count: guides.length, guides, note: 'Pide una con guide:"<id>" para el plan completo.' };
  }
  if (p.action === 'error') {
    const explanation = explainIsapiResponse({
      httpStatus: p.http_status,
      statusCode: p.status_code,
      subStatusCode: p.sub_status_code,
      statusString: p.status_string,
    });
    const ids: string[] = [];
    const byHttp: Record<string, string[]> = {
      '400': ['invalid-xml', 'invalid-content'],
      '401': ['login-locked'],
      '403': ['http-403-route'],
      '404': ['wrong-device-404'],
      '500': ['invalid-content', 'unsupported-503'],
      '503': ['unsupported-503'],
    };
    for (const id of byHttp[String(p.http_status ?? '')] ?? []) if (!ids.includes(id)) ids.push(id);
    const sub = String(p.sub_status_code ?? '');
    if (/invalidxml|xml/i.test(sub) && !ids.includes('invalid-xml')) ids.unshift('invalid-xml');
    if (/invalidcontent/i.test(sub) && !ids.includes('invalid-content')) ids.unshift('invalid-content');
    if (p.status_string) {
      for (const m of matchGuides(p.status_string, 2)) if (!ids.includes(m.guide.id)) ids.push(m.guide.id);
    }
    const guides = ids.map((id) => getGuide(id)).filter((g): g is NonNullable<typeof g> => Boolean(g));
    return {
      action: 'error',
      input: {
        http_status: p.http_status ?? null,
        status_code: p.status_code ?? null,
        sub_status_code: p.sub_status_code ?? null,
        status_string: p.status_string ?? null,
      },
      explanation: explanation ?? 'Sin codigo ni HTTP que explicar: pasa http_status, status_code o status_string.',
      guides,
      gate,
    };
  }
  const matches = matchGuides(p.symptom ?? '', p.limit);
  if (!matches.length) {
    return {
      action: 'symptom',
      symptom: p.symptom ?? '',
      matches: [],
      note: 'Sin coincidencia. Describe el sintoma con otras palabras (canal/camara, disco, grabacion, hora, red, evento, correo, ACS) o usa action:"list".',
      available: listGuides().map((g) => g.id),
    };
  }
  return {
    action: 'symptom',
    symptom: p.symptom ?? '',
    matches: matches.map((m) => ({ score: m.score, guide: m.guide })),
    gate,
  };
}

export async function runTool(name: string, args: Record<string, unknown>, source: DeviceConfig | DeviceProfile[] | DeviceProfileLoader): Promise<unknown> {
  const start = Date.now();
  try {
    // hd_guide is pure knowledge: no device, no credentials, no network. The
    // installer must be able to ask "what does 403 mean?" with the NVR off.
    if (name === 'hd_guide') {
      const p = guideBody.parse(args);
      const data = guideAnswer(p);
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return data;
    }
    // hd_knowledge_search answers from the local manual corpus, not from a
    // device: it must work with zero credentials (docs are useful before the
    // recorder is even reachable), so it never resolves a device profile.
    if (name === 'hd_knowledge_search') {
      const p = knowledgeBody.parse(args);
      const data = await searchManualsHybrid(p.query, { docPrefix: 'ISAPI', topK: p.topK, isapiRoutes: true });
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return data;
    }
    // Same reasoning, one step further: a doctor that needs working credentials
    // cannot report that the credentials are the problem. Resolved from the
    // loader directly, and every check is a finding rather than a throw.
    if (name === 'hd_doctor') {
      const p = doctorBody.parse(args);
      const data = deviceDoctor(p.probe, args.device as string | undefined, source);
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return data;
    }
    // Onboarding sweep: works with zero credentials by design (the question
    // "what is on this LAN?" comes before any device is configured), so it
    // never resolves a device profile — same reasoning as hd_doctor above.
    if (name === 'hd_lan_scan') {
      const p = lanScanBody.parse(args);
      const data = await lanScan(p.subnet, p.ports, p.timeoutMs, p.concurrency);
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return {
        ...data,
        note_254: '192.168.254.x (the NVR internal PoE network) never appears here: it is isolated inside the recorder. Cameras there only show via hd_channel_status.',
      };
    }
    // Same sweep, correlated with the configured profiles: the hiktools view
    // (seen / already added / new / configured-but-silent). Tolerates zero
    // profiles: on a fresh install everything seen is new, not an error.
    if (name === 'hd_onboard_status') {
      const p = lanScanBody.parse(args);
      let profiles: OnboardProfile[] = [];
      try {
        const loaded = 'load' in source ? source.load() : source;
        const list = (Array.isArray(loaded) ? loaded : [loaded]) as (DeviceProfile & { name?: string })[];
        profiles = list.map((x) => ({ name: x.name ?? 'default', host: x.host, kind: x.kind }));
      } catch {
        profiles = [];
      }
      const scan = await lanScan(p.subnet, p.ports, p.timeoutMs, p.concurrency);
      const corr = correlateOnboard(scan, profiles);
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return {
        subnet: scan.subnet,
        scanned: scan.scanned,
        up: scan.up,
        seen_count: corr.seen.length,
        new_count: corr.new_candidates.length,
        already_added: corr.already_added,
        new_candidates: corr.new_candidates,
        configured_not_seen: corr.configured_not_seen,
        hint: corr.new_candidates.length
          ? 'New candidates answer on Hikvision-ish ports and match no profile. Add one with: pnpm add-device (it asks for host/user/password in the terminal and writes secrets/<alias>.env). Then hd_device_info confirms the login.'
          : 'Nothing new to add: every Hikvision-ish host seen is already a profile, or the subnet is silent on 80/8000/554.',
        note_254: '192.168.254.x (the NVR internal PoE network) never appears here: it is isolated inside the recorder. Cameras there only show via hd_channel_status.',
      };
    }
    // SADP: link-local discovery and first-time configuration. No device
    // profile exists yet (that is the point), so these run before profile
    // resolution. The scan is read-only; the two writes keep the same
    // confirmed + dry_run contract and are refused by HIKDEVICE_READONLY.
    if (name === 'hd_sadp_scan') {
      const p = sadpScanBody.parse(args);
      const data = await sadpScan({ timeoutMs: p.timeoutMs, subnet: p.subnet });
      let profiles: OnboardProfile[] = [];
      try {
        const loaded = 'load' in source ? source.load() : source;
        const list = (Array.isArray(loaded) ? loaded : [loaded]) as (DeviceProfile & { name?: string })[];
        profiles = list.map((x) => ({ name: x.name ?? 'default', host: x.host, kind: x.kind }));
      } catch {
        profiles = [];
      }
      const byIp = new Map(profiles.map((x) => [x.host.split(':')[0].toLowerCase(), x]));
      const devices = data.devices.map((d) => {
        const known = d.ip ? byIp.get(d.ip.toLowerCase()) : undefined;
        return known ? { ...d, known_profile: known.name } : d;
      });
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return { ...data, devices, note: `${data.note} known_profile marks a device that already has a profile in this server.` };
    }
    if (name === 'hd_sadp_activate' || name === 'hd_sadp_set_network') {
      const readOnly = (() => {
        const cfg = source as { readOnly?: boolean };
        if (cfg && typeof cfg === 'object' && !Array.isArray(cfg) && typeof cfg.readOnly === 'boolean') return cfg.readOnly;
        return /^(1|true|yes)$/i.test(process.env.HIKDEVICE_READONLY ?? '');
      })();
      if (readOnly) throw new Error(`Refused: server runs with HIKDEVICE_READONLY=1, write tool '${name}' is disabled.`);
      if (name === 'hd_sadp_activate') {
        const p = sadpActivateBody.parse(args);
        if (!p.confirmed) throw new Error('Refused: SADP activation changes the device. Re-run with confirmed:true; dry_run stays true unless you explicitly set dry_run:false.');
        const xml = buildActivateXml(p.mac, p.password);
        if (p.dry_run) {
          auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
          return { dry_run: true, action: 'activate', mac: normalizeMac(p.mac), xml: redactSadpXml(xml), note: 'Nothing was sent. The password is masked here and is never returned.' };
        }
        const result = await sadpActivate({ mac: p.mac, password: p.password, timeoutMs: p.timeoutMs });
        auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
        return { ...result, action: 'activate', note: result.matched ? 'Device answered the activation command; verify with hd_sadp_scan and then hd_device_info.' : 'No SADP reply matched that MAC. The command was sent; re-scan before retrying to avoid activating twice.' };
      }
      const p = sadpSetNetworkBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: changing the device network can disconnect it. Re-run with confirmed:true; dry_run stays true unless you explicitly set dry_run:false.');
      const xml = buildSetNetworkXml({ mac: p.mac, password: p.password, ip: p.ip, mask: p.mask, gateway: p.gateway, dhcp: p.dhcp, commandPort: p.commandPort, httpPort: p.httpPort });
      if (p.dry_run) {
        auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
        return { dry_run: true, action: 'set_network', mac: normalizeMac(p.mac), target: { ip: p.ip, mask: p.mask, gateway: p.gateway, dhcp: p.dhcp, commandPort: p.commandPort, httpPort: p.httpPort }, xml: redactSadpXml(xml), note: 'Nothing was sent. The password is masked here and is never returned. If the new IP is outside this host subnet, the device will disappear after applying it.' };
      }
      const result = await sadpSetNetwork({ mac: p.mac, password: p.password, ip: p.ip, mask: p.mask, gateway: p.gateway, dhcp: p.dhcp, commandPort: p.commandPort, httpPort: p.httpPort, timeoutMs: p.timeoutMs });
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return { ...result, action: 'set_network', target: { ip: p.ip, mask: p.mask, gateway: p.gateway, dhcp: p.dhcp, commandPort: p.commandPort, httpPort: p.httpPort }, note: result.matched ? 'Device answered the network change. Verify the new address with hd_sadp_scan.' : 'No SADP reply matched that MAC. The change may still apply; re-scan before retrying.' };
    }
    // ONVIF: third-party cameras. Discovery needs no credentials; the rest use
    // an explicit xaddr/ip + credentials or fall back to the resolved profile.
    // PTZ is the only write and shares the confirmed + dry_run contract.
    if (name === 'hd_onvif_discover') {
      const p = onvifDiscoverBody.parse(args);
      const devices = await onvifDiscover(p.timeoutMs);
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return { count: devices.length, devices, note: 'Pass the xaddr (or the ip) to hd_onvif_info to read model, profiles and PTZ support. Discovery is LAN-only: no cloud, no credentials.' };
    }
    if (name.startsWith('hd_onvif_')) {
      const cfg = source as { readOnly?: boolean };
      const readOnly = cfg && typeof cfg === 'object' && !Array.isArray(cfg) && typeof cfg.readOnly === 'boolean'
        ? cfg.readOnly
        : /^(1|true|yes)$/i.test(process.env.HIKDEVICE_READONLY ?? '');
      const p = name === 'hd_onvif_info' ? onvifInfoBody.parse(args)
        : name === 'hd_onvif_stream' ? onvifStreamBody.parse(args)
        : name === 'hd_onvif_snapshot' ? onvifSnapshotBody.parse(args)
        : onvifPtzBody.parse(args);
      let profile: DeviceProfile | undefined;
      try {
        const loaded = 'load' in source ? source.load() : source;
        const list = (Array.isArray(loaded) ? loaded : [loaded]) as DeviceProfile[];
        profile = resolveDeviceProfile(list, args.device as string | undefined);
      } catch {
        profile = undefined;
      }
      const explicit = p as { xaddr?: string; ip?: string; user?: string; password?: string };
      const host = explicit.ip ?? (profile ? String(profile.host).split(':')[0] : undefined);
      const xaddr = explicit.xaddr ?? (host ? `http://${host}/onvif/device_service` : undefined);
      if (!xaddr) throw new Error('Refused: pass xaddr or ip (or a device profile) so the ONVIF service can be reached.');
      const creds = {
        user: explicit.user ?? (profile ? String(profile.user) : undefined),
        pass: explicit.password ?? (profile ? String(profile.pass) : undefined),
      };
      const what = name.replace('hd_onvif_', '');
      if (name === 'hd_onvif_ptz') {
        if (readOnly) throw new Error(`Refused: server runs with HIKDEVICE_READONLY=1, write tool '${name}' is disabled.`);
        const ptz = p as z.infer<typeof onvifPtzBody>;
        if (ptz.action !== 'status' && ptz.action !== 'stop' && !ptz.confirmed) {
          throw new Error('Refused: moving the camera changes the scene. Re-run with confirmed:true; dry_run stays true unless you explicitly set dry_run:false.');
        }
        const info = await onvifInfo(xaddr, creds);
        if (!info.ptzXaddr) throw new Error('Refused: this camera reports no PTZ service in its capabilities.');
        const move = {
          action: ptz.action,
          profileToken: ptz.profileToken,
          pan: ptz.pan,
          tilt: ptz.tilt,
          zoom: ptz.zoom,
          timeoutSeconds: ptz.timeoutSeconds,
        };
        if (ptz.action !== 'status' && ptz.action !== 'stop' && ptz.dry_run) {
          auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
          return { dry_run: true, action: 'ptz', xaddr, ptzXaddr: info.ptzXaddr, move, note: 'Nothing was sent. Re-run with dry_run:false to move the camera.' };
        }
        const result = await onvifPtz(info.ptzXaddr, move, creds);
        auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
        return { ...result, xaddr };
      }
      const info = await onvifInfo(xaddr, creds);
      if (name === 'hd_onvif_info') {
        const list = info.mediaXaddr ? await onvifProfiles(info.mediaXaddr, creds) : [];
        auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
        return { ...info, profiles: list, note: list.length ? 'Pick a profile token for hd_onvif_stream, hd_onvif_snapshot or hd_onvif_ptz.' : 'The camera answered but exposed no media profiles.' };
      }
      if (!info.mediaXaddr) throw new Error('Refused: this camera exposes no media service in its capabilities.');
      const list = await onvifProfiles(info.mediaXaddr, creds);
      if (!list.length) throw new Error('Refused: the camera exposed no media profiles.');
      const wanted = name === 'hd_onvif_stream' ? (p as z.infer<typeof onvifStreamBody>).profileToken : (p as z.infer<typeof onvifSnapshotBody>).profileToken;
      const sub = name === 'hd_onvif_stream' ? (p as z.infer<typeof onvifStreamBody>).subStream : false;
      const chosen = (wanted ? list.find((x) => x.token === wanted) : undefined)
        ?? (sub ? list[list.length - 1] : list[0]);
      if (!chosen) throw new Error(`Refused: profile '${wanted}' does not exist on this camera.`);
      if (name === 'hd_onvif_stream') {
        const uri = await onvifStreamUri(info.mediaXaddr, chosen.token, creds);
        if (!uri) throw new Error('Refused: the camera returned no stream URI for that profile.');
        auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
        return { uri, profile: chosen, note: 'RTSP URL only: open it in your player. Credentials are not embedded in the URL.' };
      }
      const uri = await onvifSnapshotUri(info.mediaXaddr, chosen.token, creds);
      if (!uri) throw new Error('Refused: the camera returned no snapshot URI for that profile.');
      const wantDownload = (p as z.infer<typeof onvifSnapshotBody>).download;
      if (!wantDownload) {
        auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
        return { uri, profile: chosen, downloaded: false, note: 'URL only. Re-run with download:true to save a copy to a temp file.' };
      }
      const res = await fetch(uri, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`Snapshot download failed: HTTP ${res.status}.`);
      const bytes = Buffer.from(await res.arrayBuffer());
      const { writeFile } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const path = await import('node:path');
      const file = path.join(tmpdir(), `hikmcp-onvif-${Date.now()}-${chosen.token.replace(/[^\w.-]/g, '_')}.jpg`);
      await writeFile(file, bytes);
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return { uri, profile: chosen, downloaded: true, file, bytes: bytes.length, note: 'Saved to a temp file. The image is never returned inline.' };
    }
    // The NOC round: hd_site_health on EVERY resolved profile, rolled up.
    // One device failing never fails the round — it is reported as
    // unreachable and the fleet marks critical (a blind site is the alarm).
    // Tolerates zero profiles: a fresh install gets a finding, not an error.
    if (name === 'hd_fleet_health') {
      z.object({}).parse(args);
      let profiles: DeviceProfile[] = [];
      try {
        const loaded = 'load' in source ? source.load() : source;
        profiles = (Array.isArray(loaded) ? loaded : [loaded]) as DeviceProfile[];
      } catch {
        profiles = [];
      }
      if (!profiles.length) {
        const out = {
          fleet: 'unknown',
          devices: [],
          finding: {
            severity: 'info',
            code: 'FLEET_NO_PROFILES',
            message: 'No device profiles resolved, so there is no fleet to round. Add the first device with: pnpm add-device (it asks for host/user/password in the terminal and writes secrets/<alias>.env).',
          },
          hint: 'Read-only. One entry per profile once devices exist; a failing device reports unreachable instead of failing the round.',
        };
        auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
        return out;
      }
      const devices: Record<string, unknown>[] = [];
      for (const p of profiles) {
        const t0 = Date.now();
        try {
          const h = await runInner('hd_site_health', {}, p) as {
            status: string; summary: string;
            findings: { severity: string; code: string }[];
            degraded: { endpoint: string; error?: string }[];
            device: { model?: string } | null;
          };
          // site_health never throws for a dead box: every endpoint failure
          // lands in degraded. All four core endpoints failing with no
          // deviceInfo means nothing answered at all (timeout/refused on
          // everything), which is unreachable — not "a recorder with no
          // disks". Partial failures stay a normal per-device status.
          if (h.device === null && h.degraded.length >= 4) {
            devices.push({
              alias: p.name, kind: p.kind ?? 'nvr', host: p.host,
              status: 'unreachable',
              error: h.degraded.map((d) => `${d.endpoint}: ${d.error ?? 'failed'}`).join('; '),
              code: 'ALL_ENDPOINTS_FAILED',
              elapsedMs: Date.now() - t0,
            });
            continue;
          }
          devices.push({
            alias: p.name, kind: p.kind ?? 'nvr', host: p.host,
            status: h.status, summary: h.summary,
            criticals: h.findings.filter((f) => f.severity === 'critical').map((f) => f.code),
            warnings: h.findings.filter((f) => f.severity === 'warning').map((f) => f.code),
            degraded: h.degraded.map((d) => d.endpoint),
            elapsedMs: Date.now() - t0,
          });
        } catch (e) {
          devices.push({
            alias: p.name, kind: p.kind ?? 'nvr', host: p.host,
            status: 'unreachable',
            error: (e as Error).message,
            code: (e as { code?: string }).code ?? 'UNKNOWN',
            elapsedMs: Date.now() - t0,
          });
        }
      }
      const at = (s: string) => devices.filter((d) => d.status === s);
      const fleet = at('unreachable').length || at('critical').length ? 'critical'
        : at('warning').length ? 'warning' : 'ok';
      const rank = (s: unknown) => (s === 'unreachable' || s === 'critical' ? 2 : 0);
      const needs_attention = devices
        .filter((d) => d.status !== 'ok')
        .sort((a, b) => rank(b.status) - rank(a.status))
        .map((d) => ({
          alias: d.alias, status: d.status,
          why: d.status === 'unreachable'
            ? `No answer: ${d.error}`
            : ((d.criticals as string[]) ?? []).length
              ? `criticals: ${((d.criticals as string[]) ?? []).join(', ')}`
              : `warnings: ${((d.warnings as string[]) ?? []).join(', ') || 'none'}`,
          drill_into: d.status === 'unreachable' ? 'hd_doctor' : 'hd_site_health',
          device_arg: d.alias,
        }));
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return {
        fleet,
        devices_total: devices.length,
        ok: at('ok').length, warning: at('warning').length,
        critical: at('critical').length, unreachable: at('unreachable').length,
        needs_attention,
        devices,
        hint: 'Read-only. Worst-first lives in needs_attention; every entry carries device_arg for the drill-down call.',
      };
    }
    const profiles = 'load' in source ? source.load() : source;
    const target = Array.isArray(profiles) ? resolveDeviceProfile(profiles, args.device as string | undefined) : { ...profiles, name: 'default' };
    if (target.readOnly && (WRITE_TOOL_NAMES as readonly string[]).includes(name)) {
      throw new Error(`Refused: server runs with HIKDEVICE_READONLY=1, write tool '${name}' is disabled.`);
    }
    const data = await runInner(name, args, target);
    auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
    return data;
  } catch (e) {
    auditLog({ tool: name, ok: false, ms: Date.now() - start, args, error: (e as Error).message });
    throw e;
  }
}

// `name` is optional here because tests and single-device callers pass a bare
// DeviceConfig; runTool resolves a named DeviceProfile for real calls.
async function runInner(name: string, args: Record<string, unknown>, cfg: DeviceConfig & { name?: string }): Promise<unknown> {
  switch (name) {
    case 'hd_isapi_call': {
      const p = isapiCallBody.parse(args);
      const route = checkIsapiRoute(p.method, p.uri);
      if (p.method === 'GET' && p.body !== undefined) throw new Error('GET takes no body; use PUT/POST for writes.');
      if (!route.read) {
        if (cfg.readOnly) throw new Error(`Refused: server runs with HIKDEVICE_READONLY=1 and ${p.method} ${route.path} writes to the device.`);
        if (!p.confirmed) throw new Error(`Refused: ${p.method} ${route.path} writes to the device. Retry with confirmed:true after explicit user approval; it runs as dry_run until you also pass dry_run:false.`);
        if (p.dry_run) return { dry_run: true, method: p.method, path: `/ISAPI${route.path}`, body: p.body ?? null, note: 'Nothing was sent.' };
      }
      // A JSON body has to travel as an object: isapiRequest sends a string
      // that does not start with "<" through JSON.stringify a second time.
      let body: unknown = p.body;
      if (typeof p.body === 'string' && !p.body.trimStart().startsWith('<')) {
        try { body = JSON.parse(p.body); } catch { throw new Error('body is neither XML (starts with "<") nor valid JSON.'); }
      }
      const data = await isapiRequest(cfg, p.method, route.path, body);
      return {
        method: p.method,
        path: `/ISAPI${route.path}`,
        read: route.read,
        // Informational only: is this route documented in the ISAPI manuals, and
        // which documented routes are closest when it is not. Never blocks.
        ...(route.known ? { known: true } : { known: false, suggest: route.suggest }),
        data: capPayload(data),
      };
    }
    // Model, serial, firmware, MAC, boot time. The only endpoint whose
    // existence was verified live before credentials were available (it answers
    // the 401 Digest challenge).
    case 'hd_device_info': {
      infoBody.parse(args);
      return isapiGet(cfg, '/System/deviceInfo');
    }
    // The bridge between the device and Hik-Connect for Teams. It reads the
    // short serial the platform expects and the EZVIZ verification code, but
    // hands the code over as a one-time file ref: the secret never enters the
    // model context, the transcript or the audit log.
    case 'hd_hikconnect_info': {
      const p = hikconnectInfoBody.parse(args);
      const [infoResult, ezvizResult] = await Promise.allSettled([
        isapiGet(cfg, '/System/deviceInfo'),
        isapiGet(cfg, '/System/Network/EZVIZ'),
      ]);
      const info = infoResult.status === 'fulfilled' ? asRecord(infoResult.value) : null;
      const ezvizRoot = ezvizResult.status === 'fulfilled' ? asRecord(ezvizResult.value) : null;
      // Some firmwares wrap the payload; the measured V4.90.310 answers flat.
      const ezviz = asRecord(ezvizRoot?.EZVIZ) ?? ezvizRoot;
      const code = typeof ezviz?.verificationCode === 'string' ? ezviz.verificationCode : '';
      const serverAddress = ezviz?.serverAddress;
      const serverHost = asRecord(serverAddress)?.hostName ?? serverAddress ?? null;

      let verifyCodeRef: string | null = null;
      let verifyCodeRefExpiresAt: string | null = null;
      if (code && p.includeCodeRef) {
        const put = await putOnboardSecret(code, {
          deviceRef: cfg.name ?? cfg.host,
          ttlSeconds: p.codeTtlSeconds,
        });
        verifyCodeRef = put.verifyCodeRef;
        verifyCodeRefExpiresAt = put.expiresAt;
      }

      const enabled = acsBool(ezviz?.enabled);
      const notes: string[] = [
        'verifyCodeRef es de un solo uso y caduca: pasalo a hkc_device_manage con action:"add" y verifyCodeRef. El codigo no aparece en esta respuesta, en el chat ni en el audit.',
      ];
      if (!code) notes.push('El equipo no expuso un codigo de verificacion; revisa que Hik-Connect/EZVIZ este habilitado en el equipo.');
      if (enabled === false) notes.push('Hik-Connect esta deshabilitado en el equipo: el alta fallara hasta habilitarlo (hd_isapi_call PUT /ISAPI/System/Network/EZVIZ o la UI del equipo).');
      if (ezvizResult.status === 'rejected') notes.push(`No se pudo leer /System/Network/EZVIZ: ${(ezvizResult.reason as Error)?.message ?? 'error desconocido'}.`);
      if (infoResult.status === 'rejected') notes.push(`No se pudo leer /System/deviceInfo: ${(infoResult.reason as Error)?.message ?? 'error desconocido'}.`);

      return {
        device: cfg.name ?? cfg.host,
        model: info?.model ?? null,
        firmwareVersion: info?.firmwareVersion ?? null,
        serialNumber: info?.serialNumber ?? null,
        // HKC's ezvizSerialNo is the SHORT serial (e.g. GR7399999), not the
        // 49-char hardware serial.
        shortSerialNumber: info?.shortSerialNumber ?? null,
        deviceID: info?.deviceID ?? null,
        deviceType: info?.deviceType ?? null,
        hikconnect: {
          enabled,
          registerStatus: acsBool(ezviz?.registerStatus),
          bindStatus: ezviz?.bindStatus ?? null,
          serverAddress: serverHost,
          redirect: acsBool(ezviz?.redirect),
          streamEncrypted: acsBool(ezviz?.streamEncrypteEnabled),
        },
        codeAvailable: code.length > 0,
        codeLength: code.length || null,
        verifyCodeRef,
        verifyCodeRefExpiresAt,
        codeTtlSeconds: verifyCodeRef ? p.codeTtlSeconds : null,
        notes,
      };
    }
    // Uptime, CPU and memory load: the health numbers HikCentral's OpenAPI
    // does not expose.
    case 'hd_system_info': {
      // Verified live on V4.90.310: this path answers 403 even for an admin
      // account, while /System/deviceInfo works. Fall back so the tool returns
      // the runtime facts instead of failing outright.
      infoBody.parse(args);
      try {
        return await isapiGet(cfg, '/System/SystemInfo');
      } catch (e) {
        if ((e as HcError).code !== 'FORBIDDEN') throw e;
        const [info, time] = await Promise.all([
          isapiGet(cfg, '/System/deviceInfo'),
          isapiGet(cfg, '/System/time').catch(() => null),
        ]);
        return { _fallback: 'SystemInfo is 403 on this firmware; composed from other endpoints.', deviceInfo: info, ...(time ? { time } : {}) };
      }
    }
    // The reason this server exists. Chapter 11 of the official ISAPI guide
    // ("Intelligent Security API (General Application) Developer Guide") puts
    // per-disk capacity, free space and health under /ContentMgmt/Storage/*.
    // The gateway's OpenAPI cannot do this for a locally-attached NVR disk
    // (recordServerList only covers centralised record servers), so integrators
    // could not alert on "NVR at 90% full". Verified live on V4.90.310.
    //
    // Careful: /ISAPI/Storage/checks (no ContentMgmt) is NOT the documented
    // path and answers 403 for an admin account on this firmware. Do not
    // "fix" this back to that URL.
    case 'hd_storage_checks': {
      infoBody.parse(args);
      const disks = (await isapiGet(cfg, '/ContentMgmt/Storage/hdd')) as
        { hdd?: Record<string, unknown> | Record<string, unknown>[] } | null;
      const list = disks?.hdd == null ? [] : Array.isArray(disks.hdd) ? disks.hdd : [disks.hdd];
      // No disks is a fact about the unit, not a failure: a diskless/RAID-only
      // recorder, undetected disks, or a non-recorder kind (camera/acs/switch
      // onboarded with a type) all answer the same way. Return a NO_DISKS
      // finding (same code as hd_site_health) instead of throwing, so callers
      // do not read "no disk" as "the tool broke".
      if (!list.length) {
        return {
          disks: [], total: 0,
          finding: {
            severity: 'warn',
            code: 'NO_DISKS',
            message: 'Device reported no HDD entries: diskless/RAID-only unit, undetected disks, or a non-recorder device kind with nothing to report. Nothing is being recorded locally.',
            drill_into: 'hd_site_health',
          },
        };
      }
      return { disks: list.map(deriveDisks), total: list.length };
    }
    // The device's own view of its cameras: channel id, online status, and the
    // protocol in use. Complements hc_camera_list (platform view) rather than
    // replacing it: the two disagree often, and the difference is diagnostic.
    case 'hd_input_channels': {
      // The real IP, management port, model and serial of every attached camera.
      // HikCentral's OpenAPI does not expose these: it only reports the logical
      // camera index, all of them sharing the recorder's own index code.
      infoBody.parse(args);
      return isapiGet(cfg, '/ContentMgmt/InputProxy/channels');
    }
    case 'hd_channel_status': {
      // `online` lives here, not in /channels (verified live). Also carries
      // chanDetectResult and SecurityStatus.
      //
      // Returned through describeChannel so this tool and hd_site_health speak one
      // vocabulary: `state` is resolved from the STRING "true"/"false" the firmware
      // sends, and `advice` explains the detect code in words. An agent that reads
      // the raw row sees `online: "false"` (a non-empty string, which is truthy!)
      // and `chanDetectResult: "notExist"` with nothing to interpret them.
      infoBody.parse(args);
      const raw = asRecord(await isapiGet(cfg, '/ContentMgmt/InputProxy/channels/status'));
      const channels = listOf(raw, 'InputProxyChannelStatus').map((c) => describeChannel(c));
      const online = channels.filter((c) => c.state === 'online');
      const offline = channels.filter((c) => c.state === 'offline');
      const unknown = channels.filter((c) => c.state === 'unknown');
      return {
        total: channels.length,
        online: online.length,
        offline: offline.length,
        unknown: unknown.length,
        channels,
        hint:
          'state is resolved for you: online | offline | unknown. An absent field is unknown, never offline. ' +
          'Each offline channel carries `detect` (why) and `advice` (what to check). Run hd_site_health for the whole-recorder verdict.',
      };
    }
    case 'hd_channel_search': {
      // The recorder scans the LAN for cameras that are not on a channel yet.
      // Measured live (2026-10-01, V4.90.310): 200 even for a guest account,
      // and a bare `<VideoSourceList/>` when it finds nothing. Empty is the
      // honest answer, so it is reported as such and never as an error.
      infoBody.parse(args);
      const raw = asRecord(await isapiGet(cfg, '/ContentMgmt/InputProxy/search'));
      const candidates = listOf(raw, 'VideoSourceDescriptor').map((c) => describeCandidate(c));
      return {
        total: candidates.length,
        candidates,
        hint: candidates.length
          ? 'These cameras answer on the LAN and are not on a channel yet. Add one with hd_channel_add (dry_run first).'
          : 'No camera to adopt: everything the recorder can reach is already on a channel, or the subnet is silent. hd_net_check separates a dead cable from a live camera that nobody adopted.',
      };
    }
    case 'hd_network_interfaces': {
      infoBody.parse(args);
      return isapiGet(cfg, '/System/Network/interfaces');
    }
    // "Is it the network or the device?" A refused port still means the host
    // is UP (something answered); only timeout/DNS means it is not answering.
    // Correlated with the channel state from the same status endpoint the
    // other tools use, so one call separates a dead cable from a live camera
    // the recorder cannot adopt. Verdicts: host_up | ports_closed | host_down.
    case 'hd_net_check': {
      const p = netCheckBody.parse(args);
      const degraded: { endpoint: string; error: string }[] = [];
      const seen = new Map<string, { label: string; channelId?: unknown; state?: string; detect?: string }>();
      if (cfg.host) seen.set(cfg.host, { label: 'recorder' });
      if (p.discover) {
        try {
          const raw = asRecord(await isapiGet(cfg, '/ContentMgmt/InputProxy/channels/status'));
          for (const c of listOf(raw, 'InputProxyChannelStatus').map((c) => describeChannel(c))) {
            if (typeof c.ip === 'string' && c.ip && !seen.has(c.ip)) {
              seen.set(c.ip, { label: `camera ch${String(c.id)}`, channelId: c.id, state: c.state, detect: c.detect });
            }
          }
        } catch (e) {
          degraded.push({ endpoint: '/ContentMgmt/InputProxy/channels/status', error: (e as Error)?.message ?? String(e) });
        }
      }
      for (const h of p.hosts) if (!seen.has(h)) seen.set(h, { label: 'manual' });
      if (!seen.size) throw new HcError('BAD_CONFIG', 'No targets: the device has no host configured, discovery found no camera IPs, and no explicit hosts were given.');
      const targets = [...seen.entries()].slice(0, 32);
      const checked = await Promise.all(targets.map(async ([host, meta]) => {
        const probes = await Promise.all(p.ports.map((port) => tcpProbe(host, port, p.timeoutMs)));
        const open = probes.filter((x) => x.reachable);
        const refused = probes.filter((x) => !x.reachable && x.reason === 'ECONNREFUSED');
        const verdict = open.length > 0 ? 'host_up' : refused.length === probes.length ? 'ports_closed' : 'host_down';
        let advice: string;
        if (meta.label === 'recorder' && verdict === 'host_down') {
          advice = 'The recorder itself is unreachable from the MCP host: fix this path first, nothing else on this device can be diagnosed until then.';
        } else if (meta.state === 'offline' && verdict === 'host_down') {
          advice = 'Camera is offline AND unreachable: check power, cabling/switch port and PoE before touching any configuration.';
        } else if (meta.state === 'offline' && verdict === 'host_up') {
          advice = `Camera answers the network but the recorder cannot adopt it: credentials or protocol, not the cable. hd_channel_status detect is '${meta.detect ?? 'unknown'}'.`;
        } else if (meta.state === 'offline') {
          advice = 'Camera is offline and the host answers but none of the probed ports is open: wrong IP, camera web service down, or a firewall in between.';
        } else if (meta.state === 'online' && verdict !== 'host_up') {
          advice = 'Recorder says online but the host does not answer from here: transient, or the MCP host sits on a different VLAN than the recorder.';
        } else if (verdict === 'host_up') {
          advice = 'Host answers on at least one probed port.';
        } else if (verdict === 'ports_closed') {
          advice = 'Host answers but every probed port refused: the IP is alive, the service is not (or not on these ports).';
        } else {
          advice = 'Host does not answer at all (timeout/DNS): no route, powered off, or wrong address.';
        }
        return { host, ...meta, verdict, open_ports: open.map((x) => ({ port: x.port, latencyMs: x.latencyMs })), closed: probes.filter((x) => !x.reachable).map((x) => ({ port: x.port, reason: x.reason })), advice };
      }));
      return {
        total: checked.length,
        up: checked.filter((t) => t.verdict === 'host_up').length,
        down: checked.filter((t) => t.verdict === 'host_down').length,
        ports_closed: checked.filter((t) => t.verdict === 'ports_closed').length,
        targets: checked,
        ...(degraded.length ? { degraded } : {}),
        hint: 'host_up = something answered; ports_closed = IP alive, service not; host_down = no answer (cable/power/route). A refused port is NOT a dead host.',
      };
    }
    // Where recordings live: storage mounts and record paths. This is the piece
    // that answers "is the NVR actually writing video, and where".
    case 'hd_storage_mounts': {
      infoBody.parse(args);
      return isapiGet(cfg, '/ContentMgmt/record/storageMounts');
    }
    // Record tracks (chunks/paths used for continuous + event recording).
    case 'hd_record_tracks': {
      infoBody.parse(args);
      return isapiGet(cfg, '/ContentMgmt/record/tracks?format=json');
    }
    // Find the recorded video of a time window. This is the tool that answers
    // "what happened at 14:48?" when ISAPI has no event log to consult: the
    // device returns one playbackURI per recorded segment, RTSP, scoped to the
    // requested track and span.
    case 'hd_video_search': {
      const p = videoSearchBody.parse(args);
      const trackId = p.trackId ?? trackIdForChannel(p.channelId!);
      // The device compares the bare digits against its LOCAL wall clock (see
      // TIME HANDLING above), so everything leaves here as recorder-local
      // digits. The clock is read every time: zoned input needs the offset to
      // convert, and naive input needs it to annotate the segments.
      const clock = await readRecorderClock(cfg);
      const offset = clock.offsetMinutes;
      const naive = !ISO_ZONED.test(p.startTime);
      const asLocal = p.timeZone === 'local' || (p.timeZone === 'auto' && naive);
      const toDevice = (s: string): string => {
        const bare = s.length === 16 ? `${s}:00` : s.slice(0, 19);
        if (asLocal && naive) return `${bare}Z`;
        // An instant: naive read as UTC (timeZone:"UTC"), or a written zone.
        const instant = naive ? Date.parse(`${bare}Z`) : Date.parse(s);
        // Unknown offset: the digits as written are the only honest guess.
        return offset === null ? `${bare}Z` : toUtcStamp(instant + offset * 60_000);
      };
      const startDev = toDevice(p.startTime);
      const endDev = toDevice(p.endTime);
      if (endDev <= startDev) {
        throw new HcError('BAD_ARG', `The window is empty once converted to recorder time (${startDev} -> ${endDev}).`);
      }
      const raw = await isapiPost(
        cfg,
        // TimeType=local is the truthful value; this firmware does not read it.
        '/ContentMgmt/search?TimeType=local',
        videoSearchXml(trackId, startDev, endDev, p.maxResults, p.offset),
      );
      const root = asRecord(raw);
      if (!root) throw new HcError('PARSE', 'The recorder answered /ContentMgmt/search with something that is not a CMSearchResult (an empty container).');
      // responseStatus is the string 'true', not a boolean — same trap as
      // `online` in channels/status, where a truthiness check would accept 'false'.
      if (String(root.responseStatus) !== 'true') {
        const strg = typeof root.responseStatusStrg === 'string' ? root.responseStatusStrg : 'no message';
        const sub = typeof root.subCode === 'string' ? ` (subCode ${root.subCode})` : '';
        throw new HcError('DEVICE', `The recorder refused the search: responseStatus ${String(root.responseStatus)} ${strg}${sub}.`);
      }
      const total = typeof root.numOfMatches === 'number' ? root.numOfMatches : 0;
      // matchList is a CONTAINER holding repeated searchMatchItem children, so
      // listOf(root,'matchList') would read the container, not the items.
      const items = listOf(asRecord(root.matchList), 'searchMatchItem');
      const segments = items.map((it) => {
        const span = asRecord(it.timeSpan);
        const media = asRecord(it.mediaSegmentDescriptor);
        const s = annotateLabel(span?.startTime, offset);
        const e = annotateLabel(span?.endTime, offset);
        return {
          track_id: it.trackID ?? trackId,
          // As the device labels them: local digits with a misleading Z.
          start_time: span?.startTime ?? null,
          end_time: span?.endTime ?? null,
          start_local: s.local,
          end_local: e.local,
          start_utc: s.utc,
          end_utc: e.utc,
          content_type: media?.contentType ?? null,
          codec: media?.codecType ?? null,
          playback_uri: typeof media?.playbackURI === 'string' ? media.playbackURI : null,
        };
      });
      return {
        ...(p.channelId === undefined ? {} : { channel_id: p.channelId }),
        // Both ids are echoed: a caller that guessed channel 8 needs to see
        // that the device actually answered for track 801.
        track_id: trackId,
        ...(p.trackId === undefined ? { track_id_source: `channel ${p.channelId} x 100 + 1` } : { track_id_source: 'given as trackId' }),
        requested_window: { start: p.startTime, end: p.endTime },
        // What the device was asked, in its own notation (local digits + Z).
        searched_window_device: { start: startDev, end: endDev },
        searched_window_utc: offset === null ? null : {
          start: toUtcStamp(Date.parse(startDev) - offset * 60_000),
          end: toUtcStamp(Date.parse(endDev) - offset * 60_000),
        },
        // Echo the interpretation with the arithmetic behind it. A 6-hour miss
        // is otherwise invisible: it just looks like "nothing was recorded".
        time_interpreted_as: `${asLocal && naive ? 'recorder local time as written' : 'an instant, converted to recorder local time'}${offset === null ? ' (recorder offset unknown: digits sent as written)' : ` (recorder clock is UTC${fmtOffset(offset)})`}`,
        time_note: 'This firmware labels segments with local wall-clock digits followed by Z; start_time/end_time are those labels as-is, start_local/start_utc are the real times.',
        ...(clock.localTime ? { recorder_clock_at_query: clock.localTime } : {}),
        total_matches: total,
        returned: segments.length,
        has_more: p.offset + segments.length < total,
        next_offset: p.offset + segments.length < total ? p.offset + segments.length : null,
        segments,
        // Zero matches is a finding, not a failure: say what to check instead
        // of returning an empty list the agent has to interpret alone.
        ...(total === 0
          ? {
              finding: 'No recorded segment covers that window.',
              next_steps: [
                'Compare searched_window_device against recorder_clock_at_query: both are recorder local time, and a window in the future is a timezone guess, not missing video.',
                'hd_record_tracks: lists the valid track ids. NOTE it reports Enable="false", Size=1 and Duration=P0DT0H on this firmware even while video IS being recorded, so it does not prove absence.',
                'hd_storage_mounts: confirm there is a mounted disk.',
                'The window may simply be older than the retention period.',
                'If the times came from another system (gateway, UTC logs), pass them with their zone or timeZone:"UTC" so they are converted to recorder time — the reading is reported in time_interpreted_as.',
              ],
            }
          : {}),
        playback_note: 'playback_uri is RTSP: VLC, ffmpeg, VSPlayer open it. No browser does, and on this firmware the RTSP playback path is not even playable by a bridge (see browser_playback).',
        // This block used to claim possible_without_installing: true and route
        // the model to hc_video_playback_urls {protocol:"hls"}. Measured on
        // 2026-10-02 with curl, that m3u8 is a 404 in this gateway install: the
        // gateway returns the SAME cached URL for different windows and that URL
        // is dead. The live HLS of the same media server IS a 200 with CORS *.
        // A tool that promises a route the hardware does not serve is worse
        // than a tool that says it does not work, so this reports the three
        // measured truths instead of the convenient story.
        browser_playback: {
          possible_without_installing: false,
          verdict: 'No verified browser route to a recorded segment exists on this install. Do not promise one.',
          measured_2026_10_02: {
            'ISAPI (this tool)': 'No HLS exists at all: zero m3u8/HLS in every official manual. playback_uri is RTSP and stays RTSP.',
            'gateway HLS, LIVE': 'WORKS. curl to the live.m3u8 returns 200 with Access-Control-Allow-Origin: *. hc_view_camera serves a player for it.',
            'gateway HLS, RECORDED': 'BROKEN HERE. hc_video_playback_urls protocol:"hls" returns an m3u8 that answers 404 (Server: Media, empty body), and the SAME cached URL for different windows, so it is a gateway defect in this install, not an MCP one. Its "list" field is still correct: segments, sizes and times match the NVR.',
            'go2rtc bridge, LIVE': 'WORKS. /Streaming/channels/<n> negotiates media through go2rtc with no errors.',
            'go2rtc bridge, RECORDED': 'FAILS ON THIS FIRMWARE (V4.90.310). /Streaming/tracks/<n> loops "size 1400 < 2564: RTP header size insufficient for extension" and delivers no media. Not a network problem, and not the H.265 codec: the live stream is H.265 too and it negotiates fine.',
          },
          what_to_do: [
            'To see what happened in a window, use the segments above as evidence and the event tools for the alarm itself; this is what the tool is for.',
            'If the camera is in the gateway, hc_video_playback_urls still returns the correct segment list, sizes and times even though its m3u8 404s. Report that list and say the stream is unavailable, do not hand over a dead URL as if it worked.',
            'Downloading the segment needs a native player (VLC, ffmpeg, VSPlayer) or the recorder client; there is no verified browser path on this install.',
          ],
          full_detail: 'docs/GUIA-VISIONADO.md, and servers/hikcentral-mcp/LIMITACIONES.md sections 13 and 14.',
        },
        no_event_log_note: 'ISAPI stores no event history (the /ISAPI/Event chapter is push and streaming only), so this video search is how an incident gets reconstructed: ask for the window, not the alarm.',
      };
    }
    // ISAPI chapter 12, "Receive Alarm/Event in Arming Mode": the platform asks
    // the device for the alarm stream with a plain GET and the device answers
    // with a never-ending multipart stream. That is what makes LAN integrations
    // viable: the device is polled, so the integrator never has to expose a
    // public endpoint (unlike the gateway's eventDest, which is push).
    case 'hd_event_capabilities': {
      infoBody.parse(args);
      return isapiGet(cfg, '/Event/notification/subscribeEventCap');
    }
    case 'hd_event_stream': {
      // Read-only: this is a subscription/GET, it does not reconfigure the
      // device. The budget is a hard cap so the tool always returns.
      const p = eventStreamBody.parse(args);
      const res = await isapiStream(cfg, '/Event/notification/alertStream', {
        budgetMs: p.budgetMs,
        maxParts: p.maxParts,
      });
      const events = res.parts.filter((x) => x.xml !== undefined || x.json !== undefined).map((x) => x.xml ?? x.json);
      return {
        events,
        returned: events.length,
        parts: res.parts.length,
        elapsedMs: res.elapsedMs,
        // The stream has no natural end, so "truncated" is the expected result
        // and must not be read as an error.
        truncated: res.truncated,
        hint: 'Arming Mode is a poll: this tool reads a short window. For continuous monitoring run it on an interval. Note: some terminals flush buffered events on connect, so check each event dateTime — old dates are backlog, not live arrivals.',
      };
    }
    // Listening Mode configuration (chapter 12.2): read-only view. Cheap, and
    // the only way to know whether the site relies on push instead of polling.
    case 'hd_event_http_hosts': {
      const p = httpHostsBody.parse(args);
      const raw = await isapiGet(cfg, '/Event/notification/httpHosts');
      const hosts = listOf(raw, 'HttpHostNotification').map(describeNotificationHost);
      const selected = p.id === undefined ? hosts : hosts.filter((h) => Number(h.id) === p.id);
      return {
        hosts: selected,
        total: hosts.length,
        configured: hosts.filter((h) => h.state === 'configured').length,
        hint: 'Listening Mode is push, so the device POSTs each alarm to `target`; that machine must be reachable from the device (a LAN/VPN address, never 127.0.0.1). Arming Mode (hd_event_stream) works without any of this.',
        note: 'Measured on a DS-7616NXI-K2/16P/VPro V4.90.310 (2026-10-01): GET httpHosts answers 200 with any account, but GET httpHosts/capabilities answers 403, so the machine-readable limits are unavailable on that firmware.',
      };
    }
    // Bounded receiver for the address the recorder ALREADY has. It reads the
    // slot instead of rewriting it on purpose: this tool must not mutate the
    // device, so pointing the recorder somewhere is still hd_event_http_set's
    // job (a write, with confirmed + dry_run).
    //
    // Why the port is not ours to pick: Listening Mode is push. The recorder
    // POSTs to `ipAddress:portNo` as stored on the device, so binding a random
    // free port would guarantee zero events. Read the slot, bind that port.
    case 'hd_event_watch': {
      const p = eventWatchBody.parse(args);
      const slot = await isapiGet(cfg, '/Event/notification/httpHosts');
      const host = listOf(slot, 'HttpHostNotification').find((h) => Number(h.id) === p.id);
      if (!host) {
        throw new Error(
          `No listening host with id ${p.id} on this device, so there is nothing to receive. Configure one with hd_event_http_set (dry_run:true prints the exact body) — pointing the recorder at a receiver is a write and stays outside this tool.`,
        );
      }
      const described = describeNotificationHost(host);
      const port = Number(host.portNo);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Listening host ${p.id} has no usable portNo (got ${JSON.stringify(host.portNo)}); cannot bind what the recorder will not POST to.`);
      }
      // The silent failure #1 of push mode: the slot points at an address that
      // is not this machine, so the device POSTs into the void and the wait
      // times out with nothing to show. Detected BEFORE waiting, but only as
      // a diagnosis now: it no longer blocks the receiver.
      const localIps = localAddresses();
      const target = String(host.ipAddress ?? '');
      const targetReachable = target === '' ? null : localIps.includes(target);
      // Push needs the bind on 0.0.0.0 (see eventReceiver), so the security
      // limit is the source filter: only the recorder's own IPs may POST,
      // unless any_source relaxes it. Resolved BEFORE opening the socket: a
      // name that does not resolve with any_source:false never listens.
      let allowedSources: string[] | null;
      if (p.any_source) {
        allowedSources = null;
      } else {
        try {
          const found = await lookup(cfg.host, { all: true });
          allowedSources = [...new Set(found.map((a) => a.address))];
        } catch {
          throw new Error(
            `Cannot resolve the recorder host ${cfg.host}, so the source filter has nothing to allow. Pass any_source:true to listen without filtering (any host on the LAN may POST), or fix the profile host. The socket was not opened.`,
          );
        }
      }
      let result;
      try {
        result = await receiveEvents({
          port,
          budgetMs: p.budgetMs,
          maxEvents: p.maxEvents,
          allowedSources,
          maxBodyBytes: 1024 * 1024,
          totalBytesCap: 10 * 1024 * 1024,
          perMinute: 30,
          requestTimeoutMs: 10_000,
          drainMs: 2000,
        });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') {
          throw new Error(
            `Port ${port} is already in use, so the receiver could not start. That is the port this recorder POSTs to (slot ${p.id}: ${described.target}). Stop whatever holds it — usually a running pnpm listen-events — or point the recorder elsewhere with hd_event_http_set.`,
          );
        }
        throw e;
      }
      const events = result.events;
      return {
        listening: { id: p.id, port, target: described.target, state: described.state },
        listened_ms: result.listenedMs,
        source_filter: p.any_source ? 'any' : 'recorder',
        allowed_sources: allowedSources,
        local_addresses: localIps,
        target_is_this_machine: targetReachable,
        stopped_reason: result.stoppedReason,
        rejected: result.rejected,
        events_received: events.length,
        bytes_received: result.bytes,
        events,
        ...(events.length === 0 ? {
          finding: 'No POST arrived within the budget.',
          next_steps: targetReachable === false ? [
            `The recorder POSTs to ${target}, which is not an address of this machine (${localIps.join(', ')}). That is the silent failure of push mode: fix the slot with hd_event_http_set (LAN/VPN address, never 127.0.0.1) and retry.`,
            'If the address is right, the device may still not reach it: host firewall on that port, different VLAN, no route.',
            'No trigger may be linked: hd_event_trigger_set binds a trigger to the listening host, otherwise the device has nothing to send.',
            'A longer budgetMs cannot fix a link that is down; it only helps when events ARE being sent.',
          ] : [
            'The link is up but nothing triggered: link a trigger with hd_event_trigger_set, or check hd_event_capabilities for what this unit reports.',
            'The device may have had nothing to report in that window; retry with a longer budgetMs.',
          ],
        } : {}),
        note: 'Bounded receiver: it closed when the budget expired or maxEvents arrived. It never rewrote the recorder config — pointing it somewhere is hd_event_http_set (a write).',
        pictures_note: 'Alarm snapshots are counted, not returned as bytes. For the JPEG run pnpm listen-events --save-images.',
      };
    }
    // POST <ID>/test asks the device to send one notification to the host it is
    // already configured with. It changes no device state, and it is the only
    // way to prove the whole chain (config -> device -> network -> receiver)
    // instead of assuming it works because the PUT returned 200.
    case 'hd_event_http_test': {
      const p = httpHostTestBody.parse(args);
      const path = `/Event/notification/httpHosts/${p.id}/test`;
      const current = await isapiGet(cfg, '/Event/notification/httpHosts');
      const host = listOf(current, 'HttpHostNotification').find((h) => Number(h.id) === p.id);
      if (!host) {
        throw new Error(
          `No listening host with id ${p.id} on this device, so there is nothing to test. Configure one first with hd_event_http_set (dry_run:true prints the exact body) and start the receiver with pnpm listen-events.`,
        );
      }
      try {
        const result = await isapiPost(cfg, path, host);
        return {
          id: p.id,
          target: describeNotificationHost(host).target,
          result,
          hint: 'The device was asked to send one test notification. If nothing shows up in the receiver, the device could not reach it: check the address (LAN, not 127.0.0.1), the host firewall, and that both are on the same network.',
        };
      } catch (e) {
        // Same measured-shape wording as hd_event_subscribe: a 403 on this
        // firmware's /Event/notification writes is a unit limitation, not a
        // credentials problem, and saying "permission denied" sends the reader
        // after the wrong thing.
        if (e instanceof HcError && e.code === 'FORBIDDEN') {
          throw new HcError(
            'FORBIDDEN',
            `This recorder refused the listening-host test (HTTP 403) on ${path}. Measured on a DS-7616NXI-K2/16P/VPro, V4.90.310 (2026-10-01) with both the operator-level account (lab-ro, 10/12 reads) and the Administrator account (admin, 12/12): the test endpoint is closed on this unit regardless of account, so use a real alarm for the end-to-end proof instead. Reading the config still works (hd_event_http_hosts), and Arming Mode is unaffected (hd_event_stream + hd_event_capabilities).`,
          );
        }
        throw e;
      }
    }
    // The composed answer to "is this site OK?". Every endpoint above answers one
    // narrow question; an integrator (or an agent) otherwise has to call four of
    // them and correlate by hand, which is exactly the part that goes wrong.
    //
    // Three rules this tool must not break:
    //   1. Never hide a partial failure. A 403 on the disk resource is reported
    //      as `degraded` plus a critical finding, never as "no disks found" —
    //      those two mean opposite things to whoever reads the report.
    //   2. `online` is a string, and an absent `online` is `unknown`, not
    //      `offline` (see channelState).
    //   3. Read-only. It composes GETs and never changes device state.
    case 'hd_site_health': {
      const p = healthBody.parse(args);
      const findings: Finding[] = [];
      const degraded: { endpoint: string; error: string }[] = [];

      const [infoRaw, hddRaw, chanRaw, mountRaw] = await Promise.allSettled([
        isapiGet(cfg, '/System/deviceInfo'),
        isapiGet(cfg, '/ContentMgmt/Storage/hdd'),
        isapiGet(cfg, '/ContentMgmt/InputProxy/channels/status'),
        isapiGet(cfg, '/ContentMgmt/record/storageMounts'),
      ]);
      const info = asRecord(collect(infoRaw, '/System/deviceInfo', degraded));
      const hdd = collect(hddRaw, '/ContentMgmt/Storage/hdd', degraded);
      const chan = collect(chanRaw, '/ContentMgmt/InputProxy/channels/status', degraded);
      const mount = collect(mountRaw, '/ContentMgmt/record/storageMounts', degraded);

      // --- disks: the reason this server exists (local disks are invisible to
      // --- the gateway's OpenAPI, so nobody else can raise this alarm).
      let worstUsed = 0;
      const disks = listOf(hdd, 'hdd').map(deriveDisks);
      if (hdd === null) {
        findings.push({
          severity: 'critical',
          code: 'STORAGE_UNREPORTED',
          message: 'Could not read disk state from the recorder: the endpoint failed (often a 403, which on this firmware means insufficient privileges, not missing data). Treat storage as UNKNOWN, not as "no disks".',
          drill_into: 'hd_storage_checks',
          endpoints: degraded.map((d) => d.endpoint),
        });
      } else if (!disks.length) {
        findings.push({
          severity: 'critical',
          code: 'NO_DISKS',
          message: 'Recorder reports zero disks. Either it is diskless/RAID-only, or every disk is undetected. Nothing is being recorded.',
          drill_into: 'hd_storage_checks',
        });
      }
      for (const d of disks) {
        const id = d.id as number | undefined;
        const used = typeof d.usedPercent === 'number' ? (d.usedPercent as number) : undefined;
        const diskStatus = d.status as string | undefined;
        if (diskStatus !== undefined && String(diskStatus).toLowerCase() !== 'ok') {
          findings.push({
            severity: 'critical',
            code: 'DISK_HEALTH',
            message: `Disk ${String(d.hddName ?? id ?? '?')} reports status "${String(diskStatus)}" instead of "ok".`,
            drill_into: 'hd_smart_test',
            disk_id: id,
            disk_status: diskStatus,
          });
        }
        if (used !== undefined) {
          worstUsed = Math.max(worstUsed, used);
          if (used >= p.diskCriticalPercent) {
            findings.push({
              severity: 'critical',
              code: 'DISK_FULL',
              message: `Disk ${String(d.hddName ?? id ?? '?')} is ${used}% full (critical threshold ${p.diskCriticalPercent}%). Recording will fail or wrap early.`,
              drill_into: 'hd_storage_mounts',
              disk_id: id,
              usedPercent: used,
            });
          } else if (used >= p.diskWarnPercent) {
            findings.push({
              severity: 'warning',
              code: 'DISK_USAGE',
              message: `Disk ${String(d.hddName ?? id ?? '?')} is ${used}% full (warning threshold ${p.diskWarnPercent}%).`,
              drill_into: 'hd_storage_mounts',
              disk_id: id,
              usedPercent: used,
            });
          }
        }
      }

      // --- mounts: a disk can be healthy and still not be written to.
      if (mount !== null && !listOf(mount, 'Mount').length) {
        findings.push({
          severity: 'warning',
          code: 'NO_STORAGE_MOUNTS',
          message: 'No storage mounts reported: the recorder has nowhere to write video. Check the disk is initialised and mounted.',
          drill_into: 'hd_record_tracks',
        });
      }

      // --- channels: `online` only exists on the /status resource.
      const channels = listOf(chan, 'InputProxyChannelStatus').map((c) => describeChannel(c));
      const online = channels.filter((c) => c.state === 'online');
      const offline = channels.filter((c) => c.state === 'offline');
      const unknown = channels.filter((c) => c.state === 'unknown');
      if (chan === null) {
        findings.push({
          severity: 'critical',
          code: 'CHANNEL_STATUS_UNREPORTED',
          message: 'Could not read per-channel status. Camera reachability is UNKNOWN for this call, not "all offline".',
          drill_into: 'hd_channel_status',
          endpoints: degraded.map((d) => d.endpoint),
        });
      } else if (!channels.length) {
        findings.push({
          severity: 'warning',
          code: 'NO_CHANNELS',
          message: 'Recorder reports no input channels.',
          drill_into: 'hd_input_channels',
        });
      }
      if (offline.length) {
        findings.push({
          severity: online.length ? 'warning' : 'critical',
          code: 'CAMERAS_OFFLINE',
          message: `${offline.length} of ${channels.length} channels offline (${online.length} online).`,
          drill_into: 'hd_channel_status',
          offline_channels: offline.map((c) => ({ id: c.id, ip: c.ip, managePort: c.managePort, detect: c.detect, advice: c.advice })),
        });
      }
      if (unknown.length) {
        findings.push({
          severity: 'info',
          code: 'CHANNEL_STATE_UNKNOWN',
          message: `${unknown.length} channel(s) did not report an "online" field. Treated as unknown, NOT as offline: do not report these as down.`,
          drill_into: 'hd_channel_status',
          channel_ids: unknown.map((c) => c.id),
        });
      }

      // --- optional alarm window (Arming Mode poll).
      let eventTypes: string[] = [];
      if (p.includeEvents) {
        try {
          const res = await isapiStream(cfg, '/Event/notification/alertStream', { budgetMs: p.eventBudgetMs, maxParts: 20 });
          for (const part of res.parts) {
            const t = (part.xml as Record<string, unknown> | undefined)?.eventType;
            if (typeof t === 'string') eventTypes.push(t);
          }
          eventTypes = [...new Set(eventTypes)];
          if (eventTypes.length) {
            findings.push({
              severity: eventTypes.some((t) => URGENT_EVENT.test(t)) ? 'warning' : 'info',
              code: 'ACTIVE_EVENTS',
              message: `${eventTypes.length} event type(s) arrived in a ${p.eventBudgetMs}ms window: ${eventTypes.join(', ')}.`,
              drill_into: 'hd_event_stream',
              eventTypes,
            });
          }
        } catch (e) {
          degraded.push({ endpoint: '/Event/notification/alertStream', error: (e as Error).message });
          // Same rule as every other endpoint here: a failure the caller asked
          // for must surface as a finding, not only as a note in `degraded`. A
          // 403 on a limited account is the single most likely reason, and
          // silently returning "no events" would be a lie the agent repeats.
          findings.push({
            severity: 'warning',
            code: 'EVENT_STREAM_UNREPORTED',
            message: `The alarm stream was requested but the device refused it: ${(e as Error).message}`,
            drill_into: 'hd_event_stream',
          });
        }
      }

      const status = findings.some((f) => f.severity === 'critical')
        ? 'critical'
        : findings.some((f) => f.severity === 'warning')
          ? 'warning'
          : 'ok';

      return {
        status,
        summary: [
          `${online.length}/${channels.length} camaras en linea`,
          disks.length ? `${disks.length} disco(s), el mas lleno al ${worstUsed}%` : 'discos sin reportar',
          degraded.length ? `${degraded.length} endpoint(s) fallaron` : null,
        ]
          .filter(Boolean)
          .join('; '),
        device: info
          ? { name: info.deviceName, model: info.model, serial: info.serialNumber ?? info.shortSerialNumber, firmware: info.firmwareVersion }
          : null,
        host: cfg.host,
        profile: cfg.name ?? 'default',
        // Sorted worst-first so a reader looking at the top sees what matters.
        findings: findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]),
        channels: { total: channels.length, online: online.length, offline: offline.length, unknown: unknown.length, detail: channels },
        disks: { total: disks.length, worstUsedPercent: worstUsed, detail: disks },
        degraded,
        events: p.includeEvents ? { windowMs: p.eventBudgetMs, types: eventTypes } : null,
        hint: 'Read-only. Every finding names the tool that drills into it. Alarms are opt-in (includeEvents) because Arming Mode is a poll.',
      };
    }
    // Chapter 12.2 step 2: point the device at an HTTP server we run. This
    // REPLACES the whole list of listening hosts (that is what PUT means here),
    // which is the documented flow and keeps the result predictable, but it
    // also means a site that already pushes alarms somewhere gets that config
    // replaced: hence the double gate and dry_run by default.
    case 'hd_event_http_set': {
      const p = httpHostSetBody.parse(args);
      const path = '/Event/notification/httpHosts';
      const xml = httpHostXml({
        id: p.id,
        url: p.url,
        protocolType: p.protocolType,
        parameterFormatType: p.parameterFormatType,
        ipAddress: p.ipAddress,
        host: p.host,
        port: p.port,
        channels: p.channels,
        uploadImagesDataType: p.uploadImagesDataType,
      });
      // Key shape copied from a live GET (2026-10-01): this firmware answers
      // {"HttpHostNotification":{...}} and collapses the list wrapper when there
      // is a single entry. The write mirrors the manual (§16.2.156/158) as XML:
      // the same document sent as JSON answers HTTP 400 on V4.90.310.
      const address = `${p.ipAddress ?? p.host}:${p.port}${p.url}`;
      if (!p.confirmed) {
        throw new Error(
          'Refused: retry with confirmed:true after explicit user approval. This replaces the recorder\'s whole list of listening hosts, so any alarm push the site already relies on would be replaced by this one.',
        );
      }
      if (p.dry_run) {
        return {
          dry_run: true,
          path,
          method: 'PUT',
          body: xml,
          address,
          note: 'Nothing was sent. The XML shown is the exact document that would go to the recorder, which will POST each alarm to address; that machine must be reachable from the device (LAN/VPN, never 127.0.0.1). Verify afterwards with hd_event_http_hosts and then hd_event_http_test while pnpm listen-events is running.',
        };
      }
      try {
        return await isapiPut(cfg, path, xml);
      } catch (e) {
        if (e instanceof HcError && e.code === 'FORBIDDEN') {
          throw new HcError(
            'FORBIDDEN',
            `This recorder refused to configure a listening host (HTTP 403) on ${path}. Measured on a DS-7616NXI-K2/16P/VPro, V4.90.310 (2026-10-01): GET on the same path is allowed (even for a Guest account) while capabilities and the writes are refused, so this is a firmware/account limitation of the unit rather than a wrong password. Alarms stay readable without it: hd_event_stream (Arming Mode) + hd_event_capabilities.`,
          );
        }
        throw e;
      }
    }
    // Configuring the linkage of a trigger changes device state (it decides
    // which actions fire on the next alarm), so it is a write with the double
    // gate. The read-before-write is load-bearing: PUT replaces the whole
    // trigger, and sending only the new notification would silently drop the
    // linkage the site already relies on (e.g. record).
    case 'hd_event_trigger_set': {
      const p = eventTriggerSetBody.parse(args);
      const path = `/Event/triggers/${p.triggerId}`;
      const current = asRecord(await isapiGet(cfg, path));
      if (!current || typeof current.id !== 'string' || typeof current.eventType !== 'string') {
        throw new Error(
          `No trigger ${p.triggerId} on this device (GET ${path} did not return a trigger document), so there is nothing to link. List the trigger ids first: they look like VMD-8, IO-1, videoloss-8.`,
        );
      }
      const kept = listOf(current.EventTriggerNotificationList, 'EventTriggerNotification');
      const haveIds = new Set(kept.map((n) => String(n.id ?? '')));
      const fresh = p.notifications.filter((n) => !haveIds.has(n.id));
      const merged = [
        ...kept.map((n) =>
          triggerNotificationXml({
            id: String(n.id ?? ''),
            notificationMethod: String(n.notificationMethod ?? ''),
            dynVideoInputID: n.dynVideoInputID !== undefined ? Number(n.dynVideoInputID) : undefined,
            videoInputID: n.videoInputID !== undefined ? Number(n.videoInputID) : undefined,
            outputIOPortID: n.outputIOPortID !== undefined ? Number(n.outputIOPortID) : undefined,
            dynOutputIOPortID: n.dynOutputIOPortID !== undefined ? Number(n.dynOutputIOPortID) : undefined,
          }),
        ),
        ...fresh.map((n) => triggerNotificationXml(n)),
      ];
      const xml = eventTriggerXml(
        {
          id: String(current.id),
          eventType: String(current.eventType),
          dynVideoInputChannelID: current.dynVideoInputChannelID,
          videoInputChannelID: current.videoInputChannelID,
          intervalBetweenEvents: current.intervalBetweenEvents,
        },
        merged,
      );
      if (!p.confirmed) {
        throw new Error(
          'Refused: retry with confirmed:true after explicit user approval. This changes which actions fire on the next alarm of this trigger.',
        );
      }
      if (p.dry_run) {
        return {
          dry_run: true,
          path,
          method: 'PUT',
          triggerId: p.triggerId,
          kept: kept.map((n) => n.id),
          added: fresh.map((n) => n.id),
          skipped: p.notifications.filter((n) => haveIds.has(n.id)).map((n) => n.id),
          body: xml,
          note: 'Nothing was sent. The XML shown is the exact document that would go to the recorder, with the existing linkage kept and only the listed notifications added.',
        };
      }
      try {
        return await isapiPut(cfg, path, xml);
      } catch (e) {
        if (e instanceof HcError && e.code === 'FORBIDDEN') {
          throw new HcError(
            'FORBIDDEN',
            `This recorder refused the trigger write (HTTP 403) on ${path}. A wrong password answers 401, not 403, so this reads as a firmware limitation rather than a broken tool.`,
          );
        }
        throw e;
      }
    }
    // ---- Access control reads (ACS terminal / intercom, not the NVR) ----
    // AcsCfg carries the door configuration; the door list shape varies by
    // model, so extraction is best-effort and the raw subtree rides along
    // capped. A 400/404 here means "this is not an ACS terminal" (e.g. an NVR
    // profile), not broken credentials: 401 is the credential answer.
    case 'hd_acs_doors': {
      infoBody.parse(args);
      let raw: unknown;
      try {
        raw = await isapiGet(cfg, '/AccessControl/AcsCfg?format=json');
      } catch (e) {
        throw acsWrongDevice(e, 'GET /AccessControl/AcsCfg?format=json');
      }
      const root = asRecord(raw);
      const acsCfg = asRecord(root?.AcsCfg) ?? root ?? {};
      const doors = extractAcsDoors(acsCfg);
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        doors_total: doors.length,
        doors,
        acs_cfg: capPayload(acsCfg),
        ...(doors.length
          ? {}
          : { shape_note: 'No door list found under the known AcsCfg shapes; read acs_cfg for this model and narrow with hd_isapi_call.' }),
        note: 'ACS shapes vary by terminal model. Verified live 2026-10-05 on a DS-K1T342MFWX-E1 (this model returns no door list: doors=[] with acs_cfg to read).',
      };
    }
    // Live door/reader state. On the DS-K1T342MFWX-E1 (acs1, measured
    // 2026-10-06) hd_acs_doors returns doors=[] because AcsCfg carries no door
    // list on this model — the state that matters (lock, magnetic, online)
    // lives here instead. Best-effort flatten: unknown shapes ride in
    // work_status capped, never invented.
    case 'hd_acs_workstatus': {
      infoBody.parse(args);
      let raw: unknown;
      try {
        raw = await isapiGet(cfg, '/AccessControl/AcsWorkStatus?format=json');
      } catch (e) {
        throw acsWrongDevice(e, 'GET /AccessControl/AcsWorkStatus?format=json');
      }
      const root = asRecord(raw);
      const st = asRecord(root?.AcsWorkStatus) ?? root ?? {};
      const pick = (...keys: string[]): unknown => {
        for (const k of keys) if (st[k] !== undefined) return st[k];
        return null;
      };
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        door_lock: pick('doorLock', 'doorLockStatus'),
        door_status: pick('doorStatus'),
        magnetic_status: pick('magneticStatus', 'magnetic'),
        // Measured live 2026-10-21 (acs1): the key is cardReaderOnlineStatus
        // (an array). The old names (readerOnline / readerOnlineStatus) do not
        // exist on this terminal, so reader_online was always null.
        reader_online: pick('cardReaderOnlineStatus', 'readerOnlineStatus', 'readerOnline'),
        reader_anti_dismantle: pick('cardReaderAntiDismantleStatus'),
        card_num: pick('cardNum'),
        door_online: pick('doorOnline', 'doorOnlineStatus'),
        sip_status: pick('sipStatus'),
        voip_status: pick('voipStatus'),
        interfaces: pick('InterfaceStatusList'),
        work_status: capPayload(st),
        note: 'Verified live 2026-10-06 on a DS-K1T342MFWX-E1 and re-measured 2026-10-21: this is the door state source on models where hd_acs_doors returns doors=[].',
      };
    }
    // History search on the terminal itself. Unlike the NVR (no event log at
    // all), ACS terminals keep access records retrievable with AcsEventCond —
    // but not every model supports it, and history has no temperature/mask
    // data on current firmware (corpus: Person-Based Access Control guide).
    case 'hd_acs_events': {
      const p = acsEventsBody.parse(args);
      const cond: Record<string, unknown> = {
        searchID: crypto.randomUUID(),
        searchResultPosition: p.offset,
        maxResults: p.maxResults,
        major: p.major,
        minor: p.minor,
      };
      if (p.startTime !== undefined) cond.startTime = p.startTime;
      if (p.endTime !== undefined) cond.endTime = p.endTime;
      if (p.doorNo !== undefined) cond.doorNo = p.doorNo;
      if (p.employeeNo !== undefined) cond.employeeNoString = p.employeeNo;
      if (p.cardNo !== undefined) cond.cardNo = p.cardNo;
      let raw: unknown;
      try {
        raw = await isapiPost(cfg, '/AccessControl/AcsEvent?format=json', { AcsEventCond: cond });
      } catch (e) {
        throw acsWrongDevice(e, 'POST /AccessControl/AcsEvent?format=json');
      }
      const root = asRecord(raw);
      const ev = asRecord(root?.AcsEvent);
      if (!ev) throw new HcError('PARSE', 'The terminal answered AcsEvent with something that is not a JSON_AcsEvent document.');
      // Measured live 2026-10-05 on a face terminal (acs1): responseStatusStrg
      // MORE is not a refusal, it is pagination ("this page plus more
      // waiting"). Only anything outside OK/MORE/NO MATCH is a real refusal.
      const strg = String(ev.responseStatusStrg ?? 'OK');
      if (strg !== 'OK' && strg !== 'MORE' && strg !== 'NO MATCH') {
        throw new HcError('DEVICE', `The terminal refused the event search: responseStatusStrg ${strg}.`);
      }
      const total = typeof ev.totalMatches === 'number' ? ev.totalMatches : typeof ev.numOfMatches === 'number' ? ev.numOfMatches : 0;
      const items = listOf(ev, 'InfoList');
      const flat = items.length === 1 && !isAcsEventItem(items[0]) ? listOf(items[0], 'Info') : items;
      const events = (flat.length ? flat : items).filter(isAcsEventItem).map((it) => ({
        time: typeof it.time === 'string' ? it.time : null,
        major: it.major ?? null,
        minor: it.minor ?? null,
        door_no: it.doorNo ?? null,
        card_no: typeof it.cardNo === 'string' && it.cardNo !== '' ? it.cardNo : null,
        employee_no: typeof it.employeeNoString === 'string' && it.employeeNoString !== '' ? it.employeeNoString : null,
        name: typeof it.name === 'string' && it.name !== '' ? it.name : null,
        type: it.type ?? null,
        serial_no: it.serialNo ?? null,
      }));
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        requested_window: p.startTime !== undefined ? { start: p.startTime, end: p.endTime } : null,
        total_matches: total,
        returned: events.length,
        has_more: p.offset + events.length < total,
        next_offset: p.offset + events.length < total ? p.offset + events.length : null,
        events,
        ...(total === 0
          ? {
              finding: 'No access event matches that search.',
              next_steps: [
                'Widen the window or drop the filters (doorNo/employeeNo/cardNo/major/minor).',
                'An auth attempt that never completed leaves no event: a terminal stuck on "adjust face position" never matched, so there is nothing to find yet.',
                'This terminal model keeps a wrong clock with no NTP (measured -12h on 2026-10-05): compare dateTime values with care, not wall-clock time.',
                'Not every terminal model keeps history: a 400/403/404 on this route reads as unsupported model, not missing events.',
                'For live arrivals use hd_event_stream (Arming Mode) instead of history.',
              ],
            }
          : {}),
      };
    }
    // Person search on the terminal. Missing/NULL employeeNo = list everybody
    // (documented "search all", corpus §"How to search one/all person").
    case 'hd_acs_users': {
      const p = acsUsersBody.parse(args);
      if (p.action !== 'list') {
        if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Editing or deleting a person changes who can open the door.');
        if (cfg.readOnly) throw new Error('Refused: server runs with HIKDEVICE_READONLY=1 and this write is disabled.');
        if (!p.employeeNo) throw new Error('employeeNo is required to modify or delete a person.');
        if (p.action === 'delete') {
          // PUT /AccessControl/UserInfo/Delete with {UserInfoDelCond:
          // {EmployeeNoList:[{employeeNo}]}} (corpus: "ISAPI Control de
          // Acceso" Postman collection).
          const path = '/AccessControl/UserInfo/Delete?format=json';
          const body = { UserInfoDelCond: { EmployeeNoList: [{ employeeNo: p.employeeNo }] } };
          if (p.dry_run) return { dry_run: true, path, method: 'PUT', body };
          let raw: unknown;
          try {
            raw = await isapiPut(cfg, path, body);
          } catch (e) {
            throw acsWrongDevice(e, `PUT ${path}`);
          }
          const { ok, status } = acsStatus(raw);
          return {
            device: cfg.name ?? cfg.host,
            verified_live: true,
            action: p.action,
            employee_no: p.employeeNo,
            applied: ok,
            status,
            body_sent: body,
            raw: capPayload(raw),
            next_steps: ok ? ['The person is gone from the terminal: their cards, fingerprints and faces go with them.'] : ['The terminal refused the deletion. Read the ResponseStatus verbatim.'],
          };
        }
        // modify: there is no GET by id on this firmware (/AccessControl/
        // UserInfo/<id> answers 404), so the record is read back from the
        // search and only the requested fields are changed on top of it.
        const searchPath = '/AccessControl/UserInfo/Search?format=json';
        let current: Record<string, unknown>;
        try {
          const raw = await isapiPost(cfg, searchPath, {
            UserInfoSearchCond: {
              searchID: crypto.randomUUID(),
              searchResultPosition: 0,
              maxResults: 1,
              EmployeeNoList: [{ employeeNo: p.employeeNo }],
            },
          });
          const root = asRecord(raw) ?? {};
          const found = acsRoot(root, 'UserInfoSearch');
          const people = listOf(found.obj, 'UserInfo');
          if (!people.length) {
            throw new HcError('DEVICE', `No person with employeeNo ${p.employeeNo} on this terminal: nothing to modify.`);
          }
          current = people[0];
        } catch (e) {
          if (e instanceof HcError && e.code === 'DEVICE') throw e;
          throw acsWrongDevice(e, `POST ${searchPath}`);
        }
        const merged: Record<string, unknown> = { ...current };
        if (p.name !== undefined) merged.name = p.name;
        if (p.userType !== undefined) merged.userType = p.userType;
        if (p.doorRight !== undefined) merged.doorRight = p.doorRight;
        if (p.validEnable !== undefined) {
          const valid = asRecord(current.Valid) ?? {};
          if (!p.validEnable) {
            // Valid.enable=false means "permanent": no window needed.
            merged.Valid = { enable: false };
          } else {
            const begin = p.validBegin ?? (typeof valid.beginTime === 'string' ? valid.beginTime : undefined);
            const end = p.validEnd ?? (typeof valid.endTime === 'string' ? valid.endTime : undefined);
            if (!begin || !end) {
              throw new Error('validBegin and validEnd are required to enable the validity window (the terminal has no window of its own for this person).');
            }
            merged.Valid = { enable: true, beginTime: begin, endTime: end, timeType: valid.timeType ?? 'local' };
          }
        }
        if (p.planTemplateNo !== undefined) {
          const doors = String(merged.doorRight ?? '1')
            .split(',')
            .map((d) => d.trim())
            .filter((d) => d !== '');
          merged.RightPlan = doors.map((d) => ({ doorNo: Number(d) || d, planTemplateNo: p.planTemplateNo }));
        }
        const path = '/AccessControl/UserInfo/Modify?format=json';
        const body = { UserInfo: merged };
        if (p.dry_run) {
          return {
            dry_run: true,
            path,
            method: 'PUT',
            body: { UserInfo: { ...merged, password: merged.password ? '<kept, not shown>' : undefined, localPassword: merged.localPassword ? '<kept, not shown>' : undefined } },
            note: 'Read-modify-write: the record the terminal had (read through the search, there is no GET by id), with your fields on top.',
          };
        }
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, path, body);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${path}`);
        }
        const { ok, status } = acsStatus(raw);
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          action: p.action,
          employee_no: p.employeeNo,
          applied: ok,
          status,
          body_sent: { UserInfo: { ...merged, password: merged.password ? '<kept, not shown>' : undefined, localPassword: merged.localPassword ? '<kept, not shown>' : undefined } },
          raw: capPayload(raw),
          next_steps: ok ? ['Verify with hd_acs_users employeeNo (read).'] : ['The terminal refused the record. Read the ResponseStatus verbatim and send the exact body through hd_isapi_call (confirmed:true).'],
        };
      }
      const cond: Record<string, unknown> = {
        searchID: crypto.randomUUID(),
        searchResultPosition: p.offset,
        maxResults: p.maxResults,
      };
      if (p.employeeNo !== undefined) cond.EmployeeNoList = [{ employeeNo: p.employeeNo }];
      let raw: unknown;
      try {
        raw = await isapiPost(cfg, '/AccessControl/UserInfo/Search?format=json', { UserInfoSearchCond: cond });
      } catch (e) {
        throw acsWrongDevice(e, 'POST /AccessControl/UserInfo/Search?format=json');
      }
      const root = asRecord(raw);
      const search = asRecord(root?.UserInfoSearch) ?? root ?? {};
      // Same pagination vocabulary as hd_acs_events (measured 2026-10-05 on a
      // face terminal): MORE means "this page plus more waiting", NO MATCH
      // means zero rows. Only anything else is a real refusal.
      const ustrg = String(search.responseStatusStrg ?? 'OK');
      if (ustrg !== 'OK' && ustrg !== 'MORE' && ustrg !== 'NO MATCH') {
        throw new HcError('DEVICE', `The terminal refused the person search: responseStatusStrg ${ustrg}.`);
      }
      const total = typeof search.totalMatches === 'number' ? search.totalMatches : typeof search.numOfMatches === 'number' ? search.numOfMatches : 0;
      const users = listOf(search, 'UserInfo').map((u) => ({
        employee_no: u.employeeNo ?? null,
        name: typeof u.name === 'string' && u.name !== '' ? u.name : null,
        user_type: u.userType ?? null,
        door_right: u.doorRight ?? null,
        valid: u.Valid ?? null,
        num_of_card: typeof u.numOfCard === 'number' ? u.numOfCard : null,
        num_of_fp: typeof u.numOfFP === 'number' ? u.numOfFP : null,
        num_of_face: typeof u.numOfFace === 'number' ? u.numOfFace : null,
      }));
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        search_all: p.employeeNo === undefined,
        total_matches: total,
        returned: users.length,
        has_more: p.offset + users.length < total,
        next_offset: p.offset + users.length < total ? p.offset + users.length : null,
        users,
        cards_note: 'Cards live under a separate search (POST /AccessControl/CardInfo/Search?format=json via hd_isapi_call); faces/fingerprints under /Intelligent/FDLib via hd_isapi_call.',
        ...(total === 0
          ? {
              finding: p.employeeNo === undefined ? 'The terminal reports no enrolled persons.' : `No person with employeeNo ${p.employeeNo} on this terminal.`,
              next_steps: ['Check the alias: this may be the wrong terminal.', 'Enroll via hd_acs_user_add (confirmed:true) or PUT /AccessControl/UserInfo/SetUp?format=json via hd_isapi_call.'],
            }
          : {}),
      };
    }
    case 'hd_acs_user_add': {
      const p = acsUserAddBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Enrolling a person changes who can open the door.');
      const userInfo: Record<string, unknown> = {
        employeeNo: p.employeeNo,
        userType: p.userType,
        Valid: { enable: p.validEnable },
        doorRight: p.doorRight,
      };
      if (p.name !== undefined) userInfo.name = p.name;
      if (p.planTemplateNo !== undefined) userInfo.RightPlan = [{ doorNo: 1, planTemplateNo: p.planTemplateNo }];
      const path = '/AccessControl/UserInfo/SetUp?format=json';
      const body = { UserInfo: userInfo };
      if (p.dry_run) return { dry_run: true, path, method: 'PUT', body, note: 'Face/fingerprint capture stays on the terminal (FDLib): this only creates the person record.' };
      let raw: unknown;
      try {
        raw = await isapiPut(cfg, path, body);
      } catch (e) {
        throw acsWrongDevice(e, `PUT ${path}`);
      }
      const root = asRecord(raw);
      const status = asRecord(root?.ResponseStatus) ?? asRecord(root?.UserInfo) ?? root ?? {};
      const ok = /^(ok|success|1|true)$/i.test(String(status.statusString ?? status.statusCode ?? ''));
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        enrolled: ok,
        employee_no: p.employeeNo,
        name: p.name ?? null,
        permanent: !p.validEnable,
        status: { statusCode: status.statusCode ?? null, statusString: status.statusString ?? null },
        raw: capPayload(raw),
        next_steps: ok
          ? [`Verify with hd_acs_users employeeNo:"${p.employeeNo}".`, 'Capture face/fingerprint on the terminal itself (FDLib): the record alone cannot authenticate.']
          : ['The terminal did not confirm enrollment: read status/raw before retrying.'],
      };
    }
    // Remote door open, the actuator counterpart of hd_acs_user_add. Verified
    // live 2026-10-05 on a DS-K1T342MFWX-E1 (acs1): the exact XML below was
    // accepted, the response was {statusCode:1, statusString:"OK",
    // subStatusCode:"ok"} and the door physically opened. The body is fixed
    // (`cmd=open`); only the path carries the door number, so there is no user
    // input to escape. Same double gate as every other write, and `confirmed`
    // is required even for the dry_run (a preview must not be a free pass).
    case 'hd_acs_door_open': {
      const p = acsDoorOpenBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Opening a door lets someone through and cannot be undone.');
      const path = `/AccessControl/RemoteControl/door/${p.doorNo}`;
      const body = '<RemoteControlDoor version="2.0" xmlns="http://www.isapi.org/ver20"><cmd>open</cmd></RemoteControlDoor>';
      if (p.dry_run) return { dry_run: true, path, method: 'PUT', body, note: 'Nothing was sent. Really sending this fires the door relay once.' };
      let raw: unknown;
      try {
        raw = await isapiPut(cfg, path, body);
      } catch (e) {
        throw acsWrongDevice(e, `PUT ${path}`);
      }
      const root = asRecord(raw);
      const status = asRecord(root?.ResponseStatus) ?? root ?? {};
      const code = status.statusCode;
      const statusString = String(status.statusString ?? '');
      // Measured success is statusCode 1 (numeric here) with statusString OK.
      // Accept the string form too: user_add saw statusCode as the string '1'.
      const ok = (String(code) === '1') && /^(ok|success)$/i.test(statusString);
      if (!ok) {
        throw new HcError('DEVICE', `The terminal did not confirm the remote door open on PUT ${path}: statusCode ${code ?? 'absent'}, statusString ${statusString || 'absent'}, subStatusCode ${String(status.subStatusCode ?? 'absent')}. Raw: ${JSON.stringify(capPayload(raw))}`);
      }
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        opened: true,
        doorNo: p.doorNo,
        status: { statusCode: code ?? null, statusString: status.statusString ?? null, subStatusCode: status.subStatusCode ?? null },
        raw: capPayload(raw),
        next_steps: [
          'The relay fired: confirm the door physically. The terminal does not report door state back, so this cannot be verified over ISAPI.',
          'If it did not open, check the wiring and that this model exposes /AccessControl/RemoteControl (hd_acs_doors reports the configured doors).',
        ],
      };
    }
    // ACS capability matrix. Every other AccessControl route is conditional on
    // these flags: a terminal without isSupportUserRightPlanTemplate answers
    // 404/403 to the schedule routes, and the agent would read that as "this
    // site has no schedules" instead of "this model cannot do schedules".
    case 'hd_acs_capabilities': {
      infoBody.parse(args);
      const probe = async (path: string): Promise<{ ok: boolean; data?: unknown; error?: string }> => {
        try {
          return { ok: true, data: await isapiGet(cfg, path) };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      };
      const [acs, card, rights, acsCfg] = await Promise.all([
        probe('/AccessControl/capabilities?format=json'),
        probe('/AccessControl/CardInfo/capabilities?format=json'),
        probe('/AccessControl/UserRightPlanTemplate/capabilities?format=json'),
        probe('/AccessControl/AcsCfg/capabilities?format=json'),
      ]);
      // Measured live 2026-10-21 on a DS-K1T342MFWX-E1 (acs1): the terminal
      // answers /AccessControl/capabilities with a FLAT object carrying 121
      // isSupport* keys (values are the STRINGS "true"/"false"), plus
      // EmployeeNoInfo and FactoryReset. acsRoot without a key list falls into
      // the first object-valued child (EmployeeNoInfo), so every flag came back
      // null. Read the root directly, and still look one level down for the
      // firmwares that nest them under AccessControlCap.
      const support: Record<string, unknown> = {};
      if (acs.ok) {
        const root = asRecord(acs.data) ?? {};
        const collect = (src: Record<string, unknown>): void => {
          for (const [k, v] of Object.entries(src)) if (/^isSupport/i.test(k)) support[k] = v;
        };
        collect(root);
        for (const key of ['AccessControlCap', 'AccessControlCapabilities', 'capabilities']) {
          const nested = asRecord(root[key]);
          if (nested) collect(nested);
        }
      }
      const cardObj = card.ok ? acsRoot(card.data, 'CardInfoCap', 'CardInfo').obj : {};
      const rightsObj = rights.ok ? acsRoot(rights.data, 'UserRightPlanTemplate').obj : {};
      const cfgObj = acsCfg.ok ? acsRoot(acsCfg.data, 'AcsCfg').obj : {};
      // Attribute-flavoured bounds arrive as "@min"/"@max" when the answer was
      // XML and as min/max when it was JSON.
      const bound = (obj: Record<string, unknown>, key: string): Record<string, unknown> => {
        const node = asRecord(obj[key]);
        if (!node) return {};
        return { min: node['@min'] ?? node.min ?? null, max: node['@max'] ?? node.max ?? null };
      };
      const unavailable: { resource: string; error: string }[] = [];
      if (!acs.ok) unavailable.push({ resource: '/AccessControl/capabilities', error: acs.error ?? 'unknown' });
      if (!card.ok) unavailable.push({ resource: '/AccessControl/CardInfo/capabilities', error: card.error ?? 'unknown' });
      if (!rights.ok) unavailable.push({ resource: '/AccessControl/UserRightPlanTemplate/capabilities', error: rights.error ?? 'unknown' });
      if (!acsCfg.ok) unavailable.push({ resource: '/AccessControl/AcsCfg/capabilities', error: acsCfg.error ?? 'unknown' });
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        source: 'Measured live 2026-10-21 on a DS-K1T342MFWX-E1 (acs1): /AccessControl/capabilities answers a FLAT object with 121 isSupport* flags (values are the strings "true"/"false"). Schemas cross-checked against "ISAPI Face Recognition Terminals - Value Series" (corpus, ch. 10.x/14.x).',
        support,
        cards: {
          supported: acsBool(support.isSupportCardInfo),
          capture_supported: acsBool(support.isSupportCaptureCardInfo),
          functions: cardObj.supportFunction ?? null,
          max_record_num: cardObj.maxRecordNum ?? null,
          cards_per_person: cardObj.numberPerPerson ?? null,
          card_no_length: bound(cardObj, 'cardNo'),
          card_types: cardObj.cardType ?? null,
          can_delete: acsBool(cardObj.deleteCard),
          can_delete_all: acsBool(cardObj.deleteAllCard),
        },
        rights: {
          plan_template_supported: acsBool(support.isSupportUserRightPlanTemplate),
          week_plan_supported: acsBool(support.isSupportCardRightWeekPlanCfg),
          holiday_group_supported: acsBool(support.isSupportUserRightHolidayGroupCfg),
          holiday_plan_supported: acsBool(support.isSupportCardRightHolidayPlanCfg),
          template_no_range: bound(rightsObj, 'templateNo'),
        },
        thermal_stream_supported: acsBool(support.isSupportThermalStreamData),
        acs_cfg_fields: Object.keys(cfgObj),
        acs_cfg_door_status: cfgObj.doorStatus ?? null,
        acs_cfg_protocol: cfgObj.protocol ?? null,
        unavailable,
        next_steps: [
          'Every AccessControl route is conditional: check support/isSupport* before calling the route itself.',
          'hd_acs_rights scan:true lists the schedule ids that really exist (the terminal cannot create them).',
        ],
      };
    }
    // Rights and schedules: who may open, and when. Read plus configure of the
    // ids that already exist — the terminal cannot create templates, so the
    // contract is "here are the ids, configure these", not "here is a CRUD".
    case 'hd_acs_rights': {
      const p = acsRightsBody.parse(args);
      if (p.set) {
        if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Changing a schedule changes who can open the door.');
        if (cfg.readOnly) throw new Error('Refused: server runs with HIKDEVICE_READONLY=1 and this write is disabled.');
        // One resource per call. Each one is a different ISAPI document with a
        // different id and a different root node (measured live 2026-10-21).
        const targets = [
          { kind: 'planTemplate', resource: 'UserRightPlanTemplate', id: p.planTemplateNo, patch: p.set.planTemplate },
          { kind: 'weekPlan', resource: 'UserRightWeekPlanCfg', id: p.weekPlanNo, patch: p.set.weekPlan },
          { kind: 'holidayGroup', resource: 'UserRightHolidayGroupCfg', id: p.holidayGroupNo, patch: p.set.holidayGroup },
          { kind: 'holidayPlan', resource: 'UserRightHolidayPlanCfg', id: p.holidayPlanNo, patch: p.set.holidayPlan },
        ].filter((t) => t.patch !== undefined);
        if (targets.length !== 1) {
          throw new Error('Configure one resource per call: pass set.planTemplate, set.weekPlan, set.holidayGroup or set.holidayPlan (only one) together with its id (planTemplateNo / weekPlanNo / holidayGroupNo / holidayPlanNo).');
        }
        const target = targets[0];
        const idArg = target.kind === 'planTemplate' ? 'planTemplateNo' : target.kind === 'weekPlan' ? 'weekPlanNo' : target.kind === 'holidayGroup' ? 'holidayGroupNo' : 'holidayPlanNo';
        const id = target.id;
        if (id === undefined) throw new Error(`Configuring a ${target.kind} needs its id: ${idArg}.`);
        const resource = target.resource;
        const path = `/AccessControl/${resource}/${id}?format=json`;
        const patch = target.patch ?? {};
        // Read-modify-write: the terminal replaces the whole resource, so a
        // partial PUT would silently drop the fields nobody mentioned. Same
        // reasoning as hd_event_trigger_set.
        let current: Record<string, unknown> = {};
        try {
          current = acsRoot(await isapiGet(cfg, path), resource).obj;
        } catch (e) {
          throw acsWrongDevice(e, `GET ${path}`);
        }
        const merged: Record<string, unknown> = { ...current };
        for (const [k, v] of Object.entries(patch)) {
          if (v !== undefined) merged[k] = v;
        }
        const body = { [resource]: merged };
        if (p.dry_run) return { dry_run: true, path, method: 'PUT', body, note: 'Nothing was sent. The body is the current config with your fields merged in.' };
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, path, body);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${path}`);
        }
        const { ok, status } = acsStatus(raw);
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          configured: ok,
          resource,
          id,
          merged_fields: Object.keys(patch),
          status,
          raw: capPayload(raw),
          next_steps: ok
            ? ['Verify with hd_acs_rights (no set) for the same id.', 'A schedule change only matters if a person references it: check hd_acs_users planTemplateNo.']
            : ['The terminal did not confirm: read status/raw before retrying.'],
        };
      }
      // Read path
      const read = async (path: string, resource: string): Promise<{ ok: boolean; data?: unknown; error?: string }> => {
        try {
          return { ok: true, data: acsRoot(await isapiGet(cfg, path), resource).obj };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      };
      let templateRange: Record<string, unknown> = {};
      try {
        const caps = acsRoot(await isapiGet(cfg, '/AccessControl/UserRightPlanTemplate/capabilities?format=json'), 'UserRightPlanTemplate').obj;
        const node = asRecord(caps.templateNo);
        templateRange = { min: node?.['@min'] ?? node?.min ?? null, max: node?.['@max'] ?? node?.max ?? null };
      } catch {
        templateRange = {};
      }
      const plan = p.planTemplateNo !== undefined ? await read(`/AccessControl/UserRightPlanTemplate/${p.planTemplateNo}?format=json`, 'UserRightPlanTemplate') : null;
      const week = p.weekPlanNo !== undefined ? await read(`/AccessControl/UserRightWeekPlanCfg/${p.weekPlanNo}?format=json`, 'UserRightWeekPlanCfg') : null;
      const holiday = p.holidayGroupNo !== undefined ? await read(`/AccessControl/UserRightHolidayGroupCfg/${p.holidayGroupNo}?format=json`, 'UserRightHolidayGroupCfg') : null;
      const holidayPlan = p.holidayPlanNo !== undefined ? await read(`/AccessControl/UserRightHolidayPlanCfg/${p.holidayPlanNo}?format=json`, 'UserRightHolidayPlanCfg') : null;
      let scan: Record<string, unknown> | null = null;
      if (p.scan) {
        // Measured live 2026-10-21 on a DS-K1T342MFWX-E1 (acs1): the terminal
        // answers 200 with the DEFAULT template for EVERY id
        // ({enable:false,templateName:"",weekPlanNo:0,holidayGroupNo:""}), so
        // "answered" is not "exists". What separates a real schedule from a
        // default one is enable/templateName/weekPlanNo. The advertised range
        // is 1..1024, and sweeping all of it is 1024 round-trips (43 s) that
        // prove nothing, so the sweep is capped at scanMax ids.
        const max = Math.min(typeof templateRange.max === 'number' ? templateRange.max : 16, p.scanMax);
        const configured: number[] = [];
        const unconfigured: number[] = [];
        const not_readable: number[] = [];
        for (let id = 1; id <= max; id++) {
          try {
            const obj = acsRoot(await isapiGet(cfg, `/AccessControl/UserRightPlanTemplate/${id}?format=json`), 'UserRightPlanTemplate').obj;
            const name = typeof obj.templateName === 'string' ? obj.templateName.trim() : '';
            const weekPlan = Number(obj.weekPlanNo ?? 0);
            const isConfigured = acsBool(obj.enable) === true || name !== '' || weekPlan > 0;
            if (isConfigured) configured.push(id);
            else unconfigured.push(id);
          } catch {
            not_readable.push(id);
          }
        }
        scan = {
          checked: max,
          configured,
          unconfigured,
          not_readable,
          note: 'A 200 does not mean the id exists: this terminal answers 200 with a default template for every id (enable:false, templateName:"", weekPlanNo:0). "configured" is the honest answer, and only configured ids can be referred by a person.',
        };
      }
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        template_no_range: templateRange,
        plan_template: plan ? (plan.ok ? plan.data : { error: plan.error }) : null,
        week_plan: week ? (week.ok ? { week_plan_cfg: listOf(week.data, 'WeekPlanCfg') } : { error: week.error }) : null,
        holiday_group: holiday ? (holiday.ok ? holiday.data : { error: holiday.error }) : null,
        holiday_plan: holidayPlan ? (holidayPlan.ok ? { holiday_plan_cfg: listOf(holidayPlan.data, 'HolidayPlanCfg') } : { error: holidayPlan.error }) : null,
        scan,
        note: 'The terminal cannot create templates or groups (manual: "configuring schedule template ... is not supported"): only the ids that already exist can be read and configured.',
        next_steps: [
          'scan:true probes the advertised template ids and reports which ones carry a REAL configuration (the rest answer 200 with a default).',
          'Pass the ids you find to hd_acs_user_add planTemplateNo so the reference points at something real.',
          'holidayGroupNo is the SET of holidays; holidayPlanNo is the plan with the dates and the slots. They are two different resources.',
        ],
      };
    }
    // Mask and thermal policy. The thermal fields are spelled out in the Value
    // Series manual; the mask strategy carries three documented command values
    // but the key that holds them is the terminal's own, so it is discovered
    // from the current config instead of guessed.
    case 'hd_acs_policy': {
      const p = acsPolicyBody.parse(args);
      const maskPath = '/AccessControl/maskDetection?format=json';
      const cfgPath = '/AccessControl/AcsCfg?format=json';
      const wantMask = p.set?.maskEnable !== undefined || p.set?.maskStrategy !== undefined;
      // The thermal fields are NOT all prefixed with "thermal" in the manual
      // (highestThermalThreshold, lowestThermalThreshold, ...F are thresholds),
      // so the split is "mask fields vs the rest", not a string prefix.
      const thermalKeys = Object.keys(p.set ?? {}).filter((k) => k !== 'maskEnable' && k !== 'maskStrategy');
      const wantThermal = thermalKeys.length > 0;
      if (p.set) {
        if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Changing the mask or thermal policy changes who gets in.');
        if (cfg.readOnly) throw new Error('Refused: server runs with HIKDEVICE_READONLY=1 and this write is disabled.');
      }
      const applied: { resource: string; path: string; ok: boolean; status: Record<string, unknown>; body: unknown; error?: string }[] = [];
      if (wantMask) {
        let current: Record<string, unknown> = {};
        let key = 'maskDetection';
        try {
          const found = acsRoot(await isapiGet(cfg, maskPath), 'maskDetection', 'MaskDetection');
          key = found.key || key;
          current = found.obj;
        } catch (e) {
          throw acsWrongDevice(e, `GET ${maskPath}`);
        }
        const merged: Record<string, unknown> = { ...current };
        if (p.set?.maskEnable !== undefined) merged.enable = p.set.maskEnable;
        if (p.set?.maskStrategy !== undefined) {
          const strategyKey = acsStrategyKey(current) ?? 'strategy';
          merged[strategyKey] = p.set.maskStrategy;
        }
        const body = { [key]: merged };
        if (p.dry_run) {
          applied.push({ resource: 'maskDetection', path: maskPath, ok: true, status: {}, body });
        } else {
          let raw: unknown;
          try {
            raw = await isapiPut(cfg, maskPath, body);
          } catch (e) {
            throw acsWrongDevice(e, `PUT ${maskPath}`);
          }
          const { ok, status } = acsStatus(raw);
          applied.push({ resource: 'maskDetection', path: maskPath, ok, status, body });
        }
      }
      if (wantThermal) {
        let current: Record<string, unknown> = {};
        let key = 'AcsCfg';
        try {
          const found = acsRoot(await isapiGet(cfg, cfgPath), 'AcsCfg');
          key = found.key || key;
          current = found.obj;
        } catch (e) {
          throw acsWrongDevice(e, `GET ${cfgPath}`);
        }
        const merged: Record<string, unknown> = { ...current };
        const setObj = (p.set ?? {}) as Record<string, unknown>;
        for (const k of thermalKeys) {
          const v = setObj[k];
          if (v !== undefined) merged[k] = v;
        }
        const body = { [key]: merged };
        if (p.dry_run) {
          applied.push({ resource: 'AcsCfg', path: cfgPath, ok: true, status: {}, body });
        } else {
          let raw: unknown;
          try {
            raw = await isapiPut(cfg, cfgPath, body);
          } catch (e) {
            throw acsWrongDevice(e, `PUT ${cfgPath}`);
          }
          const { ok, status } = acsStatus(raw);
          applied.push({ resource: 'AcsCfg', path: cfgPath, ok, status, body });
        }
      }
      if (p.set) {
        return {
          device: cfg.name ?? cfg.host,
          verified_live: false,
          dry_run: p.dry_run,
          applied,
          note: 'Read-modify-write: the body is the terminal\'s current config with your fields on top, so nothing else is dropped.',
          next_steps: p.dry_run
            ? ['Nothing was sent. Re-run with dry_run:false to apply.']
            : ['Verify with hd_acs_policy (read) and watch the terminal display.'],
        };
      }
      // Read path
      let mask: Record<string, unknown> = {};
      let maskError: string | null = null;
      try {
        const found = acsRoot(await isapiGet(cfg, maskPath), 'maskDetection', 'MaskDetection');
        const strategyKey = acsStrategyKey(found.obj);
        mask = {
          available: true,
          enable: acsBool(found.obj.enable),
          strategy: strategyKey ? found.obj[strategyKey] : null,
          strategy_field: strategyKey,
          raw: capPayload(found.obj),
        };
      } catch (e) {
        maskError = e instanceof Error ? e.message : String(e);
        mask = { available: false, error: maskError };
      }
      let acsCfg: Record<string, unknown> = {};
      let cfgError: string | null = null;
      try {
        acsCfg = acsRoot(await isapiGet(cfg, cfgPath), 'AcsCfg').obj;
      } catch (e) {
        cfgError = e instanceof Error ? e.message : String(e);
      }
      const pick = (...keys: string[]): unknown => {
        for (const k of keys) if (acsCfg[k] !== undefined) return acsCfg[k];
        return null;
      };
      return {
        device: cfg.name ?? cfg.host,
        verified_live: false,
        mask,
        thermal: {
          enabled: acsBool(pick('thermalEnabled')),
          highest_threshold: pick('highestThermalThreshold'),
          highest_threshold_f: pick('highestThermalThresholdF'),
          lowest_threshold: pick('lowestThermalThreshold'),
          lowest_threshold_f: pick('lowestThermalThresholdF'),
          compensation: pick('thermalCompensation'),
          door_enabled: acsBool(pick('thermalDoorEnabled')),
          mode: pick('thermalMode'),
          unit: pick('thermalUnit'),
          picture_enabled: acsBool(pick('thermalPictureEnabled')),
        },
        remote_check: {
          verify_mode: pick('remoteCheckVerifyMode'),
          note: 'With remote verification on, the terminal uploads events flagged remoteCheck:true and expects an answer on /AccessControl/remoteCheck (not exposed here yet).',
        },
        acs_cfg_error: cfgError,
        mask_error: maskError,
        next_steps: [
          'Threshold units are the terminal\'s own (thermalUnit); compare high/low before trusting a reading.',
          'mask.strategy carries the three documented command values (tipsAndNotOpenDoor / tipsAndOpenDoor / noTipsAndOpenDoor).',
        ],
      };
    }
    // Cards: how many, which ones, and the one that was just swiped. The
    // manual documents the endpoints and the card enum, but not the request
    // bodies of Search/Record/Delete, so those bodies are best effort and the
    // terminal's own answer is the verdict (never a success we invented).
    case 'hd_acs_cards': {
      const p = acsCardsBody.parse(args);
      if (p.action !== 'list') {
        if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Changing who carries a card changes who can open the door.');
        if (cfg.readOnly) throw new Error('Refused: server runs with HIKDEVICE_READONLY=1 and this write is disabled.');
        if (!p.cardNo) throw new Error('cardNo is required to add or remove a card.');
        if (p.action === 'add' && !p.employeeNo) {
          throw new Error('employeeNo is required to add a card: the terminal binds the card to a person (the collection in doc/ shows cardNo+employeeNo together).');
        }
        // Bodies measured, not guessed (corpus "ISAPI Control de Acceso"
        // Postman collection + the terminal's own /CardInfo/capabilities, read
        // live 2026-10-21):
        //  - alta:    PUT /AccessControl/CardInfo/SetUp  {CardInfo:{employeeNo,
        //            cardNo,cardType,checkCardNo,checkEmployeeNo}}
        //  - borrado: PUT /AccessControl/CardInfo/Delete {CardInfoDelCond:
        //            {CardNoList:[{cardNo}]}} — the terminal advertises
        //            CardInfoDelCond.CardNoList, and the old body
        //            ({CardInfo:{cardNo}}) was the wrong shape entirely.
        const path = p.action === 'add' ? '/AccessControl/CardInfo/SetUp?format=json' : '/AccessControl/CardInfo/Delete?format=json';
        const method = 'PUT';
        const body =
          p.action === 'add'
            ? {
                CardInfo: {
                  employeeNo: p.employeeNo,
                  cardNo: p.cardNo,
                  cardType: p.cardType ?? 'normalCard',
                  checkCardNo: true,
                  checkEmployeeNo: true,
                },
              }
            : { CardInfoDelCond: { CardNoList: [{ cardNo: p.cardNo }] } };
        if (p.dry_run) {
          return {
            dry_run: true,
            path,
            method,
            body,
            note: 'Nothing was sent. The body comes from the terminal\'s own collection (doc/ISAPI/Control de Acceso) and from /CardInfo/capabilities, which advertises the "setUp" function and CardInfoDelCond.CardNoList.',
          };
        }
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, path, body);
        } catch (e) {
          throw acsWrongDevice(e, `${method} ${path}`);
        }
        const { ok, status } = acsStatus(raw);
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          action: p.action,
          card_no: p.cardNo,
          employee_no: p.employeeNo ?? null,
          applied: ok,
          status,
          body_sent: body,
          raw: capPayload(raw),
          next_steps: ok
            ? [`Verify with hd_acs_cards capture:true (swipe the card) or hd_acs_users employeeNo:"${p.employeeNo ?? '?'}".`]
            : ['The terminal refused the body. Send the exact body through hd_isapi_call (confirmed:true) and read the terminal\'s own ResponseStatus verbatim.'],
        };
      }
      const countPath = `/AccessControl/CardInfo/Count?format=json${p.employeeNo !== undefined ? `&employeeNo=${encodeURIComponent(p.employeeNo)}` : ''}`;
      let cardNumber: number | null = null;
      let countError: string | null = null;
      try {
        const raw = await isapiGet(cfg, countPath);
        const root = asRecord(raw) ?? {};
        // Measured live 2026-10-21 (acs1): the count root is CardInfoCount,
        // NOT CardInfo — "{CardInfoCount:{cardNumber:1}}". Reading the wrong
        // root made card_number always null on a terminal that had a card.
        const node = asRecord(root.CardInfoCount) ?? asRecord(root.CardInfo) ?? root;
        const value = node.cardNumber ?? node.cardNo;
        cardNumber = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : null;
      } catch (e) {
        countError = e instanceof Error ? e.message : String(e);
      }
      const searchCond: Record<string, unknown> = {
        searchID: crypto.randomUUID(),
        searchResultPosition: p.offset,
        maxResults: p.maxResults,
      };
      let cards: Record<string, unknown>[] = [];
      let searchError: string | null = null;
      try {
        const raw = await isapiPost(cfg, '/AccessControl/CardInfo/Search?format=json', { CardInfoSearchCond: searchCond });
        const root = asRecord(raw) ?? {};
        const search = asRecord(root.CardInfoSearch) ?? root;
        const ustrg = String(search.responseStatusStrg ?? 'OK');
        if (ustrg !== 'OK' && ustrg !== 'MORE' && ustrg !== 'NO MATCH') {
          throw new HcError('DEVICE', `The terminal refused the card search: responseStatusStrg ${ustrg}.`);
        }
        cards = listOf(search, 'CardInfo').map((c) => ({
          card_no: c.cardNo ?? null,
          card_type: c.cardType ?? null,
          employee_no: c.employeeNo ?? null,
          name: typeof c.name === 'string' && c.name !== '' ? c.name : null,
          valid: c.Valid ?? null,
          raw: capPayload(c),
        }));
      } catch (e) {
        searchError = e instanceof Error ? e.message : String(e);
      }
      let capture: Record<string, unknown> | null = null;
      if (p.capture) {
        try {
          const raw = await isapiGet(cfg, '/AccessControl/CaptureCardInfo?format=json');
          const root = asRecord(raw) ?? {};
          const node = asRecord(root.CardInfo) ?? asRecord(root.CaptureCardInfo) ?? root;
          capture = {
            card_no: node.cardNo ?? null,
            card_type: node.cardType ?? null,
            reader_id: node.readerID ?? null,
            raw: capPayload(node),
          };
        } catch (e) {
          capture = { error: e instanceof Error ? e.message : String(e), hint: 'Capture needs a card swiped in the last seconds and a terminal with isSupportCaptureCardInfo.' };
        }
      }
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        card_number: cardNumber,
        count_error: countError,
        search_error: searchError,
        search_body_sent: { CardInfoSearchCond: searchCond },
        cards,
        returned: cards.length,
        capture,
        note: 'Verified live 2026-10-21 on a DS-K1T342MFWX-E1 (acs1): the count root is CardInfoCount, the search root is CardInfoSearch, and the search body is {CardInfoSearchCond:{searchID,searchResultPosition,maxResults}} — POST without ?format=json is refused with "Invalid Format".',
        next_steps: [
          'capture:true reads the card just swiped (the fastest way to bind a physical card to a person).',
          'Card count and the per-person card count come from /CardInfo/Count; the card records themselves come from the search.',
        ],
      };
    }
    // Biometrics: fingerprints and the face library (FDLib). The request
    // bodies come from the terminal's own Postman collection (doc/ISAPI/
    // Control de Acceso), not from guesswork: FingerPrintUpload asks the
    // terminal for a template, FingerPrintDownload pushes one to it.
    case 'hd_acs_biometrics': {
      const p = acsBiometricsBody.parse(args);
      // status and search_faces only read (FDSearch is a POST that returns hits);
      // the rest change who can open the door and need the explicit approval.
      const acsBiometricWrites = ['upload_fingerprint', 'download_fingerprint', 'delete_fingerprint', 'delete_face'];
      if (acsBiometricWrites.includes(p.action)) {
        if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Changing biometric data changes who can open the door.');
        if (cfg.readOnly) throw new Error('Refused: server runs with HIKDEVICE_READONLY=1 and this write is disabled.');
      }
      if (p.action === 'search_faces') {
        const path = '/Intelligent/FDLib/FDSearch?format=json';
        const body: Record<string, unknown> = {
          searchResultPosition: p.offset,
          maxResults: p.maxResults,
          faceLibType: p.faceLibType,
        };
        if (p.FDID !== undefined) body.FDID = p.FDID;
        if (p.dry_run) return { dry_run: true, path, method: 'POST', body };
        let raw: unknown;
        try {
          raw = await isapiPost(cfg, path, body);
        } catch (e) {
          throw acsWrongDevice(e, `POST ${path}`);
        }
        const root = asRecord(raw) ?? {};
        const matches = listOf(root, 'MatchList');
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          face_lib_type: p.faceLibType,
          fd_id: p.FDID ?? null,
          status: { status_code: root.statusCode ?? null, status_string: root.statusString ?? null },
          total_matches: typeof root.totalMatches === 'number' ? root.totalMatches : null,
          returned: matches.length,
          // The hit carries the face template (modelData): a biometric blob of
          // no use in a chat and half a kilobyte per face. Keep the identity.
          matches: matches.map((m) => {
            const rec = asRecord(m) ?? {};
            const { modelData: _modelData, ...rest } = rec;
            return capPayload(rest);
          }),
          note: 'The FDLib routes answer with a FLAT root (no wrapper node); the hits come in MatchList. The face template (modelData) is not returned: it is biometric data of no use outside the terminal.',
        };
      }
      if (p.action === 'upload_fingerprint') {
        // Terminal -> platform: the request only says WHICH template it wants.
        if (!p.employeeNo) throw new Error('employeeNo is required: the terminal asks for the template of that person.');
        const path = '/AccessControl/FingerPrintUpload?format=json';
        const body = {
          FingerPrintCond: {
            searchID: crypto.randomUUID(),
            employeeNo: p.employeeNo,
            fingerPrintID: p.fingerPrintID ?? 1,
          },
        };
        if (p.dry_run) return { dry_run: true, path, method: 'POST', body };
        let raw: unknown;
        try {
          raw = await isapiPost(cfg, path, body);
        } catch (e) {
          throw acsWrongDevice(e, `POST ${path}`);
        }
        const { ok, status } = acsStatus(raw);
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          action: p.action,
          applied: ok,
          status,
          body_sent: body,
          raw: capPayload(raw),
          next_steps: ['The terminal answers with the template in the stream; download_fingerprint pushes one the other way.'],
        };
      }
      if (p.action === 'download_fingerprint') {
        // Platform -> terminal: the template travels as base64 in fingerData.
        if (!p.employeeNo) throw new Error('employeeNo is required to attach the template to a person.');
        if (!p.fingerData) throw new Error('fingerData is required (base64 of the template captured on the terminal): it cannot be synthesised here.');
        const path = '/AccessControl/FingerPrintDownload?format=json';
        const body = {
          FingerPrintCfg: {
            employeeNo: p.employeeNo,
            enableCardReader: [1],
            fingerPrintID: p.fingerPrintID ?? 1,
            fingerType: p.fingerType,
            fingerData: p.fingerData,
          },
        };
        if (p.dry_run) return { dry_run: true, path, method: 'POST', body };
        let raw: unknown;
        try {
          raw = await isapiPost(cfg, path, body);
        } catch (e) {
          throw acsWrongDevice(e, `POST ${path}`);
        }
        const { ok, status } = acsStatus(raw);
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          action: p.action,
          applied: ok,
          status,
          body_sent: { FingerPrintCfg: { ...body.FingerPrintCfg, fingerData: `<${String(body.FingerPrintCfg.fingerData).length} chars of base64>` } },
          raw: capPayload(raw),
        };
      }
      if (p.action === 'delete_fingerprint') {
        if (!p.employeeNo) throw new Error('employeeNo is required: the fingerprint is deleted by person.');
        const path = '/AccessControl/FingerPrint/Delete?format=json';
        const body = { FingerPrintDelete: { mode: 'byEmployeeNo', EmployeeNoDetail: { employeeNo: p.employeeNo } } };
        if (p.dry_run) return { dry_run: true, path, method: 'PUT', body };
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, path, body);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${path}`);
        }
        const { ok, status } = acsStatus(raw);
        return { device: cfg.name ?? cfg.host, verified_live: true, action: p.action, applied: ok, status, body_sent: body, raw: capPayload(raw) };
      }
      if (p.action === 'delete_face') {
        if (!p.FPID) throw new Error('FPID is required: it is the face record id the search returns.');
        const path = `/Intelligent/FDLib/FDSearch/Delete?format=json&FDID=${encodeURIComponent(p.FDID ?? '1')}&faceLibType=${encodeURIComponent(p.faceLibType)}`;
        const body = { FPID: [{ value: p.FPID }] };
        if (p.dry_run) return { dry_run: true, path, method: 'PUT', body };
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, path, body);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${path}`);
        }
        const { ok, status } = acsStatus(raw);
        return { device: cfg.name ?? cfg.host, verified_live: true, action: p.action, applied: ok, status, body_sent: body, raw: capPayload(raw) };
      }
      // status: seven probes, each one independent, each one reported.
      let fpCount: number | null = null;
      let fpCap: Record<string, unknown> = {};
      let fpDelete: Record<string, unknown> = {};
      let captureFp: Record<string, unknown> = {};
      let captureFace: Record<string, unknown> = {};
      let libs: Record<string, unknown>[] = [];
      let libCaps: Record<string, unknown> = {};
      const errors: { resource: string; error: string }[] = [];
      const grab = async (resource: string, path: string, into: (obj: Record<string, unknown>) => void): Promise<void> => {
        try {
          into(asRecord(await isapiGet(cfg, path)) ?? {});
        } catch (e) {
          errors.push({ resource, error: e instanceof Error ? e.message : String(e) });
        }
      };
      await grab('fingerprints', '/AccessControl/FingerPrint/Count?format=json', (o) => {
        const list = o.FingerPrintCountList;
        const first = Array.isArray(list) ? asRecord(list[0]) : asRecord(list);
        const v = first?.numberOfFP;
        fpCount = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : null;
      });
      await grab('fingerprint_cfg', '/AccessControl/FingerPrintCfg/capabilities?format=json', (o) => {
        fpCap = asRecord(o.FingerPrintCfg) ?? {};
      });
      await grab('fingerprint_delete', '/AccessControl/FingerPrint/Delete/capabilities?format=json', (o) => {
        fpDelete = asRecord(o.FingerPrintDelete) ?? {};
      });
      await grab('capture_fingerprint', '/AccessControl/CaptureFingerPrint/capabilities?format=json', (o) => {
        captureFp = o;
      });
      await grab('capture_face', '/AccessControl/CaptureFaceData/capabilities?format=json', (o) => {
        captureFace = o;
      });
      await grab('face_libraries', '/Intelligent/FDLib/Count?format=json', (o) => {
        libs = listOf(o, 'FDRecordDataInfo');
      });
      await grab('face_library_caps', '/Intelligent/FDLib/capabilities?format=json', (o) => {
        libCaps = o;
      });
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        fingerprints: {
          count: fpCount,
          max_record_num: fpCap.maxRecordNum ?? null,
          finger_type: fpCap.fingerType ?? null,
          delete_mode: fpDelete.mode ?? null,
        },
        face_libraries: libs.map((l) => ({
          fd_id: l.FDID ?? null,
          type: l.faceLibType ?? null,
          name: l.name ?? null,
          records: l.recordDataNumber ?? null,
        })),
        face_library_caps: {
          max_libraries: libCaps.FDMaxNum ?? null,
          max_records: libCaps.FDRecordDataMaxNum ?? null,
          face_lib_types: libCaps.faceLibType ?? null,
        },
        capture: { fingerprint: capPayload(captureFp), face: capPayload(captureFace) },
        errors,
        note: 'Measured live 2026-10-21 (acs1): FingerPrint/Count answers {FingerPrintCountList:[{numberOfFP}]}, the FDLib counters answer with a FLAT root, and the capture routes live under /AccessControl/ (the bare /CaptureFaceData/capabilities answers 404).',
      };
    }
    // Card reader behaviour: how the terminal verifies, how strict it is and
    // whether it blocks a second card behind the first (anti-sneak).
    case 'hd_acs_readers': {
      const p = acsReadersBody.parse(args);
      const n = p.cardReaderNo;
      const readerPath = `/AccessControl/CardReaderCfg/${n}?format=json`;
      const antiPath = `/AccessControl/CardReaderAntiSneakCfg/${n}?format=json`;
      if (p.action !== 'status') {
        if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Changing how the reader verifies changes who gets in.');
        if (cfg.readOnly) throw new Error('Refused: server runs with HIKDEVICE_READONLY=1 and this write is disabled.');
      }
      if (p.action === 'card_reader' && p.set?.card_reader) {
        let current: Record<string, unknown> = {};
        try {
          current = acsRoot(await isapiGet(cfg, readerPath), 'CardReaderCfg').obj;
        } catch (e) {
          throw acsWrongDevice(e, `GET ${readerPath}`);
        }
        const merged: Record<string, unknown> = { ...current };
        for (const [k, v] of Object.entries(p.set.card_reader)) {
          if (v !== undefined) merged[k] = acsTypedLike(current[k], v);
        }
        const body = { CardReaderCfg: merged };
        if (p.dry_run) return { dry_run: true, path: readerPath, method: 'PUT', body };
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, readerPath, body);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${readerPath}`);
        }
        const { ok, status } = acsStatus(raw);
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          action: p.action,
          applied: ok,
          status,
          body_sent: body,
          raw: capPayload(raw),
          note: 'Read-modify-write: the body is the reader config the terminal had, with your fields on top.',
        };
      }
      if (p.action === 'anti_sneak' && p.set?.anti_sneak) {
        let current: Record<string, unknown> = {};
        try {
          current = acsRoot(await isapiGet(cfg, antiPath), 'CardReaderAntiSneakCfg').obj;
        } catch (e) {
          throw acsWrongDevice(e, `GET ${antiPath}`);
        }
        const merged: Record<string, unknown> = { ...current };
        for (const [k, v] of Object.entries(p.set.anti_sneak)) {
          if (v !== undefined) merged[k] = acsTypedLike(current[k], v);
        }
        const body = { CardReaderAntiSneakCfg: merged };
        if (p.dry_run) return { dry_run: true, path: antiPath, method: 'PUT', body };
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, antiPath, body);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${antiPath}`);
        }
        const { ok, status } = acsStatus(raw);
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          action: p.action,
          applied: ok,
          status,
          body_sent: body,
          raw: capPayload(raw),
        };
      }
      // status
      const reader = await isapiGet(cfg, readerPath).then(
        (raw) => ({ ok: true as const, data: acsRoot(raw, 'CardReaderCfg').obj }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const caps = await isapiGet(cfg, '/AccessControl/CardReaderCfg/capabilities?format=json').then(
        (raw) => ({ ok: true as const, data: acsRoot(raw, 'CardReaderCfg').obj }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const plan = await isapiGet(cfg, `/AccessControl/CardReaderPlan/${n}?format=json`).then(
        (raw) => ({ ok: true as const, data: acsRoot(raw, 'CardReaderPlan').obj }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const anti = await isapiGet(cfg, antiPath).then(
        (raw) => ({ ok: true as const, data: acsRoot(raw, 'CardReaderAntiSneakCfg').obj }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const rule = await isapiGet(cfg, '/AccessControl/CardVerificationRule/capabilities?format=json').then(
        (raw) => ({ ok: true as const, data: asRecord(raw) ?? {} }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const wiegand = await isapiGet(cfg, `/AccessControl/WiegandCfg/wiegandNo/${n}?format=json`).then(
        (raw) => ({ ok: true as const, data: asRecord(raw) ?? {} }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const capObj = caps.ok ? caps.data : {};
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        card_reader_no: n,
        reader: reader.ok
          ? {
              enable: acsBool(reader.data.enable),
              name: reader.data.cardReaderName ?? null,
              default_verify_mode: reader.data.defaultVerifyMode ?? null,
              functions: reader.data.cardReaderFunction ?? null,
              finger_print_level: reader.data.fingerPrintCheckLevel ?? null,
              finger_print_capacity: reader.data.fingerPrintCapacity ?? null,
              finger_print_num: reader.data.fingerPrintNum ?? null,
              face_threshold: reader.data.faceMatchThresholdN ?? null,
              face_timeout_s: reader.data.faceRecogizeTimeOut ?? null,
              living_body_detect: acsBool(reader.data.livingBodyDetect),
              swipe_interval: reader.data.swipeInterval ?? null,
              press_timeout_s: reader.data.pressTimeout ?? null,
              raw: capPayload(reader.data),
            }
          : { error: reader.error },
        capabilities: caps.ok
          ? { card_reader_no: capObj.cardReaderNo ?? null, default_verify_mode: capObj.defaultVerifyMode ?? null, raw: capPayload(capObj) }
          : { error: caps.error },
        plan: plan.ok ? plan.data : { error: plan.error },
        anti_sneak: anti.ok ? anti.data : { error: anti.error },
        verification_rule: rule.ok ? capPayload(rule.data) : { error: rule.error },
        wiegand: wiegand.ok ? capPayload(wiegand.data) : { error: wiegand.error },
        note: 'Measured live 2026-10-21 (acs1): the reader answers {CardReaderCfg:{...}} and the Wiegand config answers with a FLAT root.',
      };
    }
    // Door parameters. The door config is the odd one out in ISAPI: its root
    // is FLAT (no wrapper node) and some booleans come back as the strings
    // "true"/"false".
    case 'hd_acs_doors_config': {
      const p = acsDoorsConfigBody.parse(args);
      const doorPath = `/AccessControl/Door/param/${p.doorNo}?format=json`;
      const planPath = `/AccessControl/DoorStatusPlan/${p.doorNo}?format=json`;
      if (p.action !== 'status') {
        if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Changing the door parameters changes how the door behaves for everybody.');
        if (cfg.readOnly) throw new Error('Refused: server runs with HIKDEVICE_READONLY=1 and this write is disabled.');
      }
      if (p.action === 'door' && p.set?.door) {
        let current: Record<string, unknown> = {};
        try {
          current = asRecord(await isapiGet(cfg, doorPath)) ?? {};
        } catch (e) {
          throw acsWrongDevice(e, `GET ${doorPath}`);
        }
        const merged: Record<string, unknown> = { ...current };
        for (const [k, v] of Object.entries(p.set.door)) {
          if (v !== undefined) merged[k] = acsTypedLike(current[k], v);
        }
        // FLAT body: the terminal reads the door config without a wrapper.
        if (p.dry_run) {
          return {
            dry_run: true,
            path: doorPath,
            method: 'PUT',
            body: acsStripSecrets(merged),
            note: 'The door body is flat (no root node) and the door passwords are not shown.',
          };
        }
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, doorPath, merged);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${doorPath}`);
        }
        const { ok, status } = acsStatus(raw);
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          action: p.action,
          applied: ok,
          status,
          body_sent: acsStripSecrets(merged),
          raw: capPayload(raw),
          note: 'Read-modify-write: the door config the terminal had, with your fields on top. The door passwords were sent back untouched and are not shown here.',
        };
      }
      if (p.action === 'status_plan' && p.set?.statusPlan) {
        let current: Record<string, unknown> = {};
        try {
          current = acsRoot(await isapiGet(cfg, planPath), 'DoorStatusPlan').obj;
        } catch (e) {
          throw acsWrongDevice(e, `GET ${planPath}`);
        }
        const merged: Record<string, unknown> = { ...current };
        if (p.set.statusPlan.templateNo !== undefined) merged.templateNo = p.set.statusPlan.templateNo;
        const body = { DoorStatusPlan: merged };
        if (p.dry_run) return { dry_run: true, path: planPath, method: 'PUT', body };
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, planPath, body);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${planPath}`);
        }
        const { ok, status } = acsStatus(raw);
        return { device: cfg.name ?? cfg.host, verified_live: true, action: p.action, applied: ok, status, body_sent: body, raw: capPayload(raw) };
      }
      const door = await isapiGet(cfg, doorPath).then(
        (raw) => ({ ok: true as const, data: asRecord(raw) ?? {} }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const plan = await isapiGet(cfg, planPath).then(
        (raw) => ({ ok: true as const, data: acsRoot(raw, 'DoorStatusPlan').obj }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const d = door.ok ? door.data : {};
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        door_no: p.doorNo,
        door: door.ok
          ? {
              name: d.doorName ?? null,
              magnetic_type: d.magneticType ?? null,
              open_button_type: d.openButtonType ?? null,
              open_duration_s: d.openDuration ?? null,
              disabled_open_duration_s: d.disabledOpenDuration ?? null,
              magnetic_alarm_timeout_s: d.magneticAlarmTimeout ?? null,
              door_lock: acsBool(d.enableDoorLock),
              leader_card: acsBool(d.enableLeaderCard),
              leader_card_mode: d.leaderCardMode ?? null,
              door_not_closed_alarm: acsBool(d.doorNotClosedAlarmEnabled),
              raw: capPayload(acsStripSecrets(d)),
            }
          : { error: door.error },
        status_plan: plan.ok ? plan.data : { error: plan.error },
        note: 'Measured live 2026-10-21 (acs1): GET /AccessControl/Door/param/<id> answers a FLAT root and enableDoorLock comes back as the STRING "true". The door passwords are never returned. This firmware does not offer /AccessControl/Door/param/capabilities (404), so the door number range comes from hd_acs_capabilities.',
      };
    }
    // Person groups and verification templates: who belongs to which group and
    // with which verification schedule.
    case 'hd_acs_groups': {
      const p = acsGroupsBody.parse(args);
      const groupPath = `/AccessControl/GroupCfg/${p.groupNo}?format=json`;
      if (p.action !== 'status') {
        if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Changing a group changes who is inside it.');
        if (cfg.readOnly) throw new Error('Refused: server runs with HIKDEVICE_READONLY=1 and this write is disabled.');
      }
      if (p.action === 'group' && p.set?.group) {
        let current: Record<string, unknown> = {};
        try {
          current = acsRoot(await isapiGet(cfg, groupPath), 'GroupCfg').obj;
        } catch (e) {
          throw acsWrongDevice(e, `GET ${groupPath}`);
        }
        const merged: Record<string, unknown> = { ...current };
        const set = p.set.group;
        if (set.enable !== undefined) merged.enable = acsTypedLike(current.enable, set.enable);
        if (set.groupName !== undefined) merged.groupName = set.groupName;
        const period = asRecord(merged.ValidPeriodCfg) ?? {};
        const nextPeriod = { ...period };
        if (set.validPeriodEnabled !== undefined) nextPeriod.enable = acsTypedLike(period.enable, set.validPeriodEnabled);
        if (set.validPeriodBegin !== undefined) nextPeriod.beginTime = set.validPeriodBegin;
        if (set.validPeriodEnd !== undefined) nextPeriod.endTime = set.validPeriodEnd;
        if (Object.keys(nextPeriod).length) merged.ValidPeriodCfg = nextPeriod;
        const body = { GroupCfg: merged };
        if (p.dry_run) return { dry_run: true, path: groupPath, method: 'PUT', body };
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, groupPath, body);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${groupPath}`);
        }
        const { ok, status } = acsStatus(raw);
        return { device: cfg.name ?? cfg.host, verified_live: true, action: p.action, applied: ok, status, body_sent: body, raw: capPayload(raw) };
      }
      if (p.action === 'verify_plan' && p.set?.verifyPlan) {
        const tplNo = p.verifyTemplateNo ?? 1;
        const tplPath = `/AccessControl/VerifyPlanTemplate/${tplNo}?format=json`;
        let current: Record<string, unknown> = {};
        try {
          current = acsRoot(await isapiGet(cfg, tplPath), 'VerifyPlanTemplate').obj;
        } catch (e) {
          throw acsWrongDevice(e, `GET ${tplPath}`);
        }
        const merged: Record<string, unknown> = { ...current };
        const set = p.set.verifyPlan;
        if (set.enable !== undefined) merged.enable = acsTypedLike(current.enable, set.enable);
        if (set.templateName !== undefined) merged.templateName = set.templateName;
        if (set.weekPlanNo !== undefined) merged.weekPlanNo = set.weekPlanNo;
        if (set.holidayGroupNo !== undefined) merged.holidayGroupNo = set.holidayGroupNo;
        const body = { VerifyPlanTemplate: merged };
        if (p.dry_run) return { dry_run: true, path: tplPath, method: 'PUT', body };
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, tplPath, body);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${tplPath}`);
        }
        const { ok, status } = acsStatus(raw);
        return { device: cfg.name ?? cfg.host, verified_live: true, action: p.action, applied: ok, status, body_sent: body, raw: capPayload(raw) };
      }
      const group = await isapiGet(cfg, groupPath).then(
        (raw) => ({ ok: true as const, data: acsRoot(raw, 'GroupCfg').obj }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const groupCaps = await isapiGet(cfg, '/AccessControl/GroupCfg/capabilities?format=json').then(
        (raw) => ({ ok: true as const, data: acsRoot(raw, 'GroupCfg').obj }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const tpl = await isapiGet(cfg, `/AccessControl/VerifyPlanTemplate/${p.verifyTemplateNo ?? 1}?format=json`).then(
        (raw) => ({ ok: true as const, data: acsRoot(raw, 'VerifyPlanTemplate').obj }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const holiday = await isapiGet(cfg, `/AccessControl/VerifyHolidayGroupCfg/${p.holidayGroupNo ?? 1}?format=json`).then(
        (raw) => ({ ok: true as const, data: acsRoot(raw, 'VerifyHolidayGroupCfg').obj }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        group_no: p.groupNo,
        group: group.ok ? group.data : { error: group.error },
        group_capabilities: groupCaps.ok ? groupCaps.data : { error: groupCaps.error },
        verify_plan: tpl.ok ? tpl.data : { error: tpl.error },
        verify_holiday_group: holiday.ok ? holiday.data : { error: holiday.error },
        note: 'Measured live 2026-10-21 (acs1): the group answers {GroupCfg:{enable,ValidPeriodCfg:{enable,beginTime,endTime},groupName}} and the verification template {VerifyPlanTemplate:{enable,templateName,weekPlanNo,holidayGroupNo}}.',
      };
    }
    // Video door station. Read-only on purpose: the SIP credentials live here
    // and the module is not even registered on this terminal (sipStatus
    // "unregistered"), so writing it would configure nothing.
    case 'hd_acs_intercom': {
      const p = acsIntercomBody.parse(args);
      const read = async (path: string): Promise<{ ok: boolean; data?: unknown; error?: string }> => {
        try {
          return { ok: true, data: await isapiGet(cfg, path) };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      };
      if (p.section === 'capabilities') {
        const res = await read('/VideoIntercom/capabilities?format=json');
        if (!res.ok) throw acsWrongDevice(new Error(res.error ?? 'unknown'), 'GET /VideoIntercom/capabilities?format=json');
        const flat = asRecord(res.data) ?? {};
        const support: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(flat)) if (/^isSupport/i.test(k)) support[k] = acsBool(v);
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          section: p.section,
          support,
          note: 'The intercom capabilities answer with a FLAT root of isSupport* flags.',
        };
      }
      if (p.section === 'caller') {
        const res = await read('/VideoIntercom/callerInfo?format=json');
        if (!res.ok) throw acsWrongDevice(new Error(res.error ?? 'unknown'), 'GET /VideoIntercom/callerInfo?format=json');
        const caller = acsRoot(res.data, 'CallerInfo').obj;
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          section: p.section,
          caller: {
            building_no: caller.buildingNo ?? null,
            floor_no: caller.floorNo ?? null,
            zone_no: caller.zoneNo ?? null,
            unit_no: caller.unitNo ?? null,
            device_no: caller.devNo ?? null,
            device_type: caller.devType ?? null,
            lock_num: caller.lockNum ?? null,
            status: caller.status ?? null,
          },
        };
      }
      if (p.section === 'call_status') {
        const res = await read('/VideoIntercom/callStatus?format=json');
        if (!res.ok) throw acsWrongDevice(new Error(res.error ?? 'unknown'), 'GET /VideoIntercom/callStatus?format=json');
        const status = acsRoot(res.data, 'CallStatus').obj;
        return { device: cfg.name ?? cfg.host, verified_live: true, section: p.section, call_status: status.status ?? null, raw: capPayload(status) };
      }
      if (p.section === 'work_status') {
        const res = await read('/VideoIntercom/WorkStatus?format=json');
        if (!res.ok) throw acsWrongDevice(new Error(res.error ?? 'unknown'), 'GET /VideoIntercom/WorkStatus?format=json');
        const flat = asRecord(res.data) ?? {};
        const locks = listOf(asRecord(flat.lockStatusList), 'node');
        return {
          device: cfg.name ?? cfg.host,
          verified_live: true,
          section: p.section,
          locks: locks.map((l) => capPayload(l)),
          raw: capPayload(flat),
        };
      }
      if (p.section === 'keys') {
        const res = await read('/VideoIntercom/keyCfg?format=json&type=virtualKey');
        if (!res.ok) throw acsWrongDevice(new Error(res.error ?? 'unknown'), 'GET /VideoIntercom/keyCfg?type=virtualKey');
        const root = asRecord(res.data) ?? {};
        const keys = listOf(root, 'KeyCfg');
        return { device: cfg.name ?? cfg.host, verified_live: true, section: p.section, returned: keys.length, keys: keys.map((k) => capPayload(k)) };
      }
      // sip
      const res = await read('/VideoIntercom/deviceCommunication?format=json');
      if (!res.ok) throw acsWrongDevice(new Error(res.error ?? 'unknown'), 'GET /VideoIntercom/deviceCommunication?format=json');
      const comm = acsRoot(res.data, 'DeviceCommunication').obj;
      const servers = listOf(comm, 'ServerAddressList');
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        section: p.section,
        sip: {
          registered_number: comm.regNumber ?? null,
          local_port: comm.localPort ?? null,
          servers: servers.map((s) => ({
            id: s.id ?? null,
            unit_type: s.unitType ?? null,
            addressing_format: s.addressingFormatType ?? null,
            ip_address: s.ipAddress ?? null,
            port: s.portNo ?? null,
          })),
        },
        note: 'The SIP password is not returned: the read answer does not carry it, and it is a credential of the terminal.',
      };
    }
    // Voice: what the terminal says and which audio clips it plays.
    case 'hd_acs_voice': {
      const p = acsVoiceBody.parse(args);
      const promptPath = '/AccessControl/customPrompt?format=json';
      const audioPath = '/AccessControl/AccessControlCustomAudioMgr/CustomAudioParams?format=json';
      if (p.action !== 'status') {
        if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Changing the voice prompts changes what the terminal says at the door.');
        if (cfg.readOnly) throw new Error('Refused: server runs with HIKDEVICE_READONLY=1 and this write is disabled.');
      }
      if (p.action === 'prompt' && p.set?.prompt) {
        let current: Record<string, unknown> = {};
        try {
          current = asRecord(await isapiGet(cfg, promptPath)) ?? {};
        } catch (e) {
          throw acsWrongDevice(e, `GET ${promptPath}`);
        }
        const merged: Record<string, unknown> = { ...current };
        if (p.set.prompt.enabled !== undefined) merged.enabled = acsTypedLike(current.enabled, p.set.prompt.enabled);
        if (p.set.prompt.PromptList) {
          // Merge by promptType: the terminal keeps the three slots it has.
          const byType = new Map<string, Record<string, unknown>>();
          for (const item of listOf(current, 'PromptList')) {
            const t = String(item.promptType ?? '');
            byType.set(t, { ...item });
          }
          for (const item of p.set.prompt.PromptList) {
            const prev = byType.get(item.promptType) ?? { promptType: item.promptType };
            const next = { ...prev };
            if (item.promptContent !== undefined) next.promptContent = item.promptContent;
            byType.set(item.promptType, next);
          }
          merged.PromptList = [...byType.values()];
        }
        // FLAT body: no root node, measured from the collection.
        if (p.dry_run) return { dry_run: true, path: promptPath, method: 'PUT', body: merged };
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, promptPath, merged);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${promptPath}`);
        }
        const { ok, status } = acsStatus(raw);
        return { device: cfg.name ?? cfg.host, verified_live: true, action: p.action, applied: ok, status, body_sent: merged, raw: capPayload(raw) };
      }
      if (p.action === 'audio' && p.set?.audio) {
        let current: Record<string, unknown> = {};
        try {
          current = asRecord(await isapiGet(cfg, audioPath)) ?? {};
        } catch (e) {
          throw acsWrongDevice(e, `GET ${audioPath}`);
        }
        const merged: Record<string, unknown> = { ...current };
        if (p.set.audio.customAudioList) {
          const byType = new Map<string, Record<string, unknown>>();
          for (const item of listOf(current, 'customAudioList')) {
            const t = String(item.customAudioType ?? '');
            byType.set(t, { ...item });
          }
          for (const item of p.set.audio.customAudioList) {
            const prev = byType.get(item.customAudioType) ?? { customAudioType: item.customAudioType };
            const next = { ...prev };
            if (item.enabled !== undefined) next.enabled = acsTypedLike(prev.enabled, item.enabled);
            byType.set(item.customAudioType, next);
          }
          merged.customAudioList = [...byType.values()];
        }
        if (p.dry_run) return { dry_run: true, path: audioPath, method: 'PUT', body: merged };
        let raw: unknown;
        try {
          raw = await isapiPut(cfg, audioPath, merged);
        } catch (e) {
          throw acsWrongDevice(e, `PUT ${audioPath}`);
        }
        const { ok, status } = acsStatus(raw);
        return { device: cfg.name ?? cfg.host, verified_live: true, action: p.action, applied: ok, status, body_sent: merged, raw: capPayload(raw) };
      }
      const prompt = await isapiGet(cfg, promptPath).then(
        (raw) => ({ ok: true as const, data: asRecord(raw) ?? {} }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      const audio = await isapiGet(cfg, audioPath).then(
        (raw) => ({ ok: true as const, data: asRecord(raw) ?? {} }),
        (e) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
      );
      return {
        device: cfg.name ?? cfg.host,
        verified_live: true,
        prompt: prompt.ok
          ? {
              enabled: acsBool(prompt.data.enabled),
              prompts: listOf(prompt.data, 'PromptList').map((i) => ({
                type: i.promptType ?? null,
                content: i.promptContent ?? null,
              })),
            }
          : { error: prompt.error },
        audio: audio.ok
          ? listOf(audio.data, 'customAudioList').map((i) => ({ type: i.customAudioType ?? null, enabled: acsBool(i.enabled) }))
          : { error: audio.error },
        note: 'Measured live 2026-10-21 (acs1): both routes answer with a FLAT root (no wrapper node) and the collection shows the same shape on the PUT.',
      };
    }
    // Configuring which event types the device pushes/serves changes device
    // state, so subscribe and unsubscribe are writes with the double gate.
    case 'hd_event_subscribe': {
      const p = eventSubscribeBody.parse(args);
      const path = '/Event/notification/subscribeEvent';
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Subscribing changes how the device reports alarms.');
      const body = { eventList: { event: p.eventTypes.map((type) => ({ type })) } };
      if (p.dry_run) return { dry_run: true, path, method: 'PUT', body };
      try {
        return await isapiPut(cfg, path, body);
      } catch (e) {
        // Verified live 2026-09-30 (operator) and re-measured 2026-10-01
        // (Administrator): this model refuses the subscription on both GET
        // and PUT regardless of account, so the generic 403 wording ("the
        // user lacks the permission") is wrong here. Say what was actually
        // measured, and where the alarms can still be read on this unit.
        if (e instanceof HcError && e.code === 'FORBIDDEN') {
          throw new HcError('FORBIDDEN', `This recorder refused to configure alarm subscriptions (HTTP 403) on ${path}, and GET on the same path is refused too, so the current subscription cannot be read back either. Measured on 2026-09-30 with an operator-level account (lab-ro, 10/12 reads) and re-measured on 2026-10-01 with an Administrator profile (admin, 12/12) on a DS-7616NXI-K2/16P/VPro, V4.90.310: Digest auth succeeded both times, so it is not a credentials problem (a wrong password answers 401, not 403) — this unit closes the subscription endpoint regardless of account, a firmware/configuration limitation. Alarms are still readable here: hd_event_stream opens the event stream, and hd_event_capabilities lists the event types this recorder offers.`);
        }
        throw e;
      }
    }
    // ISAPI chapter 11 disk health. `start` is a write (destructive to
    // performance) so it needs the double gate, same as reboot.
    case 'hd_smart_test': {
      const p = smartBody.parse(args);
      const path = `/ContentMgmt/Storage/hdd/${p.hddId}/SMARTTest/${p.action}`;
      if (p.action === 'start') {
        if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Starting a SMART self-test spins the disk at full speed and degrades recording on that disk while it runs.');
        if (p.dry_run) return { dry_run: true, path, method: 'PUT' };
        return isapiPut(cfg, path, {});
      }
      return isapiGet(cfg, path);
    }
    // Destructive enough to interrupt a site: gated twice (readonly flag +
    // confirmed), and dry_run prints exactly what would be sent.
    case 'hd_reboot': {
      const p = rebootBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. This reboots the recorder and interrupts all live video and recording.');
      if (p.dry_run) return { dry_run: true, path: '/System/reboot', method: 'PUT' };
      return isapiPut(cfg, '/System/reboot', {});
    }
    case 'hd_channel_add': {
      const p = channelAddBody.parse(args);
      const path = `/ContentMgmt/InputProxy/channels/${p.id}`;
      const srcInputPort = p.srcInputPort ?? p.id;
      const xml = channelXml({ ...p, srcInputPort });
      const address = p.ipAddress ?? p.host ?? (p.connMode === 'plugplay' ? '(recorder adoption)' : '');
      if (!p.confirmed) {
        throw new Error(
          'Refused: retry with confirmed:true after explicit user approval. This binds a network camera to a channel of the recorder and starts using it.',
        );
      }
      if (p.dry_run) {
        return {
          dry_run: true,
          path,
          method: 'PUT',
          id: p.id,
          address,
          srcInputPort,
          body: p.password === undefined ? xml : channelXml({ ...p, srcInputPort, password: '***' }),
          note: 'Nothing was sent. The XML shown is the exact document that would go to the recorder, with the camera password masked.',
        };
      }
      try {
        // PUT of the single node, not POST: measured on V4.90.310, POST answers
        // 400 "Invalid XML Content" for every shape of the document, and the
        // list-wide PUT would touch every channel. See channelXml above.
        return await isapiPut(cfg, path, xml);
      } catch (e) {
        if (e instanceof HcError && e.code === 'FORBIDDEN') {
          throw new HcError(
            'FORBIDDEN',
            `This recorder refused the channel write (HTTP 403) on ${path}. Three different 403s hide behind this code, in order of likelihood (measured 2026-10-02 on a DS-7616NXI-K2/16P/VPro V4.90.310): (1) ACCOUNT — an Operator/read-only profile writes nothing; retry with the Administrator profile (a wrong password answers 401, not 403). (2) DUPLICATE IP — another channel still holds this address and two channels never share one; free it first (hd_channel_move runs the whole dance). (3) FIRMWARE — only channel DELETE and /capabilities are refused even as Administrator.`,
          );
        }
        throw e;
      }
    }
    case 'hd_channel_move': {
      const p = channelMoveBody.parse(args);
      if (!p.confirmed) {
        throw new Error(
          'Refused: retry with confirmed:true after explicit user approval. This moves a network camera from one recorder channel to another in up to 3 writes, and recording follows the channel number: history up to the move stays under the old channel.',
        );
      }
      // Read first, decide, then write: every refusal below happens before the
      // first PUT, so a refused move never leaves the recorder half-moved.
      const rows = listOf(asRecord(await isapiGet(cfg, '/ContentMgmt/InputProxy/channels')), 'InputProxyChannel')
        .map((c) => describeChannel(c));
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      const from = byId.get(p.from);
      const to = byId.get(p.to);
      if (!from) throw new HcError('BAD_CONFIG', `Channel ${p.from} is not reported by the recorder (hd_input_channels lists the real slots).`);
      if (!to) throw new HcError('BAD_CONFIG', `Channel ${p.to} is not reported by the recorder (hd_input_channels lists the real slots).`);
      if (to.ip === p.ipAddress) {
        return { moved: false, from: p.from, to: p.to, ip: p.ipAddress, finding: `The camera is already on channel ${p.to}.`, to_state: to.state };
      }
      const squatter = rows.find((r) => r.ip === p.ipAddress && Number(r.id) !== p.from && Number(r.id) !== p.to);
      if (squatter) {
        throw new HcError('BAD_CONFIG', `Refusing: ${p.ipAddress} is already on channel ${String(squatter.id)}, not on ${p.from}. Free it there first (or move from ${String(squatter.id)}), otherwise the recorder would answer 403 for a duplicate IP.`);
      }
      if (from.ip !== undefined && from.ip !== p.ipAddress) {
        throw new HcError('BAD_CONFIG', `Refusing: channel ${p.from} holds ${String(from.ip)}, not ${p.ipAddress}. This tool moves one camera, it never steals another channel's camera.`);
      }
      const srcInputPort = p.srcInputPort ?? p.to;
      // Password resolution, in order: value already in hand (programmatic
      // use only — never type it in the chat), recorder profile reuse
      // (never leaves this server). dry_run only ever shows ***.
      let secret: string | undefined = p.password;
      if (secret === undefined && p.useRecorderPassword) secret = cfg.pass;
      if (secret === undefined && !p.dry_run) {
        throw new Error(
          'No camera password: retry with useRecorderPassword:true (same password as the recorder — it never leaves this server). Never paste the camera password in the chat.',
        );
      }
      if (!p.dry_run && secret === undefined) throw new Error('unreachable: camera password resolved above');
      const mask = (xml: string) => xml.replace(/<password>.*?<\/password>/, '<password>***</password>');
      // Step B's placeholder: only needed when the camera address is still on
      // `from`. A `from` that is already plug&play without it needs no freeing.
      const needsFree = from.ip === p.ipAddress;
      const placeholder = needsFree ? freePoePlaceholder(rows) : null;
      const steps: { step: string; path: string; method: string; body: string }[] = [];
      // Step A first (only when `to` is not manual): flipping the destination
      // never conflicts because it keeps its own address.
      if (to.connMode !== 'manual' && to.ip !== undefined) {
        const path = `/ContentMgmt/InputProxy/channels/${p.to}`;
        steps.push({
          step: 'A: destination to manual (keeps its own address; filler credentials overwritten by step C)',
          path, method: 'PUT',
          body: mask(channelXml({ id: p.to, protocol: p.protocol, connMode: 'manual', ipAddress: to.ip, managePortNo: to.managePort ?? 8000, srcInputPort, user: p.user, password: secret })),
        });
      }
      if (needsFree && placeholder) {
        const path = `/ContentMgmt/InputProxy/channels/${p.from}`;
        steps.push({
          step: `B: source back to plug&play with free placeholder ${placeholder} (recorder substitutes its PoE address on adoption)`,
          path, method: 'PUT',
          body: mask(channelXml({ id: p.from, protocol: p.protocol, connMode: 'plugplay', ipAddress: placeholder, managePortNo: from.managePort ?? 8000, srcInputPort: p.from, user: p.user, password: secret })),
        });
      }
      {
        const path = `/ContentMgmt/InputProxy/channels/${p.to}`;
        steps.push({
          step: 'C: destination to manual with the camera address',
          path, method: 'PUT',
          body: mask(channelXml({ id: p.to, protocol: p.protocol, connMode: 'manual', name: p.name, ipAddress: p.ipAddress, managePortNo: p.managePortNo, srcInputPort, user: p.user, password: secret })),
        });
      }
      if (p.dry_run) {
        return {
          dry_run: true, from: p.from, to: p.to, ip: p.ipAddress,
          steps,
          password_source: secret !== undefined ? 'in hand (masked above)' : 'pending: useRecorderPassword on the confirmed run',
          note: 'Nothing was sent. Passwords are masked. Steps run in order; B frees the address so C never hits the duplicate-IP 403. Recording follows the channel number: history stays under the old channel.',
        };
      }
      const applied: { step: string; path: string }[] = [];
      try {
        for (const s of steps) {
          const raw = s.body.replace('<password>***</password>', `<password>${xmlEscape(secret as string)}</password>`);
          await isapiPut(cfg, s.path, raw);
          applied.push({ step: s.step, path: s.path });
        }
      } catch (e) {
        if (e instanceof HcError && e.code === 'FORBIDDEN') {
          throw new HcError(
            'FORBIDDEN',
            `Move stopped at step ${applied.length + 1} of ${steps.length} (HTTP 403): ${applied.length ? `applied: ${applied.map((a) => a.path).join(', ')}.` : 'nothing was applied.'} Same three 403s as a plain channel write, in order: (1) ACCOUNT — retry with the Administrator profile (wrong password is 401, not 403). (2) DUPLICATE IP — the pre-check passed, but another client may have bound the address between the read and the write. (3) FIRMWARE — only DELETE/capabilities are refused as Administrator.`,
          );
        }
        throw e;
      }
      // Close the loop the way the manual flow does: both channels re-read.
      const verify = listOf(asRecord(await isapiGet(cfg, '/ContentMgmt/InputProxy/channels/status')), 'InputProxyChannelStatus')
        .map((c) => describeChannel(c))
        .filter((c) => Number(c.id) === p.from || Number(c.id) === p.to);
      return { moved: true, from: p.from, to: p.to, ip: p.ipAddress, applied, verify };
    }
    case 'hd_channel_remove': {
      const p = channelRemoveBody.parse(args);
      const path = `/ContentMgmt/InputProxy/channels/${p.id}`;
      if (!p.confirmed) {
        throw new Error(
          'Refused: retry with confirmed:true after explicit user approval. Removing a channel takes the camera off the recorder and its recordings stop being reachable.',
        );
      }
      if (p.dry_run) {
        return { dry_run: true, path, method: 'DELETE', id: p.id, note: 'Nothing was sent.' };
      }
      try {
        return await isapiDelete(cfg, path);
      } catch (e) {
        if (e instanceof HcError && e.code === 'FORBIDDEN') {
          throw new HcError(
            'FORBIDDEN',
            `This recorder refused the channel delete (HTTP 403) on ${path}. Measured on 2026-10-01 with an Administrator profile (admin, 12/12) on a DS-7616NXI-K2/16P/VPro, V4.90.310: deleting a real adopted channel (id 16) is refused, same as the /Event/notification writes on this unit, so a refusal here reads as a firmware limitation rather than a wrong password (a wrong password answers 401, not 403).`,
          );
        }
        throw e;
      }
    }
    default: {
      const known = TOOL_DEFS.map((t) => t.name);
      throw new Error(`Unknown tool: ${name}. Available: ${known.join(', ')}`);
    }
  }
}
