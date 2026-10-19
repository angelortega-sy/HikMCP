import { createWriteStream, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { auditLog, blankDeclaredValues, capPayload, describeProtocol, doctorNote, findHcEndpoint, Findings, HC_ENDPOINTS, nearestPaths, hostProblem, hcPost, hcPostPaged, isOrderedWindow, normalizeGatewayTime, readonlyFinding, renderPlayerHtml, readConfig, readProfiles, resolveProfile, searchManualsHybrid, servePlayerHtml, tcpProbe, toGatewayTime, type HcConfig, type HcProfile, type ServedPlayer } from '@hikmcp/shared';
import { runSiteHealth, siteHealthBody, gatewayState } from './siteHealth.js';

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
  { name: 'hc_person_search', write: false, description: 'hc_person_search (HikCentral) — busca personas en el sitio (ANPR/reconocimiento). Filtros opcionales de tiempo, pagina y tamano.' },
  { name: 'hc_vehicle_group_list', write: false, description: 'hc_vehicle_group_list (HikCentral) — grupos de vehiculos configurados, para saber contra que grupo comparar una matricula.' },
  { name: 'hc_vehicle_search', write: false, description: 'hc_vehicle_search (HikCentral) — busca vehiculos por matricula y ventana temporal en el historico del sitio.' },
  { name: 'hc_video_playback_urls', write: false, description: 'hc_video_playback_urls (HikCentral) — TRAMO YA GRABADO (a diferencia de hc_view_camera, que es EN VIVO). MEDIDO 2026-10-02 CON curl: el m3u8 de lo GRABADO da 404 en esta instalacion del gateway (misma URL cacheada para ventanas distintas); el HLS EN VIVO del mismo media server da 200 con CORS *. Es un defecto del gateway, no de esta tool. SIEMPRE entrega el campo list con los tramos reales (horas y tamano, y coincide con el grabador) y NUNCA entregues la url muerta como si funcionara. cameraIndexCode es el id del GATEWAY (sale de hc_camera_list), los tiempos van sin Z ni ms, y el default protocol es rtsp.' },
  { name: 'hc_video_download_status', write: false, description: 'hc_video_download_status (HikCentral) — estado de una descarga de video en curso (percent, url). Con save:true y percent 100 baja el clip del propio gateway a .cache/hikmcp/videos (o HIKCENTRAL_VIDEO_DIR) y devuelve file y bytes; tope 200 MB y 120 s. La ventana de descarga del gateway es de 60 s como maximo.' },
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
});

/** A 60 s window is ~60 MB even at 8 Mbps; anything far above is not a clip. */
export const VIDEO_SAVE_MAX_BYTES = 200 * 1024 * 1024;
export const VIDEO_SAVE_TIMEOUT_MS = 120_000;

export function videoDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.HIKCENTRAL_VIDEO_DIR || join(process.cwd(), '.cache', 'hikmcp', 'videos'));
}

/**
 * Fetch the finished clip the gateway prepared into videoDir(). The URL comes
 * from the gateway response, so it is only followed when it points back at the
 * gateway itself: anything else would turn the tool into a fetch-anything proxy.
 */
export async function saveDownload(cfg: HcConfig, downloadID: string | number, url: string): Promise<{ file: string; bytes: number }> {
  const id = String(downloadID).replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) throw new Error('Refused: downloadID has no usable characters for a file name.');
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('Refused: the gateway returned a download url that is not absolute.'); }
  const gatewayHost = cfg.host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!/^https?:$/.test(u.protocol) || u.hostname.replace(/^\[|\]$/g, '').toLowerCase() !== gatewayHost) {
    throw new Error(`Refused: download url host '${u.hostname}' is not the gateway (HIKCENTRAL_HOST); not following it.`);
  }
  const ext = /\.avi$/i.test(u.pathname) ? 'avi' : 'mp4';
  const dir = videoDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.${ext}`);
  const part = `${file}.part`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), VIDEO_SAVE_TIMEOUT_MS);
  let bytes = 0;
  try {
    const res = await fetch(u, { signal: ctrl.signal });
    if (!res.ok || !res.body) throw new Error(`Gateway HTTP ${res.status} fetching the prepared clip.`);
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > VIDEO_SAVE_MAX_BYTES) throw new Error(`Clip is ${declared} bytes, above the ${VIDEO_SAVE_MAX_BYTES} cap.`);
    const out = createWriteStream(part);
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        bytes += chunk.byteLength;
        if (bytes > VIDEO_SAVE_MAX_BYTES) throw new Error(`Clip exceeded the ${VIDEO_SAVE_MAX_BYTES} byte cap; aborted.`);
        if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()));
      }
    } finally {
      await new Promise<void>((r) => out.end(r));
    }
    renameSync(part, file);
  } catch (e) {
    try { unlinkSync(part); } catch { /* nothing written */ }
    if (ctrl.signal.aborted) throw new Error(`Timed out after ${VIDEO_SAVE_TIMEOUT_MS / 1000}s fetching the prepared clip.`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
  return { file, bytes };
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
      const { downloadID, save } = downloadStatusBody.parse(args);
      const status = await hcPost(cfg, '/api/video/v1/downloadURL', { downloadID }) as { percent?: string | number; url?: string } | null;
      if (!save) return status;
      const done = Number(status?.percent) >= 100 && typeof status?.url === 'string' && status.url.length > 0;
      if (!done) return { ...(status ?? {}), saved: false, hint: 'Not finished yet: call again with save:true when percent reaches 100.' };
      return { ...status, saved: true, ...(await saveDownload(cfg, downloadID, status!.url!)) };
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
