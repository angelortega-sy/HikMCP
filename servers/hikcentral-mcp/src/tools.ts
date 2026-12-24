import { createWriteStream, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { auditLog, blankDeclaredValues, capPayload, describeProtocol, doctorNote, findHcEndpoint, Findings, HC_ENDPOINTS, nearestPaths, hostProblem, hcPost, hcPostPaged, isOrderedWindow, normalizeGatewayTime, readonlyFinding, renderPlayerHtml, readConfig, readProfiles, resolveProfile, searchManualsHybrid, servePlayerHtml, tcpProbe, toGatewayTime, type HcConfig, type HcProfile, type ServedPlayer } from '@hikmcp/shared';
import { runSiteHealth, siteHealthBody, gatewayState } from './siteHealth.js';
import { guide } from './guide.js';

export { siteHealthBody };

// Single source of truth for what this server exposes. `write:true` tools move
// physical state (PTZ, doors, alarms...) and require confirmed:true + dry_run
// support; with HIKCENTRAL_READONLY=1 they are not registered at all.
// Every entry carries a `description` because this is the ONE place the model
// reads before it reads any doc: an MCP client shows the tool list and nothing
// else. A tool that falls back to its own name is a tool the model has to guess
// about, and 19 of 27 were doing exactly that (measured 2026-10-02, P2-3 of the
// review). One operational line each, not an essay: the long version belongs in
// docs/ or in a prompt, and a river of text in the catalogue is what made the
// three that already had one unreadable.
export const TOOL_DEFS = [
  { name: 'hc_version', write: false, description: 'hc_version (HikCentral) — version y produceName del gateway. La tool mas barata para confirmar que la conexion y la firma HMAC funcionan.' },
  { name: 'hc_device_list', write: false, description: 'hc_device_list (HikCentral) — grabadores del sitio con estado online/offline ya resuelto (el campo status crudo del gateway dice 2 = CAIDA) y su IP, que es el dato que hace falta para pasar a hd_*.' },
  { name: 'hc_camera_list', write: false, description: 'hc_camera_list (HikCentral) — camaras del sitio con su cameraIndexCode del GATEWAY. Ese id NO es el numero de canal del grabador y es lo que exigen las tools de video. OJO: ignora pageSize, pide 3 y devuelve todas.' },
  { name: 'hc_site_health', write: false, description: 'hc_site_health (HikCentral) — estado del sitio en una llamada: version de plataforma, grabadores, camaras en linea o caidas. El gateway NO ve el disco: lo reporta como NO_DISK_TELEMETRY con las IPs para que hd_* lo consulte.' },
  { name: 'hc_preview_urls', write: false, description: 'hc_preview_urls (HikCentral) — URLs CRUDAS de la camara EN VIVO. Default rtsp, que no reproduce ningun navegador; con protocol:"hls" da el m3u8 del media server, que si. Para ver en el navegador usa hc_view_camera, que ademas genera la pagina.' },
  { name: 'hc_view_camera', write: false, description: 'hc_view_camera (HikCentral) — genera la PAGINA del reproductor para ver la camara EN VIVO en el navegador (default hls). OJO: es el preview EN DIRECTO, no una grabacion; para un tramo ya grabado esta hc_video_playback_urls. Se sirve desde 127.0.0.1 con token de un uso porque abierto como file:// los navegadores con hls.js no pueden pedir la playlist. Si el m3u8 anuncia H.265/HEVC (hvc1/hev1) la respuesta trae warning: Chrome y Edge avanzan el tiempo y no pintan frames.' },
  { name: 'hc_preset_list', write: false, description: 'hc_preset_list (HikCentral) — presets de PTZ de una camara (por indice de preset), para mover la camara a una posicion guardada.' },
  { name: 'hc_snapshot', write: false, description: 'hc_snapshot (HikCentral) — foto fija de la camara. Devuelve la URL, no la imagen.' },
  { name: 'hc_door_list', write: false, description: 'hc_door_list (HikCentral) — puertas del sitio con su estado. Los campos de estado del gateway vienen en chino en algunos firmware; la tool los nombra tal cual para no inventar la traduccion.' },
  { name: 'hc_ptz_control', write: true, description: 'hc_ptz_control (HikCentral) — WRITE: mueve la camara (pan/tilt/zoom). Exige confirmed:true y por defecto corre en dry_run, que imprime el cuerpo exacto sin enviarlo. Es fisico: la camara se mueve de verdad.' },
  { name: 'hc_door_control', write: true, description: 'hc_door_control (HikCentral) — WRITE: abre o cierra una puerta. Exige confirmed:true y dry_run por defecto. Es la tool de mayor consecuencia fisica del server.' },
  { name: 'hc_alarm_trigger', write: true, description: 'hc_alarm_trigger (HikCentral) — WRITE: dispara una alarma en el sitio. Exige confirmed:true y dry_run por defecto.' },
  { name: 'hc_acs_events', write: false, description: 'hc_acs_events (HikCentral) — HISTORICO DE ACCESO DEL GATEWAY: quien abrio que puerta y cuando, con temperatura y mascara. Es el API de control de acceso del gateway (V1.5.0+), distinto de hc_event_search (alarmas genericas) y de hd_acs_events (el terminal). accion swipes|pictures|application_result.' },
  { name: 'hc_acs_groups', write: false, hybrid: true, description: 'hc_acs_groups (HikCentral) — grupos o niveles de acceso: quien esta en cada grupo y con que horario puede pasar. accion list|persons|schedule|add|update|delete|add_persons|delete_persons. Las escrituras exigen confirmed:true y dry_run por defecto; con HIKCENTRAL_READONLY=1 quedan bloqueadas.' },
  { name: 'hc_acs_persons', write: false, hybrid: true, description: 'hc_acs_persons (HikCentral) — personas del gateway: listado, ficha, foto, alta, edicion, cara y huella. NO borra: el gateway exige adminPassword para borrar y una credencial no viaja por el chat.' },
  { name: 'hc_acs_devices', write: false, description: 'hc_acs_devices (HikCentral) — dispositivos de control de acceso (acsDevice) y puertas (acsDoor) del gateway: lista, detalle del dispositivo, puertas por filtro, detalle de puerta y puertas de una region. Distinto de hd_acs_doors, que es el terminal.' },
  { name: 'hc_acs_visitors', write: false, hybrid: true, description: 'hc_acs_visitors (HikCentral) — visitantes del gateway: los registrados, las citas, los credenciales y el QR, y el check-out. Las escrituras exigen confirmed:true y dry_run por defecto.' },
  { name: 'hc_acs_vehicles', write: false, hybrid: true, description: 'hc_acs_vehicles (HikCentral) — vehiculos y matriculas del gateway: listado por grupo de vehiculos, ficha, lista negra (blocklist) con su alta, edicion y baja, y los parkings. Las escrituras exigen confirmed:true y dry_run por defecto.' },
  { name: 'hc_person_search', write: false, description: 'hc_person_search (HikCentral) — busca personas en el sitio (ANPR/reconocimiento). Filtros opcionales de tiempo, pagina y tamano.' },
  { name: 'hc_vehicle_group_list', write: false, description: 'hc_vehicle_group_list (HikCentral) — grupos de vehiculos configurados, para saber contra que grupo comparar una matricula.' },
  { name: 'hc_vehicle_search', write: false, description: 'hc_vehicle_search (HikCentral) — busca vehiculos por matricula y ventana temporal en el historico del sitio.' },
  { name: 'hc_video_playback_urls', write: false, description: 'hc_video_playback_urls (HikCentral) — TRAMO YA GRABADO (a diferencia de hc_view_camera, que es EN VIVO). MEDIDO 2026-10-02 CON curl: el m3u8 de lo GRABADO da 404 en esta instalacion del gateway (misma URL cacheada para ventanas distintas); el HLS EN VIVO del mismo media server da 200 con CORS *. Es un defecto del gateway, no de esta tool. SIEMPRE entrega el campo list con los tramos reales (horas y tamano, y coincide con el grabador) y NUNCA entregues la url muerta como si funcionara. cameraIndexCode es el id del GATEWAY (sale de hc_camera_list), los tiempos van sin Z ni ms, y el default protocol es rtsp.' },
  { name: 'hc_video_download_status', write: false, description: 'hc_video_download_status (HikCentral) — estado de una descarga de video en curso (percent, url). El PRIMER poll tras el download SIEMPRE responde percent 0 (el job solo se encola: medido en vivo, el segundo poll ~20-40 s despues ya dice 100), asi que usa wait:<segundos> para que la tool.poll sola hasta 100 y no leas un 0 inicial como un fallo. Con save:true y percent 100 baja el clip del propio gateway a .cache/hikmcp/videos (o HIKCENTRAL_VIDEO_DIR) y devuelve file y bytes; tope 200 MB y 120 s. OJO: al llegar a percent 100 el gateway aun sirve un archivo PROVISIONAL que no se reproduce (cabecera IMKH), asi que la tool reintenta la misma URL hasta que el contenedor sea un MP4 de verdad. El downloadID caduca a los 10 minutos. La ventana de descarga del gateway es de 60 s como maximo.' },
  { name: 'hc_video_download', write: true, description: 'hc_video_download (HikCentral) — WRITE: pide al gateway descargar un tramo a disco/storage. Exige confirmed:true y dry_run por defecto. La descarga es asincrona: luego se consulta con hc_video_download_status. Solo acepta ventanas de <=60 s; para tramos mas largos usa hc_video_download_stitch.' },
  { name: 'hc_video_download_stitch', write: true, description: 'hc_video_download_stitch (HikCentral) — WRITE: lo mismo que hc_video_download pero para tramos de MAS de 60 s: parte la ventana en trozos consecutivos de <=60 s y lanza una descarga por trozo. Exige confirmed:true y dry_run por defecto (dry_run devuelve el plan de trozos sin trafico). Cada trozo se consulta con hc_video_download_status; los segmentos quedan sueltos, sin unir.' },
  { name: 'hc_region_list', write: false, description: 'hc_region_list (HikCentral) — regiones/areas del sitio. Las claves vienen en MINUSCULAS, no como en el ejemplo del YAML del fabricante.' },
  { name: 'hc_region_cameras', write: false, description: 'hc_region_cameras (HikCentral) — cameras que pertenecen a una region. Sirve para acotar la busqueda cuando el sitio es grande.' },
  { name: 'hc_site_list', write: false, description: 'hc_site_list (HikCentral) — sitios accesibles con la credencial actual, con su siteID. Sirve para saber en que sitio estas antes de tocar nada.' },
  { name: 'hc_record_server_list', write: false, description: 'hc_record_server_list (HikCentral) — servidores de grabacion del sitio y su espacio en disco. OJO: el gateway no expone el espacio del disco local del equipo (eso es hd_storage_checks por ISAPI).' },
  { name: 'hc_event_search', write: false, description: 'hc_event_search (HikCentral) — busca eventos del sitio por tipo y ventana temporal. Cero resultados NO prueba que no pasara nada: el filtro de tipos es explicito, asi que siempre reporta los codigos que consultaste.' },
  { name: 'hc_event_subscribe', write: true, description: 'hc_event_subscribe (HikCentral) — WRITE: empieza a recibir eventos del sitio (stream de alarmas). Exige confirmed:true y dry_run por defecto. Hay que cerrarlo despues con hc_event_unsubscribe o el gateway sigue empujando.' },
  { name: 'hc_event_unsubscribe', write: true, description: 'hc_event_unsubscribe (HikCentral) — WRITE: corta la suscripcion de eventos abierta con hc_event_subscribe. Exige confirmed:true y dry_run por defecto.' },
  { name: 'hc_knowledge_search', write: false, description: 'hc_knowledge_search (HikCentral) — busqueda offline (BM25, sin conexion ni credenciales) en los manuales de HikCentral y en el catalogo de 234 rutas OpenAPI. Acepta preguntas en espanol o ingles (sinonimos de dominio: grabacion, puerta, matricula...) y codigos exactos. endpoints[] trae la ruta lista para hc_api_call (read:false = escritura).' },
  { name: 'hc_api_call', write: false, hybrid: true, description: 'hc_api_call (HikCentral) — llama CUALQUIER endpoint documentado del gateway (234 del openapi-api.yaml: visitantes, personas, niveles de acceso, parking, FRS, alarmas I/O...) que no tenga tool propia. Descubre la ruta y el body de ejemplo con hc_knowledge_search (resultados kind:"endpoint"). Solo acepta rutas del catalogo. Las de LECTURA corren directo; las de ESCRITURA exigen confirmed:true, corren en dry_run por defecto y HIKCENTRAL_READONLY=1 las rechaza. Si existe una tool curada (hc_camera_list, hc_door_control...), usa esa.' },
  { name: 'hc_doctor', write: false, description: 'hc_doctor (HikCentral) — por que este server no contesta. Solo lectura y NO necesita credenciales: cada check devuelve un hallazgo con su fix. Cubre variables declaradas pero vacias, perfiles, HIKCENTRAL_CA_FILE sin NODE_EXTRA_CA_CERTS (la CA nunca se usa), NODE_TLS_REJECT_UNAUTHORIZED, audit que se va a stderr porque no hay HIKCENTRAL_AUDIT_FILE, el timeout de 10 s por defecto y si HIKCENTRAL_READONLY=1 esta ocultando las 7 escrituras. probe:true firma una peticion real y detecta el reloj desfasado (la firma HMAC lleva timestamp). Nunca imprime secretos.' },
  { name: 'hc_guide', write: false, description: 'hc_guide (HikCentral) — diagnostico guiado de "por que no funciona X": topic:"salud" (version, grabadores, camaras en linea o caidas y el disco que el gateway no ve) y topic:"puerta" (puerta, terminal en linea o caido, estado de puerta sin traducir, niveles de acceso, personas y la accion de abrir). Lee con las tools que ya existen, traduce cada valor, dice que falta, donde esta en la UI y que llamada hc_* existente lo arregla. Nunca escribe: cada accion propuesta exige confirmed:true y dry_run:false en su propia tool, y abrir una puerta es fisico.' },
] as const;

export type ToolName = (typeof TOOL_DEFS)[number]['name'];

// Single source of truth for the guided flows, same reasoning as TOOL_DEFS
// above: prompts are part of what a client sees, so their names belong next to
// the tools. They used to live only in a hardcoded array inside
// prompts.test.ts, so deleting a `server.prompt` line passed every gate and the
// client simply lost the flow. `pnpm verify-registration` now diffs
// prompts/list against this list.
export const PROMPT_NAMES = ['diagnostico-sitio', 'ver-camara', 'investigar-grabacion', 'investigar-eventos'] as const;

export const WRITE_TOOL_NAMES = TOOL_DEFS.filter((t) => t.write).map((t) => t.name);

export function visibleTools(cfg: HcConfig): ToolName[] {
  const names = TOOL_DEFS.map((t) => t.name);
  return ((cfg.readOnly ? names.filter((n) => !(WRITE_TOOL_NAMES as readonly string[]).includes(n)) : names)) as ToolName[];
}

/** hc_guide: one tool with an enum, so the whole guided surface costs a single catalogue entry. */
export const guideBody = z.object({
  topic: z.enum(['salud', 'puerta', 'canal', 'directo', 'grabacion', 'eventos', 'matricula']).default('salud'),
  /** Optional identifiers: the camera, the window or the plate the symptom is about. */
  cameraIndexCode: z.string().min(1).max(64).optional(),
  beginTime: z.string().min(1).max(40).optional(),
  endTime: z.string().min(1).max(40).optional(),
  eventTypes: z.string().min(1).max(64).optional(),
  vehiclePlate: z.string().min(1).max(32).optional(),
});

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

// The ACS routes of the gateway answer the same {total, list} envelope as the
// rest of the platform, but hcPostPaged throws the total away and stops at the
// first empty page. These helpers keep the total (so a caller can say "84 of
// 120" instead of inventing a count) and stop at MAX_PAGES like the rest of
// the codebase does.
const ACS_MAX_PAGES = 20;
async function acsPaged(cfg: HcConfig, path: string, body: Record<string, unknown>): Promise<{ rows: unknown[]; total: number | null }> {
  const pageSize = Number(body.pageSize ?? 100);
  let pageNo = Number(body.pageNo ?? 1);
  const rows: unknown[] = [];
  let total: number | null = null;
  for (let i = 0; i < ACS_MAX_PAGES; i++) {
    const data = await hcPost(cfg, path, { ...body, pageNo, pageSize }) as { total?: number; list?: unknown[] } | null;
    if (!data) break;
    if (typeof data.total === 'number') total = data.total;
    const list = data.list ?? [];
    rows.push(...list);
    if (!list.length || (total !== null && rows.length >= total)) break;
    pageNo += 1;
  }
  return { rows, total };
}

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
  dry_run: z.boolean().default(true),
});

// YAML /api/acs/v1/door/doControl: up to 10 doors per call.
// controlType: 0-remain open, 1-close, 2-open, 3-remain closed.
// controlDirection: 0-entry, 1-exit (regular doors: 0 only).
export const doorBody = z.object({
  doorIndexCodes: z.array(z.string()).min(1).max(10),
  controlType: z.number().int().min(0).max(3),
  controlDirection: z.number().int().min(0).max(1).default(0),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(true),
});

// ---------------------------------------------------------------------------
// Control de acceso del gateway (API /api/acs/v1 + /api/resource/v1).
// El gateway tiene su propio plano de acceso, distinto del terminal ISAPI
// (hd_acs_*): aqui manda el indice del gateway (indexCode), no el numero de
// puerta del equipo. Todo lo que se lee trae pageNo/pageSize; lo que se
// escribe exige confirmed:true y corre en dry_run por defecto.
// ---------------------------------------------------------------------------

// /api/acs/v1/door/events (V1.5.0): historial de fichajes. temperatureStatus
// y maskStatus son -1 = "sin filtrar" segun el ejemplo del fabricante.
export const acsEventsBody = z.object({
  action: z.enum(['swipes', 'pictures', 'application_result']).default('swipes'),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  eventType: z.number().int().optional(),
  personName: z.string().optional(),
  personId: z.string().optional(),
  personCode: z.string().optional(),
  doorIndexCodes: z.array(z.string()).optional(),
  temperatureStatus: z.number().int().optional(),
  maskStatus: z.number().int().optional(),
  sortField: z.string().default('SwipeTime'),
  orderType: z.number().int().default(1),
  picUri: z.string().optional(),
  applicationResultType: z.number().int().optional(),
  resultType: z.number().int().optional(),
  pageNo: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
});

// /api/acs/v1/privilege/group (V2.0.0) y /api/acs/v1/schedule/accessSchedule/get.
export const acsGroupsBody = z.object({
  action: z.enum(['list', 'persons', 'schedule', 'add', 'update', 'delete', 'add_persons', 'delete_persons']).default('list'),
  type: z.number().int().default(1),
  privilegeGroupId: z.string().optional(),
  privilegeGroupName: z.string().optional(),
  description: z.string().optional(),
  isDefault: z.number().int().optional(),
  timeScheduleIndexCode: z.string().optional(),
  elementIds: z.array(z.string()).optional(),
  personIds: z.array(z.string()).optional(),
  pageNo: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// /api/resource/v1/person/* : las personas del gateway. NO hay accion de
// borrado a proposito: /person/single/delete exige adminPassword (credencial
// del operador) y ese valor no se pide nunca por chat.
export const acsPersonsBody = z.object({
  action: z.enum(['list', 'info', 'picture', 'add', 'update', 'face', 'fingerprint', 'static_qrcode', 'dynamic_qrcode']).default('list'),
  personId: z.string().optional(),
  personCode: z.string().optional(),
  personName: z.string().optional(),
  personFamilyName: z.string().optional(),
  personGivenName: z.string().optional(),
  picUri: z.string().optional(),
  cardNo: z.string().optional(),
  orgIndexCode: z.string().optional(),
  gender: z.number().int().optional(),
  phoneNo: z.string().optional(),
  email: z.string().optional(),
  remark: z.string().optional(),
  faceData: z.string().optional(),
  fingerPrints: z.array(z.object({
    fingerPrintIndexCode: z.string().optional(),
    fingerPrintName: z.string().optional(),
    fingerPrintData: z.string().optional(),
    relatedCardNo: z.string().optional(),
  })).optional(),
  cards: z.array(z.object({ cardNo: z.string() })).optional(),
  keyfobs: z.array(z.object({ keyfobNo: z.string() })).optional(),
  beginTime: z.string().optional(),
  endTime: z.string().optional(),
  employeeID: z.string().optional(),
  validity: z.number().int().optional(),
  openLockTimes: z.number().int().optional(),
  qrType: z.number().int().optional(),
  appendInfo: z.array(z.number().int()).optional(),
  pageNo: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// /api/resource/v1/acsDevice/* y /api/resource/v1/acsDoor/*.
export const acsDevicesBody = z.object({
  action: z.enum(['devices', 'device_info', 'doors', 'door_info', 'region_doors']).default('devices'),
  acsDevIndexCode: z.string().optional(),
  acsDevName: z.string().optional(),
  doorIndexCode: z.string().optional(),
  doorName: z.string().optional(),
  regionIndexCode: z.string().optional(),
  pageNo: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
});

// /api/visitor/v1/* : visitantes, citas y credenciales. Las citas y los
// registros se filtran SIEMPRE por ventana y el gateway exige el formato
// con offset numerico ("2026-10-01T00:00:00+08:00"), medido en vivo.
export const acsVisitorsBody = z.object({
  action: z.enum(['visitors', 'visitor_info', 'appointments', 'registers', 'qr', 'groups', 'group_info', 'check_out', 'appointment_add', 'appointment_update', 'appointment_delete', 'registerment_add']).default('visitors'),
  visitorId: z.string().optional(),
  appointRecordId: z.string().optional(),
  visitorName: z.string().optional(),
  visitorFamilyName: z.string().optional(),
  visitorGivenName: z.string().optional(),
  visitorGroupName: z.string().optional(),
  visitorGroupID: z.string().optional(),
  groupIndexCode: z.string().optional(),
  identifiyCode: z.string().optional(),
  identiCode: z.string().optional(),
  companyName: z.string().optional(),
  certificateNo: z.string().optional(),
  certificateType: z.number().int().optional(),
  phoneNumber: z.string().optional(),
  email: z.string().optional(),
  plateNo: z.string().optional(),
  gender: z.number().int().optional(),
  remark: z.string().optional(),
  visitReason: z.string().optional(),
  visitPurpose: z.string().optional(),
  visitPurposeType: z.number().int().optional(),
  receptionistId: z.string().optional(),
  visitorStatus: z.string().optional(),
  appointCode: z.string().optional(),
  interviewName: z.string().optional(),
  appointStartTime: z.string().optional(),
  appointEndTime: z.string().optional(),
  visitStartTime: z.string().optional(),
  visitEndTime: z.string().optional(),
  faceData: z.string().optional(),
  cards: z.array(z.object({ cardNo: z.string() })).optional(),
  sortField: z.string().optional(),
  orderType: z.number().int().optional(),
  pageNo: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
  pageIndex: z.number().int().min(1).default(1),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// /api/resource/v1/vehicle/* y /api/vehicle/v1/vehicle/blocklist/*.
// El blocklist pagina con pageIndex/pageSize (no pageNo): verificado en el
// catalogo, es la unica ruta de este grupo que cambia la convencion.
export const acsVehiclesBody = z.object({
  action: z.enum(['list', 'info', 'blocklist', 'blocklist_add', 'blocklist_modify', 'blocklist_delete', 'parking_lots']).default('list'),
  vehicleGroupIndexCode: z.string().optional(),
  vehicleIndexCode: z.string().optional(),
  vehicleIndexCodes: z.string().optional(),
  plateNo: z.string().optional(),
  plateCategory: z.string().optional(),
  plateArea: z.string().optional(),
  vehicleColor: z.string().optional(),
  personId: z.string().optional(),
  personGivenName: z.string().optional(),
  personFamilyName: z.string().optional(),
  phoneNo: z.string().optional(),
  description: z.string().optional(),
  effectiveDate: z.string().optional(),
  expiredDate: z.string().optional(),
  keyWords: z.string().optional(),
  pageNo: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
  pageIndex: z.number().int().min(1).default(1),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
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
  dry_run: z.boolean().default(true),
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

// Chrome and Edge play the HLS timeline and paint nothing when the playlist
// advertises HEVC. One short GET of the URL the gateway already returned.
// A failure, or a playlist with no codec, adds no warning.
const HLS_CODEC_PROBE_MS = 3000;
const HLS_CODEC_PROBE_CHARS = 64_000;
const HEVC_PLAYLIST = /hvc1|hev1/i;
const HEVC_WARNING = 'HLS playlist is H.265/HEVC (hvc1/hev1): Chrome and Edge advance the timeline and paint no frames. Safari and VLC can play it. streamType 1 is the substream; probe that playlist too and do not assume it is H.264.';

/** Stop once the cap is reached. `res.text()` would buffer the whole playlist
 * before the slice threw the rest away. */
async function readCappedText(res: Response, maxChars: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return (await res.text()).slice(0, maxChars);
  const dec = new TextDecoder();
  let out = '';
  try {
    while (out.length < maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      out += dec.decode(value, { stream: true });
    }
    out += dec.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
  return out.slice(0, maxChars);
}

async function hlsHevcWarning(url: string): Promise<string | undefined> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), HLS_CODEC_PROBE_MS);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) return undefined;
    const text = await readCappedText(res, HLS_CODEC_PROBE_CHARS);
    return HEVC_PLAYLIST.test(text) ? HEVC_WARNING : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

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

export const downloadStatusBody = z.object({
  downloadID: z.union([z.string(), z.number()]),
  save: z.boolean().default(false),
  // El PRIMER poll siempre devuelve percent 0 (medido en vivo 2026-10-19: el
  // job se encola y tarda ~20-40 s; el siguiente poll ya dice 100). Con
  // wait>0 (SEGUNDOS) la tool hace el poll sola hasta percent 100 o hasta que
  // se agote el tiempo, para que "percent 0" no se lea como un fallo del job.
  wait: z.number().int().min(0).max(120).default(0),
});

/** Espera sin bloquear el event loop (el poll del gateway es HTTP). */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Cada cuánto se repite el poll del gateway mientras esperamos el clip. */
export const DOWNLOAD_POLL_INTERVAL_MS = 1_000;

/**
 * Polls /api/video/v1/downloadURL until the clip is ready (percent 100 + url)
 * or the deadline passes. The downloadID lives 10 minutes, so waiting longer
 * than that is pointless: the job would be lost and would have to be queued
 * again.
 */
export async function pollDownloadStatus(
  cfg: HcConfig,
  downloadID: string | number,
  waitMs: number,
): Promise<{ status: { percent?: string | number; url?: string } | null; attempts: number; waited_ms: number }> {
  const started = Date.now();
  const deadline = started + waitMs;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const status = await hcPost(cfg, '/api/video/v1/downloadURL', { downloadID }) as { percent?: string | number; url?: string } | null;
    const done = Number(status?.percent) >= 100 && typeof status?.url === 'string' && status.url.length > 0;
    const left = deadline - Date.now();
    if (done || waitMs <= 0 || left <= 0) return { status, attempts, waited_ms: Date.now() - started };
    await sleep(Math.min(DOWNLOAD_POLL_INTERVAL_MS, left));
  }
}

/** A 60 s window is ~60 MB even at 8 Mbps; anything far above is not a clip. */
export const VIDEO_SAVE_MAX_BYTES = 200 * 1024 * 1024;
export const VIDEO_SAVE_TIMEOUT_MS = 120_000;

/**
 * The gateway serves a PROVISIONAL body the moment percent hits 100, not the
 * final clip (measured live 2026-10-20 on a HikCentral Professional V3.1.0.0):
 * the first fetch right after percent 100 returned an 8.101.718-byte body whose
 * header was "IMKH" — no ftyp, no moov, no mdat — and that does not play. The
 * SAME url ~10 s later served the final 7.483.531-byte MP4 (ftyp mp42 at
 * offset 4, moov at 32, mdat at 32017) with a deterministic sha256. The url is
 * right, the container is just not finished yet: fetch until the header says
 * "this really is an MP4" and only then write it to disk.
 */
export const VIDEO_SETTLE_ATTEMPTS = 6;
export const VIDEO_SETTLE_DELAY_MS = 5_000;

/** Espera entre reintentos cuando el gateway sirve un archivo provisional. */
export function videoSettleDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.HIKCENTRAL_VIDEO_SETTLE_DELAY_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : VIDEO_SETTLE_DELAY_MS;
}

/** Bytes of the head we keep to identify the container. */
const CONTAINER_HEAD_BYTES = 64;

/**
 * True when the first bytes are the real container. The provisional body the
 * gateway serves right after percent 100 starts with "IMKH" and is rejected
 * here, so it never reaches the disk.
 */
export function isPlayableContainer(head: Buffer, ext: 'mp4' | 'avi'): boolean {
  if (head.length < 12) return false;
  if (ext === 'avi') {
    return head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'AVI ';
  }
  return head.subarray(4, 8).toString('latin1') === 'ftyp';
}

/** Says what the head actually looked like, so the error is actionable. */
function describeContainer(head: Buffer, ext: 'mp4' | 'avi'): string {
  if (head.length < 12) return `the body is only ${head.length} bytes`;
  const printable = (b: Buffer): string => b.toString('latin1').replace(/[^\x20-\x7e]/g, '.');
  if (ext === 'avi') {
    return `the header is "${printable(head.subarray(0, 4))}"/"${printable(head.subarray(8, 12))}", not RIFF/AVI`;
  }
  return `the first bytes are "${printable(head.subarray(0, 4))}" and there is no "ftyp" at offset 4 (found "${printable(head.subarray(4, 8))}")`;
}

export function videoDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.HIKCENTRAL_VIDEO_DIR || join(process.cwd(), '.cache', 'hikmcp', 'videos'));
}

/**
 * Fetch the finished clip the gateway prepared into videoDir(). The URL comes
 * from the gateway response, so it is only followed when it points back at the
 * gateway itself: anything else would turn the tool into a fetch-anything proxy.
 *
 * The gateway serves a provisional body right after percent 100 (header
 * "IMKH", not playable), so the fetch is retried until the container header is
 * real. Saving the provisional body is worse than failing: it is a file that
 * looks like a clip and plays like nothing.
 */
export async function saveDownload(cfg: HcConfig, downloadID: string | number, url: string): Promise<{ file: string; bytes: number; attempts: number }> {
  const id = String(downloadID).replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) throw new Error('Refused: downloadID has no usable characters for a file name.');
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('Refused: the gateway returned a download url that is not absolute.'); }
  const gatewayHost = cfg.host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!/^https?:$/.test(u.protocol) || u.hostname.replace(/^\[|\]$/g, '').toLowerCase() !== gatewayHost) {
    throw new Error(`Refused: download url host '${u.hostname}' is not the gateway (HIKCENTRAL_HOST); not following it.`);
  }
  const ext: 'mp4' | 'avi' = /\.avi$/i.test(u.pathname) ? 'avi' : 'mp4';
  const dir = videoDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.${ext}`);
  const part = `${file}.part`;
  const deadline = Date.now() + VIDEO_SAVE_TIMEOUT_MS;
  let lastWhy = 'the container header is not valid';

  for (let attempt = 1; attempt <= VIDEO_SETTLE_ATTEMPTS; attempt++) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), left);
    let bytes = 0;
    let head = Buffer.alloc(0);
    try {
      const res = await fetch(u, { signal: ctrl.signal });
      if (!res.ok || !res.body) throw new Error(`Gateway HTTP ${res.status} fetching the prepared clip.`);
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > VIDEO_SAVE_MAX_BYTES) throw new Error(`Clip is ${declared} bytes, above the ${VIDEO_SAVE_MAX_BYTES} cap.`);
      const out = createWriteStream(part);
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          const buf = Buffer.from(chunk);
          bytes += buf.byteLength;
          if (bytes > VIDEO_SAVE_MAX_BYTES) throw new Error(`Clip exceeded the ${VIDEO_SAVE_MAX_BYTES} byte cap; aborted.`);
          if (head.length < CONTAINER_HEAD_BYTES) head = Buffer.concat([head, buf]).subarray(0, CONTAINER_HEAD_BYTES);
          if (!out.write(buf)) await new Promise<void>((r) => out.once('drain', () => r()));
        }
      } finally {
        await new Promise<void>((r) => out.end(r));
      }
      // The container is the gate: a provisional body (or a body that does not
      // match the announced length) is thrown away and the same url asked
      // again — the gateway keeps serving the same url until it is done.
      if (!isPlayableContainer(head, ext)) {
        lastWhy = describeContainer(head, ext);
      } else if (declared > 0 && bytes !== declared) {
        lastWhy = `the body was ${bytes} bytes but the gateway announced ${declared}`;
      } else {
        renameSync(part, file);
        return { file, bytes, attempts: attempt };
      }
    } catch (e) {
      try { unlinkSync(part); } catch { /* nothing written */ }
      if (ctrl.signal.aborted) throw new Error(`Timed out after ${VIDEO_SAVE_TIMEOUT_MS / 1000}s fetching the prepared clip.`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
    // Provisional (or truncated): drop it and try the same url again.
    try { unlinkSync(part); } catch { /* nothing written */ }
    if (attempt === VIDEO_SETTLE_ATTEMPTS) break;
    await sleep(Math.min(videoSettleDelayMs(), Math.max(0, deadline - Date.now())));
  }
  throw new Error(`The gateway served a provisional file ${VIDEO_SETTLE_ATTEMPTS} times in ${VIDEO_SAVE_TIMEOUT_MS / 1000}s (${lastWhy}); the clip never became playable.`);
}

export const downloadBody = z.object({
  url: z.string(),
  authentication: z.string(),
  beginTime: z.string(),
  endTime: z.string(),
  videoType: z.number().int().min(0).max(1).default(1),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(true),
});

// hc_video_download_stitch: mismo inicio de descarga, pero la ventana puede
// pasar de 60 s porque se parte en trozos consecutivos de <=60 s (el gateway
// rechaza ventanas mas largas con el mismo code 2 que usa para fechas mal
// formadas, medido en vivo 2026-09-29). chunkSeconds acota el tamano de cada
// trozo; maxChunks acota el total para no encolarle al gateway media hora de
// tareas de un golpe (cada downloadID vive 10 min y cada trozo se consulta
// aparte, asi que ventanas enormes se vuelven ingobernables).
export const downloadStitchBody = z.object({
  url: z.string(),
  authentication: z.string(),
  beginTime: z.string(),
  endTime: z.string(),
  videoType: z.number().int().min(0).max(1).default(1),
  chunkSeconds: z.number().int().min(10).max(60).default(60),
  maxChunks: z.number().int().min(1).max(30).default(10),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(true),
});

/** Parte [beginMs, endMs) en trozos consecutivos de como maximo chunkMs. Puro: sin red, sin formato. */
export function splitDownloadWindow(beginMs: number, endMs: number, chunkMs: number): Array<{ beginMs: number; endMs: number }> {
  const out: Array<{ beginMs: number; endMs: number }> = [];
  for (let s = beginMs; s < endMs; s += chunkMs) out.push({ beginMs: s, endMs: Math.min(s + chunkMs, endMs) });
  return out;
}

/** El downloadID viaja donde el gateway quiera (plano o bajo data): best-effort, null si no aparece. El raw queda visible igual. */
export function extractDownloadId(res: unknown): string | number | null {
  if (typeof res === 'string' || typeof res === 'number') return res;
  if (res && typeof res === 'object') {
    const r = res as Record<string, unknown>;
    const direct = r.downloadID ?? r.downloadId ?? r.id;
    if (typeof direct === 'string' || typeof direct === 'number') return direct;
    const data = r.data;
    if (data && typeof data === 'object') {
      const inner = (data as Record<string, unknown>).downloadID ?? (data as Record<string, unknown>).downloadId;
      if (typeof inner === 'string' || typeof inner === 'number') return inner;
    }
  }
  return null;
}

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
  dry_run: z.boolean().default(true),
});

// YAML /api/eventService/v1/eventUnSubscriptionByEventTypes.
export const unsubscribeBody = z.object({
  eventTypes: z.array(z.number().int().min(100000).max(2147483647)).min(1).max(256),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(true),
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

// hc_api_call: the escape hatch for the ~210 documented routes without a
// curated tool. The catalogue decides read vs write, never the caller: a model
// that labels its own call "read" is exactly the failure this guards against.
export const apiCallBody = z.object({
  path: z.string().min(5).max(200),
  body: z.record(z.string(), z.unknown()).default({}),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

const DOCTOR_NOTE = doctorNote('gateway');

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
      const data = await searchManualsHybrid(p.query, { docPrefix: 'Hikcentral', topK: p.topK, endpoints: HC_ENDPOINTS });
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
    case 'hc_guide': {
      // The guide reads through the tools that already exist: no endpoint is
      // duplicated and the normalisation can never drift from them.
      const p = guideBody.parse(args);
      const opts = {
        cameraIndexCode: p.cameraIndexCode,
        beginTime: p.beginTime,
        endTime: p.endTime,
        eventTypes: p.eventTypes,
        vehiclePlate: p.vehiclePlate,
      };
      return guide(p.topic, async (label, call) => {
        try {
          return { data: await runInner(call.tool, call.args, cfg) };
        } catch (e) {
          const err = e as { code?: string | number; message?: string };
          return {
            degraded: {
              section: label,
              path: call.tool,
              code: err?.code ?? 'ERROR',
              meaning: String(err?.message ?? e),
            },
          };
        }
      }, undefined, opts);
    }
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
      const codecWarning = p.protocol === 'hls' ? await hlsHevcWarning(data.url) : undefined;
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
      const warnings = [
        state === 'offline' ? 'Camera is offline (status 2): the player will load but the stream will not play until the camera is back.' : undefined,
        state === 'unknown' ? 'Camera state is unknown (no documented status): the stream may not play. Check hc_site_health before trusting it.' : undefined,
        codecWarning,
      ].filter((w): w is string => Boolean(w));
      return {
        cameraId: p.cameraId, cameraName: name ?? null, protocol: p.protocol,
        ...(state ? { state } : {}),
        ...(warnings.length ? { warning: warnings.join(' ') } : {}),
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
          + `per call (requested ${Math.round(span / 1000)}s). Use hc_video_download_stitch for windows over 60s, `
          + `or split the range into consecutive <=60s downloads, or use hc_video_playback_urls (no such limit) for streaming.`,
        );
      }
      if (p.dry_run) return { dry_run: true, path: '/api/video/v1/download', body };
      return hcPost(cfg, '/api/video/v1/download', body);
    }
    case 'hc_video_download_stitch': {
      const p = downloadStitchBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval.');
      const normBegin = normalizeGatewayTime(p.beginTime);
      const normEnd = normalizeGatewayTime(p.endTime);
      if (!isOrderedWindow(normBegin, normEnd)) {
        throw new Error(`Invalid window: beginTime (${normBegin}) is after endTime (${normEnd}).`);
      }
      const beginMs = new Date(normBegin).getTime();
      const endMs = new Date(normEnd).getTime();
      if (!(endMs > beginMs)) throw new Error('Invalid window: beginTime and endTime are the same instant.');
      const chunkMs = p.chunkSeconds * 1000;
      const parts = splitDownloadWindow(beginMs, endMs, chunkMs);
      if (parts.length > p.maxChunks) {
        throw new Error(
          `Too many chunks: this window needs ${parts.length} x ${p.chunkSeconds}s downloads but maxChunks is ${p.maxChunks}. `
          + `Shrink the window, or raise maxChunks (max 30). Note each downloadID is valid 10 min and each chunk is polled separately.`,
        );
      }
      // toGatewayTime sigue la misma convencion que el resto del server (zona
      // local del proceso, ver normalizeGatewayTime): los bordes intermedios
      // son el mismo instante con otro formato, no otra hora.
      const chunks = parts.map(({ beginMs: s, endMs: e }, i) => ({
        index: i,
        beginTime: toGatewayTime(new Date(s)),
        endTime: toGatewayTime(new Date(e)),
      }));
      if (p.dry_run) {
        return {
          dry_run: true, path: '/api/video/v1/download', chunk_count: chunks.length,
          total_seconds: Math.round((endMs - beginMs) / 1000), chunks,
          next: 'Retry with dry_run:false + confirmed:true to start one download per chunk, then poll each downloadID with hc_video_download_status (save:true at percent 100).',
        };
      }
      // Secuencial a proposito: N POSTs baratos que encolan tareas en el
      // gateway; en paralelo solo conseguiriamos picos de carga a cambio de nada.
      const started = [];
      for (const c of chunks) {
        const res = await hcPost(cfg, '/api/video/v1/download', {
          url: p.url, authentication: p.authentication,
          beginTime: c.beginTime, endTime: c.endTime, videoType: p.videoType,
        });
        started.push({ ...c, downloadID: extractDownloadId(res), gateway: res });
      }
      return {
        chunk_count: started.length,
        total_seconds: Math.round((endMs - beginMs) / 1000),
        chunks: started,
        poll: 'One downloadID per chunk (each valid 10 min): poll each with hc_video_download_status, save:true when percent reaches 100. Segments are consecutive but separate files; join them locally (e.g. ffmpeg concat) if one clip is needed.',
      };
    }
    case 'hc_video_download_status': {
      const { downloadID, save, wait } = downloadStatusBody.parse(args);
      const { status, attempts, waited_ms } = await pollDownloadStatus(cfg, downloadID, wait * 1000);
      const done = Number(status?.percent) >= 100 && typeof status?.url === 'string' && status.url.length > 0;
      const common = { ...(status ?? {}), attempts, waited_ms };
      if (!save) {
        return {
          ...common,
          ...(done ? {} : {
            hint: 'Not finished yet: the FIRST poll after the download always answers percent 0 (the job is only queued). Poll again, or use wait:<seconds> to let this tool wait for you. The downloadID is valid for 10 minutes.',
          }),
        };
      }
      if (!done) return { ...common, saved: false, hint: 'Not finished yet: call again with save:true when percent reaches 100, or use wait:<seconds>.' };
      return { ...common, saved: true, ...(await saveDownload(cfg, downloadID, status!.url!)) };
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
    // ---------------------------------------------------------------------
    // Control de acceso del gateway.
    // ---------------------------------------------------------------------
    case 'hc_acs_events': {
      const p = acsEventsBody.parse(args);
      if (p.action === 'pictures') {
        if (!p.picUri) throw new Error('picUri is required: it comes from a swipe record (the gateway returns one per event).');
        return hcPost(cfg, '/api/acs/v1/event/pictures', { picUri: p.picUri });
      }
      if (p.action === 'application_result') {
        const { rows, total } = await acsPaged(cfg, '/api/acs/v1/auth/applicationResult', {
          pageNo: p.pageNo, pageSize: p.pageSize,
          applicationResultType: p.applicationResultType ?? 1,
          type: p.resultType ?? 1,
        });
        return { total, count: rows.length, results: rows.map((r) => capPayload(r)) };
      }
      if (!p.startTime || !p.endTime) throw new Error('startTime and endTime are required for swipes (the gateway rejects a window without them).');
      // The gateway refuses the query unless it can narrow it down: it wants the
      // doors AND at least one of eventType / personName / personId / personCode
      // (measured live: code 2 "the four parameters cannot all be invalid").
      if (!p.doorIndexCodes?.length) throw new Error('doorIndexCodes is required for swipes: the gateway refuses a query without the doors. Get them from hc_acs_devices (action doors).');
      if (p.eventType === undefined && !p.personName && !p.personId && !p.personCode) {
        throw new Error('One of eventType, personName, personId or personCode is required for swipes: the gateway refuses a query that cannot narrow anything down.');
      }
      const startTime = normalizeGatewayTime(p.startTime);
      const endTime = normalizeGatewayTime(p.endTime);
      if (!isOrderedWindow(startTime, endTime)) {
        throw new Error(`Invalid window: startTime (${startTime}) is after endTime (${endTime}).`);
      }
      const { rows, total } = await acsPaged(cfg, '/api/acs/v1/door/events', {
        pageNo: p.pageNo, pageSize: p.pageSize,
        startTime, endTime,
        ...(p.eventType !== undefined ? { eventType: p.eventType } : {}),
        ...(p.personName ? { personName: p.personName } : {}),
        ...(p.personId ? { personId: p.personId } : {}),
        ...(p.personCode ? { personCode: p.personCode } : {}),
        ...(p.doorIndexCodes ? { doorIndexCodes: p.doorIndexCodes } : {}),
        ...(p.temperatureStatus !== undefined ? { temperatureStatus: p.temperatureStatus } : {}),
        ...(p.maskStatus !== undefined ? { maskStatus: p.maskStatus } : {}),
        sortField: p.sortField,
        orderType: p.orderType,
      });
      return {
        window: { startTime, endTime },
        total,
        count: rows.length,
        swipes: rows.map((r) => capPayload(r)),
        note: 'door/events is the gateway access log (V1.5.0+). A swipe row carries the person, the door indexCode and, when the terminal reports them, temperatureStatus and maskStatus (-1 = not reported). For the terminal log use hd_acs_events.',
      };
    }
    case 'hc_acs_groups': {
      const p = acsGroupsBody.parse(args);
      const read = async (path: string, body: Record<string, unknown>) => {
        const { rows, total } = await acsPaged(cfg, path, body);
        return { total, count: rows.length, rows: rows.map((r) => capPayload(r)) };
      };
      if (p.action === 'list') return read('/api/acs/v1/privilege/group', { pageNo: p.pageNo, pageSize: p.pageSize, type: p.type });
      if (p.action === 'persons') {
        if (!p.privilegeGroupId) throw new Error('privilegeGroupId is required for persons: it is the group whose members you want.');
        return read('/api/acs/v1/privilege/group/single/personList', { pageNo: p.pageNo, pageSize: p.pageSize, type: p.type, privilegeGroupId: p.privilegeGroupId });
      }
      if (p.action === 'schedule') return read('/api/acs/v1/schedule/accessSchedule/get', { pageNo: p.pageNo, pageSize: p.pageSize });
      // Writes from here on.
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Changing who can pass changes who gets in.');
      if (cfg.readOnly) throw new Error('Refused: server runs with HIKCENTRAL_READONLY=1 and this write is disabled.');
      const elements = p.elementIds?.map((id) => ({ ID: id })) ?? [];
      if (p.action === 'add') {
        if (!p.privilegeGroupId || !p.privilegeGroupName) throw new Error('privilegeGroupId and privilegeGroupName are required to create a group.');
        const body = {
          type: p.type,
          list: [{
            privilegeGroupId: p.privilegeGroupId,
            privilegeGroupName: p.privilegeGroupName,
            description: p.description ?? '',
            isDefault: p.isDefault ?? 0,
            timeSchedule: { indexCode: p.timeScheduleIndexCode ?? '' },
            ElementList: elements,
          }],
        };
        if (p.dry_run) return { dry_run: true, path: '/api/acs/v1/privilege/group/add', body };
        return hcPost(cfg, '/api/acs/v1/privilege/group/add', body);
      }
      if (p.action === 'update') {
        if (!p.privilegeGroupId) throw new Error('privilegeGroupId is required to update a group.');
        const body = {
          type: p.type,
          privilegeGroupId: p.privilegeGroupId,
          privilegeGroupName: p.privilegeGroupName ?? '',
          description: p.description ?? '',
          timeSchedule: { indexCode: p.timeScheduleIndexCode ?? '' },
          ElementList: elements,
        };
        if (p.dry_run) return { dry_run: true, path: '/api/acs/v1/privilege/group/update', body };
        return hcPost(cfg, '/api/acs/v1/privilege/group/update', body);
      }
      if (p.action === 'delete') {
        if (!p.privilegeGroupId) throw new Error('privilegeGroupId is required to delete a group.');
        const body = { type: p.type, list: [{ privilegeGroupId: p.privilegeGroupId }] };
        if (p.dry_run) return { dry_run: true, path: '/api/acs/v1/privilege/group/delete', body };
        return hcPost(cfg, '/api/acs/v1/privilege/group/delete', body);
      }
      const persons = p.personIds?.map((id) => ({ id })) ?? [];
      if (!p.privilegeGroupId) throw new Error('privilegeGroupId is required to add or remove people from a group.');
      if (!persons.length) throw new Error('personIds is required: it lists the people to add or remove (the gateway wants {id} per person).');
      const path = p.action === 'add_persons' ? '/api/acs/v1/privilege/group/single/addPersons' : '/api/acs/v1/privilege/group/single/deletePersons';
      const body = { privilegeGroupId: p.privilegeGroupId, type: p.type, list: persons };
      if (p.dry_run) return { dry_run: true, path, body };
      return hcPost(cfg, path, body);
    }
    case 'hc_acs_persons': {
      const p = acsPersonsBody.parse(args);
      const read = async (path: string, body: Record<string, unknown>) => {
        const { rows, total } = await acsPaged(cfg, path, body);
        return { total, count: rows.length, rows: rows.map((r) => capPayload(r)) };
      };
      if (p.action === 'list') {
        const body: Record<string, unknown> = { pageNo: p.pageNo, pageSize: p.pageSize };
        if (p.appendInfo?.length) body.appendInfo = p.appendInfo;
        if (p.personName || p.cardNo) {
          return read('/api/resource/v1/person/advance/personList', {
            ...body,
            ...(p.personName ? { personName: p.personName } : {}),
            ...(p.cardNo ? { cardNo: p.cardNo } : {}),
          });
        }
        return read('/api/resource/v1/person/personList', body);
      }
      if (p.action === 'info') {
        if (!p.personId && !p.personCode) throw new Error('personId or personCode is required to read a person.');
        const body: Record<string, unknown> = {};
        if (p.appendInfo?.length) body.appendInfo = p.appendInfo;
        if (p.personId) return hcPost(cfg, '/api/resource/v1/person/personId/personInfo', { personId: p.personId, ...body });
        return hcPost(cfg, '/api/resource/v1/person/personCode/personInfo', { personCode: p.personCode, ...body });
      }
      if (p.action === 'picture') {
        if (!p.personId && !p.personCode) throw new Error('personId or personCode is required to read a picture.');
        return hcPost(cfg, '/api/resource/v1/person/picture_data', {
          ...(p.personId ? { personId: p.personId } : {}),
          ...(p.personCode ? { personCode: p.personCode } : {}),
          ...(p.picUri ? { picUri: p.picUri } : {}),
        });
      }
      if (p.action === 'static_qrcode') {
        if (!p.cardNo) throw new Error('cardNo is required: the static QR is the one attached to a card.');
        return hcPost(cfg, '/api/resource/v1/person/staticqrcode/get', { data: { cardNo: p.cardNo } });
      }
      if (p.action === 'dynamic_qrcode') {
        if (!p.employeeID) throw new Error('employeeID is required: the dynamic QR is bound to a person.');
        return hcPost(cfg, '/api/resource/v1/person/dynamicqrcode/get', {
          data: {
            employeeID: p.employeeID,
            validity: p.validity ?? 60,
            openLockTimes: p.openLockTimes ?? 1,
            qrType: p.qrType ?? 0,
          },
        });
      }
      // Writes from here on.
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Enrolling or editing a person changes who can get in.');
      if (cfg.readOnly) throw new Error('Refused: server runs with HIKCENTRAL_READONLY=1 and this write is disabled.');
      if (p.action === 'add') {
        if (!p.personCode) throw new Error('personCode is required: it is the identifier the gateway uses for the person.');
        const body = {
          personCode: p.personCode,
          personFamilyName: p.personFamilyName ?? '',
          personGivenName: p.personGivenName ?? '',
          gender: p.gender ?? 1,
          orgIndexCode: p.orgIndexCode ?? '',
          remark: p.remark ?? '',
          phoneNo: p.phoneNo ?? '',
          email: p.email ?? '',
          beginTime: p.beginTime ?? '',
          endTime: p.endTime ?? '',
          ...(p.faceData ? { faces: [{ faceData: p.faceData }] } : {}),
          ...(p.fingerPrints ? { fingerPrint: p.fingerPrints } : {}),
          ...(p.cards ? { cards: p.cards } : {}),
          ...(p.keyfobs ? { keyfobs: p.keyfobs } : {}),
        };
        if (p.dry_run) return { dry_run: true, path: '/api/resource/v1/person/single/add', body };
        return hcPost(cfg, '/api/resource/v1/person/single/add', body);
      }
      if (p.action === 'update') {
        if (!p.personId) throw new Error('personId is required to update a person.');
        const body = {
          personId: p.personId,
          personCode: p.personCode ?? '',
          personFamilyName: p.personFamilyName ?? '',
          personGivenName: p.personGivenName ?? '',
          orgIndexCode: p.orgIndexCode ?? '',
          gender: p.gender ?? 1,
          phoneNo: p.phoneNo ?? '',
          remark: p.remark ?? '',
          email: p.email ?? '',
          beginTime: p.beginTime ?? '',
          endTime: p.endTime ?? '',
          ...(p.cards ? { cards: p.cards } : {}),
          ...(p.keyfobs ? { keyfobs: p.keyfobs } : {}),
        };
        if (p.dry_run) return { dry_run: true, path: '/api/resource/v1/person/single/update', body };
        return hcPost(cfg, '/api/resource/v1/person/single/update', body);
      }
      if (p.action === 'face') {
        if (!p.personId || !p.faceData) throw new Error('personId and faceData are required: the gateway takes the face as base64.');
        const body = { personId: p.personId, faceData: p.faceData };
        if (p.dry_run) return { dry_run: true, path: '/api/resource/v1/person/face/update', body };
        return hcPost(cfg, '/api/resource/v1/person/face/update', body);
      }
      if (p.action === 'fingerprint') {
        if (!p.personId) throw new Error('personId is required.');
        if (!p.fingerPrints?.length) throw new Error('fingerPrints is required (the gateway takes the templates as base64).');
        const body = { personId: p.personId, fingerPrint: p.fingerPrints, personCode: p.personCode ?? '' };
        if (p.dry_run) return { dry_run: true, path: '/api/resource/v1/person/fingerPrints/update', body };
        return hcPost(cfg, '/api/resource/v1/person/fingerPrints/update', body);
      }
      throw new Error(`Unknown action: ${p.action}`);
    }
    case 'hc_acs_devices': {
      const p = acsDevicesBody.parse(args);
      const read = async (path: string, body: Record<string, unknown>) => {
        const { rows, total } = await acsPaged(cfg, path, body);
        return { total, count: rows.length, rows: rows.map((r) => capPayload(r)) };
      };
      if (p.action === 'devices') {
        if (p.acsDevName) return read('/api/resource/v1/acsDevice/advance/acsDeviceList', { pageNo: p.pageNo, pageSize: p.pageSize, acsDevName: p.acsDevName });
        return read('/api/resource/v1/acsDevice/acsDeviceList', { pageNo: p.pageNo, pageSize: p.pageSize });
      }
      if (p.action === 'device_info') {
        if (!p.acsDevIndexCode) throw new Error('acsDevIndexCode is required: it comes from the devices list.');
        return hcPost(cfg, '/api/resource/v1/acsDevice/indexCode/acsDeviceInfo', { acsDevIndexCode: p.acsDevIndexCode });
      }
      if (p.action === 'doors') {
        // The advanced route insists on regionIndexCode (measured live: code 2
        // "regionIndexCode parameter error" even when acsDevIndexCode is
        // given), so the plain list is the one to use without a region.
        if (p.regionIndexCode) {
          return read('/api/resource/v1/acsDoor/advance/acsDoorList', {
            pageNo: p.pageNo, pageSize: p.pageSize,
            regionIndexCode: p.regionIndexCode,
            ...(p.doorName ? { doorName: p.doorName } : {}),
            ...(p.acsDevIndexCode ? { acsDevIndexCode: p.acsDevIndexCode } : {}),
          });
        }
        return read('/api/resource/v1/acsDoor/acsDoorList', { pageNo: p.pageNo, pageSize: p.pageSize });
      }
      if (p.action === 'door_info') {
        if (!p.doorIndexCode) throw new Error('doorIndexCode is required: it comes from the doors list.');
        return hcPost(cfg, '/api/resource/v1/acsDoor/indexCode/acsDoorInfo', { doorIndexCode: p.doorIndexCode });
      }
      if (!p.regionIndexCode) throw new Error('regionIndexCode is required for region_doors.');
      return read('/api/resource/v1/acsDoor/region/acsDoorList', { pageNo: p.pageNo, pageSize: p.pageSize, regionIndexCode: p.regionIndexCode });
    }
    case 'hc_acs_visitors': {
      const p = acsVisitorsBody.parse(args);
      const read = async (path: string, body: Record<string, unknown>) => {
        const { rows, total } = await acsPaged(cfg, path, body);
        return { total, count: rows.length, rows: rows.map((r) => capPayload(r)) };
      };
      if (p.action === 'visitors') {
        return read('/api/visitor/v1/visitor/visitorinfo', {
          pageNo: p.pageNo, pageSize: p.pageSize,
          searchCriteria: {
            ...(p.visitorGroupID ? { visitorGroupID: p.visitorGroupID } : {}),
            ...(p.identifiyCode ? { identifiyCode: p.identifiyCode } : {}),
            ...(p.visitorName ? { personName: p.visitorName } : {}),
            ...(p.companyName ? { companyName: p.companyName } : {}),
          },
        });
      }
      if (p.action === 'appointments') {
        // The gateway demands the window (measured live: code 2
        // "appointStartTime parameter error").
        if (!p.appointStartTime || !p.appointEndTime) throw new Error('appointStartTime and appointEndTime are required: the gateway refuses an appointment query without the window.');
        return read('/api/visitor/v1/appointment/appointmentlist', {
          pageNo: p.pageNo, pageSize: p.pageSize,
          ...(p.appointStartTime ? { appointStartTime: p.appointStartTime } : {}),
          ...(p.appointEndTime ? { appointEndTime: p.appointEndTime } : {}),
          ...(p.visitorName ? { visitorName: p.visitorName } : {}),
          ...(p.companyName ? { companyName: p.companyName } : {}),
          ...(p.interviewName ? { interviewName: p.interviewName } : {}),
          ...(p.appointCode ? { appointCode: p.appointCode } : {}),
          ...(p.identiCode ? { identiCode: p.identiCode } : {}),
          ...(p.phoneNumber ? { phoneNo: p.phoneNumber } : {}),
          ...(p.visitReason ? { visitorReason: p.visitReason } : {}),
          ...(p.visitorStatus ? { appointState: p.visitorStatus } : {}),
          ...(p.sortField ? { sortField: p.sortField } : {}),
          ...(p.orderType !== undefined ? { orderType: p.orderType } : {}),
        });
      }
      if (p.action === 'registers') {
        // Same story: the gateway demands the window (code 2
        // "visitStartTime parameter error") and the sort fields.
        if (!p.visitStartTime || !p.visitEndTime) throw new Error('visitStartTime and visitEndTime are required: the gateway refuses a register query without the window.');
        return read('/api/visitor/v1/register/getVistorRegisterRecord', {
          pageNo: p.pageNo, pageSize: p.pageSize,
          ...(p.certificateNo ? { certificateNo: p.certificateNo } : {}),
          ...(p.visitorName ? { visitorName: p.visitorName } : {}),
          ...(p.phoneNumber ? { phoneNumber: p.phoneNumber } : {}),
          ...(p.companyName ? { companyName: p.companyName } : {}),
          ...(p.visitReason ? { visitReason: p.visitReason } : {}),
          ...(p.visitorStatus ? { visitorStatus: p.visitorStatus } : {}),
          visitStartTime: p.visitStartTime,
          visitEndTime: p.visitEndTime,
          // The register route insists on the sort fields (measured live).
          sortField: p.sortField ?? 'visitingTime',
          orderType: p.orderType ?? 0,
        });
      }
      if (p.action === 'visitor_info') {
        if (!p.visitorId) throw new Error('visitorId is required: it comes from the visitors list.');
        return hcPost(cfg, '/api/visitor/v1/visitor/single/visitorinfo', { visitorId: p.visitorId });
      }
      if (p.action === 'qr') {
        if (!p.visitorId) throw new Error('visitorId is required: it comes from the visitors list.');
        return hcPost(cfg, '/api/visitor/v1/visitor/qr/get', { visitorId: p.visitorId });
      }
      if (p.action === 'groups') {
        // The group list lives on a POST route that the vendor marks as a
        // write, but the body is a pure SearchCriteria: nothing changes.
        return hcPost(cfg, '/api/visitor/v1/visitorgroups', { SearchCriteria: { visitorGroupName: p.visitorGroupName ?? '' } });
      }
      if (p.action === 'group_info') {
        if (!p.groupIndexCode) throw new Error('groupIndexCode is required: it comes from the groups list.');
        return hcPost(cfg, '/api/visitor/v1/visitorgroups/groupinfo', {
          VisitorListRequest: {
            indexCode: p.groupIndexCode,
            pageIndex: p.pageIndex,
            pageSize: p.pageSize,
            searchCriteria: {
              identifiyCode: p.identifiyCode ?? '',
              personName: p.visitorName ?? '',
              phoneNum: p.phoneNumber ?? '',
              companyName: p.companyName ?? '',
            },
          },
        });
      }
      // Writes from here on.
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Changing a visit changes who is inside the building.');
      if (cfg.readOnly) throw new Error('Refused: server runs with HIKCENTRAL_READONLY=1 and this write is disabled.');
      if (p.action === 'check_out') {
        if (!p.appointRecordId) throw new Error('appointRecordId is required to sign a visitor out (the gateway keys the checkout on the appointment, not on the visitor).');
        const body = { appointRecordId: p.appointRecordId };
        if (p.dry_run) return { dry_run: true, path: '/api/visitor/v1/visitor/out', body };
        return hcPost(cfg, '/api/visitor/v1/visitor/out', body);
      }
      if (p.action === 'appointment_add' || p.action === 'appointment_update' || p.action === 'registerment_add') {
        if (!p.visitStartTime || !p.visitEndTime) throw new Error('visitStartTime and visitEndTime are required: they are the window of the visit.');
        if (p.action === 'appointment_update' && !p.appointRecordId) throw new Error('appointRecordId is required to update an appointment.');
        const visitorInfo = {
          VisitorInfo: {
            visitorFamilyName: p.visitorFamilyName ?? '',
            visitorGivenName: p.visitorGivenName ?? '',
            visitorGroupName: p.visitorGroupName ?? 'Visitors',
            gender: p.gender ?? 1,
            email: p.email ?? '',
            phoneNo: p.phoneNumber ?? '',
            plateNo: p.plateNo ?? '',
            companyName: p.companyName ?? '',
            certificateType: p.certificateType ?? 111,
            certificateNo: p.certificateNo ?? '',
            remark: p.remark ?? '',
            accessInfo: { electrostaticDetectionType: 0, qrCodeValidNum: 0 },
            ...(p.faceData ? { faces: [{ faceData: p.faceData }] } : {}),
            ...(p.cards ? { cards: p.cards } : {}),
          },
        };
        const body: Record<string, unknown> = {
          receptionistId: p.receptionistId ?? '',
          visitStartTime: p.visitStartTime,
          visitEndTime: p.visitEndTime,
          visitPurposeType: p.visitPurposeType ?? 0,
          visitPurpose: p.visitPurpose ?? '',
          visitorInfoList: [visitorInfo],
        };
        const path = p.action === 'appointment_add'
          ? '/api/visitor/v1/appointment'
          : p.action === 'appointment_update' ? '/api/visitor/v1/appointment/update' : '/api/visitor/v1/registerment';
        if (p.action === 'appointment_update') body.appointRecordId = p.appointRecordId;
        if (p.dry_run) return { dry_run: true, path, body };
        return hcPost(cfg, path, body);
      }
      if (!p.appointRecordId) throw new Error('appointRecordId is required to delete an appointment.');
      const body = { appointRecordId: p.appointRecordId };
      if (p.dry_run) return { dry_run: true, path: '/api/visitor/v1/appointment/single/delete', body };
      return hcPost(cfg, '/api/visitor/v1/appointment/single/delete', body);
    }
    case 'hc_acs_vehicles': {
      const p = acsVehiclesBody.parse(args);
      const read = async (path: string, body: Record<string, unknown>) => {
        const { rows, total } = await acsPaged(cfg, path, body);
        return { total, count: rows.length, rows: rows.map((r) => capPayload(r)) };
      };
      if (p.action === 'list') {
        if (!p.vehicleGroupIndexCode) throw new Error('vehicleGroupIndexCode is required: the gateway rejects the list without it (verified live, code 2). Get one with hc_vehicle_group_list.');
        return read('/api/resource/v1/vehicle/vehicleList', { pageNo: p.pageNo, pageSize: p.pageSize, vehicleGroupIndexCode: p.vehicleGroupIndexCode });
      }
      if (p.action === 'info') {
        if (!p.vehicleIndexCode) throw new Error('vehicleIndexCode is required: it comes from the list.');
        return hcPost(cfg, '/api/resource/v1/vehicle/indexCode/vehicleInfo', { vehicleIndexCode: p.vehicleIndexCode });
      }
      if (p.action === 'blocklist') {
        // This one paginates with pageIndex/pageSize, not pageNo.
        const rows: unknown[] = [];
        let total: number | null = null;
        for (let i = 0; i < 20; i++) {
          const data = await hcPost(cfg, '/api/vehicle/v1/vehicle/blocklist/get', {
            pageIndex: p.pageIndex, pageSize: p.pageSize, ...(p.keyWords ? { keyWords: p.keyWords } : {}),
          }) as { total?: number; list?: unknown[] } | null;
          if (!data) break;
          if (typeof data.total === 'number') total = data.total;
          const list = data.list ?? [];
          rows.push(...list);
          if (!list.length || (total !== null && rows.length >= total)) break;
          p.pageIndex += 1;
        }
        return { total, count: rows.length, rows: rows.map((r) => capPayload(r)), note: 'The blocklist paginates with pageIndex/pageSize (not pageNo): that is the vendor convention on this route.' };
      }
      if (p.action === 'parking_lots') return hcPost(cfg, '/api/vehicle/v1/parkinglot/list', {});
      // Writes from here on.
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Changing the vehicle list changes who drives in.');
      if (cfg.readOnly) throw new Error('Refused: server runs with HIKCENTRAL_READONLY=1 and this write is disabled.');
      if (p.action === 'blocklist_add' || p.action === 'blocklist_modify') {
        if (!p.plateNo) throw new Error('plateNo is required: the blocklist is a list of plates.');
        const body = {
          plateLicense: p.plateNo,
          personGivenName: p.personGivenName ?? '',
          personFamilyName: p.personFamilyName ?? '',
          phoneNo: p.phoneNo ?? '',
          description: p.description ?? '',
          effectiveDate: p.effectiveDate ?? '',
          expiredDate: p.expiredDate ?? '',
          ...(p.action === 'blocklist_modify' && p.vehicleIndexCode ? { vehicleIndexCode: p.vehicleIndexCode } : {}),
        };
        const path = p.action === 'blocklist_add' ? '/api/vehicle/v1/vehicle/blocklist/add' : '/api/vehicle/v1/vehicle/blocklist/modify';
        if (p.dry_run) return { dry_run: true, path, body };
        return hcPost(cfg, path, body);
      }
      if (!p.vehicleIndexCodes) throw new Error('vehicleIndexCodes is required to remove plates (comma separated, as the vendor expects).');
      const body = { vehicleIndexCodes: p.vehicleIndexCodes };
      if (p.dry_run) return { dry_run: true, path: '/api/vehicle/v1/vehicle/blocklist/delete', body };
      return hcPost(cfg, '/api/vehicle/v1/vehicle/blocklist/delete', body);
    }
    case 'hc_api_call': {
      const p = apiCallBody.parse(args);
      const ep = findHcEndpoint(p.path);
      if (!ep) {
        const near = nearestPaths(p.path, HC_ENDPOINTS);
        throw new Error(`Refused: '${p.path}' is not a documented gateway route (openapi-api.yaml). ${near.length ? `Closest: ${near.join(', ')}. ` : ''}Find the exact path with hc_knowledge_search.`);
      }
      const endpoint = { path: ep.path, name: ep.name, read: ep.read, minVersion: ep.minVersion };
      if (!ep.read) {
        if (cfg.readOnly) throw new Error(`Refused: server runs with HIKCENTRAL_READONLY=1 and ${ep.path} (${ep.name}) changes state on the gateway.`);
        if (!p.confirmed) throw new Error(`Refused: ${ep.path} (${ep.name}) changes state on the gateway. Retry with confirmed:true after explicit user approval; it runs as dry_run until you also pass dry_run:false.`);
        if (p.dry_run) return { dry_run: true, endpoint, path: ep.path, body: p.body, bodyDemo: ep.bodyDemo || null };
      }
      return { endpoint, data: capPayload(await hcPost(cfg, ep.path, p.body)) };
    }
    default: throw new Error(`Unknown tool: ${name}`);
  }
}
