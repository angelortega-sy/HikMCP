// Guided diagnosis for the Artemis gateway: "why does X not work" in installer
// language.
//
// `hc_guide {topic}` reads with the tools that already exist, so no endpoint is
// duplicated here and the normalisation can never drift from what the other
// tools report. It translates every value it can (repo rule: never a raw code
// alone), says what is missing, where it lives in the web client and which
// existing hc_* call would act on it. It never writes: every fix it prints is a
// call the user still has to confirm in its own tool, and the one that opens a
// door is physical.

import { readFileSync } from 'node:fs';
import { gatewayState } from './siteHealth.js';

export interface GuideDegraded {
  section: string;
  /** The tool (or the hc_site_health endpoint) that could not be read. */
  path: string;
  code: string | number;
  meaning: string;
}

export interface GuideRead {
  data?: unknown;
  degraded?: GuideDegraded;
}

export interface GuideCall {
  tool: string;
  args: Record<string, unknown>;
}

/** Injected so the guide is unit-testable without a gateway. */
export type GuideReader = (label: string, call: GuideCall) => Promise<GuideRead>;

export type GuideState = 'ok' | 'fail' | 'warn' | 'unknown';

export interface GuideFix {
  tool: string;
  args: Record<string, unknown>;
}

export interface GuideCheck {
  id: string;
  /** What this is, in words. */
  what: string;
  state: GuideState;
  /** Current value, already translated. */
  now: string;
  /** Why it matters for the symptom. */
  means: string;
  /** Where it lives in the web client (measured ids, never invented labels). */
  where: string;
  fix?: GuideFix | null;
  cannotFix?: string;
}

export type GuideTopic =
  | 'salud'
  | 'puerta'
  | 'canal'
  | 'directo'
  | 'grabacion'
  | 'eventos'
  | 'matricula';

export interface Guide {
  what: 'guia';
  topic: GuideTopic;
  title: string;
  verdict: 'bloqueado' | 'incompleto' | 'correcto' | 'sin_datos';
  summary: string;
  checks: GuideCheck[];
  canDo: string[];
  cannotDo: string[];
  nextSteps: string[];
  degraded: GuideDegraded[];
  note: string;
}

const objOrNull = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const rec = (v: unknown): Record<string, unknown> => objOrNull(v) ?? {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const rowsOf = (v: unknown): Record<string, unknown>[] =>
  arr(rec(v).rows)
    .map(objOrNull)
    .filter((x): x is Record<string, unknown> => x !== null);
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v)
    ? v
    : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))
      ? Number(v)
      : null;
const str = (v: unknown): string | null =>
  typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null;
const filled = (v: string | null): boolean => v !== null && v.trim() !== '';

/** What `pnpm health baseline` writes: channels whose offline is expected, not a fault. */
export interface BaselineInfo {
  devices: { name: string; channels: number }[];
  total: number;
}

/**
 * Same file `pnpm health baseline` writes, resolved from this module so the
 * answer does not depend on the cwd the client spawned the server with. Best
 * effort: a missing or broken file is `null`, never an exception.
 */
export function readBaseline(): BaselineInfo | null {
  try {
    const url = new URL('../../../.cache/health/baseline.json', import.meta.url);
    const j = JSON.parse(readFileSync(url, 'utf8')) as {
      devices?: Record<string, { channels?: Record<string, { expected_offline?: boolean }> }>;
    };
    const devices = Object.entries(j.devices ?? {}).map(([name, d]) => ({
      name,
      channels: Object.values(d.channels ?? {}).filter((c) => c?.expected_offline !== false).length,
    }));
    return { devices, total: devices.reduce((a, d) => a + d.channels, 0) };
  } catch {
    return null;
  }
}

const GUIDE_NOTE =
  'Solo lectura: esta guía no cambia nada. Cada acción propuesta es una tool hc_* que ya existe y que exige confirmed:true y dry_run:false en su propia llamada; abrir una puerta es físico.';

// Measured with hca_tour (277 sections) on 2026-12-11: ids, nameKeys and routes
// only. The tour itself warns that the human label comes from the i18n nameKey,
// so no label is invented here.
const RESOURCE_UI = 'Resource (s_menu_devrsc_resource, nameKey menu_resource, ruta /resource)';
const DOORS_UI =
  'Resource → s_menu_devrsc_resource_access_device (nameKey access_device, ruta /resource) y Maintenance → s_menu_resourcemaintain_qm_door (nameKey door, ruta /maintenance/topology)';
const ACCESS_UI = 'Access Control (s_menu_baseacs_acctl, nameKey menu_access_control, ruta /accessControl/overview)';
const LEVELS_UI =
  'Access Control → s_menu_baseacs_access_level_manager (nameKey title_access_level_manager, ruta /accessControl/overview)';
const MONITOR_UI =
  'Access Control → s_menu_baseacs_realtime_monitor (nameKey menu_real_time_monitor, ruta /accessControl/overview)';
const PERSONS_UI = 'Person → s_menu_platform_person_list (nameKey menu_person, ruta /person)';
const MAINTENANCE_UI =
  'Maintenance (s_menu_resourcemaintain_operations, nameKey menu_health_check, ruta /maintenance/topology)';

interface AssembleOpts {
  sinDatos: boolean;
  sinDatosText: string;
  blocked: (n: number, list: string) => string;
  okSummary: string;
}

/** Verdict, summary and the can/cannot lists are the same shape for every topic. */
function assemble(
  topic: GuideTopic,
  title: string,
  checks: GuideCheck[],
  degraded: GuideDegraded[],
  nextSteps: string[],
  o: AssembleOpts,
): Guide {
  const fails = checks.filter((c) => c.state === 'fail');
  const warns = checks.filter((c) => c.state === 'warn');
  const verdict = o.sinDatos ? 'sin_datos' : fails.length > 0 ? 'bloqueado' : warns.length > 0 ? 'incompleto' : 'correcto';
  const summary =
    verdict === 'sin_datos'
      ? o.sinDatosText
      : verdict === 'bloqueado'
        ? o.blocked(fails.length, fails.map((c) => c.what).join('; '))
        : verdict === 'incompleto'
          ? `Ningún ajuste bloquea del todo, pero ${warns.length} cosa(s) están sin configurar o sin verificar.`
          : o.okSummary;
  const canDo = checks
    .filter((c) => c.fix)
    .map((c) => {
      const f = c.fix!;
      const args = Object.entries(f.args)
        .map(([k, v]) => `${k}:${JSON.stringify(v)}`)
        .join(', ');
      return `${c.what}: ${f.tool} {${args}}`;
    });
  const cannotDo = [...new Set(checks.map((c) => c.cannotFix).filter((x): x is string => !!x))];
  return { what: 'guia', topic, title, verdict, summary, checks, canDo, cannotDo, nextSteps, degraded, note: GUIDE_NOTE };
}

// ---------------------------------------------------------------------------
// salud: what the gateway can see of the site, and what it cannot
// ---------------------------------------------------------------------------

export async function guideSalud(
  read: GuideReader,
  loadBaseline: () => BaselineInfo | null = readBaseline,
): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];

  const r = await read('hc_site_health', { tool: 'hc_site_health', args: {} });
  let health: Record<string, unknown> | null = null;
  if (r.degraded) degraded.push(r.degraded);
  else health = objOrNull(r.data);

  if (health) {
    // hc_site_health degrades per endpoint: surface it instead of pretending the site is fine.
    for (const d of arr(health.degraded).map(objOrNull)) {
      if (d)
        degraded.push({
          section: 'hc_site_health',
          path: str(d.endpoint) ?? 'endpoint',
          code: 'ERROR',
          meaning: str(d.error) ?? 'sin detalle',
        });
    }
  }

  const platform = health ? objOrNull(health.platform) : null;
  const product = platform ? str(platform.product) : null;
  const version = platform ? str(platform.version) : null;
  const recorders = health ? objOrNull(health.recorders) : null;
  const cameras = health ? objOrNull(health.cameras) : null;
  const storage = health ? objOrNull(health.storage) : null;
  const findings = health
    ? arr(health.findings)
        .map(objOrNull)
        .filter((x): x is Record<string, unknown> => x !== null)
    : [];

  const rTot = recorders ? num(recorders.total) : null;
  const rOn = recorders ? num(recorders.online) : null;
  const rOff = recorders ? num(recorders.offline) : null;
  const rUnk = recorders ? num(recorders.unknown) : null;
  const cTot = cameras ? num(cameras.total) : null;
  const cOn = cameras ? num(cameras.online) : null;
  const cOff = cameras ? num(cameras.offline) : null;
  const cUnk = cameras ? num(cameras.unknown) : null;
  const disk = storage ? str(storage.disk_telemetry) : null;
  const recServers = storage ? num(storage.record_servers) : null;
  const localRecorders = storage ? arr(storage.local_disk_recorders).length : null;
  const seeAlso = storage ? str(storage.see_also) : null;

  checks.push({
    id: 'platform',
    what: 'Versión de la plataforma (hc_site_health)',
    state: health === null ? 'unknown' : filled(product) || filled(version) ? 'ok' : 'unknown',
    now:
      health === null
        ? 'no se pudo leer'
        : [product, version].filter((x) => filled(x)).join(' ') || 'no informada',
    means:
      'Confirma que la conexión y la firma HMAC funcionan: si esto no se lee, nada más de la guía vale.',
    where: 'No aplica: es un dato del gateway, no un ajuste de la UI.',
    fix: null,
    cannotFix: 'Es un dato de versión, no un ajuste.',
  });

  checks.push({
    id: 'recorders',
    what: 'Grabadores del sitio (recorders)',
    state:
      health === null || recorders === null || rTot === null
        ? 'unknown'
        : rTot === 0
          ? 'warn'
          : (rOff ?? 0) > 0
            ? 'fail'
            : (rUnk ?? 0) > 0
              ? 'warn'
              : 'ok',
    now:
      health === null || recorders === null
        ? 'no se pudo leer'
        : rTot === null
          ? 'no informado'
          : `${rTot} grabador(es): ${rOn ?? 0} en línea, ${rOff ?? 0} caído(s), ${rUnk ?? 0} sin estado`,
    means:
      'Si un grabador está caído, sus cámaras también lo parecen: antes de tocar cámaras, mira el grabador.',
    where: `${RESOURCE_UI}: el id exacto de la lista de grabadores no está medido`,
    fix: null,
    cannotFix:
      'El estado del grabador se diagnostica en el equipo, no en el gateway: hd_site_health y hd_doctor del servidor hikdevice (la IP sale en el detalle).',
  });

  checks.push({
    id: 'cameras',
    what: 'Cámaras del sitio (cameras)',
    state:
      health === null || cameras === null || cTot === null
        ? 'unknown'
        : cTot === 0
          ? 'warn'
          : (cOff ?? 0) > 0
            ? 'fail'
            : (cUnk ?? 0) > 0
              ? 'warn'
              : 'ok',
    now:
      health === null || cameras === null
        ? 'no se pudo leer'
        : cTot === null
          ? 'no informado'
          : `${cTot} cámara(s): ${cOn ?? 0} en línea, ${cOff ?? 0} caída(s), ${cUnk ?? 0} sin estado`,
    means:
      'Una cámara caída puede ser la cámara, el cable o el grabador: si su grabador está en línea, el problema es de la cámara o del canal.',
    where: `${RESOURCE_UI}: el id exacto de la lista de cámaras no está medido`,
    fix: null,
    cannotFix:
      'El alta de una cámara y su estado se resuelven en el grabador (hd_channel_* y hd_site_health), no desde el gateway.',
  });

  checks.push({
    id: 'disk',
    what: 'Espacio en disco (storage.disk_telemetry)',
    state:
      storage === null
        ? 'unknown'
        : disk === 'centralized_only'
          ? 'warn'
          : disk === 'unavailable_on_this_gateway' || disk === 'unknown' || disk === null
            ? 'unknown'
            : 'ok',
    now:
      storage === null
        ? 'no se pudo leer'
        : [
            disk ?? 'sin dato',
            recServers !== null ? `${recServers} servidor(es) de grabación centralizado(s)` : null,
            localRecorders !== null ? `${localRecorders} grabador(es) con disco local` : null,
          ]
            .filter((x): x is string => x !== null)
            .join('; '),
    means:
      'El gateway no expone el espacio del disco local: recordServerList solo enumera servidores de grabación centralizados.',
    where: `${MAINTENANCE_UI}: la sección exacta de almacenamiento no está medida`,
    fix: null,
    cannotFix: seeAlso
      ? `El disco se consulta en el equipo: ${seeAlso}.`
      : 'El disco se consulta en el equipo con hd_storage_checks (servidor hikdevice).',
  });

  const nextSteps: string[] = [];
  if ((rOff ?? 0) > 0) nextSteps.push('Mirar el grabador caído en el equipo (hd_site_health) antes que las cámaras.');
  if ((cOff ?? 0) > 0)
    nextSteps.push('Abrir hc_camera_list para ver qué cámaras caen y a qué grabador pertenecen.');
  if (disk === 'unavailable_on_this_gateway' || disk === 'centralized_only')
    nextSteps.push('Consultar el disco local con hd_storage_checks (servidor hikdevice).');
  for (const f of findings) {
    const code = str(f.code);
    const drill = str(f.drill_into);
    if (code && drill) nextSteps.push(`El hallazgo ${code} del sitio propone seguir con ${drill}.`);
  }
  if (nextSteps.length === 0)
    nextSteps.push(
      'Lo que el gateway puede ver está correcto: el disco local solo se comprueba en el equipo (hd_storage_checks).',
    );

  // Expected-offline baseline: an NVR with nothing plugged into its PoE ports
  // reports every channel offline, and that is not a fault. The gateway cannot
  // map its cameras to recorder channels, so it cannot confirm they are the
  // same ones: say so instead of crying wolf.
  const baseline = loadBaseline();
  const expected = baseline?.total ?? null;
  const cam = checks.find((c) => c.id === 'cameras');
  const possiblyExpected = (cOff ?? 0) > 0 && expected !== null && (cOff ?? 0) <= expected;
  if (cam && possiblyExpected) {
    cam.state = 'warn';
    cam.now = `${cam.now}; hay ${expected} canal(es) marcados como esperados offline`;
    cam.means = `Hay ${cOff} cámara(s) caída(s) y ${expected} canal(es) marcados como esperados offline: probablemente son las mismas, pero el gateway no puede mapear sus cámaras a canales del grabador. Confírmalo con pnpm health (que sí aplica el baseline) antes de darlas por avería.`;
  }
  checks.push({
    id: 'expected_offline_baseline',
    what: 'Canales marcados como esperados offline (pnpm health baseline)',
    state: baseline === null ? 'unknown' : 'ok',
    now:
      baseline === null
        ? 'no se pudo leer .cache/health/baseline.json (o no existe)'
        : `${baseline.total} canal(es) esperado(s) offline en ${baseline.devices.map((d) => `${d.name} (${d.channels})`).join(', ')}`,
    means:
      'Un canal esperado offline no es una avería: el grabador puede tener el canal sin cámara conectada. El gateway no puede mapear sus cámaras a canales, así que no puede confirmar que las cámaras caídas sean las esperadas.',
    where: 'No aplica: es un fichero local del kit (.cache/health/baseline.json), se gestiona con `pnpm health baseline list|set|clear`.',
    fix: null,
    cannotFix:
      'Marcar un canal como esperado es una decisión del sitio, no un ajuste de la plataforma: se hace con `pnpm health baseline set`.',
  });
  if (possiblyExpected)
    nextSteps.push(
      'Confirmar si las cámaras caídas son los canales esperados: `pnpm health` los separa de los inesperados y las tools hd_* del grabador dicen qué canal está sin cámara.',
    );

  return assemble('salud', 'Estado del sitio', checks, degraded, nextSteps, {
    sinDatos: health === null,
    sinDatosText: 'No se pudo leer el estado del sitio: mira `degraded` para ver qué falló.',
    blocked: (n, list) => `El sitio está bloqueado por ${n} cosa(s): ${list}.`,
    okSummary: 'Lo que el gateway puede ver del sitio está correcto.',
  });
}

// ---------------------------------------------------------------------------
// puerta: why a door does not open
// ---------------------------------------------------------------------------

export async function guidePuerta(read: GuideReader): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];

  const load = async (tool: string, args: Record<string, unknown>): Promise<unknown | null> => {
    const r = await read(tool, { tool, args });
    if (r.degraded) {
      degraded.push(r.degraded);
      return null;
    }
    return r.data ?? null;
  };

  const doorsRaw = await load('hc_door_list', { pageNo: 1, pageSize: 100 });
  const devsRaw = await load('hc_acs_devices', { action: 'devices', pageSize: 100 });
  const groupsRaw = await load('hc_acs_groups', { action: 'list', pageSize: 100 });
  const personsRaw = await load('hc_acs_persons', { action: 'list', pageSize: 100 });

  const doorRows = (v: unknown): Record<string, unknown>[] =>
    (Array.isArray(v) ? arr(v) : arr(rec(v).rows))
      .map(objOrNull)
      .filter((x): x is Record<string, unknown> => x !== null);

  const doors = doorsRaw === null ? null : doorRows(doorsRaw);
  const devs = devsRaw === null ? null : rowsOf(devsRaw);
  const groupTotal = groupsRaw === null ? null : (num(rec(groupsRaw).total) ?? rowsOf(groupsRaw).length);
  const personTotal = personsRaw === null ? null : (num(rec(personsRaw).total) ?? rowsOf(personsRaw).length);

  const statusOf = new Map<string, unknown>();
  for (const d of devs ?? []) {
    const code = str(d.acsDevIndexCode);
    if (code) statusOf.set(code, d.status);
  }

  const onlineDoors: Record<string, unknown>[] = [];
  let offline = 0;
  let unknownState = 0;
  for (const door of doors ?? []) {
    const code = str(door.acsDevIndexCode);
    const st = gatewayState(code ? statusOf.get(code) : null);
    if (st === 'online') onlineDoors.push(door);
    else if (st === 'offline') offline += 1;
    else unknownState += 1;
  }

  const doorLabel = (d: Record<string, unknown>): string =>
    `${str(d.doorName) ?? 'sin nombre'} (doorIndexCode ${str(d.doorIndexCode) ?? '?'})`;
  const listDoors = (rows: Record<string, unknown>[], max = 5): string =>
    rows
      .slice(0, max)
      .map(doorLabel)
      .join(', ') + (rows.length > max ? `, … (+${rows.length - max})` : '');

  checks.push({
    id: 'doors',
    what: 'Puertas dadas de alta en el gateway (hc_door_list)',
    state: doors === null ? 'unknown' : doors.length === 0 ? 'fail' : 'ok',
    now:
      doors === null
        ? 'no se pudo leer'
        : doors.length === 0
          ? 'no hay ninguna puerta'
          : `${doors.length} puerta(s): ${listDoors(doors)}`,
    means: 'Sin puertas dadas de alta, cualquier control de acceso que intentes no tiene a qué aplicarse.',
    where: DOORS_UI,
    fix: null,
    cannotFix: 'El alta de puertas y terminales se hace en la UI: no hay tool de escritura que las cree.',
  });

  checks.push({
    id: 'terminal_state',
    what: 'Terminal de cada puerta (acsDevIndexCode → status)',
    state:
      doors === null || devs === null
        ? 'unknown'
        : doors.length === 0
          ? 'unknown'
          : offline > 0
            ? 'fail'
            : unknownState > 0
              ? 'warn'
              : 'ok',
    now:
      doors === null || devs === null
        ? 'no se pudo leer'
        : doors.length === 0
          ? 'no hay puertas que comprobar'
          : `${devs.length} terminal(es) en la lista; ${offline} puerta(s) con el terminal caído; ${unknownState} sin estado o sin terminal en la lista`,
    means:
      'Si el terminal está caído, la puerta no obedece: el control, el timbre y los fichajes dejan de funcionar aunque la puerta exista en la lista.',
    where: DOORS_UI,
    fix: null,
    cannotFix:
      'El estado del terminal se diagnostica en el equipo (hd_site_health y las tools hd_acs_* del servidor hikdevice); el gateway solo informa.',
  });

  checks.push({
    id: 'door_state',
    what: 'Estado de la puerta que reporta el gateway (doorState)',
    // Always unknown on purpose: this installation has no measured translation
    // for doorState (and other firmware answers in Chinese), so nothing is judged.
    state: 'unknown',
    now:
      doors === null
        ? 'no se pudo leer'
        : doors.length === 0
          ? 'no hay puertas'
          : `doorState ${doors.map((d) => str(d.doorState) ?? 'no informado').join(', ')} (sin traducción medida)`,
    means:
      'El gateway entrega el estado de la puerta como un número (y en otros firmware en chino) y esta instalación no trae su traducción: se muestra tal cual, sin inventarla.',
    where: `${MONITOR_UI}: el id exacto de la vista de estado de puerta no está medido`,
    fix: null,
    cannotFix: 'Sin traducción medida de doorState no propongo ninguna acción sobre él.',
  });

  checks.push({
    id: 'access_levels',
    what: 'Niveles de acceso (hc_acs_groups list)',
    state: groupTotal === null ? 'unknown' : groupTotal === 0 ? 'fail' : 'ok',
    now: groupTotal === null ? 'no se pudo leer' : `${groupTotal} nivel(es) de acceso`,
    means: 'Sin un nivel de acceso nadie tiene derecho a abrir la puerta, aunque la puerta y el terminal estén bien.',
    where: LEVELS_UI,
    fix: null,
    cannotFix:
      'Crear un nivel de acceso exige un nombre y un tipo que el sitio tiene que decidir, y el cuerpo de hc_acs_groups {action:"add"} no está medido: se crea en la UI.',
  });

  checks.push({
    id: 'persons',
    what: 'Personas dadas de alta (hc_acs_persons list)',
    state: personTotal === null ? 'unknown' : personTotal === 0 ? 'fail' : 'ok',
    now: personTotal === null ? 'no se pudo leer' : `${personTotal} persona(s)`,
    means: 'Sin personas no hay a quién dar una tarjeta, una cara o una huella: la puerta no se abre para nadie.',
    where: PERSONS_UI,
    fix: null,
    cannotFix:
      'El alta necesita los datos de la persona (nombre, código y foto): se hace en la UI, o con hc_acs_persons {action:"add"} cuando el sitio facilite esos datos.',
  });

  const controllable = onlineDoors
    .map((d) => str(d.doorIndexCode))
    .filter((x): x is string => !!x)
    .slice(0, 10);

  checks.push({
    id: 'door_control',
    what: 'Acción de abrir disponible (hc_door_control)',
    state:
      doors === null || devs === null
        ? 'unknown'
        : doors.length === 0
          ? 'unknown'
          : controllable.length > 0
            ? 'ok'
            : 'warn',
    now:
      doors === null || devs === null
        ? 'no se pudo leer'
        : doors.length === 0
          ? 'no hay puertas que abrir'
          : controllable.length > 0
            ? `${controllable.length} puerta(s) con el terminal en línea: la acción está disponible`
            : 'ninguna puerta tiene el terminal en línea: la acción no puede ejecutarse',
    means: 'Abrir o cerrar una puerta desde aquí es físico: la puerta se mueve de verdad y queda rastro en el terminal.',
    where: `${ACCESS_UI}: la sección exacta de operación manual de puertas no está medida`,
    fix:
      controllable.length > 0
        ? {
            tool: 'hc_door_control',
            args: { doorIndexCodes: controllable, controlType: 2, controlDirection: 0, confirmed: true, dry_run: false },
          }
        : null,
    cannotFix:
      doors === null || devs === null
        ? 'No se pudo leer el estado del terminal: no propongo una acción física a ciegas.'
        : controllable.length > 0
          ? undefined
          : 'El terminal de esta(s) puerta(s) no está en línea: abrirla desde aquí no va a funcionar. Primero, que el terminal vuelva a estar en línea.',
  });

  const nextSteps: string[] = [];
  if (offline > 0)
    nextSteps.push(
      'El terminal caído es lo que impide que la puerta responda: se diagnostica en el equipo (hd_site_health).',
    );
  if (groupTotal === 0) nextSteps.push('Crear un nivel de acceso en la UI y asignarle la puerta.');
  if (personTotal === 0) nextSteps.push('Dar de alta a las personas y meterlas en el nivel de acceso.');
  nextSteps.push(
    'Para ver quién abrió qué puerta: hc_acs_events {action:"swipes", doorIndexCodes:[…], startTime, endTime} más un filtro (personName, personId, personCode o eventType); sin ventana y sin filtro el gateway responde code 2.',
  );

  return assemble('puerta', 'Por qué no abre una puerta', checks, degraded, nextSteps, {
    sinDatos: doors === null && devs === null && groupsRaw === null && personsRaw === null,
    sinDatosText: 'No se pudo leer el control de acceso del gateway: mira `degraded` para ver qué ruta falló.',
    blocked: (n, list) => `La puerta no puede funcionar por ${n} cosa(s): ${list}.`,
    okSummary: 'La puerta, su terminal, los niveles de acceso y las personas están en su sitio.',
  });
}

// ---------------------------------------------------------------------------
// canal: which cameras exist, which are down and whether their recorder is up
// ---------------------------------------------------------------------------

export async function guideCanal(read: GuideReader, loadBaseline: () => BaselineInfo | null): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];

  const load = async (tool: string, args: Record<string, unknown>): Promise<unknown | null> => {
    const r = await read(tool, { tool, args });
    if (r.degraded) {
      degraded.push(r.degraded);
      return null;
    }
    return r.data ?? null;
  };
  const rows = (v: unknown): Record<string, unknown>[] =>
    (Array.isArray(v) ? arr(v) : arr(rec(v).rows))
      .map(objOrNull)
      .filter((x): x is Record<string, unknown> => x !== null);

  const camsRaw = await load('hc_camera_list', { pageNo: 1, pageSize: 100 });
  const devsRaw = await load('hc_device_list', { pageNo: 1, pageSize: 100 });
  const cams = camsRaw === null ? null : rows(camsRaw);
  const devs = devsRaw === null ? null : rows(devsRaw);

  const stateOf = (r: Record<string, unknown>): string => str(r.state) ?? 'unknown';
  const online = (cams ?? []).filter((c) => stateOf(c) === 'online').length;
  const offline = (cams ?? []).filter((c) => stateOf(c) === 'offline').length;
  const unknownState = (cams ?? []).length - online - offline;
  const baseline = loadBaseline();
  const expected = baseline ? baseline.total : null;

  const deadRecorders = new Set(
    (devs ?? []).filter((d) => stateOf(d) === 'offline').map((d) => str(d.encodeDevIndexCode) ?? ''),
  );
  const offlineOnDead = (cams ?? []).filter(
    (c) => stateOf(c) === 'offline' && deadRecorders.has(str(c.encodeDevIndexCode) ?? ''),
  ).length;

  checks.push({
    id: 'cameras_present',
    what: 'Cámaras dadas de alta en el gateway (hc_camera_list)',
    state: cams === null ? 'unknown' : cams.length === 0 ? 'fail' : 'ok',
    now: cams === null ? 'no se pudo leer' : `${cams.length} cámara(s) en el gateway`,
    means: 'Sin cámaras dadas de alta no hay nada que ver ni que grabar.',
    where: `${RESOURCE_UI}: el id exacto de la lista de cámaras no está medido`,
    fix: null,
    cannotFix: 'El alta de una cámara se hace en el grabador (hd_channel_add), no en el gateway.',
  });

  checks.push({
    id: 'camera_states',
    what: 'Estado de las cámaras (state)',
    state:
      cams === null
        ? 'unknown'
        : offline === 0 && unknownState === 0
          ? 'ok'
          : offline > 0
            ? expected !== null && offline <= expected
              ? 'warn'
              : 'fail'
            : 'unknown',
    now:
      cams === null
        ? 'no se pudo leer'
        : `${cams.length} cámara(s): ${online} en línea, ${offline} caída(s), ${unknownState} sin estado${
            expected !== null ? `; hay ${expected} canal(es) marcados como esperados offline` : ''
          }`,
    means:
      'Una cámara caída puede ser la cámara, el cable o el grabador: si su grabador está en línea, el problema es de la cámara o del canal. El gateway no puede mapear cámaras a canales, así que el baseline solo sirve de pista.',
    where: `${RESOURCE_UI}: el id exacto de la lista de cámaras no está medido`,
    fix: null,
    cannotFix: 'El estado de una cámara se resuelve en el grabador (hd_channel_* y hd_site_health), no desde el gateway.',
  });

  checks.push({
    id: 'recorder_owner',
    what: 'Grabador al que pertenecen las cámaras caídas',
    state: cams === null || devs === null ? 'unknown' : offlineOnDead > 0 ? 'fail' : 'ok',
    now:
      cams === null || devs === null
        ? 'no se pudo leer'
        : offlineOnDead > 0
          ? `${offlineOnDead} cámara(s) caída(s) con su grabador también caído`
          : 'ninguna cámara caída pertenece a un grabador caído',
    means: 'Si el grabador está caído, todas sus cámaras lo parecen: no es un problema de cámaras.',
    where: `${RESOURCE_UI}: el id exacto de la lista de grabadores no está medido`,
    fix: null,
    cannotFix: 'El estado del grabador se diagnostica en el equipo (hd_site_health y hd_doctor del servidor hikdevice).',
  });

  checks.push({
    id: 'camera_ids',
    what: 'Identificador de cámara que usa el gateway (cameraIndexCode)',
    state: cams === null ? 'unknown' : 'ok',
    now:
      cams === null
        ? 'no se pudo leer'
        : (cams
            .slice(0, 3)
            .map((c) => str(c.cameraIndexCode) ?? '?')
            .join(', ') + (cams.length > 3 ? ', …' : '')),
    means:
      'El cameraIndexCode es el id del GATEWAY, no el número de canal del grabador: las tools de vídeo y hd_channel_* no hablan el mismo idioma.',
    where: 'No aplica: es un identificador del gateway, no un ajuste.',
    fix: null,
    cannotFix: 'Es un identificador, no un ajuste.',
  });

  const nextSteps: string[] = [];
  if (offlineOnDead > 0) nextSteps.push('El grabador caído es lo primero: se diagnostica en el equipo (hd_site_health).');
  if (offline > 0 && (expected === null || offline > expected))
    nextSteps.push('Mirar en el grabador qué canal está sin cámara (hd_site_health y hd_channel_search).');
  if (baseline) nextSteps.push('Confirmar con `pnpm health` que las cámaras caídas son los canales esperados.');
  nextSteps.push('Para ver una cámara en el navegador: hc_view_camera {cameraId: <cameraIndexCode>}.');

  return assemble('canal', 'Cámaras y canales', checks, degraded, nextSteps, {
    sinDatos: cams === null && devs === null,
    sinDatosText: 'No se pudo leer el inventario de cámaras: mira `degraded` para ver qué ruta falló.',
    blocked: (n, list) => `Las cámaras no pueden funcionar por ${n} cosa(s): ${list}.`,
    okSummary: 'Las cámaras que el gateway ve están en línea y ninguna pertenece a un grabador caído.',
  });
}

export interface GuideOpts {
  cameraIndexCode?: string;
  beginTime?: string;
  endTime?: string;
  eventTypes?: string;
  vehiclePlate?: string;
}

function makeLoad(read: GuideReader, degraded: GuideDegraded[]) {
  return async (tool: string, args: Record<string, unknown>): Promise<unknown | null> => {
    const r = await read(tool, { tool, args });
    if (r.degraded) {
      degraded.push(r.degraded);
      return null;
    }
    return r.data ?? null;
  };
}

const opt = (v: string | undefined): string | null => (filled(v ?? null) ? (v as string) : null);

// ---------------------------------------------------------------------------
// directo / grabacion / eventos / matricula: the symptoms that need an id
// ---------------------------------------------------------------------------

export async function guideDirecto(read: GuideReader, opts: GuideOpts = {}): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];
  const load = makeLoad(read, degraded);
  const id = opt(opts.cameraIndexCode);

  if (!id)
    return assemble(
      'directo',
      'Ver la cámara en directo',
      checks,
      degraded,
      ['Pásame el cameraIndexCode de la cámara (sale de hc_camera_list o de hc_guide {topic:"canal"}).'],
      {
        sinDatos: true,
        sinDatosText: 'Falta el cameraIndexCode: sin el id de la cámara no hay nada que consultar.',
        blocked: (n, list) => `El directo no funciona por ${n} cosa(s): ${list}.`,
        okSummary: 'La cámara responde al directo y se puede abrir en el navegador.',
      },
    );

  const raw = await load('hc_preview_urls', { cameraIds: [id], protocol: 'hls' });
  const entries =
    raw === null
      ? null
      : arr(raw)
          .map(objOrNull)
          .filter((x): x is Record<string, unknown> => x !== null);
  const entry = entries && entries.length > 0 ? entries[0] : null;
  const state = entry ? str(entry.state) : null;
  const url = entry ? str(entry.url) : null;
  const opensWith = entry ? str(entry.opens_with) : null;
  const warning = entry ? str(entry.warning) : null;

  checks.push({
    id: 'preview_url',
    what: 'URL de directo (hc_preview_urls, protocolo hls)',
    state: raw === null ? 'unknown' : filled(url) ? 'ok' : 'fail',
    now:
      raw === null
        ? 'no se pudo leer'
        : filled(url)
          ? 'hay URL de directo (no se muestra aquí)'
          : 'el gateway no devolvió URL',
    means:
      'Sin URL no hay directo que abrir; con hls el navegador sí lo reproduce (rtsp no lo abre ningún navegador).',
    where: 'No aplica: es una URL del media server, no un ajuste de la UI.',
    fix: null,
    cannotFix:
      'Si no hay URL, la cámara o su grabador están caídos: se diagnostica con topic:"canal" y con las tools hd_*.',
  });

  checks.push({
    id: 'camera_state',
    what: 'Estado de la cámara que reporta la tool',
    state: entry === null ? 'unknown' : state === 'online' ? 'ok' : state === 'offline' ? 'fail' : 'unknown',
    now: entry === null ? 'no se pudo leer' : (state ?? 'sin estado'),
    means: 'Una cámara caída no da imagen aunque el gateway entregue una URL.',
    where: 'No aplica: es un dato del gateway.',
    fix: null,
    cannotFix: 'El estado se diagnostica en el grabador (hd_site_health, hd_channel_search).',
  });

  checks.push({
    id: 'browser',
    what: 'Cómo se abre (opens_with / warning)',
    state: entry === null ? 'unknown' : filled(warning) ? 'warn' : 'ok',
    now:
      entry === null
        ? 'no se pudo leer'
        : [opensWith ? `se abre con ${opensWith}` : null, warning].filter((x): x is string => !!x).join('; ') ||
          'sin avisos',
    means:
      'Si el m3u8 anuncia H.265/HEVC, Chrome y Edge avanzan el tiempo y no pintan frames: es un aviso del reproductor, no un fallo de la cámara.',
    where: 'No aplica: es del reproductor del navegador.',
    fix: null,
    cannotFix: 'No hay nada que arreglar: es una limitación del navegador con HEVC.',
  });

  const nextSteps: string[] = [];
  if (state === 'offline')
    nextSteps.push('La cámara está caída: mira topic:"canal" para saber si lo que falla es su grabador.');
  nextSteps.push(`Para verla en el navegador: hc_view_camera {cameraId: "${id}"}.`);

  return assemble('directo', 'Ver la cámara en directo', checks, degraded, nextSteps, {
    sinDatos: raw === null,
    sinDatosText: 'No se pudo pedir el directo: mira `degraded` para ver qué falló.',
    blocked: (n, list) => `El directo no funciona por ${n} cosa(s): ${list}.`,
    okSummary: 'La cámara responde al directo y se puede abrir en el navegador.',
  });
}

export async function guideGrabacion(read: GuideReader, opts: GuideOpts = {}): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];
  const load = makeLoad(read, degraded);
  const id = opt(opts.cameraIndexCode);
  const begin = opt(opts.beginTime);
  const end = opt(opts.endTime);
  const missing = [
    id ? null : 'cameraIndexCode',
    begin ? null : 'beginTime',
    end ? null : 'endTime',
  ].filter((x): x is string => !!x);

  if (missing.length > 0)
    return assemble(
      'grabacion',
      'Grabación de una cámara',
      checks,
      degraded,
      [
        `Falta ${missing.join(', ')}: el playback exige cámara y ventana con el formato del gateway (p. ej. 2026-12-11T00:00:00+08:00).`,
      ],
      {
        sinDatos: true,
        sinDatosText: `Sin ${missing.join(', ')} no hay nada que consultar.`,
        blocked: (n, list) => `La grabación no funciona por ${n} cosa(s): ${list}.`,
        okSummary: 'Hay tramos grabados en la ventana consultada.',
      },
    );

  const raw = await load('hc_video_playback_urls', {
    cameraIndexCode: id as string,
    beginTime: begin as string,
    endTime: end as string,
  });
  const data = raw === null ? null : objOrNull(raw);
  const list = data ? arr(data.list) : null;
  const hasUrl = data ? filled(str(data.url)) : false;
  const recordLocation = data ? num(data.recordLocation) : null;

  checks.push({
    id: 'playback_window',
    what: 'Ventana consultada (hc_video_playback_urls)',
    state: raw === null ? 'unknown' : 'ok',
    now: raw === null ? 'no se pudo leer' : `${begin} → ${end}`,
    means:
      'El gateway solo responde a ventanas ordenadas (beginTime antes que endTime) y con el id de cámara del gateway.',
    where: 'No aplica: es la petición, no un ajuste.',
    fix: null,
    cannotFix: 'Es la ventana que pediste: si está mal, corrígela y vuelve a preguntar.',
  });

  checks.push({
    id: 'recorded_segments',
    what: 'Tramos grabados en la ventana (list)',
    state: raw === null || list === null ? 'unknown' : list.length > 0 ? 'ok' : 'warn',
    now:
      raw === null
        ? 'no se pudo leer'
        : list === null
          ? 'la respuesta no trae list'
          : list.length > 0
            ? `${list.length} tramo(s)`
            : 'list vacío: no prueba que no haya grabación',
    means:
      'Que no traiga list[] no significa "sin grabación": el gateway puede no enumerar los tramos aunque el grabador los tenga.',
    where: 'No aplica: es un dato del gateway.',
    fix: null,
    cannotFix:
      'Si la ventana es correcta y sigue vacía, confirma en el grabador (hd_video_search, que sí lee el equipo).',
  });

  checks.push({
    id: 'recorded_url',
    what: 'URL de playback (url / recordLocation)',
    state: raw === null ? 'unknown' : hasUrl && (list === null || list.length === 0) ? 'warn' : 'ok',
    now:
      raw === null
        ? 'no se pudo leer'
        : `${hasUrl ? 'hay URL' : 'no hay URL'}${recordLocation !== null ? `; recordLocation ${recordLocation}` : ''}`,
    means:
      'El m3u8 de lo GRABADO da 404 en esta instalación (medido) y el gateway devuelve la misma URL para ventanas distintas: nunca la tomes como prueba de que existe.',
    where: 'No aplica: es una URL del media server.',
    fix: null,
    cannotFix:
      'Es un defecto del gateway, no de la tool: la descarga on-prem (hc_video_download) sí funciona con los tramos reales.',
  });

  const nextSteps: string[] = [];
  if (list && list.length > 0)
    nextSteps.push(
      'Para descargar un tramo: hc_video_download con la url y authentication de la tool (ventana de 60 s como máximo; para más, hc_video_download_stitch).',
    );
  if (recordLocation === 1)
    nextSteps.push('recordLocation 1 no impide la descarga on-prem: no lo leas como "no se puede descargar".');
  nextSteps.push(
    'Si no hay grabación y debería haberla, el plan se empuja desde el portal: hca_write {action:"record_sync", cameraElementIds:[…]} (Bumblebee).',
  );

  return assemble('grabacion', 'Grabación de una cámara', checks, degraded, nextSteps, {
    sinDatos: raw === null,
    sinDatosText: 'No se pudo consultar el playback: mira `degraded` para ver qué falló.',
    blocked: (n, l) => `La grabación no funciona por ${n} cosa(s): ${l}.`,
    okSummary: 'Hay tramos grabados en la ventana consultada.',
  });
}

export async function guideEventos(read: GuideReader, opts: GuideOpts = {}): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];
  const load = makeLoad(read, degraded);
  const types = opt(opts.eventTypes);
  const begin = opt(opts.beginTime);
  const end = opt(opts.endTime);
  const id = opt(opts.cameraIndexCode);
  const missing = [types ? null : 'eventTypes', begin ? null : 'beginTime', end ? null : 'endTime'].filter(
    (x): x is string => !!x,
  );

  if (missing.length > 0)
    return assemble(
      'eventos',
      'Eventos del sitio',
      checks,
      degraded,
      [`Falta ${missing.join(', ')}: hc_event_search exige los códigos de evento y la ventana; sin ellos no busca nada.`],
      {
        sinDatos: true,
        sinDatosText: `Sin ${missing.join(', ')} no hay nada que buscar.`,
        blocked: (n, list) => `La búsqueda de eventos no funciona por ${n} cosa(s): ${list}.`,
        okSummary: 'Hay eventos para los códigos y la ventana consultados.',
      },
    );

  const args: Record<string, unknown> = {
    eventTypes: types as string,
    srcType: 'camera',
    startTime: begin as string,
    endTime: end as string,
    pageNo: 1,
    pageSize: 20,
  };
  if (id) args.srcIndexs = id;
  const raw = await load('hc_event_search', args);
  const data = raw === null ? null : objOrNull(raw);
  const total = data ? num(data.total) : null;

  checks.push({
    id: 'event_filter',
    what: 'Filtro consultado (eventTypes / ventana)',
    state: 'ok',
    now: `códigos ${types}; ventana ${begin} → ${end}; fuente: ${id ? 'una cámara' : 'todas las cámaras'}`,
    means:
      'El filtro de tipos es explícito: si consultas un código que no existe, el gateway responde 0 y parece que no pasó nada.',
    where: 'No aplica: es la petición.',
    fix: null,
    cannotFix: 'Es el filtro que pediste: si quieres otro código, dilo y se consulta.',
  });

  checks.push({
    id: 'events_found',
    what: 'Eventos encontrados (total)',
    state: raw === null || total === null ? 'unknown' : total > 0 ? 'ok' : 'warn',
    now: raw === null ? 'no se pudo leer' : total === null ? 'sin total' : `${total} evento(s)`,
    means: 'Cero resultados NO prueba que no pasara nada: solo dice que ese código no aparece en esa ventana.',
    where: 'No aplica: es un dato del gateway.',
    fix: null,
    cannotFix:
      'Es un histórico, no un ajuste. Para recibir eventos en vivo: hc_event_subscribe y luego hc_event_unsubscribe.',
  });

  const nextSteps: string[] = [];
  if (total === 0)
    nextSteps.push('Prueba con otro código de evento o una ventana más ancha: el filtro es explícito y 0 no significa "no hubo nada".');
  nextSteps.push(
    'Para recibir eventos en vivo: hc_event_subscribe y, al terminar, hc_event_unsubscribe (el gateway sigue empujando si no lo cierras).',
  );

  return assemble('eventos', 'Eventos del sitio', checks, degraded, nextSteps, {
    sinDatos: raw === null,
    sinDatosText: 'No se pudo buscar eventos: mira `degraded` para ver qué falló.',
    blocked: (n, list) => `La búsqueda de eventos no funciona por ${n} cosa(s): ${list}.`,
    okSummary: 'Hay eventos para los códigos y la ventana consultados.',
  });
}

export async function guideMatricula(read: GuideReader, opts: GuideOpts = {}): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];
  const load = makeLoad(read, degraded);
  const plate = opt(opts.vehiclePlate);

  const raw = await load('hc_vehicle_group_list', { pageNo: 1, pageSize: 100 });
  const groups =
    raw === null
      ? null
      : (Array.isArray(raw) ? arr(raw) : arr(objOrNull(raw)?.rows))
          .map(objOrNull)
          .filter((x): x is Record<string, unknown> => x !== null);

  checks.push({
    id: 'vehicle_groups',
    what: 'Grupos de vehículos configurados (hc_vehicle_group_list)',
    state: groups === null ? 'unknown' : groups.length === 0 ? 'fail' : 'ok',
    now: groups === null ? 'no se pudo leer' : `${groups.length} grupo(s)`,
    means:
      'hc_vehicle_search exige un vehicleGroupIndexCode: sin ningún grupo, el gateway no puede buscar ninguna matrícula.',
    where: 'No aplica: se gestiona en la UI del módulo de vehículos (el id exacto de la sección no está medido).',
    fix: null,
    cannotFix: 'Crear un grupo de vehículos se hace en la UI: no hay tool curada para crearlo.',
  });

  checks.push({
    id: 'plate_search',
    what: 'Búsqueda de la matrícula (hc_vehicle_search)',
    state:
      groups === null
        ? 'unknown'
        : groups.length === 0
          ? 'unknown'
          : plate === null
            ? 'unknown'
            : 'ok',
    now:
      groups === null
        ? 'no se pudo leer'
        : groups.length === 0
          ? 'sin grupos: la búsqueda no puede ejecutarse'
          : plate === null
            ? 'falta vehiclePlate'
            : 'se puede buscar la matrícula que diste (no se muestra aquí)',
    means: 'La búsqueda necesita grupo, matrícula y ventana; sin grupo el gateway la rechaza.',
    where: 'No aplica: es una consulta.',
    fix: null,
    cannotFix: 'Es una consulta, no un ajuste: no hay nada que arreglar.',
  });

  const nextSteps: string[] = [];
  if (groups && groups.length > 0)
    nextSteps.push('Para buscarla: hc_vehicle_search {vehicleGroupIndexCode: <id del grupo>, vehiclePlate, startTime, endTime}.');
  if (groups && groups.length === 0)
    nextSteps.push('Crea un grupo de vehículos en la UI y da de alta la matrícula: sin eso el gateway no la encuentra.');
  nextSteps.push('La lista negra y los parkings se consultan con hc_acs_vehicles (blocklist usa pageIndex/pageSize).');

  return assemble('matricula', 'Matrículas y grupos de vehículos', checks, degraded, nextSteps, {
    sinDatos: raw === null,
    sinDatosText: 'No se pudieron leer los grupos de vehículos: mira `degraded` para ver qué falló.',
    blocked: (n, list) => `Las matrículas no funcionan por ${n} cosa(s): ${list}.`,
    okSummary: 'Hay grupos de vehículos y la matrícula se puede buscar.',
  });
}

export async function guide(
  topic: GuideTopic,
  read: GuideReader,
  loadBaseline: () => BaselineInfo | null = readBaseline,
  opts: GuideOpts = {},
): Promise<Guide> {
  if (topic === 'salud') return guideSalud(read, loadBaseline);
  if (topic === 'puerta') return guidePuerta(read);
  if (topic === 'canal') return guideCanal(read, loadBaseline);
  if (topic === 'directo') return guideDirecto(read, opts);
  if (topic === 'grabacion') return guideGrabacion(read, opts);
  if (topic === 'eventos') return guideEventos(read, opts);
  if (topic === 'matricula') return guideMatricula(read, opts);
  throw new Error(`guide: unknown topic ${topic}`);
}
