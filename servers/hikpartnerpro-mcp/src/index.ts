#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createHppClient, loadEnvFile, readHppConfig, redact, VERSION, type HppClient } from '@hikmcp/shared';
import { runTool, deviceAddBody, knowledgeBody } from './tools.js';
import { TOOL_NAMES } from './toolNames.js';

// See hikcentral-mcp: clients spawn us without operator secrets, so a .env
// file is the fallback. Real process env always wins.
const envLoad = loadEnvFile(process.env, process.cwd(), process.env.HPP_ENV_FILE);
if (envLoad.file) console.error(`hikpartnerpro-mcp: config .env loaded from ${envLoad.file} (${envLoad.loaded.length} vars, values hidden)`);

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

const annFor = (name: string) => {
  const isWrite = name === 'hpp_device_add';
  const isLocal = name === 'hpp_knowledge_search';
  return {
    title: name,
    readOnlyHint: !isWrite,
    destructiveHint: isWrite,
    idempotentHint: !isWrite,
    openWorldHint: !isLocal,
  };
};
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>, description: string) =>
  server.tool(name, description, shape, annFor(name), async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, { client: getClient() })), null, 2) }],
  }));

// Offline manual search: no HPP client and no credentials, so it must not call
// getClient() (which throws when HPP_APP_KEY/SECRET are absent). runTool
// early-returns for it, so the null client is never used.
const wrapLocal = (name: string, shape: Record<string, z.ZodTypeAny>, description: string) =>
  server.tool(name, description, shape, annFor(name), async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, { client: null })), null, 2) }],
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
wrapLocal('hpp_knowledge_search', knowledgeBody.shape, 'hpp_knowledge_search (HikPartner Pro) — offline lexical search over the local HPP manual corpus (.knowledge/raw). No cloud, no credentials. Answers error codes, endpoint names and field contracts from the official docs.');
wrap('hpp_device_add', deviceAddBody.shape, 'hpp_device_add (HikPartner Pro) — WRITE: registra un equipo en un sitio de la cuenta cloud (POST /v2/device/add) a partir del deviceSerial y el validateCode impresos en la etiqueta del equipo. Une el equipo al siteId indicado. Exige confirmed:true y por defecto corre en dry_run (imprime el cuerpo exacto sin enviarlo). El validateCode no se devuelve nunca. Comprueba el siteId real con hpp_site_list antes de usarlo.');

server.prompt('resumen-sitios', 'Resumen del parque HPP: sitios y equipos online/offline.', {}, async () => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Resume el parque HikPartner Pro.\n\n1) hpp_whoami — confirma areaDomain y validez del token (validity_days).\n2) hpp_site_list pageNo:1 pageSize:50 — pagina hasta has_more:false (respeta total/returned/has_more).\n3) Por cada siteID usa hpp_device_list siteID:... pageNo:1 (y onlineOnly:true si solo quieres online) — identifica equipos offline.\n4) Reporta: total sitios, total equipos, cuantos offline, y lista por sitio.` } }],
}));
server.prompt('estado-dispositivo', 'Estado completo de un equipo cloud: ficha, firmware y canales.', { deviceSerial: z.string().min(1).describe('serial del equipo (etiqueta)') }, async ({ deviceSerial }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `Estado del equipo ${deviceSerial}.\n\n1) hpp_device_info deviceSerial:\"${deviceSerial}\" — modelo/categoria/firmware/fecha alta.\n2) hpp_upgrade_state deviceSerial:\"${deviceSerial}\" — upgradeState/progress/latestVersion.\n3) hpp_camera_list deviceSerial:\"${deviceSerial}\" — canales suscritos (no todos los fisicos).\n4) Si hay alarma reciente, hpp_alarm_picture deviceSerial:\"${deviceSerial}\" channelNo:<n> — devuelve URL (puede venir cifrada isEncrypt=true, no es imagen directa) y hpp_events_poll para drenar la cola (duplicate_risk=true = posible duplicado por ACK fallido).` } }],
}));

export { TOOL_NAMES };

await server.connect(new StdioServerTransport());
