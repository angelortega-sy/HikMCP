#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createHppClient, loadEnvFile, loadProductEnv, readHppConfig, redact, toolAnnotations, VERSION, type HppClient } from '@hikmcp/shared';
import { runTool, deviceAddBody, knowledgeBody, siteHealthBody, defenceGetBody, defenceSetBody, webhookSaveBody, transparentBody, apiCallBody, doctorBody, isHppAnnotationWriteTool, isHppWriteTool, hppReadOnlyEnv } from './tools.js';
import { TOOL_NAMES } from './toolNames.js';

// See hikcentral-mcp: clients spawn us without operator secrets, so a .env
// file is the fallback. Real process env always wins.
const envLoad = loadEnvFile(process.env, process.cwd(), process.env.HPP_ENV_FILE);
if (envLoad.file) console.error(`hikpartnerpro-mcp: config .env loaded from ${envLoad.file} (${envLoad.loaded.length} vars, values hidden)`);
// Always try the product secrets file as a fallback. An explicit
// HPP_ENV_FILE can point at a shared .env that lacks the HPP keys (for
// example a client-level override that only carries HIKDEVICE_*); in that
// case loadProductEnv fills the missing HPP_APP_KEY/HPP_APP_SECRET without
// overriding anything the explicit file or the real process env supplied.
const productLoad = loadProductEnv(process.env, 'hikpartnerpro', process.cwd());
if (productLoad?.file) console.error(`hikpartnerpro-mcp: product secrets loaded from ${productLoad.file} (${productLoad.loaded.length} vars, values hidden)`);

// READONLY is read from the environment, not from the client config: the server
// must serve a read-only catalog even when it boots unconfigured (HPP_READONLY
// is set on purpose to hand a client a key that can only look, never act).
const readOnly = hppReadOnlyEnv(process.env);
if (readOnly) console.error(`hikpartnerpro-mcp in READONLY mode: ${TOOL_NAMES.filter(isHppWriteTool).join(', ')} disabled, hpp_isapi_passthrough limited to GET.`);

const cfg = readHppConfigSafe(process.env);
let client: HppClient | null = cfg ? createHppClient(cfg) : null;
if (!client) console.error('hikpartnerpro-mcp unconfigured (no HPP_APP_KEY/HPP_APP_SECRET): serving the full catalog, calls fail naming the missing vars until env is provided.');
const server = new McpServer({ name: 'hikpartnerpro-mcp', version: VERSION });

// Boot must reach tools/list even with zero operator secrets (clients and CI
// spawn us unconfigured). The client is built lazily and cached, so adding a
// .env later works without restarting the client; the cached token is reused
// across calls instead of re-authenticating every time.
function readHppConfigSafe(env: NodeJS.ProcessEnv) {
  try {
    return readHppConfig(env);
  } catch (e) {
    if ((e as { code?: string })?.code !== 'AUTH') throw e;
    return null;
  }
}
const getClient = (): HppClient => (client ??= createHppClient(readHppConfig(process.env)));

// Annotation-write set lives in tools.ts (HPP_ANNOTATION_WRITE_TOOLS): curated
// writes + the two hybrid passthroughs, so this can no longer drift from the
// list a caller sees. hpp has no TOOL_DEFS (only TOOL_NAMES), hence the helper.
const annFor = (name: string) => toolAnnotations(name, { write: isHppAnnotationWriteTool(name) });
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>, description: string) => {
  if (readOnly && isHppWriteTool(name)) return;
  server.tool(name, description, shape, annFor(name), async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, { client: getClient(), readOnly })), null, 2) }],
  }));
};

// Offline manual search: no HPP client and no credentials, so it must not call
// getClient() (which throws when HPP_APP_KEY/SECRET are absent). runTool
// early-returns for it, so the null client is never used.
const wrapLocal = (name: string, shape: Record<string, z.ZodTypeAny>, description: string) =>
  server.tool(name, description, shape, annFor(name), async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, { client: null, readOnly })), null, 2) }],
  }));

// Same "must never throw at registration" requirement as wrapLocal, but this one
// does need a client to probe with. getClient() is the wrong call here because it
// throws when the AppKey is missing — and reporting a missing AppKey is the one
// job this tool exists for. So: build it, and let the absence travel as null.
const clientOrNull = (): HppClient | null => {
  try { return getClient(); } catch { return null; }
};
const wrapDoctor = (name: string, shape: Record<string, z.ZodTypeAny>, description: string) =>
  server.tool(name, description, shape, annFor(name), async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, { client: clientOrNull(), readOnly })), null, 2) }],
  }));

const paging = { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(50) };
const deviceSerial = { deviceSerial: z.string().min(1) };

wrap('hpp_whoami', {}, 'hpp_whoami (HikPartner Pro) — areaDomain del token y dias de validez restantes. No toca datos de sitios.');
wrap('hpp_site_list', { ...paging }, 'hpp_site_list (HikPartner Pro) — lista de sitios (instalaciones) del partner. Devuelve { total, returned, has_more, rows }.');
wrap('hpp_device_list', { ...paging, siteID: z.string().optional(), onlineOnly: z.boolean().default(false) }, 'hpp_device_list (HikPartner Pro) — equipos del partner, con filtro opcional por sitio y por estado online.');
wrap('hpp_camera_list', { ...deviceSerial, pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(50) }, 'hpp_camera_list (HikPartner Pro) — canales (camaras) de un grabador por deviceSerial. El endpoint devuelve solo los canales suscritos, no todos los del equipo.');
wrap('hpp_device_info', deviceSerial, 'hpp_device_info (HikPartner Pro) — firmware, categoria, modelo y fecha de alta de un equipo.');
wrap('hpp_upgrade_state', deviceSerial, 'hpp_upgrade_state (HikPartner Pro) — estado y progreso de actualizacion de firmware de un equipo.');
wrap('hpp_events_poll', {}, 'hpp_events_poll (HikPartner Pro) — drena la cola de eventos de alarma (subscribe -> messages -> offset) y devuelve hasta 100 eventos. duplicate_risk=true significa que el ACK fallo y el lote puede repetirse.');
wrap('hpp_alarm_picture', { deviceSerial: z.string().min(1), channelNo: z.number().int().min(1) }, 'hpp_alarm_picture (HikPartner Pro) — URL de la foto de evidencia de una alarma. La imagen puede venir cifrada (isEncrypt); devuelve la URL, no la imagen.');
wrapLocal('hpp_knowledge_search', knowledgeBody.shape, 'hpp_knowledge_search (HikPartner Pro) — offline BM25 search over the HPP manuals (.knowledge/raw) and the versioned catalogue of 60 OpenAPI routes. No cloud, no credentials. Spanish or English questions work (domain synonyms), exact codes rank highest. endpoints[] gives the route to pass to hpp_api_call (read:false = write); it answers even without the manual corpus.');
wrap('hpp_device_add', deviceAddBody.shape, 'hpp_device_add (HikPartner Pro) — WRITE: registra un equipo en un sitio de la cuenta cloud (POST /v2/device/add) a partir del deviceSerial y el validateCode impresos en la etiqueta del equipo. Une el equipo al siteId indicado. Exige confirmed:true y por defecto corre en dry_run (imprime el cuerpo exacto sin enviarlo). El validateCode no se devuelve nunca. Comprueba el siteId real con hpp_site_list antes de usarlo.');
wrap('hpp_site_health', siteHealthBody.shape, 'hpp_site_health (HikPartner Pro) — salud del parque cloud AGREGADA desde device/list (el endpoint site/health/report fue eliminado en la guia V2.15.500): conteos online/offline/unknown por sitio, con seriales offline. deviceOnlineStatus 2 o ausente = unknown, nunca offline. Sin siteId agrega todo el parque. Sin telemetria de disco: para HDD usa hd_* contra el equipo local.');
wrap('hpp_defence_get', defenceGetBody.shape, 'hpp_defence_get (HikPartner Pro) — modo de armado actual (DEVICE_DEFENCE/MUTE_DEFENCE/DISARM) de uno o varios equipos. currentMode null (fallo de lectura) = unknown, no DISARM.');
wrap('hpp_defence_set', defenceSetBody.shape, 'hpp_defence_set (HikPartner Pro) — WRITE: arma (DEVICE_DEFENCE), arma en silencio (MUTE_DEFENCE) o desarma (DISARM) equipos reales en campo. Exige confirmed:true y por defecto corre en dry_run. Con waitResult:false solo encola: confirmar despues con hpp_defence_get.');
wrap('hpp_webhook_query', {}, 'hpp_webhook_query (HikPartner Pro) — configuracion actual del push webhook (callbackUrl/retryTimes/retryDelay). Incompatible con el poll MQ (hpp_events_poll) en la misma AppKey: solo uno de los dos recibe eventos.');
wrap('hpp_webhook_save', webhookSaveBody.shape, 'hpp_webhook_save (HikPartner Pro) — WRITE: guarda el push webhook (una sola config por cuenta, callbackUrl obligatoriamente https). Exige confirmed:true y por defecto corre en dry_run. Activarlo corta hpp_events_poll en la misma AppKey. signSecret no se expone: la nube usa el SK si se omite.');
wrap('hpp_isapi_passthrough', transparentBody.shape, 'hpp_isapi_passthrough (HikPartner Pro) — ISAPI transparente a un equipo remoto por cloud (GET/PUT/POST/DELETE + header X-Devserial, cuerpo crudo XML/JSON). Handoff para hd_*: llega donde no hay red local al equipo. PUT/POST/DELETE exigen confirmed:true y van en dry_run por defecto; GET es lectura directa. raw:true = el equipo respondio fuera del envelope HPP (ISAPI tal cual). Con HPP_READONLY=1 esta tool queda limitada a GET.');
wrap('hpp_api_call', apiCallBody.shape, 'hpp_api_call (HikPartner Pro) — llama CUALQUIER ruta documentada de la OpenAPI cloud (60 de la guia V2.15.500: sitios, equipos, ARC, hot spare, audio, instaladores...) que no tenga tool propia. path relativo a /api/hpcgw (ej. /v1/site/sitemanagers); las rutas con {id} se pasan con el id real. Descubre rutas con hpp_knowledge_search (kind:"endpoint"). Lecturas directas; escrituras exigen confirmed:true, van en dry_run por defecto y HPP_READONLY=1 las rechaza. La cola MQ queda en hpp_events_poll.');
wrapDoctor('hpp_doctor', doctorBody.shape, 'hpp_doctor (HikPartner Pro) — por que este server no contesta contra la nube. Solo lectura y NO necesita credenciales: cada check devuelve un finding con code, severity, message y fix, nunca lanza (un doctor que revienta con la config rota es useless justo cuando se necesita). Revisa AppKey/SecretKey declarados pero vacios, si se pudo construir el cliente, si hay constantes de HPP puestas como variables de entorno (HPP_TIMEOUT_MS y familia: se ignoran, dan false confianza) y el modo HPP_READONLY con las tools que deja fuera. Con probe:true pide un token una vez: es lo unico que detecta un AppKey de OTRA region (el host del token es fijo pero areaDomain lo devuelve la llamada, asi que una region equivocada se ve como bloque de datos vacio y no como error) o una clave revocada, y no toca sitios ni equipos. Nunca imprime valores de secretos.');

server.prompt('resumen-sitios', 'Resumen del parque HPP: sitios y equipos online/offline.', {}, async () => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Resume el parque HikPartner Pro.\n\n1) hpp_whoami — confirma areaDomain y validez del token (validity_days).\n2) hpp_site_list pageNo:1 pageSize:50 — pagina hasta has_more:false (respeta total/returned/has_more).\n3) Por cada siteID usa hpp_device_list siteID:... pageNo:1 (y onlineOnly:true si solo quieres online) — identifica equipos offline.\n4) Reporta: total sitios, total equipos, cuantos offline, y lista por sitio.` } }],
}));
server.prompt('estado-dispositivo', 'Estado completo de un equipo cloud: ficha, firmware y canales.', { deviceSerial: z.string().min(1).describe('serial del equipo (etiqueta)') }, async ({ deviceSerial }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Estado del equipo ${deviceSerial}.\n\n1) hpp_device_info deviceSerial:\"${deviceSerial}\" — modelo/categoria/firmware/fecha alta.\n2) hpp_upgrade_state deviceSerial:\"${deviceSerial}\" — upgradeState/progress/latestVersion.\n3) hpp_camera_list deviceSerial:\"${deviceSerial}\" — canales suscritos (no todos los fisicos).\n4) Si hay alarma reciente, hpp_alarm_picture deviceSerial:\"${deviceSerial}\" channelNo:<n> — devuelve URL (puede venir cifrada isEncrypt=true, no es imagen directa) y hpp_events_poll para drenar la cola (duplicate_risk=true = posible duplicado por ACK fallido).` } }],
}));

export { TOOL_NAMES };

await server.connect(new StdioServerTransport());
