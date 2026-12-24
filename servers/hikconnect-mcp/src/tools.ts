import { z } from 'zod';
import {
  annotateErrorCodes, auditLog, blankDeclaredValues, capPayload, doctorNote, fetchHkcPage, findHkcEndpoint, Findings, HKC_ENDPOINTS,
  HkcError, lookupError, nearestPaths, readOnboardSecret, readonlyFinding, redact, searchManualsHybrid, type HkcClient, type HkcEndpoint,
} from '@hikmcp/shared';
import { pollEvents } from './events.js';

export interface RunToolDeps { client: HkcClient | null; readOnly?: boolean; }

// Toda respuesta de la plataforma puede traer errorCode por fila aunque el
// envelope venga "0": capPayload + traduccion en el mismo paso.
const hkcPayload = (data: unknown) => capPayload(annotateErrorCodes('hkc', data));

// A client often arrives with only a code read off the portal or the app, not
// an API error: the knowledge tool is the one path that answers offline, so an
// exact code in the query also returns the curated translation. The PDF excerpt
// alone is English and truncated; this is the meaning + owner + next step.
const HKC_CODE_RE = /\b(?:CCF\d{6}|EVZ\d{5}|VMS\d{6}|LAP\d{6}|OPEN\d{6}|THD_ISAPI_0x[0-9a-f]+|HTTP_40[13])\b/gi;
function normalizeHkcCode(raw: string): string {
  const head = /^(ccf|evz|vms|lap|open|http)/i.exec(raw)?.[0].toUpperCase() ?? '';
  const rest = head ? raw.slice(head.length) : raw;
  return head + rest.replace(/^_isapi_0x/i, '_ISAPI_0x');
}
function describeCodes(query: string) {
  const codes = [...new Set((query.match(HKC_CODE_RE) ?? []).map(normalizeHkcCode))];
  return codes.map((code) => {
    const hit = lookupError('hkc', code);
    return hit
      ? { code, meaning: hit.meaning, fix_by: hit.fix_by, advice: hit.advice, drill_into: hit.drill_into, live: hit.live }
      : { code, meaning: 'codigo sin tabla', fix_by: 'agent' as const, advice: 'Busca la fila con hkc_knowledge_search o pregunta al agente: no inventes el significado.' };
  });
}

// HIKCONNECT_READONLY mirrors the other three servers: the blast radius here
// is the CLOUD ACCOUNT of Hik-Connect for Teams, and the ISAPI pass-through
// reaches a recorder through the platform (disk, firmware, anything).
// hkc_isapi_passthrough is NOT in this list: its GET half is a read (the whole
// point of the hkc->hd handoff), so in READONLY mode it stays registered and
// runTool rejects any method other than GET.
export const HKC_WRITE_TOOLS = ['hkc_area_create', 'hkc_area_add_resource', 'hkc_area_remove_resource', 'hkc_webhook_save'] as const;
export const isHkcWriteTool = (name: string): boolean => (HKC_WRITE_TOOLS as readonly string[]).includes(name);
// Annotation-write set: the curated writes PLUS the two passthroughs. They are
// hybrid (GET stays a read, the other verbs write), so clients must not be told
// they are read-only and skip the approval prompt.
export const HKC_ANNOTATION_WRITE_TOOLS = [
  ...HKC_WRITE_TOOLS,
  'hkc_isapi_passthrough',
  'hkc_api_call',
  // hkc_device_manage es hibrida: timezones es lectura y add/update/delete/
  // refresh llevan su gate. No va en HKC_WRITE_TOOLS para que READONLY la deje
  // visible y se puedan seguir consultando las zonas horarias.
  'hkc_device_manage',
  // Las tools ACS: lecturas directas y escrituras con su propio gate. No van
  // en HKC_WRITE_TOOLS porque esa lista esconde la tool entera en READONLY, y
  // estas deben seguir visibles para PODER LEER (que es lo que mas se usa).
  'hkc_acs_access',
  'hkc_acs_persons',
  'hkc_acs_events',
  'hkc_acs_vehicles',
] as const;
export const isHkcAnnotationWriteTool = (name: string): boolean => (HKC_ANNOTATION_WRITE_TOOLS as readonly string[]).includes(name);
export const hkcReadOnlyEnv = (env: NodeJS.ProcessEnv): boolean => /^(1|true|yes)$/i.test(env.HIKCONNECT_READONLY ?? '');

export const WEBHOOK_MQ_NOTE = 'Webhook push y el poll MQ (hkc_alarm_poll) son incompatibles en la misma cuenta: cuando hay un webhook configurado, la plataforma deja de entregar por cola. No actives los dos.';

// La guia pagina con pageIndex/pageSize (NO pageNo, como HPP) y devuelve
// totalCount (NO total). Los limites del guia: pageSize 1..500.
export const pagingBody = {
  pageIndex: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(50),
};

export const areaListBody = z.object({
  ...pagingBody,
  // "-1" = todas las areas. includeSubArea: 0 = solo la padre, -1 = con hijas.
  parentAreaID: z.string().min(1).max(32).optional(),
  includeSubArea: z.number().int().min(-1).max(0).optional(),
});

export const areaDetailBody = z.object({
  areaID: z.array(z.string().min(1).max(64)).max(100).optional(),
});

// POST /api/hccgw/resource/v1/areas/add (guia 5.2.2, p.85): parentAreaID "-1"
// es el area raiz; la respuesta trae el areaID creado.
export const areaCreateBody = z.object({
  parentAreaID: z.string().min(1).max(32),
  areaName: z.string().min(1).max(64),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

const areaResourceBody = z.object({
  resourceName: z.string().min(1).max(64),
  // Tipos del diccionario A.1.2 de la guia (los tres de camaras/alarmas mas
  // vehicle y door).
  resourceType: z.enum(['camera', 'alarmInput', 'alarmOutput', 'vehicle', 'door']),
  // channelID = node id de CameraChannel / AlarmInputChannel /
  // AlarmOutputChannel del hkc_device_detail (guia 5.2.2, p.91).
  channelID: z.string().min(1).max(32),
});

// POST /api/hccgw/resource/v1/areas/resources/add (guia 5.2.2, p.91): el body
// de la guia se llama devChannel; aqui se pide como resources y se traduce.
export const areaAddResourceBody = z.object({
  areaID: z.string().min(1).max(32),
  resources: z.array(areaResourceBody).min(1).max(100),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// POST /api/hccgw/resource/v1/areas/resources/delete (guia 5.2.2): quita
// recursos de un area. El campo de la guia es `ids`, pero son IDs DE RECURSO
// (el id de areas/cameras/get, o el deviceId de un canal), no el areaID. No
// existe endpoint para borrar/renombrar/mover areas: esto solo desasocia.
export const areaRemoveResourceBody = z.object({
  resourceIds: z.array(z.string().min(1).max(64)).min(1).max(100),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

export const deviceListBody = z.object({
  ...pagingBody,
  // Filtro de texto libre sobre nombre/serial/version.
  matchKey: z.string().min(1).max(128).optional(),
  jobNumber: z.string().min(1).max(128).optional(),
  // deviceCategory y areaId van en la raiz del body, no dentro de filter.
  deviceCategory: z.string().min(1).max(32).optional(),
  areaId: z.string().min(1).max(32).optional(),
});

export const deviceDetailBody = z.object({
  // El campo de la guia es deviceSerialNo, no deviceSerial.
  deviceSerialNo: z.string().min(1).max(16),
});

// POST /api/hccgw/resource/v1/devices/add (guia 5.2.1, p.57): el alta va por
// serial + verify code del equipo, y timeZone es obligatorio (id de
// action:'timezones'). Un envelope errorCode "0" NO significa exito: hay que
// mirar data.addDeviceResponse.failed, porque los equipos fallan uno a uno.
//
// add/update/delete/refresh son escrituras hibridas: exigen confirmed:true, van
// en dry_run por defecto y HIKCONNECT_READONLY=1 las rechaza. timezones es
// lectura y sobrevive a READONLY.
export const hkcDeviceManageBody = z.object({
  action: z.enum(['timezones', 'add', 'update', 'delete', 'refresh']).default('timezones'),
  deviceCategory: z.enum(['encodingDevice', 'alarmDevice', 'accessControllerDevice', 'videoIntercomDevice', 'mobileDevice']).optional(),
  // add: max64; update: max32 (la guia cambia el limite). Se valida en runInner.
  name: z.string().min(1).max(64).optional(),
  serialNo: z.string().min(1).max(30).optional(),
  verifyCode: z.string().min(1).max(30).optional(),
  // Ref de un solo uso creado por hd_hikconnect_info. Evita que el codigo
  // viaje por el chat o el audit: la tool lo lee y lo consume en el envio real.
  verifyCodeRef: z.string().regex(/^vcr_[A-Za-z0-9_-]{16,128}$/).optional(),
  userName: z.string().min(1).max(32).optional(),
  password: z.string().min(1).max(16).optional(),
  streamSecretKey: z.string().min(1).max(128).optional(),
  // id de timezone/get. applyToDevice "1" aplica la zona al equipo.
  timeZoneId: z.string().min(1).max(32).optional(),
  applyTimeZone: z.boolean().default(true),
  // importToArea.enable "1"; sin areaID la plataforma crea un area con el
  // nombre del equipo (la guia lo permite explicitamente).
  areaID: z.string().min(1).max(32).optional(),
  importToArea: z.boolean().default(false),
  // delete: deviceIds manda; deviceId es el atajo para un solo equipo.
  deviceId: z.string().min(1).max(64).optional(),
  deviceIds: z.array(z.string().min(1).max(64)).max(100).default([]),
  deleteVehicle: z.boolean().default(false),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

export const cameraListBody = z.object({
  ...pagingBody,
  areaID: z.string().min(1).max(32).optional(),
  includeSubArea: z.number().int().min(-1).max(0).optional(),
  deviceSerialNo: z.string().min(1).max(32).optional(),
  cameraID: z.array(z.string().min(1).max(64)).max(100).optional(),
});

// POST /api/hccgw/resource/v1/device/capturePic (guia 5.2.1, p.67): captura
// una foto del canal. Devuelve una URL firmada valida 15 minutos y
// isEncrypted (1 = la imagen queda cifrada por stream encryption y necesita
// desencriptado; 0 = JPEG normal).
export const cameraCaptureBody = z.object({
  deviceSerial: z.string().min(1).max(32),
  channelNo: z.number().int().min(1).max(256),
});

// La guia: resourceId (id del recurso de video), deviceSerial, type
// (1 = vivo, 2 = playback local, 3 = playback en la nube), protocol
// (1 = por defecto, 2 = HLS, 3 = RTMP), quality (1 = HD/main, 2 = sub/fluido),
// code = contrasena de cifrado de la grabacion, startTime/stopTime para
// playback. RTMP/HLS no existen en India ni Rusia, y el cifrado de stream los
// desactiva: eso lo dice la tool, no lo inventa.
export const liveAddressBody = z.object({
  resourceId: z.string().min(1).max(64),
  deviceSerial: z.string().min(1).max(32),
  type: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(1),
  protocol: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(1),
  quality: z.union([z.literal(1), z.literal(2)]).optional(),
  code: z.string().min(1).max(16).optional(),
  // Ref de un solo uso (vcr_...) con la clave de cifrado del stream. HKC
  // necesita esa clave para el live view; la tool la lee sin exponerla.
  codeRef: z.string().regex(/^vcr_[A-Za-z0-9_-]{16,128}$/).optional(),
  expireTime: z.number().int().min(30).optional(),
  startTime: z.string().min(1).max(32).optional(),
  stopTime: z.string().min(1).max(32).optional(),
});

export const recordSearchBody = z.object({
  ...pagingBody,
  cameraId: z.string().min(1).max(64),
  // timeType: 0 = hora del cliente, 1 = hora local del equipo.
  timeType: z.union([z.literal(0), z.literal(1)]).default(0),
  beginTime: z.string().min(1).max(32),
  endTime: z.string().min(1).max(32),
  // targetType es obligatorio en la guia: 0 = dispositivo local, 1 = nube.
  targetType: z.union([z.literal(0), z.literal(1)]).default(0),
});

export const alarmLogBody = z.object({
  ...pagingBody,
  // La guia limita timeRange a 1 dia y lo define como objeto, no como texto.
  timeRange: z.object({
    beginTime: z.string().min(1).max(32),
    endTime: z.string().min(1).max(32),
  }),
  areaID: z.string().min(1).max(32).optional(),
});

// Solo UNA config de webhook por cuenta, callbackUrl obligatoriamente https.
// signSecret NO se expone: si se omite la plataforma usa el SecretKey (SK), y
// un secreto no viaja por chat ni por argumentos de tool.
export const webhookSaveBody = z.object({
  callbackUrl: z.string().url().max(256).refine((u) => u.startsWith('https://'), 'callbackUrl must be https (guide 5.14.2)'),
  retryTimes: z.number().int().min(-1).max(5).default(3),
  retryDelay: z.number().int().min(0).optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// Offline lexical search over the local Hik-Connect corpus (.knowledge/raw,
// built by scripts/extract-manuals.py). No cloud call, no credentials, scoped
// to the Hik-Connect docs so the agent gets HKC answers (error codes, routes).
export const knowledgeBody = z.object({
  query: z.string().min(2).max(300),
  topK: z.number().int().min(1).max(20).default(5),
});

// ISAPI transparente a un equipo detras de la nube (guia 5.13 / 5.14.6): el
// cuerpo va crudo y el metodo viaja tal cual. Sin user/password: las
// operaciones con usuario AX Pro pedirian password por chat.
export const isapiPassBody = z.object({
  deviceId: z.string().min(1).max(64).optional(),
  deviceSerial: z.string().min(1).max(32).optional(),
  method: z.enum(['GET', 'PUT', 'POST', 'DELETE']).default('GET'),
  isapiUri: z.string().min(1).max(500)
    .refine((u) => /^\/?ISAPI\//.test(u), "isapiUri must start with 'ISAPI/' (e.g. ISAPI/System/time)")
    .refine((u) => !u.includes('..'), 'isapiUri must not contain ..'),
  body: z.string().max(65536).optional(),
  contentType: z.enum(['application/xml', 'application/json', 'application/x-www-form-urlencoded']).default('application/xml'),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// hkc_api_call: any documented route without a curated tool. The catalogue
// (generated from the guide) decides read vs write and carries the verb.
export const apiCallBody = z.object({
  path: z.string().min(4).max(200),
  body: z.record(z.string(), z.unknown()).default({}),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// ---------------------------------------------------------------------------
// ACS de Hik-Connect for Teams (guia OpenAPI V2.15.500)
// ---------------------------------------------------------------------------
// Los bodies de esta seccion salen LITERALES de la guia (cap. 5.9 ACS / 5.10
// vehiculos / 5.11 personas / 5.12 acspm / 5.14 vims). No se inventan: una
// ruta de la plataforma con el cuerpo equivocado no da error claro, se guarda
// en silencio y luego nadie sabe por que la puerta no abre.
//
// Las tres primeras tools son HIBRIDAS: las lecturas van directas y las
// escrituras exigen confirmed:true, van en dry_run por defecto y HIKCONNECT
// READONLY=1 las rechaza. Por eso van en HKC_ANNOTATION_WRITE_TOOLS (para que
// el cliente no las crezca de solo lectura) pero NO en HKC_WRITE_TOOLS (esa
// lista esconde la tool entera en READONLY).

export const hkcAcsAccessBody = z.object({
  action: z.enum([
    'levels', 'templates',
    'level_add', 'level_update', 'level_delete',
    'level_resources_add', 'level_resources_delete',
    'level_persons_add', 'level_persons_modify', 'level_persons_delete',
  ]).default('levels'),
  pageIndex: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(50),
  accessLevelName: z.string().min(1).max(64).optional(),
  // id del nivel de acceso (update/delete/resources) y ids de persona.
  id: z.string().min(1).max(64).optional(),
  name: z.string().min(1).max(64).optional(),
  remark: z.string().min(1).max(256).optional(),
  timeScheduleId: z.string().min(1).max(64).optional(),
  resourceIds: z.array(z.string().min(1).max(64)).max(500).default([]),
  personIds: z.array(z.string().min(1).max(64)).max(500).default([]),
  accessLevelIds: z.array(z.string().min(1).max(64)).max(500).default([]),
  deleteAll: z.boolean().default(false),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

export const hkcAcsPersonsBody = z.object({
  action: z.enum([
    'list', 'get', 'qrcode', 'quick_add', 'photo', 'delete',
    'group_add', 'group_update', 'group_delete',
  ]).default('list'),
  pageIndex: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(50),
  personId: z.string().min(1).max(64).optional(),
  name: z.string().min(1).max(64).optional(),
  email: z.string().min(1).max(128).optional(),
  phone: z.string().min(1).max(32).optional(),
  // Departamentos (person/v1/groups).
  groupId: z.string().min(1).max(64).optional(),
  groupName: z.string().min(1).max(64).optional(),
  description: z.string().min(1).max(256).optional(),
  areaId: z.string().min(1).max(64).optional(),
  parentId: z.string().min(1).max(64).optional(),
  // Alta rapida de persona.
  firstName: z.string().min(1).max(64).optional(),
  lastName: z.string().min(1).max(64).optional(),
  gender: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  personCode: z.string().min(1).max(64).optional(),
  startDate: z.string().min(1).max(32).optional(),
  endDate: z.string().min(1).max(32).optional(),
  pinCode: z.string().min(1).max(32).optional(),
  photoData: z.string().min(1).max(200000).optional(),
  accessLevelIds: z.array(z.string().min(1).max(64)).max(100).default([]),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

export const hkcAcsEventsBody = z.object({
  action: z.enum([
    'swipes', 'doors',
    'tempauth_list', 'tempauth_get', 'tempauth_update', 'tempauth_delete',
    'remote_control',
  ]).default('swipes'),
  pageIndex: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(50),
  // Fichajes.
  beginTime: z.string().min(1).max(32).optional(),
  endTime: z.string().min(1).max(32).optional(),
  eventTypes: z.string().min(1).max(256).optional(),
  elementIds: z.string().min(1).max(256).optional(),
  cardNumber: z.string().min(1).max(64).optional(),
  personIds: z.string().min(1).max(256).optional(),
  personName: z.string().min(1).max(64).optional(),
  // Puertas por area.
  areaId: z.string().min(1).max(64).optional(),
  includeSubArea: z.union([z.literal(0), z.literal(1)]).optional(),
  deviceId: z.string().min(1).max(64).optional(),
  deviceSerialNo: z.string().min(1).max(32).optional(),
  // Pase temporal (vims). Sus fechas tienen nombre propio: beginTime/endTime
  // son las del filtro de fichajes.
  id: z.string().min(1).max(64).optional(),
  tempAuthName: z.string().min(1).max(32).optional(),
  openCount: z.number().int().min(1).max(200).optional(),
  passStartTime: z.string().min(1).max(32).optional(),
  passEndTime: z.string().min(1).max(32).optional(),
  accessLevelIds: z.array(z.string().min(1).max(64)).max(100).default([]),
  // Lista de ids a borrar (pases temporales).
  ids: z.array(z.string().min(1).max(64)).max(500).default([]),
  // Mando remoto de puerta.
  actionType: z.number().int().min(0).max(3).optional(),
  direction: z.number().int().min(0).max(3).optional(),
  depthTraversal: z.number().int().min(0).max(1).optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

export const hkcAcsVehiclesBody = z.object({
  action: z.enum([
    'list', 'add', 'update',
    'drivers', 'driver_add', 'driver_update', 'driver_delete',
    'driver_groups', 'driver_group_add',
  ]).default('list'),
  pageIndex: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(50),
  areaId: z.string().min(1).max(64).optional(),
  includeSubArea: z.union([z.literal(0), z.literal(1)]).optional(),
  vehicleId: z.string().min(1).max(64).optional(),
  vehicleIds: z.array(z.string().min(1).max(64)).max(500).default([]),
  licensePlateNo: z.string().min(1).max(32).optional(),
  driverFirstName: z.string().min(1).max(64).optional(),
  driverLastName: z.string().min(1).max(64).optional(),
  driverPhoneNo: z.string().min(1).max(32).optional(),
  deviceSerial: z.string().min(1).max(32).optional(),
  vehicleType: z.number().int().min(0).max(255).optional(),
  extend: z.string().min(1).max(256).optional(),
  // Conductores (vehicle/v1/driver).
  driverId: z.string().min(1).max(64).optional(),
  driverIds: z.array(z.string().min(1).max(64)).max(500).default([]),
  driverCode: z.string().min(1).max(64).optional(),
  groupId: z.string().min(1).max(64).optional(),
  fuzzySearch: z.string().min(1).max(64).optional(),
  relatedVehicle: z.number().int().min(0).max(2).optional(),
  firstName: z.string().min(1).max(64).optional(),
  lastName: z.string().min(1).max(64).optional(),
  gender: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  phone: z.string().min(1).max(32).optional(),
  email: z.string().min(1).max(128).optional(),
  description: z.string().min(1).max(256).optional(),
  relateVehicleIds: z.array(z.string().min(1).max(64)).max(100).default([]),
  licenseNo: z.string().min(1).max(64).optional(),
  validTime: z.string().min(1).max(32).optional(),
  photoData: z.string().min(1).max(200000).optional(),
  // Grupos de conductores.
  driverGroupIdList: z.array(z.string().min(1).max(64)).max(100).default([]),
  driverGroupName: z.string().min(1).max(64).optional(),
  relatedAreaId: z.string().min(1).max(64).optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

/**
 * Las rutas ACS de Hik-Connect NO comparten forma de pagina: algunas contestan
 * con la coleccion en la raiz (persons/list), otras la envuelven en un nodo
 * (accessLevelResponse.accessLevelList, templateResponse.templateList) y una
 * usa pageNum/pageSize en vez de pageIndex/pageSize (vims/tempauth/list). Esta
 * helper busca la coleccion en la raiz y un nivel por debajo, y el total bajo
 * cualquiera de los dos nombres (totalCount / totalNum).
 */
async function hkcAcsPage(
  client: HkcClient,
  path: string,
  body: Record<string, unknown>,
  keys: string[],
): Promise<{ rows: unknown[]; total: number | null; raw: unknown }> {
  const data = await client.hkcPost(path, body) as Record<string, unknown> | null;
  if (!data) return { rows: [], total: 0, raw: null };
  let rows: unknown[] = [];
  let holder: Record<string, unknown> = data;
  for (const k of keys) {
    if (Array.isArray(data[k])) { rows = data[k] as unknown[]; break; }
  }
  if (!rows.length) {
    // Segundo nivel: accessLevelResponse.accessLevelList y compañía.
    for (const child of Object.values(data)) {
      if (!child || typeof child !== 'object' || Array.isArray(child)) continue;
      const node = child as Record<string, unknown>;
      for (const k of keys) {
        if (Array.isArray(node[k])) { rows = node[k] as unknown[]; holder = node; break; }
      }
      if (rows.length) break;
    }
  }
  const total = (() => {
    for (const node of [data, holder]) {
      for (const key of ['totalCount', 'totalNum', 'total']) {
        const v = node?.[key];
        if (typeof v === 'number') return v;
      }
    }
    return null;
  })();
  return { rows, total, raw: data };
}

/**
 * El envelope errorCode "0" no garantiza el alta: el resultado real viene por
 * equipo en data.addDeviceResponse.deviceList[].errorCode. Traducimos cada fila
 * con la tabla de errores para que el agente no vea un EVZ crudo y sepa si el
 * problema se arregla en la llamada, en el portal o en el sitio.
 */
function explainAddDevice(data: unknown) {
  const resp = (data as {
    addDeviceResponse?: { total?: number; succeeded?: number; failed?: number; deviceList?: Array<Record<string, unknown>> };
  } | null)?.addDeviceResponse;
  if (!resp) return { note: 'La plataforma no devolvio addDeviceResponse: revisa data.' };
  const rows = Array.isArray(resp.deviceList) ? resp.deviceList : [];
  const results = rows.map((r) => {
    const code = r.errorCode === undefined || r.errorCode === null ? null : String(r.errorCode);
    const entry = code ? lookupError('hkc', code) : undefined;
    const added = code === null || code === '0';
    return {
      deviceSerial: typeof r.deviceSerial === 'string' ? r.deviceSerial : null,
      errorCode: code,
      added,
      meaning: added ? 'agregado' : entry?.meaning ?? 'codigo sin tabla',
      fix_by: added ? null : entry?.fix_by ?? null,
      advice: added ? null : entry?.advice ?? 'Sin traduccion: busca el codigo con hkc_knowledge_search.',
    };
  });
  const failedRows = results.filter((r) => !r.added);
  const codes = [...new Set(failedRows.map((r) => r.errorCode))];
  return {
    total: resp.total ?? results.length,
    succeeded: resp.succeeded ?? results.length - failedRows.length,
    failed: Math.max(resp.failed ?? 0, failedRows.length),
    results,
    next: failedRows.length
      ? codes.map((c) => `${c}: ${lookupError('hkc', c ?? '')?.advice ?? 'sin tabla'}`)
      : ['Alta confirmada: verifica el equipo con hkc_device_list y sus canales con hkc_camera_list.'],
  };
}

/** El gate de las escrituras hibridas (ACS y device_manage): READONLY, luego confirmed, luego dry_run. */
function hkcWriteGate(readOnly: boolean, confirmed: boolean, what: string): void {
  if (readOnly) throw new Error(`Refused: server runs with HIKCONNECT_READONLY=1 and ${what} changes the Hik-Connect account.`);
  if (!confirmed) throw new Error(`Refused: retry with confirmed:true after explicit user approval. ${what} changes the Hik-Connect account. It stays a dry_run until you also pass dry_run:false.`);
}

/**
 * La guia pide clientLocalTime con offset numerico (2022-10-28T11:08:23+08:00),
 * no el ISO con Z de toISOString(): la plataforma compara esa marca con su
 * reloj y un "Z" la mueve de dia.
 */
function hkcLocalTime(d: Date = new Date()): string {
  const offsetMin = -d.getTimezoneOffset();
  const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const sign = offsetMin >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    + `${sign}${pad(Math.floor(Math.abs(offsetMin) / 60))}:${pad(Math.abs(offsetMin) % 60)}`;
}

export function resolveApiCall(path: string): HkcEndpoint {
  const ep = findHkcEndpoint(path);
  if (!ep) {
    const near = nearestPaths(path, HKC_ENDPOINTS);
    throw new Error(`Refused: '${path}' is not a documented Hik-Connect route (OpenAPI guide V2.15.500). ${near.length ? `Closest: ${near.join(', ')}. ` : ''}Find the exact path with hkc_knowledge_search.`);
  }
  if (/\/mq\/(subscribe|messages|complete)$/.test(ep.path)) {
    throw new Error(`Refused: ${ep.path} belongs to hkc_alarm_poll, which subscribes, reads and ACKs as one unit.`);
  }
  if (/\/platform\/v1\/token\/get$/.test(ep.path)) {
    throw new Error('Refused: the token endpoint is handled by the client, not by a generic call.');
  }
  return ep;
}

// hkc_doctor: this server has four ways to fail that a client cannot see:
// the AK/SK pair is from another region (the platform publishes one host per
// region and the token call is the only place that shows it), the areaDomain
// the platform returns is not the one configured, the token lives 7 days and
// nobody sees it expire, and HIKCONNECT_READONLY may have quietly removed a
// tool. probe is off by default: the question is answerable offline.
export const doctorBody = z.object({ probe: z.boolean().default(false) });

const DOCTOR_NOTE = doctorNote('cloud');

/**
 * Every check is a finding, never a throw. A doctor that crashes on the broken
 * configuration is useless exactly when it is needed.
 */
async function hkcDoctor(probe: boolean, client: HkcClient | null, readOnly: boolean): Promise<unknown> {
  const f = new Findings('hikconnect-mcp');
  const env = process.env;

  for (const blank of blankDeclaredValues(env, ['HIKCONNECT_APP_KEY', 'HIKCONNECT_SECRET_KEY', 'HIKCONNECT_AREA_DOMAIN'], /^$/)) {
    f.error('HKC_BLANK_VALUE', `${blank} is declared but empty.`,
      `Copy .env.example to .env and fill it, or delete the empty line: an empty ${blank} is worse than a missing one because it looks configured.`);
  }

  if (!client) {
    f.error('HKC_NO_CREDENTIALS', 'No Hik-Connect client was built, so no call can be signed.',
      'Set HIKCONNECT_APP_KEY, HIKCONNECT_SECRET_KEY and HIKCONNECT_AREA_DOMAIN. The AK/SK come from the Hik-Connect for Teams portal (API integration); the area domain is the regional host of your account (guide ch.2). Get them with: pnpm add-device --hkc (it validates them against the live platform before saving).');
  } else {
    f.ok('HKC_CREDENTIALS', 'A Hik-Connect client is configured; requests will carry the Token header.');
  }

  // HKC_TIMEOUT_MS and friends are CONSTANTS, not env vars. People set them
  // expecting an effect and then blame the network, so name it out loud.
  const falseEnv = ['HKC_TIMEOUT_MS', 'HKC_REFRESH_MARGIN_MS', 'HKC_CONTENT_TYPE', 'HKC_TOKEN_HOST']
    .filter((k) => env[k] !== undefined);
  if (falseEnv.length) {
    f.warn('HKC_FAKE_ENV', `${falseEnv.join(', ')} ${falseEnv.length > 1 ? 'are' : 'is'} set but ignored: in Hik-Connect these are constants, not environment variables.`,
      'Delete them. To change the timeout, edit HKC_TIMEOUT_MS in packages/shared/src/hkcClient.ts and rebuild. Setting it here does nothing at all.');
  } else {
    f.ok('HKC_NO_FAKE_ENV', 'No Hik-Connect constants are set as environment variables.');
  }

  // The area domain must be a regional host of the platform, not a gateway.
  const areaDomain = env.HIKCONNECT_AREA_DOMAIN;
  if (areaDomain && !/^https:\/\/[a-z0-9.-]*hikcentralconnect/i.test(areaDomain.trim())) {
    f.warn('HKC_AREA_DOMAIN_SHAPE', `HIKCONNECT_AREA_DOMAIN does not look like a Hik-Connect for Teams host (${areaDomain}).`,
      'The platform publishes one host per region (guide ch.2): isgp-team, ieu-team, ius-team, isa-team, iind-team or team.hikcentralconnectru.com.');
  } else if (areaDomain) {
    f.ok('HKC_AREA_DOMAIN', 'HIKCONNECT_AREA_DOMAIN looks like a Hik-Connect for Teams regional host.');
  }

  f.add(readonlyFinding('HKC', 'the Hik-Connect for Teams cloud account', readOnly,
    HKC_WRITE_TOOLS.length,
    `${(HKC_WRITE_TOOLS as readonly string[]).join(', ')} disabled; hkc_isapi_passthrough stays registered but only accepts GET.`,
    'The same account also pushes webhooks and reaches recorders through the cloud.'));

  let probeResult: Record<string, unknown> | null = null;
  if (probe && client) {
    try {
      // ensureAuth, not currentAuth: this is the diagnostic, so it has to be
      // the call that goes and gets a token. A wrong AK/SK or a wrong region
      // shows up here, not as empty data later.
      const a = await client.ensureAuth();
      const validityMs = Math.max(0, a.expireTime - Date.now());
      f.ok('HKC_AUTH', `Fetched an access token (valid for ${Math.round(validityMs / 8640000) / 10} more days).`);
      probeResult = {
        authenticated: true,
        area_domain: a.areaDomain,
        bootstrap_domain: a.bootstrapDomain,
        validity_days: Math.round(validityMs / 8640000) / 10,
      };
    } catch (e) {
      const code = (e as { code?: string })?.code ?? 'UNKNOWN';
      f.error('HKC_AUTH', `The AK/SK was sent but the platform refused it (${code}): ${(e as Error).message}`,
        /key|auth|region|domain|token|open300002/i.test(`${code} ${(e as Error).message}`)
          ? 'Check the AK/SK pair belongs to THIS region: the platform publishes one host per region and the token call is where a mismatch shows. Regenerate it in the same portal you are querying. hkc_knowledge_search explains the code.'
          : 'Re-fetch the AK/SK in the Hik-Connect for Teams portal and validate with: pnpm add-device --hkc');
    }
  } else if (!probe) {
    f.info('HKC_PROBE_SKIPPED', 'No cloud call was made.', 'Pass probe:true to fetch a token once. It is the only check that catches an AK/SK from the wrong region or a revoked one, and it is safe: it does not touch areas or devices.');
  } else {
    f.error('HKC_PROBE_NO_CLIENT', 'probe:true was asked for but there is no client to probe.', 'Fix the credentials findings above, then retry.');
  }

  return { ...f.report(), probed: probe, probe: probeResult, note: DOCTOR_NOTE };
}

export async function runTool(name: string, args: Record<string, unknown>, deps: RunToolDeps): Promise<unknown> {
  const start = Date.now();
  try {
    // Knowledge search answers from the local corpus, not the cloud: it must
    // work with zero credentials, so it never needs a client.
    if (name === 'hkc_knowledge_search') {
      const p = knowledgeBody.parse(args);
      const data = await searchManualsHybrid(p.query, { docPrefix: 'HikConnect', topK: p.topK, endpoints: HKC_ENDPOINTS });
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      const codes = describeCodes(p.query);
      return codes.length ? { ...data, error_lookup: codes } : data;
    }
    // Same reasoning one step further: a doctor that needs working credentials
    // cannot report that the credentials are the problem. It also has to run
    // before the readOnly gate, because "why is this tool missing" is one of
    // the answers it is supposed to give.
    if (name === 'hkc_doctor') {
      const p = doctorBody.parse(args);
      const data = await hkcDoctor(p.probe, deps.client, deps.readOnly === true);
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return data;
    }
    if (deps.readOnly && isHkcWriteTool(name)) {
      throw new Error(`Refused: server runs with HIKCONNECT_READONLY=1, write tool '${name}' is disabled.`);
    }
    if (deps.readOnly && name === 'hkc_isapi_passthrough' && String((args as { method?: string }).method ?? 'GET') !== 'GET') {
      throw new Error(`Refused: server runs with HIKCONNECT_READONLY=1, hkc_isapi_passthrough is limited to GET; '${String((args as { method?: string }).method)}' would write to the remote device.`);
    }
    if (name === 'hkc_api_call') {
      const p = apiCallBody.parse(args);
      const ep = resolveApiCall(p.path);
      if (!ep.read) {
        if (deps.readOnly) throw new Error(`Refused: server runs with HIKCONNECT_READONLY=1 and ${ep.path} (${ep.name}) changes the Hik-Connect account.`);
        if (!p.confirmed) throw new Error(`Refused: ${ep.path} (${ep.name}) changes the Hik-Connect account. Retry with confirmed:true after explicit user approval; it runs as dry_run until you also pass dry_run:false.`);
        if (p.dry_run) {
          auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
          return { dry_run: true, endpoint: { path: ep.path, name: ep.name, method: ep.method, read: ep.read }, path: ep.path, body: p.body, note: 'Nothing was sent.' };
        }
      }
    }
    if (!deps.client) throw new HkcError('AUTH', 'Hik-Connect client not configured (set HIKCONNECT_APP_KEY, HIKCONNECT_SECRET_KEY and HIKCONNECT_AREA_DOMAIN).');
    const data = await runInner(name, args, deps.client, deps.readOnly === true);
    auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
    return data;
  } catch (e) {
    auditLog({ tool: name, ok: false, ms: Date.now() - start, args, error: (e as Error).message });
    throw e;
  }
}

async function runInner(name: string, args: Record<string, unknown>, client: HkcClient, readOnly = false): Promise<unknown> {
  switch (name) {
    case 'hkc_api_call': {
      // Gates (catalogue, READONLY, confirmed, dry_run) already ran in runTool.
      const p = apiCallBody.parse(args);
      const ep = resolveApiCall(p.path);
      const data = ep.method === 'GET'
        ? await client.hkcGet(ep.path)
        : await client.hkcPost(ep.path, p.body);
      return { endpoint: { path: ep.path, name: ep.name, method: ep.method, read: ep.read }, data: hkcPayload(data) };
    }
    case 'hkc_whoami': {
      // ensureAuth, not currentAuth: this is the first tool anyone calls, so it
      // must be the one that goes and gets a token instead of complaining.
      const a = await client.ensureAuth();
      // Key names matter: redact() masks ANY key containing 'token', so a
      // `token_valid_ms` here would reach the agent as ***. A remaining
      // validity is not a secret; `validity_*` keeps it visible.
      const validityMs = Math.max(0, a.expireTime - Date.now());
      return {
        areaDomain: a.areaDomain,
        bootstrap_domain: a.bootstrapDomain,
        user_id: a.userId ?? null,
        validity_ms: validityMs,
        validity_days: Math.round(validityMs / 8640000) / 10,
        note: 'areaDomain is the host the platform returned: the guide says not to hardcode it, so every later call goes there.',
      };
    }
    case 'hkc_system_info': {
      // The platform publishes two GETs here: the system GUID and the
      // service package (what the account is allowed to use).
      const [system, pkg] = await Promise.all([
        client.hkcGet('/api/hccgw/platform/v1/systemproperties'),
        client.hkcGet('/api/hccgw/platform/v1/servicepackage'),
      ]);
      const s = system as { systemGUID?: string } | null;
      return {
        systemGUID: s?.systemGUID ?? null,
        service_package: pkg ?? null,
        note: 'servicepackage dice que servicios tiene contratados la cuenta; si una tool devuelve vacio, mira aqui primero.',
      };
    }
    case 'hkc_area_list': {
      const p = areaListBody.parse(args);
      return fetchHkcPage(client, '/api/hccgw/resource/v1/areas/get', {
        pageIndex: p.pageIndex, pageSize: p.pageSize,
        ...(p.parentAreaID ? { filter: { parentAreaID: p.parentAreaID, ...(p.includeSubArea !== undefined ? { includeSubArea: p.includeSubArea } : {}) } } : {}),
      }, 'area');
    }
    case 'hkc_area_detail': {
      const p = areaDetailBody.parse(args);
      const data = await client.hkcPost('/api/hccgw/resource/v1/areadetail/get', p.areaID ? { areaID: p.areaID } : {}) as { area?: unknown[] } | null;
      const areas = Array.isArray(data?.area) ? data.area : [];
      return {
        areas,
        count: areas.length,
        // Cada area trae su propio errorCode (ej. VMS021101 = no existe) sin
        // que el envelope falle: eso se reporta, no se tira.
        failed: areas.filter((a) => (a as { errorCode?: string })?.errorCode).map((a) => ({ id: (a as { id?: string })?.id, errorCode: (a as { errorCode?: string })?.errorCode, message: (a as { message?: string })?.message })),
      };
    }
    case 'hkc_area_create': {
      const p = areaCreateBody.parse(args);
      const path = '/api/hccgw/resource/v1/areas/add';
      const body = { parentAreaID: p.parentAreaID, areaName: p.areaName };
      if (!p.confirmed) {
        throw new Error('Refused: retry with confirmed:true after explicit user approval. This creates an area in the Hik-Connect account.');
      }
      if (p.dry_run) {
        return { dry_run: true, path, method: 'POST', body, note: 'Nothing was sent. parentAreaID "-1" is the root area.' };
      }
      const data = await client.hkcPost(path, body);
      return { created: true, path, body, data: hkcPayload(data), note: 'Area created on the platform. Re-read with hkc_area_list to see it.' };
    }
    case 'hkc_area_add_resource': {
      const p = areaAddResourceBody.parse(args);
      const path = '/api/hccgw/resource/v1/areas/resources/add';
      const body = {
        areaID: p.areaID,
        devChannel: p.resources.map((r) => ({ resourceName: r.resourceName, resourceType: r.resourceType, channelID: r.channelID })),
      };
      if (!p.confirmed) {
        throw new Error('Refused: retry with confirmed:true after explicit user approval. This attaches resources (cameras, alarm inputs/outputs) to an area of the Hik-Connect account.');
      }
      if (p.dry_run) {
        return { dry_run: true, path, method: 'POST', body, note: 'Nothing was sent. channelID is the node id from hkc_device_detail (CameraChannel/AlarmInputChannel/AlarmOutputChannel).' };
      }
      const data = await client.hkcPost(path, body);
      return { applied: true, path, body, data: hkcPayload(data), note: 'Resources attached on the platform. Each entry reports its own errorCode: re-read with hkc_camera_list to confirm.' };
    }
    case 'hkc_area_remove_resource': {
      const p = areaRemoveResourceBody.parse(args);
      const path = '/api/hccgw/resource/v1/areas/resources/delete';
      const body = { ids: p.resourceIds };
      if (!p.confirmed) {
        throw new Error('Refused: retry with confirmed:true after explicit user approval. This removes resources (cameras, alarm inputs/outputs, doors, vehicles) from their area in the Hik-Connect account; the area itself is NOT deleted.');
      }
      if (p.dry_run) {
        return { dry_run: true, path, method: 'POST', body, note: 'Nothing was sent. resourceIds are RESOURCE ids (camera/list id), not area ids. Areas cannot be deleted or renamed through the OpenAPI.' };
      }
      const data = await client.hkcPost(path, body);
      return { removed: true, path, body, data: hkcPayload(data), note: 'Resources detached from their area. The area remains. Re-read with hkc_camera_list or hkc_area_detail; reattach with hkc_area_add_resource if needed.' };
    }
    case 'hkc_device_list': {
      const p = deviceListBody.parse(args);
      return fetchHkcPage(client, '/api/hccgw/resource/v1/devices/get', {
        pageIndex: p.pageIndex, pageSize: p.pageSize,
        // deviceCategory y areaId van en la RAIZ del body (guia 5.2.2); el
        // filtro solo lleva matchKey/jobNumber. Meterlos en filter los ignora
        // en silencio y devuelve la lista entera.
        ...(p.deviceCategory ? { deviceCategory: p.deviceCategory } : {}),
        ...(p.areaId ? { areaId: p.areaId } : {}),
        ...(p.matchKey || p.jobNumber ? {
          filter: {
            ...(p.matchKey ? { matchKey: p.matchKey } : {}),
            ...(p.jobNumber ? { jobNumber: p.jobNumber } : {}),
          },
        } : {}),
      }, 'device');
    }
    case 'hkc_device_detail': {
      const p = deviceDetailBody.parse(args);
      const data = await client.hkcPost('/api/hccgw/resource/v1/devicedetail/get', { deviceSerialNo: p.deviceSerialNo }) as { device?: unknown } | null;
      return { deviceSerialNo: p.deviceSerialNo, device: data?.device ?? null };
    }
    case 'hkc_device_manage': {
      const p = hkcDeviceManageBody.parse(args);
      // timezones es lectura: no lleva gate y funciona incluso en READONLY.
      if (p.action === 'timezones') {
        const data = await client.hkcPost('/api/hccgw/resource/v1/timezone/get', {}) as { systemTimeZoneID?: string; timeZone?: unknown[] } | null;
        const timeZones = Array.isArray(data?.timeZone) ? data.timeZone : [];
        return {
          systemTimeZoneID: data?.systemTimeZoneID ?? null,
          count: timeZones.length,
          timeZones,
          note: 'Zonas horarias de la plataforma. Pasa el id de una entrada en timeZoneId para add/update; systemTimeZoneID es la zona de la cuenta.',
        };
      }
      let path = '';
      let body: Record<string, unknown> = {};
      let what = '';
      let verifyCodeSource: string | null = null;
      if (p.action === 'add') {
        if (!p.deviceCategory) throw new Error('Refused: deviceCategory is required to add a device (encodingDevice, alarmDevice, accessControllerDevice, videoIntercomDevice or mobileDevice).');
        if (!p.name) throw new Error('Refused: name is required to add a device.');
        if (!p.serialNo) throw new Error('Refused: serialNo (ezvizSerialNo) is required to add a device.');
        if (!p.timeZoneId) throw new Error("Refused: timeZoneId is required to add a device; get it with action:'timezones'.");
        if (p.verifyCode && p.verifyCodeRef) throw new Error('Refused: pass verifyCode or verifyCodeRef, not both.');
        // Fail before consuming a one-time ref when the write is not approved.
        hkcWriteGate(readOnly, p.confirmed, 'adding a device');
        let verifyCode = p.verifyCode;
        if (!verifyCode && p.verifyCodeRef) {
          // A dry_run previews without spending the ref; the real send consumes it.
          const secret = await readOnboardSecret(p.verifyCodeRef, { consume: !p.dry_run });
          verifyCode = secret.code;
        }
        if (!verifyCode) verifyCode = process.env.HIKCONNECT_DEVICE_VERIFY_CODE;
        if (!verifyCode) throw new Error('Refused: verifyCode (or verifyCodeRef) is required to add a device (or set HIKCONNECT_DEVICE_VERIFY_CODE in the server env). It is never echoed back.');
        verifyCodeSource = p.verifyCode ? 'verifyCode' : p.verifyCodeRef ? 'verifyCodeRef' : 'env';
        path = '/api/hccgw/resource/v1/devices/add';
        what = 'adding a device';
        body = {
          deviceCategory: p.deviceCategory,
          deviceInfo: {
            name: p.name,
            ezvizSerialNo: p.serialNo,
            ezvizVerifyCode: verifyCode,
            ...(p.userName ? { userName: p.userName } : {}),
            ...(p.password ? { password: p.password } : {}),
            ...(p.streamSecretKey ? { streamSecretKey: p.streamSecretKey } : {}),
          },
          timeZone: { id: p.timeZoneId, applyToDevice: p.applyTimeZone ? '1' : '0' },
          ...(p.importToArea ? { importToArea: { areaID: p.areaID ?? '', enable: '1' } } : {}),
        };
      } else if (p.action === 'update') {
        if (!p.deviceId) throw new Error('Refused: deviceId is required to update a device.');
        if (!p.name) throw new Error('Refused: name is required to update a device.');
        if (p.name.length > 32) throw new Error('Refused: name is limited to 32 characters when updating a device (the guide allows 64 only on add).');
        // La plataforma revienta con LAP000020 si timeZone viene null, aunque
        // la guia lo marque opcional. Si no lo piden, conservamos la zona
        // actual leyendola de devices/get.
        let timeZoneId = p.timeZoneId;
        if (!timeZoneId) {
          const found = await fetchHkcPage<{ id?: string; timeZone?: string }>(
            client, '/api/hccgw/resource/v1/devices/get',
            { pageIndex: 1, pageSize: 500, ...(p.deviceCategory ? { deviceCategory: p.deviceCategory } : {}) },
            'device',
          );
          timeZoneId = found.rows.find(r => r.id === p.deviceId)?.timeZone;
          if (!timeZoneId) throw new Error('Refused: update cannot resolve the current time zone; pass timeZoneId explicitly.');
        }
        path = '/api/hccgw/resource/v1/devices/update';
        what = 'updating a device';
        body = {
          deviceInfo: {
            id: p.deviceId,
            name: p.name,
            ...(p.userName ? { userName: p.userName } : {}),
            ...(p.password ? { password: p.password } : {}),
          },
          timeZone: { id: timeZoneId, applyToDevice: p.applyTimeZone ? '1' : '0' },
        };
      } else if (p.action === 'delete') {
        if (!p.deviceCategory) throw new Error('Refused: deviceCategory is required to delete devices.');
        const ids = p.deviceIds.length ? p.deviceIds : (p.deviceId ? [p.deviceId] : []);
        if (!ids.length) throw new Error('Refused: deviceIds (or deviceId) is required to delete devices.');
        path = '/api/hccgw/resource/v1/devices/delete';
        what = 'deleting devices';
        body = { deviceID: ids, deviceCategory: p.deviceCategory, ...(p.deleteVehicle ? { deleteVehicle: 1 } : {}) };
      } else {
        // refresh
        if (!p.deviceId) throw new Error('Refused: deviceId is required to refresh a device.');
        path = `/api/hccgw/resource/v1/device/${encodeURIComponent(p.deviceId)}/refresh`;
        what = 'refreshing a device';
        body = {};
      }
      hkcWriteGate(readOnly, p.confirmed, what);
      // El verify code nunca vuelve al agente ni al audit: redact() ya lo mascara
      // porque 'ezvizverifycode' esta en SECRET_KEYS.
      const safeBody = redact(body) as Record<string, unknown>;
      if (p.dry_run) return { dry_run: true, action: p.action, path, method: 'POST', body: safeBody, ...(p.action === 'add' ? { verifyCodeSource } : {}), note: 'Nothing was sent.' };
      const data = await client.hkcPost(path, body);
      return {
        applied: true,
        action: p.action,
        path,
        body: safeBody,
        ...(p.action === 'add' ? { verifyCodeSource, add_device: explainAddDevice(data) } : {}),
        data: hkcPayload(data),
        note: p.action === 'add'
          ? 'add_device traduce data.addDeviceResponse: el envelope errorCode "0" NO garantiza que el equipo se haya añadido.'
          : `Applied on the platform: ${what}.`,
      };
    }
    case 'hkc_camera_list': {
      const p = cameraListBody.parse(args);
      return fetchHkcPage(client, '/api/hccgw/resource/v1/areas/cameras/get', {
        pageIndex: p.pageIndex, pageSize: p.pageSize,
        filter: {
          ...(p.areaID ? { areaID: p.areaID } : {}),
          ...(p.includeSubArea !== undefined ? { includeSubArea: p.includeSubArea } : {}),
          ...(p.deviceSerialNo ? { deviceSerialNo: p.deviceSerialNo } : {}),
          ...(p.cameraID ? { cameraID: p.cameraID } : {}),
        },
      }, 'camera');
    }
    case 'hkc_camera_capture': {
      const p = cameraCaptureBody.parse(args);
      const data = await client.hkcPost('/api/hccgw/resource/v1/device/capturePic', {
        deviceSerial: p.deviceSerial, channelNo: p.channelNo,
      }) as { captureUrl?: string; isEncrypted?: number } | null;
      const encrypted = data?.isEncrypted ?? null;
      return {
        deviceSerial: p.deviceSerial,
        channelNo: p.channelNo,
        captureUrl: data?.captureUrl ?? null,
        isEncrypted: encrypted,
        viewable: encrypted === 0,
        expiresInSeconds: 900,
        note: 'La URL de la captura caduca a los 15 minutos. Si isEncrypted=1, la imagen esta cifrada por stream encryption y no se puede abrir como JPEG normal (requiere desencriptado); con isEncrypted=0 abre directo.',
        ...(encrypted === 1 ? { next: [
          'La camara tiene "Cifrado de transmision" activo: la plataforma devuelve el JPEG cifrado y capturePic no acepta clave, asi que esa URL no sirve como evidencia visual.',
          'Para ver o capturar de verdad: hkc_live_address con codeRef (la clave del equipo; nunca en el chat) y saca el fotograma del stream, o pide al cliente que desactive el cifrado solo para el diagnostico.',
          'La clave se ve o cambia en el portal: "Cifrado de transmision" > "Editar la clave de cifrado de la transmision" (etiqueta del propio portal).',
          'Ruta verificada en el portal: configuracion remota del equipo en el navegador > Red > Ajustes avanzados > Acceso a la plataforma, o en el equipo la misma ruta.',
        ] } : {}),
      };
    }
    case 'hkc_live_address': {
      const p = liveAddressBody.parse(args);
      if (p.code && p.codeRef) throw new Error('Refused: pass code or codeRef, not both.');
      let code = p.code;
      if (!code && p.codeRef) {
        code = (await readOnboardSecret(p.codeRef, { consume: false })).code;
        if (code.length > 16) throw new Error('Refused: the stream encryption code is limited to 16 characters.');
      }
      const body: Record<string, unknown> = {
        resourceId: p.resourceId, deviceSerial: p.deviceSerial, type: p.type, protocol: p.protocol,
        ...(p.quality !== undefined ? { quality: p.quality } : {}),
        ...(code ? { code } : {}),
        ...(p.expireTime !== undefined ? { expireTime: p.expireTime } : {}),
        ...(p.startTime ? { startTime: p.startTime } : {}),
        ...(p.stopTime ? { stopTime: p.stopTime } : {}),
      };
      const data = await client.hkcPost('/api/hccgw/video/v1/live/address/get', body) as { id?: string; url?: string } | null;
      return {
        id: data?.id ?? null,
        url: data?.url ?? null,
        protocol: p.protocol,
        type: p.type,
        note: 'La tool devuelve la URL, no el video. Playback (type 2/3) usa startTime/stopTime en formato "YYYY-MM-DD HH:mm:ss" (con espacio, sin zona). protocol 2 (HLS) y 3 (RTMP) no existen en India ni Rusia, y el cifrado de stream los desactiva (solo EZOPEN).',
      };
    }
    case 'hkc_record_search': {
      const p = recordSearchBody.parse(args);
      const data = await client.hkcPost('/api/hccgw/video/v1/record/element/search', {
        pageIndex: p.pageIndex, pageSize: p.pageSize, cameraId: p.cameraId,
        filter: { timeType: p.timeType, beginTime: p.beginTime, endTime: p.endTime, targetType: p.targetType },
      }) as Record<string, unknown> | null;
      const list = data?.element ?? data?.elements ?? data?.list ?? data?.recordList ?? null;
      return {
        cameraId: p.cameraId,
        targetType: p.targetType,
        total: typeof data?.totalCount === 'number' ? data.totalCount : (Array.isArray(list) ? list.length : null),
        elements: list,
        raw: data,
        note: 'timeType 0 = hora del cliente, 1 = hora local del equipo. targetType 0 = grabacion local del equipo, 1 = nube. Si no sale nada, prueba con la otra combinacion: el reloj del grabador no siempre es el del servidor.',
      };
    }
    case 'hkc_alarm_log': {
      const p = alarmLogBody.parse(args);
      const data = await client.hkcPost('/api/hccgw/alarm/v1/alarmlog', {
        pageIndex: p.pageIndex, pageSize: p.pageSize, timeRange: p.timeRange,
        ...(p.areaID ? { areaID: p.areaID } : {}),
      }) as Record<string, unknown> | null;
      const list = data?.alarmLogList ?? data?.alarmInfo ?? data?.alarmLog ?? data?.element ?? data?.list ?? null;
      return {
        total: typeof data?.totalCount === 'number' ? data.totalCount : (Array.isArray(list) ? list.length : null),
        elements: list,
        moreData: data?.moreData ?? null,
        raw: data,
        note: 'timeRange cubre como maximo 1 dia. moreData=1 indica que hay mas paginas: sube pageIndex.',
      };
    }
    case 'hkc_alarm_poll':
      return pollEvents(client);
    case 'hkc_webhook_query': {
      const data = await client.hkcPost('/api/hccgw/webhook/v1/config/query', {}) as Record<string, unknown> | null;
      return {
        callbackUrl: data?.callbackUrl ?? null,
        retryTimes: data?.retryTimes ?? null,
        retryDelay: data?.retryDelay ?? null,
        note: WEBHOOK_MQ_NOTE,
      };
    }
    case 'hkc_webhook_save': {
      const p = webhookSaveBody.parse(args);
      const path = '/api/hccgw/webhook/v1/config/save';
      const body = { callbackUrl: p.callbackUrl, retryTimes: p.retryTimes, ...(p.retryDelay !== undefined ? { retryDelay: p.retryDelay } : {}) };
      if (!p.confirmed) {
        throw new Error('Refused: retry with confirmed:true after explicit user approval. This rewrites the single account-wide push config and stops the alarm queue on this account.');
      }
      if (p.dry_run) {
        return { dry_run: true, path, method: 'POST', body, note: `Nothing was sent. ${WEBHOOK_MQ_NOTE} signSecret defaults to the SK platform-side; it is not exposed here.` };
      }
      await client.hkcPost(path, body);
      return { saved: true, callbackUrl: p.callbackUrl, note: WEBHOOK_MQ_NOTE };
    }
    case 'hkc_isapi_passthrough': {
      const p = isapiPassBody.parse(args);
      if (!p.deviceId && !p.deviceSerial) {
        throw new Error('Refused: hkc_isapi_passthrough needs deviceId (the guide asks for the device id) or deviceSerial. Find them with hkc_device_list.');
      }
      const clean = p.isapiUri.replace(/^\/+/, '');
      if (p.method !== 'GET') {
        if (!p.confirmed) {
          throw new Error('Refused: retry with confirmed:true after explicit user approval. This sends a raw ISAPI write to a recorder through the cloud.');
        }
        if (p.dry_run) {
          return {
            dry_run: true, method: p.method, path: '/api/hccgw/proxy/v1/isapi/proxypass',
            body: { method: p.method, url: `/${clean}`, ...(p.deviceId ? { id: p.deviceId } : { deviceSerial: p.deviceSerial }), contentType: p.contentType, body: p.body ?? '' },
            note: 'Nothing was sent. GET needs neither confirmed nor dry_run; PUT/POST/DELETE do.',
          };
        }
      }
      const res = await client.hkcIsapiPass({
        id: p.deviceId ?? p.deviceSerial!,
        url: clean,
        method: p.method,
        contentType: p.contentType,
        body: p.body,
      });
      return {
        ...res,
        note: 'Handoff para hd_*: llega por cloud donde no hay red local al equipo. La respuesta del equipo viene dentro del envelope de la plataforma (XML/JSON ISAPI crudo).',
      };
    }
    case 'hkc_acs_access': {
      const p = hkcAcsAccessBody.parse(args);
      if (p.action === 'levels') {
        const page = await hkcAcsPage(client, '/api/hccgw/acspm/v1/accesslevel/list', {
          accessLevelSearchRequest: {
            pageIndex: p.pageIndex, pageSize: p.pageSize,
            searchCriteria: { accessLevelName: p.accessLevelName ?? '', associateResInfoList: [] },
          },
        }, ['accessLevelList', 'accessLevelInfoList', 'list']);
        return {
          total: page.total, returned: page.rows.length, access_levels: page.rows, raw: page.raw,
          note: 'Niveles de acceso de la plataforma: un nivel agrupa los recursos (puertas) y el horario, y se asigna a personas. La pagina va DENTRO de accessLevelSearchRequest y la respuesta envuelve la lista en accessLevelResponse.',
        };
      }
      if (p.action === 'templates') {
        const page = await hkcAcsPage(client, '/api/hccgw/acspm/v1/template/list', {
          pageIndex: p.pageIndex, pageSize: p.pageSize,
        }, ['templateList', 'list']);
        return {
          total: page.total, returned: page.rows.length, templates: page.rows, raw: page.raw,
          note: 'Plantillas de horario (weekSchedule con timeSettingList por dia). El id de una plantilla es el timeSchedule.id que usa un nivel de acceso.',
        };
      }
      let path = '';
      let body: Record<string, unknown> = {};
      let what = '';
      if (p.action === 'level_add') {
        if (!p.name) throw new Error('Refused: name is required to create an access level.');
        path = '/api/hccgw/acspm/v1/access/level/add';
        what = 'creating an access level';
        body = { accessLevel: { name: p.name, remark: p.remark ?? '', timeSchedule: { id: p.timeScheduleId ?? '' }, associateResList: p.resourceIds.map((id) => ({ id })) } };
      } else if (p.action === 'level_update') {
        if (!p.id) throw new Error('Refused: id (the access level id) is required to update it.');
        path = '/api/hccgw/acspm/v1/access/level/update';
        what = 'updating an access level';
        body = { accessLevel: { id: p.id, name: p.name ?? '', remark: p.remark ?? '', timeSchedule: { id: p.timeScheduleId ?? '' }, associateResList: p.resourceIds.map((id) => ({ id })) } };
      } else if (p.action === 'level_delete') {
        const ids = p.accessLevelIds.length ? p.accessLevelIds : (p.id ? [p.id] : []);
        if (!ids.length) throw new Error('Refused: accessLevelIds (or id) is required to delete access levels.');
        path = '/api/hccgw/acspm/v1/access/level/delete';
        what = 'deleting access levels';
        body = { accessLevelIdList: ids };
      } else if (p.action === 'level_resources_add' || p.action === 'level_resources_delete') {
        if (!p.id) throw new Error('Refused: id (the access level id) is required.');
        path = `/api/hccgw/acspm/v1/access/level/${p.id}/res/${p.action === 'level_resources_add' ? 'add' : 'delete'}`;
        what = 'associating resources (doors) with an access level';
        body = { associateResList: p.resourceIds.map((id) => ({ id })) };
      } else {
        // level_persons_add | level_persons_modify | level_persons_delete
        if (!p.personIds.length) throw new Error('Refused: personIds is required.');
        const verb = p.action === 'level_persons_add' ? 'add' : p.action === 'level_persons_modify' ? 'modify' : 'delete';
        path = `/api/hccgw/acspm/v1/accesslevel/person/${verb}`;
        what = 'associating people with access levels';
        body = {
          personList: p.personIds.map((personId) => ({
            personId,
            ...(verb === 'add' ? {} : { deleteAll: p.deleteAll }),
            accessLevelIdList: p.accessLevelIds,
          })),
        };
      }
      hkcWriteGate(readOnly, p.confirmed, what);
      if (p.dry_run) return { dry_run: true, path, method: 'POST', body, note: 'Nothing was sent.' };
      const data = await client.hkcPost(path, body);
      return { applied: true, action: p.action, path, body, data: hkcPayload(data), note: `Applied on the platform: ${what}. Re-read with action:'levels' to see the result.` };
    }
    case 'hkc_acs_persons': {
      const p = hkcAcsPersonsBody.parse(args);
      if (p.action === 'list') {
        const page = await hkcAcsPage(client, '/api/hccgw/person/v1/persons/list', {
          pageIndex: p.pageIndex, pageSize: p.pageSize,
          filter: {
            ...(p.name ? { name: p.name } : {}),
            ...(p.email ? { email: p.email } : {}),
            ...(p.phone ? { phone: p.phone } : {}),
          },
        }, ['personList', 'persons', 'personInfoList', 'list']);
        return {
          total: page.total, returned: page.rows.length, persons: page.rows, raw: page.raw,
          note: 'Personas de la cuenta cloud. El filtro va anidado en "filter" (name/email/phone), no plano.',
        };
      }
      if (p.action === 'get') {
        if (!p.personId) throw new Error('Refused: personId is required.');
        const data = await client.hkcPost('/api/hccgw/person/v1/persons/get', { personId: p.personId });
        return { person_id: p.personId, person: hkcPayload(data), note: 'Ficha de una persona con sus credenciales y su foto.' };
      }
      if (p.action === 'qrcode') {
        if (!p.personId) throw new Error('Refused: personId is required.');
        const data = await client.hkcPost('/api/hccgw/person/v1/persons/qrcode', { personId: p.personId, clientLocalTime: hkcLocalTime() });
        return { person_id: p.personId, qrcode: hkcPayload(data), note: 'QR dinamico: caduca a los 60 s, asi que no se cachea. clientLocalTime lo manda el cliente (la guia lo pide explicito).' };
      }
      let path = '';
      let body: Record<string, unknown> = {};
      let what = '';
      if (p.action === 'quick_add') {
        if (!p.firstName) throw new Error('Refused: firstName is required to create a person.');
        path = '/api/hccgw/person/v1/persons/quick/add';
        what = 'creating a person';
        body = {
          personInfo: {
            ...(p.groupId ? { groupId: p.groupId } : {}),
            firstName: p.firstName,
            ...(p.lastName ? { lastName: p.lastName } : {}),
            ...(p.gender !== undefined ? { gender: p.gender } : {}),
            ...(p.phone ? { phone: p.phone } : {}),
            ...(p.email ? { email: p.email } : {}),
            ...(p.startDate ? { startDate: p.startDate } : {}),
            ...(p.endDate ? { endDate: p.endDate } : {}),
            ...(p.personCode ? { personCode: p.personCode } : {}),
          },
          ...(p.pinCode ? { pinCode: p.pinCode } : {}),
          ...(p.photoData ? { photoData: p.photoData } : {}),
          // El campo se llama aceessLevelList en la guia (con doble "e"): es su nombre, no un typo nuestro.
          aceessLevelList: p.accessLevelIds,
        };
      } else if (p.action === 'photo') {
        if (!p.personId) throw new Error('Refused: personId is required.');
        if (!p.photoData) throw new Error('Refused: photoData is required (base64 of the face image): it cannot be synthesised here.');
        path = '/api/hccgw/person/v1/persons/photo';
        what = 'replacing the face photo of a person';
        body = { personId: p.personId, photoData: p.photoData };
      } else if (p.action === 'delete') {
        if (!p.personId) throw new Error('Refused: personId is required.');
        path = '/api/hccgw/person/v1/persons/delete';
        what = 'deleting a person';
        body = { personId: p.personId };
      } else if (p.action === 'group_add') {
        if (!p.groupName) throw new Error('Refused: groupName is required.');
        path = '/api/hccgw/person/v1/groups/add';
        what = 'creating a department';
        body = { description: p.description ?? '', groupName: p.groupName, ...(p.areaId ? { areaId: p.areaId } : {}) };
      } else if (p.action === 'group_update') {
        if (!p.groupId) throw new Error('Refused: groupId is required.');
        path = '/api/hccgw/person/v1/groups/update';
        what = 'updating a department';
        body = {
          groupId: p.groupId, groupName: p.groupName ?? '', description: p.description ?? '',
          ...(p.areaId ? { areaId: p.areaId } : {}), ...(p.parentId ? { parentId: p.parentId } : {}),
        };
      } else {
        // group_delete
        if (!p.groupId) throw new Error('Refused: groupId is required.');
        path = '/api/hccgw/person/v1/groups/delete';
        what = 'deleting a department';
        body = { groupId: p.groupId };
      }
      hkcWriteGate(readOnly, p.confirmed, what);
      if (p.dry_run) return { dry_run: true, path, method: 'POST', body, note: 'Nothing was sent.' };
      const data = await client.hkcPost(path, body);
      return { applied: true, action: p.action, path, body, data: hkcPayload(data), note: `Applied on the platform: ${what}.` };
    }
    case 'hkc_acs_events': {
      const p = hkcAcsEventsBody.parse(args);
      if (p.action === 'swipes') {
        const page = await hkcAcsPage(client, '/api/hccgw/acs/v1/event/certificaterecords/search', {
          pageIndex: p.pageIndex, pageSize: p.pageSize,
          searchCriteria: {
            ...(p.beginTime ? { beginTime: p.beginTime } : {}),
            ...(p.endTime ? { endTime: p.endTime } : {}),
            type: 0, swipeAuthResult: 0, searchType: 0, temperatureStatus: 0, maskStatus: 0,
            ...(p.eventTypes ? { eventTypes: p.eventTypes } : {}),
            ...(p.elementIds ? { elementIDs: p.elementIds } : {}),
            ...(p.cardNumber ? { cardNumber: p.cardNumber } : {}),
            ...(p.personIds || p.personName ? { personCondition: { ...(p.personIds ? { personIds: p.personIds } : {}), ...(p.personName ? { personName: p.personName } : {}) } } : {}),
          },
        }, ['certificateRecordList', 'certificaterecords', 'eventRecords', 'records', 'list']);
        return {
          total: page.total, returned: page.rows.length, swipes: page.rows, raw: page.raw,
          note: 'Fichajes y eventos de acceso de la plataforma. El filtro va anidado en searchCriteria; type/swipeAuthResult/temperatureStatus/maskStatus usan -1 o 0 para "todos" segun la guia.',
        };
      }
      if (p.action === 'doors') {
        const page = await hkcAcsPage(client, '/api/hccgw/resource/v1/areas/doors/get', {
          pageIndex: p.pageIndex, pageSize: p.pageSize,
          filter: {
            areaID: p.areaId ?? '-1',
            includeSubArea: String(p.includeSubArea ?? 1),
            ...(p.deviceId ? { deviceID: p.deviceId } : {}),
            ...(p.deviceSerialNo ? { deviceSerialNo: p.deviceSerialNo } : {}),
          },
        }, ['door', 'doors', 'doorList', 'list']);
        return {
          total: page.total, returned: page.rows.length, doors: page.rows, raw: page.raw,
          note: 'Puertas de acceso por area. areaID "-1" = todas; includeSubArea "1" = con las areas hijas. Si filtras por deviceID/deviceSerialNo, includeSubArea debe ser 0.',
        };
      }
      if (p.action === 'tempauth_list') {
        // Esta ruta pagina con pageNum/pageSize, no con pageIndex: no es un descuido del catálogo.
        const page = await hkcAcsPage(client, '/api/hccgw/vims/v1/tempauth/list', {
          pageNum: p.pageIndex, pageSize: p.pageSize,
          searchRequest: { filter: { name: p.tempAuthName ?? '' } },
        }, ['tempAuthList', 'tempauthList', 'list']);
        return {
          total: page.total, returned: page.rows.length, temp_auth: page.rows, raw: page.raw,
          note: 'Pases temporales (vims). Esta ruta pide pageNum/pageSize, no pageIndex/pageSize.',
        };
      }
      if (p.action === 'tempauth_get') {
        if (!p.id) throw new Error('Refused: id (the temporary pass id) is required.');
        const data = await client.hkcPost('/api/hccgw/vims/v1/tempauth/get', { id: p.id, clientLocalTime: hkcLocalTime() });
        return { id: p.id, temp_auth: hkcPayload(data), note: 'Detalle de un pase temporal. clientLocalTime lo manda el cliente (la guia lo pide explicito).' };
      }
      let path = '';
      let body: Record<string, unknown> = {};
      let what = '';
      if (p.action === 'tempauth_update') {
        if (!p.id) throw new Error('Refused: id (the temporary pass id) is required.');
        path = '/api/hccgw/vims/v1/tempauth/update';
        what = 'updating a temporary pass';
        body = {
          id: p.id, name: p.tempAuthName ?? '', openCount: p.openCount ?? 0,
          startTime: p.passStartTime ?? '', endTime: p.passEndTime ?? '',
          clientLocalTime: hkcLocalTime(), alIds: p.accessLevelIds,
        };
      } else if (p.action === 'tempauth_delete') {
        const ids = p.ids.length ? p.ids : (p.id ? [p.id] : []);
        if (!ids.length) throw new Error('Refused: ids (or id) is required to delete temporary passes.');
        path = '/api/hccgw/vims/v1/tempauth/delete';
        what = 'deleting temporary passes';
        body = { deleteList: ids };
      } else {
        // remote_control
        path = '/api/hccgw/acs/v1/remote/control';
        what = 'opening a door remotely';
        body = {
          remoteControl: {
            actionType: p.actionType ?? 1,
            elementlist: [],
            direction: p.direction ?? 0,
            areaId: p.areaId ?? '',
            depthTraversal: p.depthTraversal ?? 0,
          },
        };
      }
      hkcWriteGate(readOnly, p.confirmed, what);
      if (p.dry_run) return { dry_run: true, path, method: 'POST', body, note: 'Nothing was sent.' };
      const data = await client.hkcPost(path, body);
      return { applied: true, action: p.action, path, body, data: hkcPayload(data), note: `Applied on the platform: ${what}.` };
    }
    case 'hkc_acs_vehicles': {
      const p = hkcAcsVehiclesBody.parse(args);
      if (p.action === 'list') {
        const page = await hkcAcsPage(client, '/api/hccgw/resource/v1/areas/vehicles/get', {
          pageIndex: p.pageIndex, pageSize: p.pageSize,
          filter: {
            areaID: p.areaId ?? '-1',
            includeSubArea: String(p.includeSubArea ?? 1),
            vehicleID: p.vehicleIds,
          },
        }, ['vehicle', 'vehicles', 'vehicleList', 'list']);
        return {
          total: page.total, returned: page.rows.length, vehicles: page.rows, raw: page.raw,
          note: 'Vehiculos (matricula) por area. areaID "-1" = todas.',
        };
      }
      if (p.action === 'drivers') {
        const page = await hkcAcsPage(client, '/api/hccgw/vehicle/v1/driver/batchquery', {
          ...(p.groupId ? { groupId: p.groupId } : {}),
          driverIds: p.driverIds,
          ...(p.relatedVehicle !== undefined ? { relatedVehicle: p.relatedVehicle } : {}),
          ...(p.fuzzySearch ? { fuzzySearch: p.fuzzySearch } : {}),
        }, ['driverInfoList', 'driverList', 'driver', 'list']);
        return {
          total: page.total, returned: page.rows.length, drivers: page.rows, raw: page.raw,
          note: 'Conductores de la cuenta. fuzzySearch busca por nombre, numero o matricula.',
        };
      }
      if (p.action === 'driver_groups') {
        const page = await hkcAcsPage(client, '/api/hccgw/vehicle/v1/driverGroup/batchquery', {
          driverGroupIdList: p.driverGroupIdList,
        }, ['driverGroupList', 'driverGroup', 'list']);
        return {
          total: page.total, returned: page.rows.length, driver_groups: page.rows, raw: page.raw,
          note: 'Grupos de conductores (departamentos con vehiculos).',
        };
      }
      let path = '';
      let body: Record<string, unknown> = {};
      let what = '';
      if (p.action === 'add') {
        if (!p.areaId) throw new Error('Refused: areaId is required to register a vehicle.');
        if (!p.licensePlateNo) throw new Error('Refused: licensePlateNo is required.');
        path = '/api/hccgw/resource/v1/areas/vehicles/add';
        what = 'registering a vehicle';
        body = {
          areaId: p.areaId, licensePlateNo: p.licensePlateNo,
          driverFirstName: p.driverFirstName ?? '', driverLastName: p.driverLastName ?? '',
          driverPhoneNo: p.driverPhoneNo ?? '', pictureKey: '',
          ...(p.deviceSerial ? { deviceSerial: p.deviceSerial } : {}),
          ...(p.vehicleType !== undefined ? { vehicleType: p.vehicleType } : {}),
          ...(p.extend ? { extend: p.extend } : {}),
        };
      } else if (p.action === 'update') {
        if (!p.vehicleId) throw new Error('Refused: vehicleId is required.');
        path = `/api/hccgw/resource/v1/areas/vehicles/${p.vehicleId}/update`;
        what = 'updating a vehicle';
        body = {
          licensePlateNo: p.licensePlateNo ?? '', driverFirstName: p.driverFirstName ?? '',
          driverLastName: p.driverLastName ?? '', driverPhoneNo: p.driverPhoneNo ?? '', pictureKey: '',
          ...(p.deviceSerial ? { deviceSerial: p.deviceSerial } : {}),
          ...(p.vehicleType !== undefined ? { vehicleType: p.vehicleType } : {}),
          ...(p.extend ? { extend: p.extend } : {}),
        };
      } else if (p.action === 'driver_add') {
        if (!p.firstName) throw new Error('Refused: firstName is required to create a driver.');
        path = '/api/hccgw/vehicle/v1/driver/add';
        what = 'creating a driver';
        body = {
          firstName: p.firstName, lastName: p.lastName ?? '', driverCode: p.driverCode ?? '',
          groupId: p.groupId ?? '', gender: p.gender ?? 0, phone: p.phone ?? '', email: p.email ?? '',
          description: p.description ?? '', relateVehicleIds: p.relateVehicleIds,
          driverLicenseInfo: { licenseNo: p.licenseNo ?? '', validTime: p.validTime ?? '', imageData: '' },
          ...(p.photoData ? { photoData: p.photoData } : {}),
        };
      } else if (p.action === 'driver_update') {
        if (!p.driverId) throw new Error('Refused: driverId is required.');
        path = '/api/hccgw/vehicle/v1/driver/update';
        what = 'updating a driver';
        body = {
          driverId: p.driverId, firstName: p.firstName ?? '', lastName: p.lastName ?? '',
          driverCode: p.driverCode ?? '', groupId: p.groupId ?? '', gender: p.gender ?? 0,
          phone: p.phone ?? '', email: p.email ?? '', description: p.description ?? '',
          relateVehicleIds: p.relateVehicleIds,
          driverLicenseInfo: { licenseNo: p.licenseNo ?? '', validTime: p.validTime ?? '', imageData: '' },
        };
      } else if (p.action === 'driver_delete') {
        const ids = p.driverIds.length ? p.driverIds : (p.driverId ? [p.driverId] : []);
        if (!ids.length) throw new Error('Refused: driverIds (or driverId) is required.');
        path = '/api/hccgw/vehicle/v1/driver/batchdel';
        what = 'deleting drivers';
        body = { driverIdList: ids };
      } else {
        // driver_group_add
        if (!p.driverGroupName) throw new Error('Refused: driverGroupName is required.');
        path = '/api/hccgw/vehicle/v1/driverGroup/add';
        what = 'creating a driver group';
        body = { driverGroupName: p.driverGroupName, relatedAreaId: p.relatedAreaId ?? '' };
      }
      hkcWriteGate(readOnly, p.confirmed, what);
      if (p.dry_run) return { dry_run: true, path, method: 'POST', body, note: 'Nothing was sent.' };
      const data = await client.hkcPost(path, body);
      return { applied: true, action: p.action, path, body, data: hkcPayload(data), note: `Applied on the platform: ${what}.` };
    }
    default: throw new Error(`Unknown tool: ${name}`);
  }
}
