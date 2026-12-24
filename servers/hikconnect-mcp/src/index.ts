#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createHkcClient, loadEnvFile, loadProductEnv, readHkcConfig, redact, toolAnnotations, VERSION, type HkcClient } from '@hikmcp/shared';
import {
  runTool, areaListBody, areaDetailBody, areaCreateBody, areaAddResourceBody, areaRemoveResourceBody, deviceListBody, deviceDetailBody, cameraListBody,
  cameraCaptureBody,
  liveAddressBody, recordSearchBody, alarmLogBody, knowledgeBody, webhookSaveBody,
  isapiPassBody, apiCallBody, doctorBody, isHkcAnnotationWriteTool, isHkcWriteTool, hkcReadOnlyEnv,
  hkcDeviceManageBody, hkcAcsAccessBody, hkcAcsPersonsBody, hkcAcsEventsBody, hkcAcsVehiclesBody,
} from './tools.js';
import { TOOL_NAMES } from './toolNames.js';

// See hikcentral-mcp: clients spawn us without operator secrets, so a .env
// file is the fallback. Real process env always wins.
const envLoad = loadEnvFile(process.env, process.cwd(), process.env.HIKCONNECT_ENV_FILE);
if (envLoad.file) console.error(`hikconnect-mcp: config .env loaded from ${envLoad.file} (${envLoad.loaded.length} vars, values hidden)`);
const productLoad = process.env.HIKCONNECT_ENV_FILE ? null : loadProductEnv(process.env, 'hikconnect', process.cwd());
if (productLoad?.file) console.error(`hikconnect-mcp: product secrets loaded from ${productLoad.file} (${productLoad.loaded.length} vars, values hidden)`);

// READONLY is read from the environment, not from the client config: the
// server must serve a read-only catalog even when it boots unconfigured
// (HIKCONNECT_READONLY is set on purpose to hand a client a key that can only
// look, never act).
const readOnly = hkcReadOnlyEnv(process.env);
if (readOnly) console.error(`hikconnect-mcp in READONLY mode: ${TOOL_NAMES.filter(isHkcWriteTool).join(', ')} disabled, hkc_isapi_passthrough limited to GET.`);

const cfg = readHkcConfigSafe(process.env);
let client: HkcClient | null = cfg ? createHkcClient(cfg) : null;
if (!client) console.error('hikconnect-mcp unconfigured (no HIKCONNECT_APP_KEY/HIKCONNECT_SECRET_KEY/HIKCONNECT_AREA_DOMAIN): serving the full catalog, calls fail naming the missing vars until env is provided.');
const server = new McpServer({ name: 'hikconnect-mcp', version: VERSION });

// Boot must reach tools/list even with zero operator secrets (clients and CI
// spawn us unconfigured). The client is built lazily and cached, so adding a
// .env later works without restarting the client; the cached token is reused
// across calls instead of re-authenticating every time.
function readHkcConfigSafe(env: NodeJS.ProcessEnv) {
  try {
    return readHkcConfig(env);
  } catch (e) {
    if ((e as { code?: string })?.code !== 'AUTH') throw e;
    return null;
  }
}
const getClient = (): HkcClient => (client ??= createHkcClient(readHkcConfig(process.env)));

// Annotation-write set lives in tools.ts (HKC_ANNOTATION_WRITE_TOOLS): curated
// writes + the two hybrid passthroughs, so this can no longer drift from the
// list a caller sees. hkc has no TOOL_DEFS (only TOOL_NAMES), hence the helper.
const annFor = (name: string) => toolAnnotations(name, { write: isHkcAnnotationWriteTool(name) });
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>, description: string) => {
  if (readOnly && isHkcWriteTool(name)) return;
  server.tool(name, description, shape, annFor(name), async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, { client: getClient(), readOnly })), null, 2) }],
  }));
};

// Offline manual search: no Hik-Connect client and no credentials, so it must
// not call getClient() (which throws when the AK/SK are absent). runTool
// early-returns for it, so the null client is never used.
const wrapLocal = (name: string, shape: Record<string, z.ZodTypeAny>, description: string) =>
  server.tool(name, description, shape, annFor(name), async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, { client: null, readOnly })), null, 2) }],
  }));

// Same "must never throw at registration" requirement as wrapLocal, but this
// one does need a client to probe with. getClient() is the wrong call here
// because it throws when the AK/SK are missing — and reporting a missing AK/SK
// is the one job this tool exists for. So: build it, and let the absence
// travel as null.
const clientOrNull = (): HkcClient | null => {
  try { return getClient(); } catch { return null; }
};
const wrapDoctor = (name: string, shape: Record<string, z.ZodTypeAny>, description: string) =>
  server.tool(name, description, shape, annFor(name), async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, { client: clientOrNull(), readOnly })), null, 2) }],
  }));

wrap('hkc_whoami', {}, 'hkc_whoami (Hik-Connect for Teams) — areaDomain que devuelve la plataforma, validez restante del token y dias que le quedan. No toca areas ni equipos.');
wrap('hkc_system_info', {}, 'hkc_system_info (Hik-Connect for Teams) — systemGUID de la plataforma y servicepackage (que servicios tiene contratados la cuenta). Si una tool devuelve vacio, mira aqui primero.');
wrap('hkc_area_list', areaListBody.shape, 'hkc_area_list (Hik-Connect for Teams) — areas (instalaciones) de la cuenta. La guia pagina con pageIndex/pageSize y devuelve totalCount. parentAreaID "-1" = todas, includeSubArea -1 = con hijas.');
wrap('hkc_area_detail', areaDetailBody.shape, 'hkc_area_detail (Hik-Connect for Teams) — detalle de areas por id, con areaPath. Cada area trae su propio errorCode (ej. VMS021101 = no existe) sin que la llamada falle: eso va en failed[].');
wrap('hkc_area_create', areaCreateBody.shape, 'hkc_area_create (Hik-Connect for Teams) — WRITE: crea un area hija (parentAreaID "-1" = raiz, guia 5.2.2). Exige confirmed:true y por defecto corre en dry_run.');
wrap('hkc_area_add_resource', areaAddResourceBody.shape, 'hkc_area_add_resource (Hik-Connect for Teams) — WRITE: asocia recursos (camaras, alarmInput/alarmOutput, vehicle, door) a un area (guia 5.2.2). channelID es el node id de hkc_device_detail. Exige confirmed:true y por defecto corre en dry_run.');
wrap('hkc_area_remove_resource', areaRemoveResourceBody.shape, 'hkc_area_remove_resource (Hik-Connect for Teams) — WRITE: quita recursos (camaras, entradas/salidas de alarma, puertas, vehiculos) de su area por resourceIds (el id de hkc_camera_list, NO el areaID). El area NO se borra: la OpenAPI no tiene endpoint para borrar, renombrar ni mover areas. Exige confirmed:true y por defecto corre en dry_run; se puede volver a asociar con hkc_area_add_resource.');
wrap('hkc_device_list', deviceListBody.shape, 'hkc_device_list (Hik-Connect for Teams) — equipos de la cuenta (grabadores y camaras) con filtro opcional por texto (matchKey), jobNumber o deviceCategory. onlineStatus es un numero: ausente o inesperado = unknown, nunca offline.');
wrap('hkc_device_detail', deviceDetailBody.shape, 'hkc_device_detail (Hik-Connect for Teams) — ficha de un equipo por serial: baseInfo, canales de camara y de entradas de alarma. El campo de la guia es deviceSerialNo.');
wrap('hkc_device_manage', hkcDeviceManageBody.shape, 'hkc_device_manage (Hik-Connect for Teams) — alta y mantenimiento de equipos. action: timezones (lista zonas horarias, lectura), add (alta por serial + verifyCode; timeZoneId obligatorio), update (nombre/credenciales/zona), delete (deviceIds o deviceId) y refresh (estado). add/update/delete/refresh exigen confirmed:true y van en dry_run por defecto; HIKCONNECT_READONLY=1 las rechaza. En add revisa data.addDeviceResponse.failed: errorCode "0" NO significa que el equipo se añadiera. El verifyCode nunca se devuelve ni se audita.');
wrap('hkc_camera_list', cameraListBody.shape, 'hkc_camera_list (Hik-Connect for Teams) — camaras de la cuenta, con filtro por area, deviceSerialNo o cameraID. online es un STRING ("1"/"0"): ausente = unknown, nunca offline.');
wrap('hkc_camera_capture', cameraCaptureBody.shape, 'hkc_camera_capture (Hik-Connect for Teams) — foto fija de un canal (deviceSerial + channelNo). Devuelve captureUrl firmada valida 15 minutos e isEncrypted: 1 = imagen cifrada por stream encryption (requiere desencriptado), 0 = JPEG normal. No es video: para vivo/playback usa hkc_live_address.');
wrap('hkc_live_address', liveAddressBody.shape, 'hkc_live_address (Hik-Connect for Teams) — URL de video (vivo o playback) de un recurso. type: 1 vivo, 2 playback local, 3 playback en la nube; protocol: 1 por defecto, 2 HLS, 3 RTMP; quality: 1 HD/main, 2 sub/fluido. Devuelve la URL, no el video. HLS/RTMP no existen en India ni Rusia y el cifrado de stream los desactiva (solo EZOPEN).');
wrap('hkc_record_search', recordSearchBody.shape, 'hkc_record_search (Hik-Connect for Teams) — segmentos de grabacion de una camara en una ventana de tiempo. timeType 0 = hora del cliente, 1 = hora local del equipo; targetType 0 = grabacion local, 1 = nube. Si no sale nada, prueba con la otra combinacion.');
wrap('hkc_alarm_log', alarmLogBody.shape, 'hkc_alarm_log (Hik-Connect for Teams) — historico de alarmas de la cuenta. La guia limita timeRange a 1 dia por llamada.');
wrap('hkc_alarm_poll', {}, 'hkc_alarm_poll (Hik-Connect for Teams) — drena la cola de alarmas (subscribe -> messages -> complete) y devuelve hasta 100 eventos. duplicate_risk=true significa que el ACK fallo y el lote puede repetirse. La cola guarda 3 dias y un lote confirmado no se vuelve a(fetch) nunca.');
wrap('hkc_webhook_query', {}, 'hkc_webhook_query (Hik-Connect for Teams) — configuracion actual del push webhook (callbackUrl/retryTimes/retryDelay). Incompatible con el poll MQ (hkc_alarm_poll) en la misma cuenta: solo uno de los dos recibe eventos.');
wrapLocal('hkc_knowledge_search', knowledgeBody.shape, 'hkc_knowledge_search (Hik-Connect for Teams) — offline BM25 search over the Hik-Connect for Teams manuals (.knowledge/raw) and the versioned catalogue of 117 OpenAPI routes. No cloud, no credentials. Spanish or English questions work (domain synonyms), exact codes rank highest. endpoints[] gives the route to pass to hkc_api_call (read:false = write); it answers even without the manual corpus. Un codigo exacto (EVZ20010, OPEN000510) vuelve ademas en error_lookup con significado, quien lo resuelve y siguiente paso.');
wrap('hkc_webhook_save', webhookSaveBody.shape, 'hkc_webhook_save (Hik-Connect for Teams) — WRITE: guarda el push webhook (una sola config por cuenta, callbackUrl obligatoriamente https). Exige confirmed:true y por defecto corre en dry_run. Activarlo corta hkc_alarm_poll en la misma cuenta. signSecret no se expone: la plataforma usa el SK si se omite.');
wrap('hkc_isapi_passthrough', isapiPassBody.shape, 'hkc_isapi_passthrough (Hik-Connect for Teams) — ISAPI transparente a un equipo remoto por cloud (GET/PUT/POST/DELETE, cuerpo crudo XML/JSON, target = deviceId o deviceSerial). Handoff para hd_*: llega donde no hay red local al equipo. PUT/POST/DELETE exigen confirmed:true y van en dry_run por defecto; GET es lectura directa. Con HIKCONNECT_READONLY=1 esta tool queda limitada a GET.');
wrap('hkc_api_call', apiCallBody.shape, 'hkc_api_call (Hik-Connect for Teams) — llama CUALQUIER ruta documentada de la OpenAPI de Hik-Connect for Teams (117 de la guia V2.15.500: areas, recursos, personas, control de acceso, ANPR, vehiculos, mantenimiento, proxy ISAPI...) que no tenga tool propia. path con o sin /api/hccgw (ej. /resource/v1/devices/get); las rutas con {id} se pasan con el id real. Descubre rutas con hkc_knowledge_search (kind:"endpoint"). Lecturas directas; escrituras exigen confirmed:true, van en dry_run por defecto y HIKCONNECT_READONLY=1 las rechaza. La cola MQ queda en hkc_alarm_poll.');
wrap('hkc_acs_access', hkcAcsAccessBody.shape, 'hkc_acs_access (Hik-Connect for Teams) — niveles de acceso y horarios de la nube: quien abre y cuando. action levels (lista), templates (plantillas de horario), level_add/update/delete, level_resources_add/delete (puertas del nivel), level_persons_add/modify/delete (personas del nivel). Los bodies son los de la guia V2.15.500; las escrituras exigen confirmed:true, van en dry_run por defecto y HIKCONNECT_READONLY=1 las rechaza.');
wrap('hkc_acs_persons', hkcAcsPersonsBody.shape, 'hkc_acs_persons (Hik-Connect for Teams) — personas de la nube y sus departamentos: action list, get, qrcode (dinamico, caduca a los 60 s), quick_add, photo, delete, group_add/update/delete. El filtro de list va anidado en "filter" y el alta rapida usa el campo aceessLevelList (con doble "e": es el nombre de la guia). Las escrituras exigen confirmed:true, van en dry_run por defecto y HIKCONNECT_READONLY=1 las rechaza.');
wrap('hkc_acs_events', hkcAcsEventsBody.shape, 'hkc_acs_events (Hik-Connect for Teams) — control de acceso en la nube: action swipes (fichajes, filtro anidado en searchCriteria), doors (puertas por area), tempauth_list/get/update/delete (pases temporales; esta ruta pagina con pageNum, no pageIndex), remote_control (abrir puerta). Las escrituras exigen confirmed:true, van en dry_run por defecto y HIKCONNECT_READONLY=1 las rechaza.');
wrap('hkc_acs_vehicles', hkcAcsVehiclesBody.shape, 'hkc_acs_vehicles (Hik-Connect for Teams) — vehiculos y conductores de la nube: action list (matriculas por area), add, update, drivers, driver_add/update/delete, driver_groups, driver_group_add. Las escrituras exigen confirmed:true, van en dry_run por defecto y HIKCONNECT_READONLY=1 las rechaza.');
wrapDoctor('hkc_doctor', doctorBody.shape, 'hkc_doctor (Hik-Connect for Teams) — por que este server no contesta contra la plataforma. Solo lectura y NO necesita credenciales: cada check devuelve un finding con code, severity, message y fix, nunca lanza. Revisa AppKey/SecretKey/areaDomain declarados pero vacios, si se pudo construir el cliente, si hay constantes de HIKCONNECT puestas como variables de entorno (HKC_TIMEOUT_MS y familia: se ignoran, dan false confianza) y el modo HIKCONNECT_READONLY con las tools que deja fuera. Con probe:true pide un token una vez: es lo unico que detecta un AK/SK de OTRA region (la plataforma publica un host por region y el token es quien lo revela) o una clave revocada, y no toca areas ni equipos. Nunca imprime valores de secretos.');

server.prompt('resumen-plataforma', 'Resumen de la cuenta Hik-Connect for Teams: areas, equipos y cameras.', {}, async () => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Resume la cuenta de Hik-Connect for Teams.\n\n1) hkc_whoami — confirma areaDomain y validez del token (validity_days).\n2) hkc_system_info — systemGUID y servicepackage (que servicios tiene la cuenta).\n3) hkc_area_list pageIndex:1 pageSize:50 — pagina hasta has_more:false (respeta totalCount).\n4) Por cada area usa hkc_camera_list areaID:<id> pageIndex:1 — separa online de unknown (online es un string "1"/"0").\n5) Reporta: total areas, total equipos (hkc_device_list), cuantos online y cuantos unknown.` } }],
}));
server.prompt('estado-dispositivo', 'Estado completo de un equipo en Hik-Connect for Teams: ficha, canales y alarmas.', { deviceSerial: z.string().min(1).describe('serial del equipo (etiqueta)') }, async ({ deviceSerial }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Estado del equipo ${deviceSerial} en Hik-Connect for Teams.\n\n1) hkc_device_detail deviceSerialNo:"${deviceSerial}" — baseInfo, canales de camara y de entradas de alarma.\n2) hkc_camera_list deviceSerialNo:"${deviceSerial}" pageIndex:1 — camaras y su estado online ("1"/"0").\n3) hkc_live_address resourceId:<id> deviceSerial:"${deviceSerial}" type:1 — URL de video (no el video).\n4) Si hay alarmas, hkc_alarm_poll para drenar la cola (duplicate_risk=true = posible duplicado por ACK fallido) o hkc_alarm_log con un timeRange de 1 dia.` } }],
}));

server.prompt('diagnostico-hikconnect', 'Diagnostico guiado de cualquier error de Hik-Connect for Teams, con el codigo traducido y el siguiente paso.', {
  sintoma: z.string().min(1).describe('que falla, en palabras del cliente (alta, video, alarmas, areas, ACS...)'),
  errorCode: z.string().min(1).optional().describe('codigo crudo si lo tiene (EVZ20010, OPEN000510, THD_ISAPI_0x... )'),
  deviceSerial: z.string().min(1).optional().describe('serial del equipo implicado, si se conoce'),
}, async ({ sintoma, errorCode, deviceSerial }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Diagnostica y guia la resolucion de este problema de Hik-Connect for Teams: "${sintoma}".${errorCode ? ` Error crudo: ${errorCode}.` : ' Sin codigo de error.'}${deviceSerial ? ` Equipo: ${deviceSerial}.` : ''}

ORDEN:
1) Si hay codigo, traducelo primero con la tabla de errores (la tool que lo devolvio ya lo hizo; si lo pego el usuario, buscalo con hkc_knowledge_search). Di significado, quien lo resuelve (agent = otra llamada, operator = portal o sitio, vendor = limite/bug) y el siguiente paso exacto. Nunca dejes un codigo crudo solo.
2) Credenciales y region: hkc_doctor y hkc_whoami (areaDomain, validity_days). Un OPEN000001/2/3/5/6, OPEN300002 o HTTP_401 casi siempre es AK/SK de otra app o de otra region.
3) Rama segun el codigo:
   - EVZ20002/20014/EVZ10001: serial mal copiado o equipo de otra region. Valida con hd_hikconnect_info y confirma la region de la cuenta.
   - EVZ20007/EVZ20008/VMS021314/OPEN000550: equipo offline o Hik-Connect deshabilitado. hd_net_check + /System/Network/EZVIZ enabled.
   - EVZ20010: codigo de verificacion; se lee de la etiqueta. No lo pidas por chat: usa el verifyCodeRef de hd_hikconnect_info.
   - EVZ20013/EVZ20017/VMS021316: ya esta en otra cuenta o en la tuya. Busca con hkc_device_list; la transferencia se hace desde la cuenta duena, no por API.
   - OPEN000510/VMS021104/105: area duplicada o limite. La OpenAPI no borra/renombra/mueve areas: se hace en el portal. Recuerda que cada alta fallida crea un area con el nombre del equipo.
   - OPEN000503/501/009: ids inventados. Descubre cameraId/deviceId/resourceId reales con hkc_camera_list o hkc_device_list.
   - OPEN000023/25/27: limites de paginacion o de rango (hkc_alarm_log: 1 dia por llamada).
   - EVZ60019/OPEN000556/THD_ISAPI_*: equipo o firmware. hkc_live_address con code para stream encryption; hd_isapi_call o hkc_isapi_passthrough para el resto.
   - CCF038*/VMS040*/THD_ISAPI_0x60006*: ACS (personas, tarjetas, huellas, niveles). Usa hkc_acs_persons / hkc_acs_access y respeta los maximos (2 tarjetas, 2 huellas, 100/50.000 personas).
4) Confirma el estado real con las tools de lectura antes de proponer una escritura; toda escritura va con confirmed:true y dry_run:false solo tras aprobacion explicita.
5) Cierra con una tabla: sintoma | codigo + significado | quien lo resuelve | siguiente paso | evidencia recogida. Si el paso es del portal, di exactamente que pantalla y que rol hace falta.` } }],
}));

server.prompt('alta-dispositivo', 'Alta guiada de un equipo en Hik-Connect for Teams, leyendo el resultado real por equipo y evitando areas huerfanas.', {
  serialNo: z.string().min(1).describe('serial del equipo (etiqueta)'),
  deviceCategory: z.enum(['encodingDevice', 'alarmDevice', 'accessControllerDevice', 'videoIntercomDevice', 'mobileDevice']).optional(),
}, async ({ serialNo, deviceCategory }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Guia el alta del equipo ${serialNo} en Hik-Connect for Teams${deviceCategory ? ` (deviceCategory: ${deviceCategory})` : ''}.

1) hd_hikconnect_info serial:"${serialNo}" — lee el serial corto y crea un verifyCodeRef. El codigo de verificacion NUNCA se pide por chat ni se imprime.
2) hkc_device_list matchKey:"${serialNo}" — si ya aparece, es EVZ20017 (ya esta en la cuenta): no lo re-agregues, revisa area y canales.
3) hkc_device_manage action:"timezones" — elige la zona del sitio (no la del PC) y pasala en timeZoneId.
4) Antes de escribir, comprueba en el equipo que Hik-Connect esta habilitado y que esta online (hd_net_check). Si hay stream encryption, el codigo de verificacion suele ser tambien la clave de cifrado.
5) Prepara el alta con hkc_device_manage action:"add", nombre unico (max 32 para poder editarlo luego), serialNo, timeZoneId, verifyCodeRef y, si existe, importToArea:true + areaID. Primero en dry_run para revisar el body.
6) Envio real: confirmed:true y dry_run:false. Lee SIEMPRE add_device.results: el envelope errorCode "0" no significa exito. Explica cada codigo con su significado y su siguiente paso.
7) Si falla: revisa que no se haya creado un area con el nombre del equipo (las altas fallidas la crean); reutiliza areaID o un nombre nuevo. EVZ20010 = codigo de la etiqueta; EVZ20013 = otra cuenta; EVZ20007 = offline.
8) Tras el exito: hkc_device_detail y hkc_camera_list para confirmar canales; hkc_area_add_resource si el area quedo sin el equipo.` } }],
}));

export { TOOL_NAMES };

await server.connect(new StdioServerTransport());
