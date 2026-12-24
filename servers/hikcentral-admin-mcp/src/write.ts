// hca_write: the curated, gated write path (areas CRUD + move one element).
//
// Measured contracts (HikCentral Professional V3.1.0.0), each verified in the
// lab and reverted:
//   area_add     POST   DeviceResource/V1/LogicalResource/Areas        {AreaList:{Area:[{Name,ParentAreaID,SiteID}]}}
//   area_update  PUT    DeviceResource/V1/LogicalResource/Areas/{id}    {Area:{...whole record, GUID included}}
//   area_delete  DELETE DeviceResource/V1/LogicalResource/Areas/{id}    {}
//   element_move PUT    DeviceResource/V1/LogicalResource/Elements/{id} {Element:{...whole record, AreaID changed}}
//
// Both updates are read-modify-write: the server validates the whole record
// (a partial body answers code 2, `AreaList.Area[]` on an update answers 55),
// so the tool reads the record, patches ONLY the fields it is allowed to touch
// and sends it back. Nothing reaches the network unless confirmed === true
// AND dry_run === false; the client (bbWriteEnvelope) enforces that a second
// time, on top of the curated allowlist and the hard denylist, and audits it.
import { z } from 'zod';
import { auditLog, bbGetEnvelope, bbWriteEnvelope, describeBbCode, type BbConfig, type BbWriteMethod } from '@hikmcp/shared';
import { ELEMENT_TYPE_TABS } from './enums.js';
import {
  R,
  alarmAffirmBody,
  alarmLogBody,
  areaCreateBody,
  areaUpdateBody,
  areasBody,
  elementUpdateBody,
  elementsBody,
  ntpUpdateBody,
  syncDeviceRecordingsBody,
  utcRange,
} from './routes.js';
import { RECORD_SYNC_DANGER, SETTING_BY_KEY, SETTING_KEYS, VERIFIED_KEYS, coerceSettingField, type SettingDanger } from './settings.js';

export const writeBody = z.object({
  action: z.enum([
    'area_add',
    'area_update',
    'area_delete',
    'element_move',
    'ntp_update',
    'alarm_affirm',
    'setting_set',
    'record_sync',
  ]),
  /** Target of area_update / area_delete. */
  areaId: z.number().int().positive().optional(),
  /** New name (area_add, area_update). */
  name: z.string().min(1).max(120).optional(),
  /** Parent area for area_add / area_update; -1 is the site root. */
  parentAreaId: z.number().int().optional(),
  /** Element type for element_move (1001 cameras, 1002 doors, 1003 alarm inputs, 1004 alarm outputs). */
  elementType: z.number().int().positive().default(1001),
  elementId: z.number().int().positive().optional(),
  targetAreaId: z.number().int().positive().optional(),
  /**
   * ntp_update: the fields to patch. `TimeSyncMode` is deliberately not exposed
   * (undocumented enum) and the platform validates the whole record.
   */
  ntpEnable: z.boolean().optional(),
  ntpServerAddress: z.string().max(255).optional(),
  ntpServerPort: z.number().int().min(1).max(65535).optional(),
  ntpSyncIntervalMinutes: z.number().int().min(1).max(1440).optional(),
  ntpLocalSyncToAllDevices: z.boolean().optional(),
  /**
   * alarm_affirm: the alarm to acknowledge (`Guid` from AlarmLog/Sort, which is
   * also the `sourceEventId` the event bus stores) and the optional remark.
   */
  alarmGuid: z.string().min(1).max(64).optional(),
  affirmContent: z.string().max(500).optional(),
  /** How far back to look for that alarm (default 720 h = 30 days). */
  alarmHours: z.number().int().min(1).max(4320).default(720),
  /**
   * setting_set: which curated setting to patch. Each key maps to one measured
   * route; only the fields listed for that key can be changed.
   */
  setting: z.enum(SETTING_KEYS).optional(),
  /**
   * setting_set: the fields to patch, e.g. {"Enable": false}. Booleans accept
   * true/false or 0/1; anything outside the curated field list is refused.
   */
  fields: z
    .record(z.string().max(64), z.union([z.number().int(), z.boolean(), z.string().max(255)]))
    .optional(),
  /**
   * The exact phrase the user approved for a dangerous write (`CAMBIA <setting>`).
   * Without it nothing is sent, even with confirmed:true and dry_run:false.
   */
  danger_ack: z.string().max(80).optional(),
  /** record_sync: camera element ids (type 1001) whose recording plan is pushed to the device. */
  cameraElementIds: z.array(z.number().int().positive()).min(1).max(64).optional(),
  /** Must be true: without it nothing is sent. */
  confirmed: z.boolean().default(false),
  /** Default true: only the preview is returned. The real call needs dry_run:false. */
  dry_run: z.boolean().default(true),
});

export type WriteArgs = z.infer<typeof writeBody>;

interface WriteContext {
  env: NodeJS.ProcessEnv;
  cfg: () => BbConfig;
}

type Rec = Record<string, unknown>;

const rec = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

async function readAreas(cfg: BbConfig): Promise<Rec[]> {
  const env = await bbGetEnvelope(cfg, R.areas, areasBody());
  if (env.code !== 0) {
    throw new Error(`No se pudo leer el árbol de áreas (code ${env.code}: ${describeBbCode(env.code)}).`);
  }
  return arr(rec(rec(env.data)?.AreaList)?.Area)
    .map(rec)
    .filter((a): a is Rec => !!a);
}

async function readElements(cfg: BbConfig, type: number): Promise<Rec[]> {
  const env = await bbGetEnvelope(cfg, R.elements, elementsBody(type, 1, 500));
  if (env.code !== 0) {
    throw new Error(`No se pudieron leer los elementos de tipo ${type} (code ${env.code}: ${describeBbCode(env.code)}).`);
  }
  return arr(rec(rec(env.data)?.ElementList)?.Element)
    .map(rec)
    .filter((e): e is Rec => !!e);
}

async function send(
  cfg: BbConfig,
  method: BbWriteMethod,
  path: string,
  body: unknown,
  args: WriteArgs,
  context: Rec,
  danger?: SettingDanger,
): Promise<unknown> {
  // A dangerous write needs the user's own words: confirmed:true is not enough,
  // the caller has to bring back the exact phrase the preview printed. Without
  // it the client is asked for a non-confirmed call, so nothing reaches the wire.
  const acknowledged = !danger || args.danger_ack === danger.phrase;
  const res = await bbWriteEnvelope(cfg, path, method, body, {
    confirmed: acknowledged ? args.confirmed : false,
    dryRun: args.dry_run,
    tool: 'hca_write',
  });
  if (!acknowledged && danger) {
    auditLog({
      tool: 'hca_write',
      ok: false,
      ms: res.ms,
      args: { action: args.action, method, path, danger: danger.phrase },
      error: `escritura peligrosa sin danger_ack="${danger.phrase}"`,
    });
  }
  const env = res.envelope;
  const messages: Record<string, string> = {
    not_confirmed: 'Nada enviado: esta escritura exige confirmed:true (y dry_run:false para enviarla de verdad).',
    dry_run: 'Dry run: nada enviado. Revisa `request` y `context`; para ejecutarlo de verdad, confirmed:true y dry_run:false.',
    user_ack_required: `Nada enviado: esta escritura es peligrosa. Pide al usuario que la apruebe y reenvía con danger_ack:"${danger?.phrase ?? ''}".`,
  };
  const blocked = acknowledged ? res.blocked : 'user_ack_required';
  return {
    action: args.action,
    what: res.what,
    sent: res.sent,
    ...(blocked ? { blocked, message: messages[blocked] } : {}),
    ...(danger
      ? {
          danger: { phrase: danger.phrase, why: danger.why, acknowledged },
          ...(acknowledged
            ? {}
            : {
                requiresUserConfirmation: {
                  phrase: danger.phrase,
                  why: danger.why,
                  ask: `Pregunta al usuario si aprueba este cambio y, solo si lo aprueba, reenvía con danger_ack:"${danger.phrase}".`,
                },
              }),
        }
      : {}),
    confirmed: args.confirmed,
    dryRun: args.dry_run,
    request: res.request,
    context,
    ...(env
      ? {
          code: env.code,
          codeMeaning: describeBbCode(env.code),
          ...(env.code === 0 ? { data: env.data ?? null } : {}),
          ...(env.extra ? { serverContext: env.extra } : {}),
        }
      : {}),
    ms: res.ms,
  };
}

/** System configuration is read-modify-write too: the GET returns Data.<Key>. */
async function readNtp(cfg: BbConfig): Promise<Rec> {
  const env = await bbGetEnvelope(cfg, R.ntp, {});
  if (env.code !== 0) {
    throw new Error(`No se pudo leer la configuración NTP (code ${env.code}: ${describeBbCode(env.code)}).`);
  }
  const settings = rec(rec(env.data)?.NTPSettings);
  if (!settings) throw new Error('La plataforma no devolvió el registro NTPSettings.');
  return settings;
}

/**
 * Alarms are read-modify-write too: `Affirm` sends the whole alarm record back,
 * so the alarm has to be read first. The Sort endpoint has no GUID filter, so
 * the alarm is located inside a time window (up to 5 pages of 100 alarms).
 */
async function readAlarm(cfg: BbConfig, guid: string, hours: number): Promise<Rec> {
  const range = utcRange(hours);
  const wanted = guid.toLowerCase();
  for (let page = 1; page <= 5; page += 1) {
    const env = await bbGetEnvelope(
      cfg,
      R.alarmLog,
      alarmLogBody({ ...range, pageIndex: page, pageSize: 100, triggeredOnly: false }),
    );
    if (env.code !== 0) {
      throw new Error(`No se pudo leer el log de alarmas (code ${env.code}: ${describeBbCode(env.code)}).`);
    }
    const rawList = rec(rec(env.data)?.ResponseAlarmLogList)?.AlarmLogList;
    const list = Array.isArray(rawList) ? (rawList as unknown[]) : [];
    const hit = list.find((item) => String(rec(item)?.Guid ?? '').toLowerCase() === wanted);
    if (hit) return rec(hit) as Rec;
    if (list.length < 100) break;
  }
  throw new Error(
    `No se encontró la alarma ${guid} en las últimas ${hours} h (el buscador no filtra por GUID: amplía alarmHours).`,
  );
}

export async function runWrite(args: WriteArgs, ctx: WriteContext): Promise<unknown> {
  const cfg = ctx.cfg();
  switch (args.action) {
    case 'area_add': {
      if (!args.name) throw new Error('area_add necesita `name`.');
      const parentId = args.parentAreaId ?? -1;
      let siteId = 0;
      if (parentId !== -1) {
        const parent = (await readAreas(cfg)).find((a) => num(a.ID) === parentId);
        if (!parent) throw new Error(`El área padre ${parentId} no existe (usa -1 para la raíz).`);
        siteId = num(parent.SiteID) ?? 0;
      }
      return send(cfg, 'POST', R.areas, areaCreateBody(args.name, parentId, siteId), args, {
        name: args.name,
        parentAreaId: parentId,
        siteId,
      });
    }
    case 'area_update': {
      if (args.areaId === undefined) throw new Error('area_update necesita `areaId`.');
      if (args.name === undefined && args.parentAreaId === undefined) {
        throw new Error('area_update necesita `name` o `parentAreaId`.');
      }
      const areas = await readAreas(cfg);
      const area = areas.find((a) => num(a.ID) === args.areaId);
      if (!area) throw new Error(`El área ${args.areaId} no existe.`);
      const patched: Rec = { ...area };
      const diff: Rec = {};
      if (args.name !== undefined) {
        diff.Name = { from: str(area.Name), to: args.name };
        patched.Name = args.name;
      }
      if (args.parentAreaId !== undefined) {
        if (args.parentAreaId !== -1 && !areas.some((a) => num(a.ID) === args.parentAreaId)) {
          throw new Error(`El área padre ${args.parentAreaId} no existe.`);
        }
        diff.ParentAreaID = { from: num(area.ParentAreaID), to: args.parentAreaId };
        patched.ParentAreaID = args.parentAreaId;
      }
      return send(cfg, 'PUT', R.areaById(args.areaId), areaUpdateBody(patched), args, { areaId: args.areaId, diff });
    }
    case 'area_delete': {
      if (args.areaId === undefined) throw new Error('area_delete necesita `areaId`.');
      const areas = await readAreas(cfg);
      const area = areas.find((a) => num(a.ID) === args.areaId);
      if (!area) throw new Error(`El área ${args.areaId} no existe.`);
      // The platform echoes the area itself inside its own `Area` array, so a
      // self-reference is not a sub-area.
      const children = arr(area.Area)
        .map(rec)
        .filter((a): a is Rec => !!a && num(a.ID) !== args.areaId);
      if (children.length) {
        throw new Error(`El área ${args.areaId} tiene ${children.length} subárea(s): bórralas primero.`);
      }
      // An area with elements would leave them orphaned: refuse before sending.
      const assigned: string[] = [];
      for (const type of ELEMENT_TYPE_TABS) {
        for (const el of await readElements(cfg, type)) {
          if (num(el.AreaID) === args.areaId) assigned.push(`${type}:${num(el.ID) ?? '?'}${str(el.Name) ? ` (${str(el.Name)})` : ''}`);
        }
      }
      if (assigned.length) {
        throw new Error(
          `El área ${args.areaId} tiene ${assigned.length} elemento(s) asignados [${assigned.slice(0, 8).join(', ')}${assigned.length > 8 ? ', …' : ''}]: muévelos antes de borrarla.`,
        );
      }
      return send(cfg, 'DELETE', R.areaById(args.areaId), {}, args, { areaId: args.areaId, name: str(area.Name) });
    }
    case 'element_move': {
      if (args.elementId === undefined) throw new Error('element_move necesita `elementId`.');
      if (args.targetAreaId === undefined) throw new Error('element_move necesita `targetAreaId`.');
      const areas = await readAreas(cfg);
      const target = areas.find((a) => num(a.ID) === args.targetAreaId);
      if (!target) throw new Error(`El área destino ${args.targetAreaId} no existe.`);
      const element = (await readElements(cfg, args.elementType)).find((e) => num(e.ID) === args.elementId);
      if (!element) throw new Error(`El elemento ${args.elementId} no existe en el tipo ${args.elementType}.`);
      const patched: Rec = { ...element, AreaID: args.targetAreaId, AreaName: str(target.Name) ?? '' };
      const diff = {
        AreaID: { from: num(element.AreaID), to: args.targetAreaId },
        AreaName: { from: str(element.AreaName), to: str(target.Name) },
      };
      return send(cfg, 'PUT', R.elementById(args.elementId), elementUpdateBody(patched), args, {
        elementId: args.elementId,
        elementType: args.elementType,
        elementName: str(element.Name),
        diff,
      });
    }
    case 'ntp_update': {
      const given = [
        args.ntpEnable,
        args.ntpServerAddress,
        args.ntpServerPort,
        args.ntpSyncIntervalMinutes,
        args.ntpLocalSyncToAllDevices,
      ];
      if (given.every((v) => v === undefined)) {
        throw new Error(
          'ntp_update necesita al menos un campo (ntpEnable, ntpServerAddress, ntpServerPort, ntpSyncIntervalMinutes, ntpLocalSyncToAllDevices).',
        );
      }
      const current = await readNtp(cfg);
      const patched: Rec = { ...current };
      const diff: Rec = {};
      if (args.ntpEnable !== undefined) {
        const to = args.ntpEnable ? 1 : 0;
        diff.Enable = { from: num(current.Enable), to };
        patched.Enable = to;
      }
      if (args.ntpServerAddress !== undefined) {
        diff.NTPServerAddress = { from: str(current.NTPServerAddress), to: args.ntpServerAddress };
        patched.NTPServerAddress = args.ntpServerAddress;
      }
      if (args.ntpServerPort !== undefined) {
        diff.NTPServerPort = { from: num(current.NTPServerPort), to: args.ntpServerPort };
        patched.NTPServerPort = args.ntpServerPort;
      }
      if (args.ntpSyncIntervalMinutes !== undefined) {
        diff.SynchronizationIntervaTime = {
          from: num(current.SynchronizationIntervaTime),
          to: args.ntpSyncIntervalMinutes,
        };
        patched.SynchronizationIntervaTime = args.ntpSyncIntervalMinutes;
      }
      if (args.ntpLocalSyncToAllDevices !== undefined) {
        const to = args.ntpLocalSyncToAllDevices ? 1 : 0;
        diff.LocalSyncToAllManagerDevice = { from: num(current.LocalSyncToAllManagerDevice), to };
        patched.LocalSyncToAllManagerDevice = to;
      }
      return send(cfg, 'PUT', R.ntp, ntpUpdateBody(patched), args, {
        note: 'TimeSyncMode no se toca: es un enum no documentado y la plataforma valida el registro completo.',
        current: {
          Enable: num(current.Enable),
          TimeSyncMode: num(current.TimeSyncMode),
          NTPServerAddress: str(current.NTPServerAddress),
          NTPServerPort: num(current.NTPServerPort),
          SynchronizationIntervaTime: num(current.SynchronizationIntervaTime),
          LocalSyncToAllManagerDevice: num(current.LocalSyncToAllManagerDevice),
        },
        diff,
      });
    }
    case 'alarm_affirm': {
      if (!args.alarmGuid) throw new Error('alarm_affirm necesita `alarmGuid`.');
      const alarm = await readAlarm(cfg, args.alarmGuid, args.alarmHours);
      const affirmInfo = rec(alarm.AlarmAffirmInfo);
      const category = rec(affirmInfo?.AlarmCategory);
      const sources = Array.isArray(alarm.EventSourceList) ? (alarm.EventSourceList as unknown[]) : [];
      const source = rec(sources[0]);
      const eventKey = rec(source?.EventKey);
      const sourceInfo = rec(source?.SourceInfo);
      const alarmConfig = rec(alarm.AlarmConfigInfo);
      const priority = rec(alarm.AlarmPriority);
      const logTime = rec(alarm.LogTime);
      if (num(affirmInfo?.IsAffirmed) === 1) {
        throw new Error(
          `La alarma ${args.alarmGuid} ya está reconocida (${str(affirmInfo?.AffirmUserName) ?? 'usuario desconocido'}, ${str(affirmInfo?.AffirmTime) ?? 'sin fecha'}).`,
        );
      }
      const record: Rec = {
        AlarmGUID: str(alarm.Guid) ?? args.alarmGuid,
        AlarmConfigID: num(alarmConfig?.ID) ?? 0,
        AlarmConfigName: str(alarmConfig?.Name) ?? '',
        SourceType: num(eventKey?.SourceType) ?? 0,
        SourceLogicalID: num(eventKey?.SourceLogicalID) ?? 0,
        LogTime: {
          StartTime: str(logTime?.StartTime) ?? '',
          EndTime: str(logTime?.EndTime) ?? '',
          StartTimeLocal: str(logTime?.StartTimeLocal) ?? '',
          EndTimeLocal: str(logTime?.EndTimeLocal) ?? '',
        },
        CategoryName: str(category?.CategoryName) || '--',
        AlarmPriorityID: num(priority?.ID) ?? 0,
        PriorityName: str(priority?.LevelName) ?? '',
        PriorityLevel: num(priority?.Level) ?? 0,
        PriorityColor: str(priority?.Color) ?? '',
        SourceName: str(sourceInfo?.SourceName) ?? '',
      };
      return send(
        cfg,
        'PUT',
        R.alarmAffirm,
        alarmAffirmBody([record], args.affirmContent ?? '', num(category?.ID) ?? 0),
        args,
        {
          alarmGuid: args.alarmGuid,
          affirmContent: args.affirmContent ?? '',
          note: 'El servidor valida el registro completo de la alarma: se reenvía el del GET con Guid→AlarmGUID. AlarmPriorityID=0 y AlarmCategoryID no cambian la prioridad ni la categoría.',
          current: {
            affirmed: num(affirmInfo?.IsAffirmed) === 1,
            alarmConfigId: num(alarmConfig?.ID),
            alarmConfigName: str(alarmConfig?.Name),
            priorityId: num(priority?.ID),
            priorityLevel: num(priority?.Level),
            sourceName: str(sourceInfo?.SourceName),
            sourceType: num(eventKey?.SourceType),
            sourceLogicalId: num(eventKey?.SourceLogicalID),
            categoryId: num(category?.ID),
          },
          record,
        },
      );
    }
    case 'setting_set': {
      const def = args.setting ? SETTING_BY_KEY.get(args.setting) : undefined;
      if (!def) {
        throw new Error(`setting_set necesita \`setting\` (uno de: ${SETTING_KEYS.join(', ')}).`);
      }
      const given = args.fields ?? {};
      const names = Object.keys(given);
      if (!names.length) {
        throw new Error(
          `setting_set necesita al menos un campo en \`fields\`. Permitidos para ${def.key}: ${Object.keys(def.fields).join(', ')}.`,
        );
      }
      const unknown = names.filter((n) => !def.fields[n]);
      if (unknown.length) {
        throw new Error(
          `Campo(s) no permitido(s) para ${def.key}: ${unknown.join(', ')}. Permitidos: ${Object.keys(def.fields).join(', ')}.`,
        );
      }
      const env = await bbGetEnvelope(cfg, def.route, {});
      if (env.code !== 0) {
        throw new Error(`No se pudo leer ${def.key} (code ${env.code}: ${describeBbCode(env.code)}).`);
      }
      const data = rec(env.data);
      if (!data) throw new Error(`La plataforma no devolvió datos para ${def.key}.`);
      const diff: Rec = {};
      let body: Rec;
      if (def.readFlat) {
        // The GET is flat ({"MultiLoginConfig": n}) and the write wraps the
        // curated fields under the wrapper ({"SysRequest": {...}}): measured on
        // the web client, which sends setMultipointLogin({SysRequest:{...}}).
        const patched: Rec = {};
        for (const name of names) {
          const field = def.fields[name];
          if (!field) continue; // already refused above, keeps the types honest
          const to = coerceSettingField(name, field, given[name]);
          diff[name] = { from: data[name], to };
          patched[name] = to;
        }
        body = { [def.wrapper]: patched };
      } else {
        const record = rec(data[def.wrapper]);
        if (!record) throw new Error(`La plataforma no devolvió el registro ${def.wrapper} de ${def.key}.`);
        const patched: Rec = { ...record };
        for (const name of names) {
          const field = def.fields[name];
          if (!field) continue; // already refused above, keeps the types honest
          const to = coerceSettingField(name, field, given[name]);
          diff[name] = { from: record[name], to };
          patched[name] = to;
        }
        body = { [def.wrapper]: patched };
      }
      return send(
        cfg,
        def.method,
        def.route,
        body,
        args,
        {
          setting: def.key,
          route: def.route,
          wrapper: def.wrapper,
          note: def.note,
          verified: VERIFIED_KEYS.has(def.key),
          warning: VERIFIED_KEYS.has(def.key)
            ? 'Cuerpo medido con un no-op el 2026-12-11 (code 0); aun así el servidor puede mover campos vecinos (SystemProperties cambió NameConfiged). Revisa `request` antes de confirmar.'
            : 'Cuerpo no verificado: solo se midió el GET y el verbo del cliente web. Revisa `request` antes de confirmar.',
          diff,
        },
        def.danger,
      );
    }
    case 'record_sync': {
      const ids = args.cameraElementIds;
      if (!ids?.length) {
        throw new Error('record_sync necesita `cameraElementIds` (1..64 ids de cámara, tipo 1001).');
      }
      return send(
        cfg,
        'POST',
        R.syncRecordings,
        syncDeviceRecordingsBody(ids),
        args,
        {
          cameraElementIds: ids,
          note: 'El botón "Get Recording Schedule" de Área > Cámara empuja el plan al equipo. La respuesta trae un ErrorCode por cámara: revísalo antes de darlo por bueno.',
        },
        RECORD_SYNC_DANGER,
      );
    }
  }
}
