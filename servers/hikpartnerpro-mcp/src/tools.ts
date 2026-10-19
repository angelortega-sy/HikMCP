import { z } from 'zod';
import { auditLog, blankDeclaredValues, capPayload, doctorNote, fetchPage, findHppEndpoint, Findings, HPP_ENDPOINTS, HppError, nearestPaths, readonlyFinding, searchManualsHybrid, type HppClient, type HppEndpoint } from '@hikmcp/shared';
import { pollEvents } from './events.js';

export interface RunToolDeps { client: HppClient | null; readOnly?: boolean; }

// HPP_READONLY mirrors HIKCENTRAL_READONLY/HIKDEVICE_READONLY: the cloud account
// is the blast radius here, and hpp_isapi_passthrough can reach an arbitrary raw
// ISAPI on a remote recorder (disk, firmware, anything) that the curated hd_*
// catalog deliberately never exposes. Without this knob the least-guarded server
// was also the only one with unfiltered ISAPI.
// hpp_isapi_passthrough is NOT in this list: its GET half is a read (the whole
// point of the hpp->hd handoff), so in READONLY mode it stays registered and
// runTool rejects any method other than GET.
export const HPP_WRITE_TOOLS = ['hpp_device_add', 'hpp_defence_set', 'hpp_webhook_save'] as const;
export const isHppWriteTool = (name: string): boolean => (HPP_WRITE_TOOLS as readonly string[]).includes(name);
// Annotation-write set: the curated writes PLUS the two passthroughs. They are
// hybrid (GET stays a read, the other verbs write), so clients must not be told
// they are read-only and skip the approval prompt. Kept separate from the
// READONLY gate above, which keeps hpp_isapi_passthrough registered for GET.
export const HPP_ANNOTATION_WRITE_TOOLS = [...HPP_WRITE_TOOLS, 'hpp_isapi_passthrough', 'hpp_api_call'] as const;
export const isHppAnnotationWriteTool = (name: string): boolean => (HPP_ANNOTATION_WRITE_TOOLS as readonly string[]).includes(name);
export const hppReadOnlyEnv = (env: NodeJS.ProcessEnv): boolean => /^(1|true|yes)$/i.test(env.HPP_READONLY ?? '');

export const cameraListBody = z.object({ deviceSerial: z.string().min(1) });
export const deviceBody = z.object({ deviceSerial: z.string().min(1) });

// Registering a device in the partner cloud is a real write against the account:
// the pair (serial, validate code) comes from the label on the unit itself, and
// the device lands in one site. Limits (1-9 / 1-18 / 1-48) are the ones the
// OpenAPI guide states for device/add, so a bad length stops here with a clear
// message instead of costing a cloud round-trip.
export const deviceAddBody = z.object({
  siteId: z.string().min(1).max(48),
  deviceSerial: z.string().min(1).max(9),
  validateCode: z.string().min(1).max(18),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// Offline lexical search over the local HPP manual corpus (.knowledge/raw,
// built by scripts/extract-manuals.py). No cloud call, no credentials, scoped
// to the HPP docs so the agent gets HPP answers (error codes, endpoints).
export const knowledgeBody = z.object({
  query: z.string().min(2).max(300),
  topK: z.number().int().min(1).max(20).default(5),
});

// site/health/report fue ELIMINADO en la guia V2.15.500 (ago 2026): la salud se
// agrega desde device/list, que trae deviceOnlineStatus (0 offline, 1 online,
// 2 unknown) + siteID/siteName por equipo. El filtro es opcional: sin siteId
// agrega todo el parque.
export const siteHealthBody = z.object({
  siteId: z.string().min(1).max(48).optional(),
});

// La guia pide seriales de 1-9 alfanumericos; la forma la valida la nube, aqui
// solo el largo para frenar basura obvia sin un round-trip.
const serialList = z.array(z.string().min(1).max(9)).min(1).max(50);
export const defenceGetBody = z.object({ deviceSerials: serialList });
export const defenceSetBody = z.object({
  deviceSerials: serialList,
  defenceMode: z.enum(['DEVICE_DEFENCE', 'MUTE_DEFENCE', 'DISARM']),
  waitResult: z.boolean().default(true),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// Solo UNA config de webhook por cuenta, callbackUrl obligatoriamente https.
// signSecret NO se expone: si se omite la nube usa el SecretKey (SK), y un
// secreto no viaja por chat ni por args de tool.
export const webhookSaveBody = z.object({
  callbackUrl: z.string().url().max(256).refine((u) => u.startsWith('https://'), 'callbackUrl must be https (guide §3.10.2)'),
  retryTimes: z.number().int().min(-1).max(5).default(3),
  retryDelay: z.number().int().min(0).optional(),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

export const WEBHOOK_MQ_NOTE = 'Webhook push y el poll MQ (hpp_events_poll) son incompatibles en la misma AppKey: solo uno de los dos recibe eventos. Activar webhook corta el poll.';

// ISAPI transparente (guia §3.7.1): el uri se valida aqui para frenar antes de
// red; el cliente revalida. Sin user/password: operaciones con usuario AX Pro
// pedirian password por chat.
export const transparentBody = z.object({
  deviceSerial: z.string().min(1).max(9),
  method: z.enum(['GET', 'PUT', 'POST', 'DELETE']).default('GET'),
  isapiUri: z.string().min(1).max(500)
    .refine((u) => /^\/?ISAPI\//.test(u), "isapiUri must start with 'ISAPI/' (e.g. ISAPI/System/time)")
    .refine((u) => !u.includes('..'), 'isapiUri must not contain ..'),
  body: z.string().max(65536).optional(),
  contentType: z.enum(['xml', 'json']).default('xml'),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// hpp_api_call: any documented cloud route without a curated tool. The
// catalogue (generated from the OpenAPI guide) decides read vs write. The MQ
// trio stays with hpp_events_poll: a raw messages/offset call would consume or
// ACK events behind the poller's back.
export const apiCallBody = z.object({
  path: z.string().min(4).max(200),
  body: z.record(z.string(), z.unknown()).default({}),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

export function resolveApiCall(path: string): HppEndpoint {
  const ep = findHppEndpoint(path);
  if (!ep) {
    const near = nearestPaths(path, HPP_ENDPOINTS);
    throw new Error(`Refused: '${path}' is not a documented HPP cloud route (OpenAPI guide). ${near.length ? `Closest: ${near.join(', ')}. ` : ''}Find the exact path with hpp_knowledge_search.`);
  }
  if (/^\/v1\/mq\//.test(ep.path)) throw new Error(`Refused: ${ep.path} belongs to hpp_events_poll, which subscribes, reads and ACKs as one unit.`);
  return ep;
}

// hpp_doctor: the cloud's own trap list, same shape and same reasoning as
// hc_doctor/hd_doctor. This server has three ways to fail that a client cannot
// see and cannot guess: the AppKey is provisioned for a different region (the
// token host is fixed, but areaDomain comes back from the token call, so a wrong
// region shows up as an empty data block, not an error), the token lives 7 days
// and nobody sees it expire, and HPP_READONLY may have quietly removed half the
// catalog. probe is off by default: the question is answerable offline.
export const doctorBody = z.object({ probe: z.boolean().default(false) });

const DOCTOR_NOTE = doctorNote('cloud');

/**
 * Every check is a finding, never a throw. A doctor that crashes on the broken
 * configuration is useless exactly when it is needed — that is the whole reason
 * this exists instead of a pnpm script.
 */
async function hppDoctor(probe: boolean, client: HppClient | null, readOnly: boolean): Promise<unknown> {
  const f = new Findings('hikpartnerpro-mcp');
  const env = process.env;

  for (const blank of blankDeclaredValues(env, ['HPP_APP_KEY', 'HPP_APP_SECRET'], /^$/)) {
    f.error('HPP_BLANK_VALUE', `${blank} is declared but empty.`,
      `Copy .env.example to .env and fill it, or delete the empty line: an empty ${blank} is worse than a missing one because it looks configured.`);
  }

  if (!client) {
    f.error('HPP_NO_CREDENTIALS', 'No HPP client was built, so no call can be signed.',
      'Set HPP_APP_KEY and HPP_APP_SECRET. They come from HikPartner Pro -> Site & Device -> My Service -> API Integration. Get them with: pnpm add-device --hpp (it validates them against the live cloud before saving).');
  } else {
    f.ok('HPP_CREDENTIALS', 'An HPP client is configured; requests will be signed with the AppKey.');
  }

  // HPP_TIMEOUT_MS and friends are CONSTANTS, not env vars. People set them
  // expecting an effect and then blame the network, so name it out loud.
  const falseEnv = ['HPP_TIMEOUT_MS', 'HPP_REFRESH_MARGIN_MS', 'HPP_TOKEN_HOST', 'HPP_CONTENT_TYPE']
    .filter((k) => env[k] !== undefined);
  if (falseEnv.length) {
    f.warn('HPP_FAKE_ENV', `${falseEnv.join(', ')} ${falseEnv.length > 1 ? 'are' : 'is'} set but ignored: in HPP these are constants, not environment variables.`,
      'Delete them. To change the timeout, edit HPP_TIMEOUT_MS in packages/shared/src/hppClient.ts and rebuild. Setting it here does nothing at all.');
  } else {
    f.ok('HPP_NO_FAKE_ENV', 'No HPP constants are set as environment variables.');
  }

  // The two that actually change what the client can do.
  f.add(readonlyFinding('HPP', 'the partner cloud account', readOnly,
    HPP_WRITE_TOOLS.length,
    `${(HPP_WRITE_TOOLS as readonly string[]).join(', ')} are disabled; hpp_isapi_passthrough stays registered but only accepts GET.`,
    'The same AppKey also arms and disarms field units and writes the account-wide webhook.'));

  let probeResult: Record<string, unknown> | null = null;
  if (probe && client) {
    try {
      // ensureAuth, not currentAuth: this is the diagnostic, so it has to be
      // the call that goes and gets a token. A 403 here is a region/AppKey
      // problem, which is precisely the thing that looks like "empty data".
      const a = await client.ensureAuth();
      const validityMs = Math.max(0, a.expireTime - Date.now());
      f.ok('HPP_AUTH', `Fetched an access token and resolved the region host (valid for ${Math.round(validityMs / 8640000) / 10} more days).`);
      probeResult = { authenticated: true, area_domain: a.areaDomain, validity_days: Math.round(validityMs / 8640000) / 10 };
    } catch (e) {
      const code = (e as { code?: string })?.code ?? 'UNKNOWN';
      f.error('HPP_AUTH', `The AppKey was sent but the cloud refused it (${code}): ${(e as Error).message}`,
        /sign|key|auth|region|domain|unauthor/i.test(`${code} ${(e as Error).message}`)
          ? 'Check the AppKey belongs to THIS region: the token host is fixed but areaDomain is returned by the token call, and a key from another region fails here rather than at the gateway. Regenerate it in the same account you are querying. hpp_knowledge_search explains the code.'
          : 'Re-fetch the AppKey/SecretKey in HikPartner Pro -> Site & Device -> My Service -> API Integration and validate with: pnpm add-device --hpp');
    }
  } else if (!probe) {
    f.info('HPP_PROBE_SKIPPED', 'No cloud call was made.', 'Pass probe:true to fetch a token once. It is the only check that catches an AppKey from the wrong region or a revoked one, and it is safe: it does not touch sites or devices.');
  } else {
    f.error('HPP_PROBE_NO_CLIENT', 'probe:true was asked for but there is no client to probe.', 'Fix the credentials findings above, then retry.');
  }

  return { ...f.report(), probed: probe, probe: probeResult, note: DOCTOR_NOTE };
}

export async function runTool(name: string, args: Record<string, unknown>, deps: RunToolDeps): Promise<unknown> {
  const start = Date.now();
  try {
    // Knowledge search answers from the local corpus, not the cloud: it must
    // work with zero credentials, so it never needs a client.
    if (name === 'hpp_knowledge_search') {
      const p = knowledgeBody.parse(args);
      const data = await searchManualsHybrid(p.query, { docPrefix: 'HikPartnerPro', topK: p.topK, endpoints: HPP_ENDPOINTS });
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return data;
    }
    // Same reasoning one step further: a doctor that needs working credentials
    // cannot report that the credentials are the problem. It also has to run
    // before the readOnly gate, because "why is this tool missing" is one of
    // the answers it is supposed to give.
    if (name === 'hpp_doctor') {
      const p = doctorBody.parse(args);
      const data = await hppDoctor(p.probe, deps.client, deps.readOnly === true);
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return data;
    }
    if (deps.readOnly && isHppWriteTool(name)) {
      throw new Error(`Refused: server runs with HPP_READONLY=1, write tool '${name}' is disabled.`);
    }
    if (deps.readOnly && name === 'hpp_isapi_passthrough' && String((args as { method?: string }).method ?? 'GET') !== 'GET') {
      throw new Error(`Refused: server runs with HPP_READONLY=1, hpp_isapi_passthrough is limited to GET; '${String((args as { method?: string }).method)}' would write to the remote device.`);
    }
    if (name === 'hpp_api_call') {
      const p = apiCallBody.parse(args);
      const ep = resolveApiCall(p.path);
      if (!ep.read) {
        if (deps.readOnly) throw new Error(`Refused: server runs with HPP_READONLY=1 and ${ep.path} (${ep.name}) changes the partner cloud account.`);
        if (!p.confirmed) throw new Error(`Refused: ${ep.path} (${ep.name}) changes the partner cloud account. Retry with confirmed:true after explicit user approval; it runs as dry_run until you also pass dry_run:false.`);
        if (p.dry_run) {
          auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
          return { dry_run: true, endpoint: { path: ep.path, name: ep.name, read: ep.read }, path: p.path, body: p.body, note: 'Nothing was sent.' };
        }
      }
    }
    if (!deps.client) throw new HppError('AUTH', 'HPP client not configured (set HPP_APP_KEY and HPP_APP_SECRET).');
    const data = await runInner(name, args, deps.client);
    auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
    return data;
  } catch (e) {
    auditLog({ tool: name, ok: false, ms: Date.now() - start, args, error: (e as Error).message });
    throw e;
  }
}

async function runInner(name: string, args: Record<string, unknown>, client: HppClient): Promise<unknown> {
  switch (name) {
    case 'hpp_api_call': {
      // Gates (catalogue, READONLY, confirmed, dry_run) already ran in runTool.
      const p = apiCallBody.parse(args);
      const ep = resolveApiCall(p.path);
      const path = p.path.trim().split('?')[0].replace(/^\/api\/hpcgw(?=\/)/i, '').replace(/\/+$/, '');
      return { endpoint: { path: ep.path, name: ep.name, read: ep.read }, data: capPayload(await client.hppPost(path, p.body)) };
    }
    case 'hpp_whoami': {
      // ensureAuth, not currentAuth: this is the first tool anyone calls, so it
      // must be the one that goes and gets a token instead of complaining.
      const a = await client.ensureAuth();
      // Key names matter: redact() masks ANY key containing 'token', so a
      // `token_valid_ms` here would reach the agent as ***. A remaining
      // validity is not a secret; `validity_*` keeps it visible. Days included
      // because "6.8 days left" is what an operator asks, not millis.
      const validityMs = Math.max(0, a.expireTime - Date.now());
      return { areaDomain: a.areaDomain, validity_ms: validityMs, validity_days: Math.round(validityMs / 8640000) / 10 };
    }
    case 'hpp_site_list':
      return fetchPage(client, '/v1/site/search', { pageNo: args.pageNo ?? 1, pageSize: args.pageSize });
    case 'hpp_device_list':
      return fetchPage(client, '/v1/device/list', {
        pageNo: args.pageNo ?? 1,
        pageSize: args.pageSize,
        ...(args.siteID ? { siteID: args.siteID } : {}),
        ...(args.onlineOnly ? { onlineOnly: true } : {}),
      });
    case 'hpp_camera_list': {
      const { deviceSerial } = cameraListBody.parse(args);
      const data = await client.hppPost('/v1/device/camera/list', { deviceSerial, pageNo: args.pageNo ?? 1, pageSize: args.pageSize ?? 50 });
      // Live contract: this endpoint returns a FLAT ARRAY, not { rows, total }.
      if (!Array.isArray(data)) {
        throw new HppError('BAD_SHAPE', 'HPP device/camera/list did not return an array; the endpoint contract may have changed.');
      }
      return { total_channels: data.length, subscribed: data.length, cameras: data };
    }
    case 'hpp_device_info': {
      const { deviceSerial } = deviceBody.parse(args);
      return client.hppPost('/v1/device/info', { deviceSerial });
    }
    case 'hpp_upgrade_state': {
      const { deviceSerial } = deviceBody.parse(args);
      const info = await client.hppPost('/v1/device/upgrade/state', { deviceSerial }) as Record<string, unknown> | null;
      return {
        deviceSerial,
        upgradeState: info?.upgradeState ?? 'unknown',
        upgradeProgress: info?.upgradeProgress ?? 0,
        latestVersion: info?.latestVersion ?? null,
      };
    }
    case 'hpp_device_add': {
      const p = deviceAddBody.parse(args);
      const path = '/v2/device/add';
      // The guide calls this field `siteId` (not `siteID` like the list
      // endpoints) and wraps the unit in `deviceList`, because the endpoint
      // was designed to take several at once.
      const body = { siteId: p.siteId, deviceList: [{ deviceSerial: p.deviceSerial, validateCode: p.validateCode }] };
      if (!p.confirmed) {
        throw new Error(
          'Refused: retry with confirmed:true after explicit user approval. This registers a device in the partner cloud account.',
        );
      }
      if (p.dry_run) {
        return {
          dry_run: true,
          path,
          method: 'POST',
          body: { ...body, deviceList: body.deviceList.map((d) => ({ ...d, validateCode: '***' })) },
          note: 'Nothing was sent. The validate code is the one printed on the device label; dry_run is the safe way to check the shape first.',
        };
      }
      // The result is split by outcome, so report both halves instead of only
      // the happy one: addFailedList carries the reason a unit was rejected.
      const data = await client.hppPost(path, body) as Record<string, unknown> | null;
      const added = Array.isArray(data?.addSuccessList) ? data.addSuccessList : [];
      const failed = Array.isArray(data?.addFailedList) ? data.addFailedList : [];
      return {
        siteId: p.siteId,
        added,
        failed,
        added_count: added.length,
        failed_count: failed.length,
        // Never echo validateCode back: it is a per-device secret.
        note: failed.length ? 'The cloud rejected some devices; see failed[] for the reason.' : 'Registered in the cloud account.',
      };
    }
    case 'hpp_events_poll':
      return pollEvents(client);
    case 'hpp_alarm_picture': {
      const { deviceSerial, channelNo } = z.object({ deviceSerial: z.string().min(1), channelNo: z.number().int().min(1) }).parse(args);
      const data = await client.hppPost('/v1/alarm/pictureurl', { deviceSerial, channelNo }) as Record<string, unknown> | null;
      return {
        deviceSerial,
        channelNo,
        picture_url: data?.url ?? data?.pictureUrl ?? null,
        // Live truth: subscribed devices on this account encrypt alarm stills.
        is_encrypted: data?.isEncrypt === 1 || data?.isEncrypted === true,
        note: 'Las fotos de alarma pueden venir cifradas (isEncrypt). Esta tool devuelve la URL, no una imagen.',
      };
    }
    case 'hpp_site_health': {
      const p = siteHealthBody.parse(args);
      // Agregacion, no endpoint: health/report no existe en V2.15.500.
      const devices = await client.hppPostPaged('/v1/device/list', {
        pageSize: 100, ...(p.siteId ? { siteID: p.siteId } : {}),
      }) as Array<Record<string, unknown>>;
      interface SiteRow { siteID: string; siteName: unknown; total: number; online: number; offline: number; unknown: number; offline_devices: string[]; }
      const sites: Record<string, SiteRow> = {};
      let online = 0, offline = 0, unknown = 0;
      for (const d of devices) {
        const sid = typeof d.siteID === 'string' && d.siteID ? d.siteID : 'unknown';
        const s = (sites[sid] ??= { siteID: sid, siteName: d.siteName ?? 'unknown', total: 0, online: 0, offline: 0, unknown: 0, offline_devices: [] });
        const serial = typeof d.deviceSerial === 'string' ? d.deviceSerial : '?';
        s.total += 1;
        // Regla del repo: sin campo no es offline, es unknown. La guia dice
        // 2 = unknown; cualquier otro valor inesperado tambien va a unknown.
        if (d.deviceOnlineStatus === 1) { online += 1; s.online += 1; }
        else if (d.deviceOnlineStatus === 0) { offline += 1; s.offline += 1; s.offline_devices.push(serial); }
        else { unknown += 1; s.unknown += 1; }
      }
      return {
        total_devices: devices.length, online, offline, unknown,
        sites: Object.values(sites),
        note: 'Agregado desde device/list (site/health/report fue eliminado en la guia V2.15.500). Sin telemetria de disco en cloud: para HDD usa hd_* contra el equipo local.',
      };
    }
    case 'hpp_defence_get': {
      const p = defenceGetBody.parse(args);
      const data = await client.hppPost('/device/v1/defence/get', { deviceSerials: p.deviceSerials }) as {
        devices?: Array<{ deviceSerial?: string; currentMode?: string | null; errorCode?: string | null }>;
      } | null;
      const devices = (data?.devices ?? []).map((d) => ({
        deviceSerial: d.deviceSerial ?? '?',
        // null = fallo de lectura o ajustes inaudibles (guia §3.6.6): unknown, no DISARM.
        currentMode: d.currentMode ?? 'unknown',
        errorCode: d.errorCode ?? null,
      }));
      return {
        devices,
        armed_count: devices.filter((d) => d.currentMode === 'DEVICE_DEFENCE' || d.currentMode === 'MUTE_DEFENCE').length,
        disarmed_count: devices.filter((d) => d.currentMode === 'DISARM').length,
        failed_count: devices.filter((d) => d.currentMode === 'unknown').length,
      };
    }
    case 'hpp_defence_set': {
      const p = defenceSetBody.parse(args);
      const path = '/device/v1/defence/set';
      const body = { deviceSerials: p.deviceSerials, defenceMode: p.defenceMode, waitResult: p.waitResult };
      if (!p.confirmed) {
        throw new Error(
          'Refused: retry with confirmed:true after explicit user approval. This arms/disarms real alarm panels and cameras in the field.',
        );
      }
      if (p.dry_run) {
        return {
          dry_run: true, path, method: 'POST', body,
          note: 'Nothing was sent. MUTE_DEFENCE silencia la alarma audible del equipo; DEVICE_DEFENCE la deja sonar.',
        };
      }
      const data = await client.hppPost(path, body) as {
        successCount?: number; failedCount?: number; successDevices?: unknown[]; failedDevices?: unknown[];
      } | null;
      // waitResult:false devuelve data null: solo se encolo, hay que confirmar.
      if (!data) return { submitted: true, waitResult: false, note: 'Tasks submitted, not applied yet. Confirm with hpp_defence_get.' };
      return {
        successCount: data.successCount ?? 0,
        failedCount: data.failedCount ?? 0,
        successDevices: data.successDevices ?? [],
        failedDevices: data.failedDevices ?? [],
      };
    }
    case 'hpp_webhook_query': {
      const data = await client.hppPost('/webhook/v1/config/query', {}) as {
        callbackUrl?: string; retryTimes?: number; retryDelay?: number;
      } | null;
      return {
        callbackUrl: data?.callbackUrl ?? null,
        retryTimes: data?.retryTimes ?? null,
        retryDelay: data?.retryDelay ?? null,
        note: WEBHOOK_MQ_NOTE,
      };
    }
    case 'hpp_webhook_save': {
      const p = webhookSaveBody.parse(args);
      const path = '/webhook/v1/config/save';
      const body = { callbackUrl: p.callbackUrl, retryTimes: p.retryTimes, ...(p.retryDelay !== undefined ? { retryDelay: p.retryDelay } : {}) };
      if (!p.confirmed) {
        throw new Error(
          'Refused: retry with confirmed:true after explicit user approval. This rewrites the single account-wide push config and cuts hpp_events_poll on this AppKey.',
        );
      }
      if (p.dry_run) {
        return {
          dry_run: true, path, method: 'POST', body,
          note: `Nothing was sent. ${WEBHOOK_MQ_NOTE} signSecret defaults to the SK cloud-side; it is not exposed here.`,
        };
      }
      await client.hppPost(path, body);
      return { saved: true, callbackUrl: p.callbackUrl, note: WEBHOOK_MQ_NOTE };
    }
    case 'hpp_isapi_passthrough': {
      const p = transparentBody.parse(args);
      const clean = p.isapiUri.replace(/^\/+/, '');
      if (p.method !== 'GET') {
        if (!p.confirmed) {
          throw new Error(
            'Refused: retry with confirmed:true after explicit user approval. This sends a raw ISAPI write to a remote device through the cloud.',
          );
        }
        if (p.dry_run) {
          return {
            dry_run: true, method: p.method, path: `/v1/device/transparent/${clean}`,
            headers: { 'X-Devserial': p.deviceSerial }, contentType: p.contentType,
            body: p.body ?? '',
            note: 'Nothing was sent. GET needs neither confirmed nor dry_run; PUT/POST/DELETE do.',
          };
        }
      }
      const res = await client.hppTransparent(p.isapiUri, {
        deviceSerial: p.deviceSerial, method: p.method, body: p.body, contentType: p.contentType,
      });
      return {
        ...res,
        note: 'Handoff para hd_*: llega por cloud donde no hay red local al equipo. raw:true = el equipo respondio fuera del envelope HPP (ISAPI tal cual); los errores del equipo vienen como ResponseStatus, no como HppError.',
      };
    }
    default: throw new Error(`Unknown tool: ${name}`);
  }
}
