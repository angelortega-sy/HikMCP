// Guided diagnosis: "why does X not work" in installer language.
//
// `hca_system {what:"guia", topic:"wan"}` reads the settings that decide whether
// the platform is reachable from the Internet, translates them (repo rule: never
// a raw code alone), says what is missing, where it lives in the web client and
// whether hca_write can fix it. It never writes: every fix it prints is an
// hca_write call the user still has to confirm, and the dangerous ones still
// need their `CAMBIA <key>` phrase.
//
// Routes, wrappers and curated fields come from settings.ts, so the guide and the
// writer can never disagree about what is actually sendable.

import { SETTING_BY_KEY } from './settings.js';

export interface GuideDegraded {
  section: string;
  path: string;
  code: string | number;
  meaning: string;
}

export interface GuideRead {
  data?: unknown;
  degraded?: GuideDegraded;
}

/** Injected so the guide is unit-testable without a platform. */
export type GuideReader = (label: string, path: string, body?: unknown) => Promise<GuideRead>;

export type GuideState = 'ok' | 'fail' | 'warn' | 'unknown';

export interface GuideFix {
  tool: 'hca_write';
  args: Record<string, unknown>;
  needsPhrase?: string;
}

export interface GuideCheck {
  id: string;
  /** What this setting is, in words. */
  what: string;
  state: GuideState;
  /** Current value, already translated. */
  now: string;
  /** Why it matters for the symptom. */
  means: string;
  /** Where it lives in the web client. */
  where: string;
  fix?: GuideFix | null;
  cannotFix?: string;
}

export type GuideTopic =
  | 'wan'
  | 'ntp'
  | 'almacenamiento'
  | 'ha'
  | 'acceso'
  | 'openapi'
  | 'notificaciones'
  | 'multilogin';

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

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v)
    ? v
    : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))
      ? Number(v)
      : null;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const filled = (v: string | null): boolean => v !== null && v.trim() !== '';

/** `IPAddressList.IPAddress` is a string on one server and an array on another. */
const ipCount = (v: unknown): number => {
  if (typeof v === 'string') return v.trim() === '' ? 0 : 1;
  return arr(v).filter((x) => typeof x === 'string' && x.trim() !== '').length;
};

/** A fix is only offered for fields hca_write really curates. */
function settingFix(key: string, fields: Record<string, number | string | boolean>): GuideFix | null {
  const def = SETTING_BY_KEY.get(key);
  if (!def) return null;
  const curated = Object.keys(def.fields);
  if (Object.keys(fields).some((f) => !curated.includes(f))) return null;
  return {
    tool: 'hca_write',
    args: { action: 'setting_set', setting: key, fields, confirmed: true, dry_run: false },
    ...(def.danger ? { needsPhrase: def.danger.phrase } : {}),
  };
}

const GUIDE_NOTE =
  'Solo lectura: esta guía no cambia nada. Cada arreglo pasa por hca_write con confirmed:true y dry_run:false, y los peligrosos necesitan además su frase `CAMBIA <setting>`.';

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
      const call =
        f.args.action === 'setting_set'
          ? `hca_write {action:"setting_set", setting:"${String(f.args.setting)}", fields:${JSON.stringify(f.args.fields)}}`
          : `hca_write {${Object.entries(f.args)
              .map(([k, v]) => `${k}:${typeof v === 'string' ? `"${v}"` : JSON.stringify(v)}`)
              .join(', ')}}`;
      return `${c.what}: ${call}${f.needsPhrase ? ` — pide antes la frase "${f.needsPhrase}"` : ' — sin frase de peligro'}`;
    });
  const cannotDo = [...new Set(checks.map((c) => c.cannotFix).filter((x): x is string => !!x))];
  return { what: 'guia', topic, title, verdict, summary, checks, canDo, cannotDo, nextSteps, degraded, note: GUIDE_NOTE };
}

const WAN_UI = 'System → Network → WAN Access (esta sección no está en el mapa de hca_tour de esta versión)';

export async function guideWan(read: GuideReader): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];

  const load = async (key: string): Promise<Record<string, unknown> | null> => {
    const def = SETTING_BY_KEY.get(key);
    if (!def) throw new Error(`guide: setting ${key} is not registered`);
    const r = await read(key, def.route, {});
    if (r.degraded) {
      degraded.push(r.degraded);
      return null;
    }
    const body = rec(r.data);
    return rec(body[def.wrapper] ?? body);
  };

  const wan = await load('wan_access');
  const enable = wan ? num(wan.Enable) : null;
  const ip = wan ? str(wan.IPAddress) : null;
  const groups = wan ? arr(wan.WanPortGroupList) : [];

  checks.push({
    id: 'wan_enable',
    what: 'Interruptor de acceso desde Internet (WanAccess.Enable)',
    state: wan === null ? 'unknown' : enable === 1 ? 'ok' : enable === 0 ? 'fail' : 'unknown',
    now:
      wan === null
        ? 'no se pudo leer'
        : enable === 1
          ? 'activado'
          : enable === 0
            ? 'desactivado'
            : `valor no reconocido (${String(wan.Enable)})`,
    means:
      'Sin este interruptor la plataforma no acepta conexiones desde fuera de la red local: por eso un cliente remoto no llega, aunque el router esté bien.',
    where: WAN_UI,
    fix: enable === 0 ? settingFix('wan_access', { Enable: 1 }) : null,
  });

  checks.push({
    id: 'wan_ip',
    what: 'IP o dominio público (WanAccess.IPAddress)',
    state: wan === null ? 'unknown' : filled(ip) ? 'ok' : 'fail',
    now: wan === null ? 'no se pudo leer' : filled(ip) ? 'hay una dirección configurada (no se muestra aquí)' : 'vacía',
    means:
      'Es la dirección a la que se conecta el cliente remoto. Con el interruptor activo y sin dirección, la conexión no tiene destino.',
    where: WAN_UI,
    fix: null,
    cannotFix: 'IPAddress no es un campo curado de wan_access: hca_write solo puede cambiar Enable. Hay que ponerlo en la UI.',
  });

  checks.push({
    id: 'wan_ports',
    what: 'Grupos de puertos publicados (WanAccess.WanPortGroupList)',
    state: wan === null ? 'unknown' : groups.length > 0 ? 'ok' : 'warn',
    now: wan === null ? 'no se pudo leer' : `${groups.length} grupo(s) de puertos configurados`,
    means:
      'Son los puertos que el router tiene que redirigir al servidor. Si la lista está vacía o no coincide con el NAT, la conexión se queda a medias.',
    where: WAN_UI,
    fix: null,
    cannotFix: 'La lista se reenvía tal cual: hca_write no la modifica. El NAT se configura en el router.',
  });

  const acc = await load('access_type_config');
  const accessType = acc ? str(acc.AccessType) : null;
  const expired = acc ? num(acc.CretExpired) : null;
  const sslDomain = acc ? str(acc.SSLIPOrDomain) : null;
  const defaultIps = acc ? arr(acc.DefaultIPOrDomain) : [];

  checks.push({
    id: 'access_type',
    what: 'Cómo se sirve el portal (AccessTypeConfig)',
    state:
      acc === null
        ? 'unknown'
        : expired === 1
          ? 'fail'
          : filled(sslDomain) || defaultIps.length > 0
            ? 'ok'
            : 'warn',
    now:
      acc === null
        ? 'no se pudo leer'
        : [
            filled(accessType) ? `protocolo ${accessType}` : 'protocolo no informado',
            expired === 1 ? 'certificado caducado' : expired === 0 ? 'certificado vigente' : 'caducidad no informada',
            filled(sslDomain) ? 'dominio SSL configurado' : 'dominio SSL vacío',
            `${defaultIps.length} IP/dominio por defecto`,
          ].join('; '),
    means:
      'Con el certificado caducado o el portal servido por HTTP, el navegador remoto se queda en la advertencia de seguridad y parece que "no funciona".',
    where: 'System → Network → Access Type / Certificate (esta sección no está en el mapa de hca_tour de esta versión)',
    fix: null,
    cannotFix:
      'El certificado se renueva en la UI. hca_write solo puede tocar SecurityRequirement, SSLIPOrDomain y CretExpired, y cambiarlos puede dejar el portal inaccesible.',
  });

  const api = await load('openapi_settings');
  const apiEnable = api ? num(api.Enable) : null;
  const apiAddr = api ? str(api.Address) : null;
  const apiPort = api ? num(api.ManagerPort) : null;
  const loopback = apiAddr === '127.0.0.1' || apiAddr === 'localhost';

  checks.push({
    id: 'openapi',
    what: 'API OpenAPI (OpenAPISettings)',
    state: api === null ? 'unknown' : apiEnable === 0 ? 'warn' : loopback ? 'warn' : 'ok',
    now:
      api === null
        ? 'no se pudo leer'
        : [
            apiEnable === 1 ? 'activa' : apiEnable === 0 ? 'desactivada' : 'estado no informado',
            filled(apiAddr) ? `escucha en ${apiAddr}${apiPort !== null ? `:${apiPort}` : ''}` : 'sin dirección',
            loopback ? 'solo local (loopback)' : 'accesible desde la red',
          ].join('; '),
    means:
      'Si la API está activa pero escucha solo en 127.0.0.1, una integración remota no llega: hay que publicarla o entrar por VPN.',
    where: 'System → Integration → OpenAPI',
    fix: apiEnable === 0 ? settingFix('openapi_settings', { Enable: 1 }) : null,
    cannotFix:
      'Cambiar Address o ManagerPort es un campo curado pero peligroso (puede dejar la API inaccesible): pídelo explícitamente si lo necesitas.',
  });

  const isup = await load('isup_access_type');
  checks.push({
    id: 'isup',
    what: 'Acceso de equipos por ISUP (ISUPAccessType)',
    state: isup === null ? 'unknown' : 'ok',
    now:
      isup === null
        ? 'no se pudo leer'
        : `tipo ${num(isup.Type) ?? 'no informado'} (sin traducción medida); soportado: ${num(isup.IsSupport) === 1 ? 'sí' : 'no'}`,
    means:
      'Es la vía por la que los equipos remotos se conectan a la plataforma. Si el tipo no es el correcto, los equipos de fuera no aparecen.',
    where: 'System → Network → ISUP Access Type',
    fix: null,
    cannotFix: 'Type es un campo curado, pero su significado no está medido: la guía no propone ningún valor.',
  });

  checks.push({
    id: 'lan_ports',
    what: 'Puertos internos del servidor (PortChange → InteralPortInformation)',
    state: 'unknown',
    now: 'no se puede leer',
    means:
      'Son los puertos internos (nginx, gestor) que el WAN publica. Si el NAT apunta a un puerto distinto del interno, la conexión no entra.',
    where: 'System → Network → Ports',
    fix: null,
    cannotFix:
      'La ruta responde 217 a MT=GET: solo acepta un GET HTTP real, que el cliente Bumblebee de HikMCP no puede enviar. Hay que mirarlo en la UI.',
  });

  const nextSteps: string[] = [];
  if (enable === 0) nextSteps.push('Activar el interruptor de acceso WAN (puedo hacerlo yo si me confirmas la frase).');
  if (wan !== null && !filled(ip)) nextSteps.push('Poner la IP o el dominio público en la UI: hca_write no puede escribirlo.');
  nextSteps.push('Comprobar que el NAT del router redirige los puertos de WanPortGroupList a los puertos internos del servidor (no legibles desde aquí).');
  nextSteps.push('Probar desde fuera con la IP/dominio y el puerto, y con el certificado vigente.');

  return assemble('wan', 'Acceso remoto (WAN)', checks, degraded, nextSteps, {
    sinDatos: wan === null,
    sinDatosText: 'No se pudo leer la configuración de WAN: mira `degraded` para ver qué ruta falló.',
    blocked: (n, list) => `El acceso desde Internet está bloqueado por ${n} ajuste(s): ${list}.`,
    okSummary: 'Todo lo que se puede leer desde aquí está correcto. Ojo: los puertos internos no se pueden leer.',
  });
}

const NTP_PATH = 'Platform/V0/SystemConfig/NTPSettings';
const NTP_UI =
  'System → Time Settings (s_menu_platform_system_time_settings, nameKey hcp_system_net_sync). En esta instalación el módulo System no está en la navegación: hay que añadirlo en Menu Settings.';

export async function guideNtp(read: GuideReader): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];
  const r = await read('ntp', NTP_PATH, {});
  if (r.degraded) degraded.push(r.degraded);
  const ntp = r.degraded ? null : rec(rec(r.data).NTPSettings ?? r.data);

  const enabled = ntp ? num(ntp.Enable) : null;
  const server = ntp ? str(ntp.NTPServerAddress) : null;
  const port = ntp ? num(ntp.NTPServerPort) : null;
  const interval = ntp ? num(ntp.SynchronizationIntervaTime) : null;
  const toDevices = ntp ? num(ntp.LocalSyncToAllManagerDevice) : null;
  const mode = ntp ? num(ntp.TimeSyncMode) : null;
  const zone = ntp ? str(ntp.CurrentTimeZone) : null;
  const local = ntp ? str(ntp.LocalTime) : null;

  const ntpFix = (args: Record<string, unknown>): GuideFix => ({
    tool: 'hca_write',
    args: { action: 'ntp_update', ...args, confirmed: true, dry_run: false },
  });

  checks.push({
    id: 'ntp_enabled',
    what: 'Sincronización horaria activada (NTPSettings.Enable)',
    state: ntp === null ? 'unknown' : enabled === 1 ? 'ok' : enabled === 0 ? 'fail' : 'unknown',
    now:
      ntp === null
        ? 'no se pudo leer'
        : enabled === 1
          ? 'activada'
          : enabled === 0
            ? 'desactivada'
            : `valor no reconocido (${String(ntp.Enable)})`,
    means:
      'Con el NTP apagado la hora de la plataforma deriva sola: las alarmas y las grabaciones quedan desfasadas y las búsquedas por hora fallan.',
    where: NTP_UI,
    fix: enabled === 0 ? ntpFix({ ntpEnable: true }) : null,
  });

  checks.push({
    id: 'ntp_server',
    what: 'Servidor NTP (NTPSettings.NTPServerAddress)',
    state: ntp === null ? 'unknown' : filled(server) ? 'ok' : 'fail',
    now: ntp === null ? 'no se pudo leer' : filled(server) ? `configurado (puerto ${port ?? 'no informado'})` : 'vacío',
    means:
      'Es el reloj de referencia. Activo y sin servidor, la plataforma no sincroniza con nadie: la hora se queda a la deriva.',
    where: NTP_UI,
    fix: null,
    cannotFix:
      'hca_write sí puede escribir ntpServerAddress, pero hace falta saber la dirección: dime cuál y la envío con ntp_update.',
  });

  checks.push({
    id: 'ntp_interval',
    what: 'Intervalo de sincronización (NTPSettings.SynchronizationIntervaTime)',
    state: ntp === null || interval === null ? 'unknown' : interval < 5 || interval > 1440 ? 'warn' : 'ok',
    now: ntp === null || interval === null ? 'no se pudo leer' : `${interval} minuto(s)`,
    means: 'Un intervalo enorme (o cero) deja que la deriva se acumule; lo normal es 60 minutos.',
    where: NTP_UI,
    fix: interval !== null && (interval < 5 || interval > 1440) ? ntpFix({ ntpSyncIntervalMinutes: 60 }) : null,
  });

  checks.push({
    id: 'ntp_devices',
    what: 'Sincronizar la hora de los equipos (NTPSettings.LocalSyncToAllManagerDevice)',
    state: ntp === null ? 'unknown' : toDevices === 1 ? 'ok' : toDevices === 0 ? 'warn' : 'unknown',
    now: ntp === null ? 'no se pudo leer' : toDevices === 1 ? 'sí' : toDevices === 0 ? 'no' : 'no informado',
    means:
      'Si está apagado, NVR y cámaras llevan su propio reloj: sus marcas de tiempo no cuadran con las de HikCentral y una búsqueda por hora devuelve huecos.',
    where: NTP_UI,
    fix: toDevices === 0 ? ntpFix({ ntpLocalSyncToAllDevices: true }) : null,
  });

  checks.push({
    id: 'ntp_mode',
    what: 'Modo de sincronización (NTPSettings.TimeSyncMode)',
    state: 'ok',
    now: ntp === null ? 'no se pudo leer' : `modo ${mode ?? 'no informado'} (sin traducción medida)`,
    means: 'El modo decide de dónde sale la hora. Su significado no está medido, así que la guía no lo interpreta.',
    where: NTP_UI,
    fix: null,
    cannotFix:
      'ntp_update nunca toca TimeSyncMode (enum sin documentar): si el modo no es el correcto, hay que cambiarlo en la UI.',
  });

  checks.push({
    id: 'ntp_clock',
    what: 'Zona horaria y hora actual de la plataforma',
    state: ntp === null ? 'unknown' : filled(zone) && filled(local) ? 'ok' : 'warn',
    now:
      ntp === null
        ? 'no se pudo leer'
        : `zona ${zone ?? 'no informada'}; hora de la plataforma ${local ?? 'no informada'}`,
    means:
      'Es la hora autoritativa: Artemis y Bumblebee construyen sus tiempos con este offset. Si la zona no es la del sitio, todo queda desplazado.',
    where: NTP_UI,
    fix: null,
    cannotFix: 'La zona horaria no es un campo de ntp_update: se cambia en la UI.',
  });

  const nextSteps: string[] = [];
  if (enabled === 0) nextSteps.push('Activar la sincronización horaria (puedo hacerlo yo).');
  if (ntp !== null && !filled(server))
    nextSteps.push('Dime la dirección del servidor NTP y la escribo con hca_write {action:"ntp_update", ntpServerAddress:"…", ntpServerPort:123}.');
  if (toDevices === 0) nextSteps.push('Activar la sincronización hacia los equipos (puedo hacerlo yo).');
  nextSteps.push('Comprobar en la UI que el modo de sincronización es NTP: ntp_update no lo cambia.');

  return assemble('ntp', 'Hora de la plataforma (NTP)', checks, degraded, nextSteps, {
    sinDatos: ntp === null,
    sinDatosText: 'No se pudo leer la configuración de NTP: mira `degraded` para ver qué ruta falló.',
    blocked: (n, list) => `La hora de la plataforma no se sincroniza por ${n} ajuste(s): ${list}.`,
    okSummary: 'La hora está configurada y se puede leer desde aquí. Ojo: el modo de sincronización no está traducido.',
  });
}

const PIC_INFO_PATH = 'Platform/V0/SystemConfig/Storage/PictureDiskInfo';
const BUCKETS_PATH = 'Platform/V1/SystemConfig/Storage/LocalStorageBucket';
const STORAGE_UI =
  'System → Server → Local Storage (s_menu_platform_system_server_local_storage). En esta instalación el módulo System no está en la navegación: hay que añadirlo en Menu Settings.';

export async function guideAlmacenamiento(read: GuideReader): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];

  const loadSetting = async (key: string): Promise<Record<string, unknown> | null> => {
    const def = SETTING_BY_KEY.get(key);
    if (!def) throw new Error(`guide: setting ${key} is not registered`);
    const r = await read(key, def.route, {});
    if (r.degraded) {
      degraded.push(r.degraded);
      return null;
    }
    const body = rec(r.data);
    return rec(body[def.wrapper] ?? body);
  };
  const loadRaw = async (label: string, path: string): Promise<Record<string, unknown> | null> => {
    const r = await read(label, path, {});
    if (r.degraded) {
      degraded.push(r.degraded);
      return null;
    }
    return rec(r.data);
  };

  const object = await loadSetting('object_disk_config');
  const picture = await loadSetting('picture_disk_config');
  const cloud = await loadSetting('local_cloud_storage');
  const info = await loadRaw('pictureDiskInfo', PIC_INFO_PATH);
  const buckets = await loadRaw('localStorageBucket', BUCKETS_PATH);

  const objEnable = object ? num(object.Enable) : null;
  const objLimit = object ? num(object.LimitSpace) : null;
  const objLimitOn = object ? num(object.EnableLimitSpace) : null;
  const objCover = object ? num(object.EnableCover) : null;

  checks.push({
    id: 'object_disk',
    what: 'Disco de ficheros (ObjectDiskConfig)',
    state: object === null ? 'unknown' : objEnable === 0 ? 'fail' : objCover === 0 && objLimitOn === 0 ? 'warn' : 'ok',
    now:
      object === null
        ? 'no se pudo leer'
        : [
            objEnable === 1 ? 'activado' : objEnable === 0 ? 'desactivado' : 'estado no informado',
            objLimitOn === 1 ? `límite ${objLimit ?? '?'} aplicado` : 'sin límite',
            objCover === 1 ? 'sobrescribe lo más antiguo' : 'no sobrescribe',
          ].join('; '),
    means:
      'Aquí van los ficheros de la plataforma. Desactivado, no se guarda nada; sin límite ni sobrescritura, el disco se llena y deja de escribir.',
    where: STORAGE_UI,
    fix:
      objEnable === 0
        ? settingFix('object_disk_config', { Enable: 1 })
        : objCover === 0 && objLimitOn === 0
          ? settingFix('object_disk_config', { EnableCover: 1 })
          : null,
  });

  const picLimit = picture ? num(picture.LimitSpace) : null;
  const picLimitOn = picture ? num(picture.EnableLimitSpace) : null;

  checks.push({
    id: 'picture_disk',
    what: 'Disco de imágenes (PictureDiskConfig)',
    state: picture === null ? 'unknown' : picLimitOn === 1 ? 'ok' : 'warn',
    now: picture === null ? 'no se pudo leer' : picLimitOn === 1 ? `límite ${picLimit ?? '?'} aplicado` : 'sin límite',
    means:
      'Las capturas y las imágenes de alarma se guardan aquí. Sin límite, la partición se llena y las capturas dejan de guardarse.',
    where: STORAGE_UI,
    fix: picLimitOn === 0 ? settingFix('picture_disk_config', { EnableLimitSpace: 1 }) : null,
  });

  const cloudEnable = cloud ? num(cloud.Enable) : null;

  checks.push({
    id: 'local_cloud',
    what: 'Almacenamiento en la nube local (LocalCloudStorageStatus)',
    state: cloud === null ? 'unknown' : cloudEnable === 1 ? 'ok' : 'warn',
    now: cloud === null ? 'no se pudo leer' : cloudEnable === 1 ? 'activado' : 'desactivado',
    means:
      'Es el pool que usa la plataforma para los ficheros compartidos. Desactivado, lo que depende de él falla aunque haya disco libre.',
    where: STORAGE_UI,
    fix: cloudEnable === 0 ? settingFix('local_cloud_storage', { Enable: 1 }) : null,
  });

  const disks = info === null ? [] : arr(rec(info.PictureDiskInfoList).PictureDiskInfo).map(rec);
  const anyFull = disks.some((d) => num(d.FreeSpace) === 0);
  const tight = disks.some((d) => {
    const f = num(d.FreeSpace);
    const t = num(d.TotalSpace);
    return f !== null && t !== null && t > 0 && f / t < 0.1;
  });

  checks.push({
    id: 'disk_space',
    what: 'Espacio libre en disco (PictureDiskInfo)',
    state: info === null ? 'unknown' : anyFull ? 'fail' : tight ? 'warn' : 'ok',
    now:
      info === null
        ? 'no se pudo leer'
        : disks.length === 0
          ? 'sin discos informados'
          : disks
              .map((d) => `${str(d.DiskPartition) ?? '?'} ${num(d.FreeSpace) ?? '?'}/${num(d.TotalSpace) ?? '?'} (tipo ${num(d.FreeSpaceType) ?? '?'})`)
              .join('; '),
    means:
      'Con el disco lleno la plataforma deja de grabar y la búsqueda no devuelve nada. El tipo de unidad no está traducido: se muestra tal cual.',
    where: STORAGE_UI,
    fix: null,
    cannotFix:
      'El espacio no se libera desde la API: hay que ampliar la partición o borrar datos en la UI. Activar la sobrescritura (arriba) sí puedo.',
  });

  const pools = buckets === null ? [] : arr(rec(buckets.LocalStorageBucket).BucketInfoList).map(rec);

  checks.push({
    id: 'storage_pools',
    what: 'Pools de almacenamiento (LocalStorageBucket)',
    state:
      buckets === null
        ? 'unknown'
        : pools.length === 0
          ? 'warn'
          : pools.some((p) => num(p.RemainingSize) === 0)
            ? 'fail'
            : 'ok',
    now:
      buckets === null
        ? 'no se pudo leer'
        : pools.length === 0
          ? 'sin pools'
          : pools
              .map((p) => `${str(p.Name) ?? '?'} ${num(p.RemainingSize) ?? '?'}/${num(p.Size) ?? '?'} (tipo ${num(p.SpaceType) ?? '?'})`)
              .join('; '),
    means:
      'Un pool sin espacio libre es la causa más común de "no graba" aunque la partición tenga sitio: la plataforma escribe en el pool, no en el disco suelto.',
    where: STORAGE_UI,
    fix: null,
    cannotFix:
      'El tamaño y el tipo de pool se gestionan en la UI: hca_write solo puede activar o desactivar el almacenamiento en la nube local.',
  });

  const nextSteps: string[] = [];
  if (objEnable === 0) nextSteps.push('Activar el disco de ficheros (puedo hacerlo yo).');
  if (objCover === 0 && objLimitOn === 0) nextSteps.push('Activar la sobrescritura del disco de ficheros para que no se llene (puedo hacerlo yo).');
  if (picLimitOn === 0) nextSteps.push('Poner límite al disco de imágenes (puedo hacerlo yo).');
  if (cloudEnable === 0) nextSteps.push('Activar el almacenamiento en la nube local (puedo hacerlo yo, con su frase).');
  if (anyFull || tight) nextSteps.push('Liberar espacio: ampliar la partición o borrar datos en la UI (la API no libera espacio).');
  nextSteps.push('Si el síntoma es "no graba", mirar también el plan de grabación de la cámara (hca_health) y el pool donde escribe.');

  return assemble('almacenamiento', 'Almacenamiento', checks, degraded, nextSteps, {
    sinDatos: object === null && picture === null && cloud === null && info === null && buckets === null,
    sinDatosText: 'No se pudo leer la configuración de almacenamiento: mira `degraded` para ver qué ruta falló.',
    blocked: (n, list) => `El almacenamiento está parado por ${n} ajuste(s): ${list}.`,
    okSummary: 'Todo lo que se puede leer del almacenamiento está correcto. Ojo: el tipo de unidad no está traducido.',
  });
}

const HOTSPARE_STATUS_PATH = 'Platform/V0/Status/SystemHotSpare';
const CLUSTER_NODES_PATH = 'Platform/V0/ResourceCluster/ClusterNodeManagement/ClusterNode';
const NVR_SPARE_PATH = 'BaseVideo/V0/HotSpare';
const HOTSPARE_UI =
  'System → Hot Spare (no está en el mapa de hca_tour de esta versión; el módulo System no está en la navegación de esta instalación)';
const CLUSTER_UI = 'Service Cluster (s_menu_platform_service_cluster, ruta /distribution/topologyGraph)';
const NVR_SPARE_UI = 'Device → NVR Hot Spare (no está en el mapa de hca_tour de esta versión)';

/**
 * Alta disponibilidad. Deliberately offers no fix: every curated field of
 * hot_spare_config (IsConfigured, HotStandbyType, Type) is meaningless without a
 * paired standby server, so flipping one from here would leave the platform
 * waiting for a node that does not exist. The guide explains, it does not push.
 */
export async function guideHa(read: GuideReader): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];

  const loadSetting = async (key: string): Promise<Record<string, unknown> | null> => {
    const def = SETTING_BY_KEY.get(key);
    if (!def) throw new Error(`guide: setting ${key} is not registered`);
    const r = await read(key, def.route, {});
    if (r.degraded) {
      degraded.push(r.degraded);
      return null;
    }
    const body = rec(r.data);
    return rec(body[def.wrapper] ?? body);
  };
  const loadRaw = async (label: string, path: string): Promise<Record<string, unknown> | null> => {
    const r = await read(label, path, {});
    if (r.degraded) {
      degraded.push(r.degraded);
      return null;
    }
    return rec(r.data);
  };
  const loadWrapped = async (label: string, path: string, wrapper: string): Promise<Record<string, unknown> | null> => {
    const body = await loadRaw(label, path);
    return body === null ? null : rec(body[wrapper] ?? body);
  };

  const cfg = await loadSetting('hot_spare_config');
  const status = await loadWrapped('hotSpareStatus', HOTSPARE_STATUS_PATH, 'SystemHotSpare');
  const nodes = await loadRaw('clusterNodes', CLUSTER_NODES_PATH);
  const nvr = await loadRaw('nvrHotSpare', NVR_SPARE_PATH);

  const configured = cfg ? num(cfg.IsConfigured) : null;
  const type = cfg ? num(cfg.Type) : null;
  const standby = cfg ? num(cfg.HotStandbyType) : null;
  const offsite = cfg ? rec(cfg.OffSiteHotStandby) : null;
  const prod = offsite ? rec(offsite.ProductionCenter) : {};
  const dr = offsite ? rec(offsite.DisasterRecoveryCenter) : {};
  const runType = offsite ? num(offsite.CurrentRunServerType) : null;

  checks.push({
    id: 'ha_configured',
    what: 'Clúster de repuesto configurado (SystemHotSpare.IsConfigured)',
    state: cfg === null ? 'unknown' : configured === 1 ? 'ok' : configured === 0 ? 'warn' : 'unknown',
    now:
      cfg === null
        ? 'no se pudo leer'
        : configured === 1
          ? 'configurado'
          : configured === 0
            ? 'sin configurar: un solo servidor, sin alta disponibilidad'
            : `valor no reconocido (${String(cfg.IsConfigured)})`,
    means:
      'Sin repuesto, si el servidor cae el sitio entero se queda sin servicio (portal, grabación y alarmas) hasta que vuelva.',
    where: HOTSPARE_UI,
    fix: null,
    cannotFix:
      'IsConfigured es un campo curado, pero activarlo sin el servidor de repuesto instalado y emparejado deja la plataforma esperando un nodo que no existe: se configura en la UI, con el asistente.',
  });

  checks.push({
    id: 'ha_type',
    what: 'Tipo de despliegue y de espera (Type / HotStandbyType)',
    state: cfg === null ? 'unknown' : 'ok',
    now:
      cfg === null
        ? 'no se pudo leer'
        : `despliegue tipo ${type ?? 'no informado'}; espera en caliente tipo ${standby ?? 'no informada'} (sin traducción medida)`,
    means: 'Deciden si el repuesto está en la misma sala o en otro sitio. Los valores no están traducidos: se muestran tal cual.',
    where: HOTSPARE_UI,
    fix: null,
    cannotFix: 'Cambiar el tipo sin el repuesto emparejado puede dejar el servicio inaccesible: hazlo en la UI.',
  });

  const missing = offsite
    ? [
        filled(str(offsite.VirtualIP)) ? null : 'IP virtual',
        filled(str(prod.VMSPrimaryServerIP)) ? null : 'servidor principal',
        filled(str(prod.VMSStandbyServerIP)) ? null : 'servidor de repuesto',
        filled(str(dr.VMSServerIP)) ? null : 'centro de recuperación',
      ].filter((x): x is string => x !== null)
    : [];

  checks.push({
    id: 'ha_offsite',
    what: 'Direcciones del centro de producción y de recuperación (OffSiteHotStandby)',
    state: cfg === null ? 'unknown' : configured === 0 ? 'ok' : missing.length === 0 ? 'ok' : 'warn',
    now:
      cfg === null
        ? 'no se pudo leer'
        : configured === 0
          ? 'no aplica: no hay clúster de repuesto configurado'
          : missing.length === 0
            ? 'las cuatro direcciones están configuradas (no se muestran aquí)'
            : `faltan: ${missing.join(', ')}${runType !== null ? `; servidor en marcha tipo ${runType} (sin traducción medida)` : ''}`,
    means:
      'Con el repuesto configurado pero sin direcciones, el failover no sabe a dónde ir y el servicio no se levanta solo.',
    where: HOTSPARE_UI,
    fix: null,
    cannotFix: 'Las direcciones del repuesto no son campos curados: se reenvían tal cual. Se ponen en la UI.',
  });

  const boot = status ? str(status.BootupTime) : null;
  const statusIps = status ? ipCount(rec(status.IPAddressList).IPAddress) : 0;
  const platName = status ? str(status.PlatName) : null;

  checks.push({
    id: 'ha_status',
    what: 'Estado en ejecución del repuesto (Status/SystemHotSpare)',
    state: status === null ? 'unknown' : filled(boot) ? 'ok' : 'warn',
    now:
      status === null
        ? 'no se pudo leer'
        : [
            filled(boot) ? `arrancó el ${boot}` : 'sin hora de arranque',
            `${statusIps} IP(s) informada(s)`,
            filled(platName) ? `plataforma ${platName}` : 'plataforma no informada',
          ].join('; '),
    means:
      'La hora de arranque delata un reinicio reciente: si el cliente se quejó de un corte, esta es la marca de cuándo fue.',
    where: HOTSPARE_UI,
    fix: null,
    cannotFix: 'Es un dato de estado: no se escribe.',
  });

  const nodeList = nodes === null ? [] : arr(rec(nodes.NodeList).ClusterNode).map(rec);
  const total = nodes === null ? null : (num(rec(nodes.NodeList).TotalNum) ?? nodeList.length);
  const broken = nodeList.filter((n) => {
    const e = num(rec(n.BaseInfo).AbnormalErrorCode);
    return e !== null && e !== 0;
  });
  const nodeInfo = (n: Record<string, unknown>): string => {
    const b = rec(n.BaseInfo);
    return `${str(b.Name) ?? 'sin nombre'} (estado ${num(b.NodeStatus) ?? 'no informado'} sin traducción medida, anomalía ${num(b.AbnormalErrorCode) ?? 'no informada'}, puerto ${num(b.Port) ?? '?'}, https ${num(b.ServiceHttpsPort) ?? '?'})`;
  };

  checks.push({
    id: 'ha_nodes',
    what: 'Nodos del clúster de servicios (ClusterNode)',
    state: nodes === null ? 'unknown' : broken.length > 0 ? 'fail' : total !== null && total <= 1 ? 'warn' : 'ok',
    now:
      nodes === null
        ? 'no se pudo leer'
        : nodeList.length === 0
          ? 'sin nodos informados'
          : `${total ?? nodeList.length} nodo(s): ${nodeList.map(nodeInfo).join('; ')}`,
    means:
      'Un solo nodo no tolera fallos; un nodo con anomalía distinta de 0 es un servicio degradado aunque el portal responda.',
    where: CLUSTER_UI,
    fix: null,
    cannotFix:
      'El clúster de servicios se gestiona en la UI: añadir nodos o reiniciarlos está fuera de hca_write (reiniciar está en el denylist).',
  });

  const nvrTotal = nvr === null ? null : num(rec(nvr.HotSpareList).TotalNum);

  checks.push({
    id: 'ha_nvr',
    what: 'Grabadores NVR en repuesto (BaseVideo HotSpare)',
    state: nvr === null ? 'unknown' : nvrTotal === null ? 'unknown' : nvrTotal === 0 ? 'warn' : 'ok',
    now: nvr === null ? 'no se pudo leer' : `${nvrTotal ?? 'no informado'} grabador(es) en repuesto`,
    means: 'Sin un NVR de repuesto, la grabación se pierde mientras el grabador principal está caído o en mantenimiento.',
    where: NVR_SPARE_UI,
    fix: null,
    cannotFix: 'Los NVR de repuesto se añaden en la UI (DeviceResource NVRHotSpare): hca_write no tiene esa acción.',
  });

  const nextSteps: string[] = [];
  if (configured === 0)
    nextSteps.push(
      'Si el sitio necesita alta disponibilidad, configúrala en la UI con el asistente: hca_write no puede emparejar el servidor de repuesto.',
    );
  if (broken.length > 0) nextSteps.push('Mirar el nodo con anomalía en Service Cluster (/distribution/topologyGraph).');
  if (total !== null && total <= 1)
    nextSteps.push('Un solo nodo de servicio: cualquier caída deja el sitio sin portal. Valora un segundo nodo.');
  if (nvrTotal === 0)
    nextSteps.push('Si la grabación debe sobrevivir a la caída de un grabador, añade un NVR de repuesto en la UI.');
  nextSteps.push('Si hubo un corte, la hora de arranque del servidor dice cuándo se reinició.');

  return assemble('ha', 'Alta disponibilidad (hot spare)', checks, degraded, nextSteps, {
    sinDatos: cfg === null && status === null && nodes === null && nvr === null,
    sinDatosText: 'No se pudo leer la configuración de alta disponibilidad: mira `degraded` para ver qué ruta falló.',
    blocked: (n, list) => `La alta disponibilidad está rota por ${n} cosa(s): ${list}.`,
    okSummary: 'Lo que se puede leer de la alta disponibilidad está correcto.',
  });
}

// ---------------------------------------------------------------------------
// Shared loaders and helpers for the topics added after wan/ntp/almacenamiento/ha
// ---------------------------------------------------------------------------

function makeLoaders(read: GuideReader, degraded: GuideDegraded[]) {
  const setting = async (key: string): Promise<Record<string, unknown> | null> => {
    const def = SETTING_BY_KEY.get(key);
    if (!def) throw new Error(`guide: setting ${key} is not registered`);
    const r = await read(key, def.route, {});
    if (r.degraded) {
      degraded.push(r.degraded);
      return null;
    }
    const body = rec(r.data);
    return rec(body[def.wrapper] ?? body);
  };
  const route = async (label: string, path: string, wrapper?: string): Promise<Record<string, unknown> | null> => {
    const r = await read(label, path, {});
    if (r.degraded) {
      degraded.push(r.degraded);
      return null;
    }
    const body = rec(r.data);
    return wrapper ? rec(body[wrapper] ?? body) : body;
  };
  return { setting, route };
}

/** `2026-12-11T20:51:16Z , 2031-12-10T20:51:16Z` -> the instant it stops being valid. */
function validityEnd(v: unknown): number | null {
  const s = str(v);
  if (!filled(s)) return null;
  const parts = (s as string)
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '');
  const last = parts[parts.length - 1];
  if (!last) return null;
  const t = Date.parse(last);
  return Number.isFinite(t) ? t : null;
}

const daysFromNow = (t: number): number => Math.round((t - Date.now()) / 86_400_000);

/** Loopback and link-local addresses are not reachable from another machine. */
const isLocalOnly = (v: unknown): boolean => {
  const x = (str(v) ?? '').trim().toLowerCase();
  return x === '' || x === 'localhost' || x.startsWith('127.') || x === '::1' || x.startsWith('fe80:');
};

const certState = (end: number | null): GuideState =>
  end === null ? 'unknown' : end < Date.now() ? 'fail' : daysFromNow(end) < 30 ? 'warn' : 'ok';

const certNow = (end: number | null, label: string): string =>
  end === null
    ? 'caducidad no informada'
    : `${label} válido hasta ${new Date(end).toISOString().slice(0, 10)} (${daysFromNow(end)} día(s))`;

/** Measured: none of these sections is in the hca_tour map and System is not in the navigation. */
const SYSTEM_UI =
  'Módulo System del portal: ruta de menú no medida y, en esta instalación, el módulo no está en la navegación (se añade en Menu Settings)';

// ---------------------------------------------------------------------------
// acceso: how the portal is served and how devices reach it
// ---------------------------------------------------------------------------

export async function guideAcceso(read: GuideReader): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];
  const { setting, route } = makeLoaders(read, degraded);

  const acc = await setting('access_type_config');
  const certs = await route('certificates', 'Platform/V1/SystemConfig/Certificates');
  const isup = await setting('isup_access_type');
  const way = await setting('device_access_way');
  const onvif = await route('onvifConfig', 'Platform/V0/SystemConfig/OnvifConfig', 'OnvifConfig');

  const accessType = acc ? str(acc.AccessType) : null;
  const expiredFlag = acc ? num(acc.CretExpired) : null;
  const sslDomain = acc ? str(acc.SSLIPOrDomain) : null;
  const defaultIps = acc ? arr(acc.DefaultIPOrDomain).map(rec) : [];
  const serverEnd = acc ? validityEnd(acc.ServerValidityPeriod) : null;
  const rootEnd = acc ? validityEnd(acc.RootValidityPeriod) : null;
  const ownCert = acc ? num(acc.IsDefaultCert) : null;
  const certCount = certs ? num(certs.CertificateCount) : null;
  const reachable = defaultIps.filter((e) => !isLocalOnly(e.IPOrDomain));

  checks.push({
    id: 'portal_protocol',
    what: 'Protocolo con el que se sirve el portal (AccessTypeConfig.AccessType)',
    state: acc === null ? 'unknown' : accessType === 'https' ? 'ok' : accessType === 'http' ? 'fail' : 'unknown',
    now: acc === null ? 'no se pudo leer' : filled(accessType) ? `protocolo ${accessType}` : 'protocolo no informado',
    means: 'Servido por HTTP, el portal va sin cifrar: cualquier contraseña que se escriba viaja en claro por la red.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'AccessType no es un campo curado de access_type_config: se cambia en la UI.',
  });

  checks.push({
    id: 'cert_server',
    what: 'Certificado del servidor (AccessTypeConfig.ServerValidityPeriod)',
    state: acc === null ? 'unknown' : expiredFlag === 1 ? 'fail' : certState(serverEnd),
    now:
      acc === null
        ? 'no se pudo leer'
        : expiredFlag === 1
          ? 'el servidor marca el certificado como caducado'
          : certNow(serverEnd, 'certificado'),
    means: 'Con el certificado caducado el navegador corta la conexión y el portal parece caído aunque el servidor esté vivo.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'Los certificados se suben y se renuevan en la UI: hca_write no gestiona certificados.',
  });

  checks.push({
    id: 'cert_root',
    what: 'Certificado raíz (AccessTypeConfig.RootValidityPeriod)',
    state: acc === null ? 'unknown' : certState(rootEnd),
    now: acc === null ? 'no se pudo leer' : certNow(rootEnd, 'raíz'),
    means: 'Si la raíz caduca, todos los certificados que firma dejan de ser válidos a la vez.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'La cadena de certificados se gestiona en la UI.',
  });

  checks.push({
    id: 'cert_default',
    what: 'Certificado propio instalado (IsDefaultCert / Certificates)',
    state: acc === null ? 'unknown' : ownCert === 1 ? 'warn' : ownCert === 0 ? 'ok' : 'unknown',
    now:
      acc === null
        ? 'no se pudo leer'
        : [
            ownCert === 1
              ? 'usa el certificado autofirmado de fábrica'
              : ownCert === 0
                ? 'usa un certificado propio'
                : 'tipo de certificado no informado',
            certCount === null ? 'número de certificados no leído' : `${certCount} certificado(s) propio(s) instalado(s)`,
          ].join('; '),
    means:
      'Con el certificado de fábrica el navegador muestra una advertencia de seguridad en cada visita: muchos usuarios la leen como "la página está rota".',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'Instalar un certificado propio está en la UI y fuera de hca_write.',
  });

  checks.push({
    id: 'ssl_domain',
    what: 'Dominio asociado al HTTPS (AccessTypeConfig.SSLIPOrDomain)',
    state: acc === null ? 'unknown' : filled(sslDomain) ? 'ok' : 'warn',
    now: acc === null ? 'no se pudo leer' : filled(sslDomain) ? 'hay un dominio configurado (no se muestra aquí)' : 'vacío',
    means: 'Sin dominio no se puede emitir un certificado válido a nombre del sitio ni entrar por nombre.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix:
      'SSLIPOrDomain es un campo curado, pero hca_write no puede adivinar el dominio: dímelo y lo escribo, o ponlo en la UI.',
  });

  checks.push({
    id: 'default_ips',
    what: 'Direcciones por defecto del portal (AccessTypeConfig.DefaultIPOrDomain)',
    state: acc === null ? 'unknown' : reachable.length > 0 ? 'ok' : 'warn',
    now:
      acc === null
        ? 'no se pudo leer'
        : `${defaultIps.length} dirección(es) en total, ${reachable.length} alcanzable(s) desde otro equipo (no se muestran aquí)`,
    means: 'Si solo hay direcciones de loopback o link-local, el portal no se puede abrir desde otro ordenador de la red.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'La lista es de solo lectura y se reenvía tal cual: hca_write no la modifica.',
  });

  checks.push({
    id: 'isup_access',
    what: 'Tipo de acceso ISUP de los equipos (ISUPAccessType)',
    state: isup === null ? 'unknown' : 'ok',
    now:
      isup === null
        ? 'no se pudo leer'
        : `tipo ${num(isup.Type) ?? 'no informado'} (sin traducción medida); ISUP ${num(isup.IsSupport) === 1 ? 'soportado' : 'no soportado'}`,
    means: 'Es cómo se conectan los equipos por ISUP. Cambiarlo sin saber qué valor quiere el sitio puede dejarlos sin conexión.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix:
      'Type es un campo curado, pero no hay traducción medida de qué significa cada valor: no lo cambio a ciegas. Hazlo en la UI sabiéndolo.',
  });

  checks.push({
    id: 'device_access_way',
    what: 'Vía de acceso de los equipos (DeviceAccessWay)',
    state: way === null ? 'unknown' : 'ok',
    now: way === null ? 'no se pudo leer' : `tipo ${num(way.Type) ?? 'no informado'} (sin traducción medida)`,
    means: 'Define por qué vía se administran los equipos; un valor equivocado los deja inaccesibles aunque sigan grabando.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'Mismo caso que ISUP: el valor está curado pero su significado no está medido, así que no lo cambio a ciegas.',
  });

  checks.push({
    id: 'onvif',
    what: 'ONVIF (OnvifConfig)',
    state: onvif === null ? 'unknown' : 'ok',
    now: onvif === null ? 'no se pudo leer' : `soportado: ${num(onvif.IsSupport) === 1 ? 'sí' : 'no'}; no hay nada configurable por API`,
    means: 'Si el sitio usa cámaras ONVIF de terceros, este interruptor es el que las deja entrar.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'El registro solo informa de si se soporta: no hay campo escribible.',
  });

  const nextSteps: string[] = [];
  if (accessType === 'http')
    nextSteps.push('Pasar el portal a HTTPS en la UI: es lo primero que explica "me pide usuario y no entra" desde fuera.');
  if (serverEnd !== null && serverEnd < Date.now())
    nextSteps.push('Renovar el certificado del servidor: mientras esté caducado el navegador no deja pasar.');
  if (ownCert === 1)
    nextSteps.push('Si el sitio es de cliente final, instalar un certificado propio: la advertencia de seguridad es lo que ve el usuario.');
  if (!filled(sslDomain)) nextSteps.push('Si el acceso va a ser por nombre, asociar el dominio y emitir el certificado a ese nombre.');
  if (defaultIps.length > 0 && reachable.length === 0)
    nextSteps.push('El portal solo se anuncia en loopback: revisa la IP del servidor en la UI.');
  nextSteps.push('Los tipos de ISUP y de vía de acceso no tienen traducción medida: no los cambies sin saber qué valor quiere el sitio.');

  return assemble('acceso', 'Acceso al portal y a los equipos', checks, degraded, nextSteps, {
    sinDatos: acc === null && certs === null && isup === null && way === null && onvif === null,
    sinDatosText: 'No se pudo leer la configuración de acceso: mira `degraded` para ver qué ruta falló.',
    blocked: (n, list) => `El acceso al portal está roto por ${n} cosa(s): ${list}.`,
    okSummary: 'El portal se sirve por HTTPS con certificados vigentes y los equipos tienen vía de acceso configurada.',
  });
}

// ---------------------------------------------------------------------------
// openapi: the API and the integrations that depend on it
// ---------------------------------------------------------------------------

export async function guideOpenapi(read: GuideReader): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];
  const { setting, route } = makeLoaders(read, degraded);

  const api = await setting('openapi_settings');
  const third = await route('thirdParty', 'Integration/V0/ThirdParty/ThirdPartySettings', 'ThirdPartySettings');
  const apps = await route('applications', 'Platform/V1/SystemConfig/ApplicationConfig');

  const enable = api ? num(api.Enable) : null;
  const addr = api ? str(api.Address) : null;
  const port = api ? num(api.ManagerPort) : null;
  const partners = api ? str(api.PartnerUserIDs) : null;
  const apiNum = api ? num(rec(api.APIInfo).APINum) : null;
  const consumerNum = api ? num(rec(api.ConsumerInfo).ConsumerNum) : null;
  const loopback = addr === '127.0.0.1' || addr === 'localhost';
  const thirdEnable = third ? num(third.Enable) : null;
  const appList = apps ? arr(rec(apps.ApplicationList).Application).map(rec) : [];
  const visible = appList.filter((a) => num(a.View) === 1).length;
  const partnerIds = filled(partners)
    ? (partners as string)
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x !== '')
    : [];

  checks.push({
    id: 'openapi_enabled',
    what: 'API OpenAPI habilitada (OpenAPISettings.Enable)',
    state: api === null ? 'unknown' : enable === 1 ? 'ok' : enable === 0 ? 'fail' : 'unknown',
    now: api === null ? 'no se pudo leer' : enable === 1 ? 'activa' : enable === 0 ? 'desactivada' : 'estado no informado',
    means: 'Con la API apagada, ninguna integración externa (ni este MCP por la vía oficial) puede hablar con la plataforma.',
    where: SYSTEM_UI,
    fix: enable === 0 ? settingFix('openapi_settings', { Enable: 1 }) : null,
  });

  checks.push({
    id: 'openapi_address',
    what: 'Dirección en la que escucha la API (OpenAPISettings.Address)',
    state: api === null ? 'unknown' : !filled(addr) ? 'warn' : loopback ? 'warn' : 'ok',
    now:
      api === null
        ? 'no se pudo leer'
        : !filled(addr)
          ? 'sin dirección'
          : `${loopback ? 'solo local (loopback)' : 'accesible desde la red'}${port !== null ? `, puerto ${port}` : ''}`,
    means: 'Activa pero escuchando en 127.0.0.1, una integración remota no llega: hay que publicarla o entrar por VPN.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix:
      'Address es un campo curado, pero hca_write no puede adivinar la IP del servidor: dímela y la escribo, o ponla en la UI.',
  });

  checks.push({
    id: 'openapi_partners',
    what: 'Usuarios partner de la API (OpenAPISettings.PartnerUserIDs)',
    state: api === null ? 'unknown' : partnerIds.length > 0 ? 'ok' : 'warn',
    now: api === null ? 'no se pudo leer' : `${partnerIds.length} id(s) de usuario partner (no se muestran aquí)`,
    means: 'Sin usuarios partner, una aplicación externa no tiene con qué autenticarse: el error que ve el integrador es de permisos, no de red.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'PartnerUserIDs es un campo curado, pero el id lo tiene que dar el sitio: no lo invento.',
  });

  checks.push({
    id: 'openapi_counts',
    what: 'APIs y consumidores informados (APIInfo.APINum / ConsumerInfo.ConsumerNum)',
    state: 'unknown',
    now: api === null ? 'no se pudo leer' : `APINum ${apiNum ?? 'no informado'}; ConsumerNum ${consumerNum ?? 'no informado'} (sin traducción medida)`,
    means: 'El valor -1 aparece en la instalación medida; sin saber qué significa no se puede afirmar si la API está completa.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'Son campos de solo lectura que se reenvían tal cual.',
  });

  checks.push({
    id: 'third_party',
    what: 'Integración con terceros (ThirdPartySettings.Enable)',
    state: third === null ? 'unknown' : thirdEnable === 1 ? 'ok' : thirdEnable === 0 ? 'warn' : 'unknown',
    now: third === null ? 'no se pudo leer' : thirdEnable === 1 ? 'activada' : thirdEnable === 0 ? 'desactivada' : 'estado no informado',
    means: 'Si el sitio tiene que hablar con un sistema externo (ERP, control de accesos de terceros), este interruptor es el que lo permite.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'Esta ruta no está en la allowlist de hca_write: se activa en la UI.',
  });

  checks.push({
    id: 'applications',
    what: 'Aplicaciones visibles en el portal (ApplicationConfig)',
    state: apps === null ? 'unknown' : appList.length === 0 ? 'warn' : 'ok',
    now: apps === null ? 'no se pudo leer' : `${appList.length} aplicación(es) en la lista, ${visible} visible(s)`,
    means: 'Una aplicación que falta o no está visible explica que un módulo entero no aparezca en el menú del portal.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'La lista de aplicaciones se gestiona en la UI (y depende de la licencia).',
  });

  const nextSteps: string[] = [];
  if (enable === 0) nextSteps.push('Activar la API si alguna integración la necesita: mientras esté apagada el error será siempre el mismo.');
  if (loopback) nextSteps.push('La API solo escucha en local: publica la dirección del servidor o entra por VPN.');
  if (partnerIds.length === 0) nextSteps.push('Crear el usuario partner en la UI y asociarlo: sin él la integración falla con error de permisos.');
  if (thirdEnable === 0) nextSteps.push('Si el sitio debe integrarse con un sistema externo, activar la integración con terceros en la UI.');
  nextSteps.push('Los contadores de APIs y consumidores no tienen traducción medida: no los uses como prueba de que la API está completa.');

  return assemble('openapi', 'API e integraciones', checks, degraded, nextSteps, {
    sinDatos: api === null && third === null && apps === null,
    sinDatosText: 'No se pudo leer la configuración de la API: mira `degraded` para ver qué ruta falló.',
    blocked: (n, list) => `La API está bloqueada por ${n} cosa(s): ${list}.`,
    okSummary: 'La API está activa, accesible desde la red y con usuarios partner.',
  });
}

// ---------------------------------------------------------------------------
// notificaciones: why no e-mail ever arrives
// ---------------------------------------------------------------------------

export async function guideNotificaciones(read: GuideReader): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];
  const { setting, route } = makeLoaders(read, degraded);

  const mail = await route('emailSettings', 'Platform/V0/SystemConfig/Emails/EmailSettings', 'EmailSettings');
  const ssp = await setting('ssp_config');
  const sup = await setting('sup_config');

  const smtp = mail ? str(mail.SMTPAddress) : null;
  const sender = mail ? str(mail.SenderEmailAddress) : null;
  const port = mail ? num(mail.SMTPPort) : null;
  const encrypt = mail ? num(mail.EncryptMode) : null;
  const smtpOk = filled(smtp);

  checks.push({
    id: 'smtp_server',
    what: 'Servidor de correo saliente (EmailSettings.SMTPAddress)',
    state: mail === null ? 'unknown' : smtpOk ? 'ok' : 'fail',
    now: mail === null ? 'no se pudo leer' : smtpOk ? 'hay un servidor configurado (no se muestra aquí)' : 'vacío',
    means: 'Sin servidor SMTP la plataforma no puede enviar ningún correo: ni avisos de licencia ni alertas, por mucho que los actives.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix:
      'El servidor y las credenciales SMTP no son campos curados y el registro lleva usuario y contraseña: se configuran en la UI.',
  });

  checks.push({
    id: 'smtp_sender',
    what: 'Remitente (EmailSettings.SenderEmailAddress / SenderName)',
    state: mail === null ? 'unknown' : filled(sender) ? 'ok' : 'warn',
    now: mail === null ? 'no se pudo leer' : filled(sender) ? 'hay un remitente configurado (no se muestra aquí)' : 'vacío',
    means: 'Muchos servidores de destino rechazan el correo sin remitente válido, así que el aviso se pierde sin error visible.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'El remitente se configura en la UI junto con el servidor SMTP.',
  });

  checks.push({
    id: 'smtp_tls',
    what: 'Cifrado del correo saliente (EncryptMode / SMTPPort)',
    state: mail === null ? 'unknown' : encrypt === null ? 'unknown' : encrypt === 0 ? 'warn' : 'ok',
    now:
      mail === null
        ? 'no se pudo leer'
        : `modo de cifrado ${encrypt ?? 'no informado'}${port !== null ? `, puerto ${port}` : ''}`,
    means: 'Con el modo 0 el correo sale sin cifrar: muchos servidores modernos lo rechazan y el aviso nunca llega.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'El modo de cifrado y el puerto se cambian en la UI.',
  });

  const notice = (
    id: string,
    label: string,
    key: string,
    wrapper: string,
    rec2: Record<string, unknown> | null,
  ): GuideCheck => {
    const enable = rec2 ? num(rec2.Enable) : null;
    const days = rec2 ? num(rec2.AdvanceDays) : null;
    const recipients = rec2 ? str(rec2.RecipientList) : null;
    const hasRecipients = filled(recipients);
    const state: GuideState =
      rec2 === null ? 'unknown' : enable === 0 ? 'warn' : enable === 1 && !hasRecipients ? 'warn' : enable === 1 ? 'ok' : 'unknown';
    const fix = enable === 0 && smtpOk && hasRecipients ? settingFix(key, { Enable: 1 }) : null;
    return {
      id,
      what: `${label} (${wrapper})`,
      state,
      now:
        rec2 === null
          ? 'no se pudo leer'
          : [
              enable === 1 ? 'activado' : enable === 0 ? 'desactivado' : 'estado no informado',
              days !== null ? `${days} día(s) de antelación` : 'antelación no informada',
              hasRecipients ? 'con destinatarios' : 'sin destinatarios',
            ].join('; '),
      means: 'Es el aviso que llega por correo cuando se acerca una caducidad; apagado, el instalador se entera cuando ya ha pasado.',
      where: SYSTEM_UI,
      fix,
      cannotFix: fix
        ? undefined
        : !smtpOk
          ? 'Activar el aviso no sirve hasta que haya un servidor SMTP configurado.'
          : !hasRecipients
            ? 'Necesito las direcciones de destino reales: no las invento. Dímelas y las escribo.'
            : undefined,
    };
  };

  checks.push(notice('ssp_notice', 'Aviso por correo de SSP', 'ssp_config', 'SSPEmailNotification', ssp));
  checks.push(notice('sup_notice', 'Aviso por correo de SUP', 'sup_config', 'SUPEmailNotification', sup));

  const nextSteps: string[] = [];
  if (!smtpOk) nextSteps.push('Configurar el servidor SMTP en la UI: es lo que impide que salga cualquier correo.');
  if (mail !== null && !filled(sender)) nextSteps.push('Poner un remitente válido: sin él el servidor de destino suele rechazar el envío.');
  if (encrypt === 0) nextSteps.push('Activar el cifrado del correo saliente si el servidor de destino lo exige.');
  nextSteps.push('Con el SMTP funcionando, activar los avisos de SSP y SUP y poner los destinatarios.');

  return assemble('notificaciones', 'Avisos por correo', checks, degraded, nextSteps, {
    sinDatos: mail === null && ssp === null && sup === null,
    sinDatosText: 'No se pudo leer la configuración de correo: mira `degraded` para ver qué ruta falló.',
    blocked: (n, list) => `Ningún correo puede salir por ${n} cosa(s): ${list}.`,
    okSummary: 'El correo saliente está configurado y los avisos tienen destinatarios.',
  });
}

// ---------------------------------------------------------------------------
// multilogin: concurrent sessions and the session switches around them
// ---------------------------------------------------------------------------

/** rec() flattens "not an object" into `{}`, which is fine for reading fields and wrong for reporting. */
const objOrNull = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/**
 * Measured in the System bundle: the page label is "Concurrent Login", the
 * sidebar id and route are these, viewing needs SYSTEM.VIEW and the Save button
 * needs SYSTEM.MOD. hca_tour does not find the section in this installation.
 */
const CONCURRENT_LOGIN_UI =
  'System → Concurrent Login (id s_menu_platform_system_account_allopatric_login, ruta /system/allopatriclogin; ver pide SYSTEM.VIEW y guardar SYSTEM.MOD; en esta instalación hca_tour no la encuentra porque el módulo System no está en la navegación)';

const onOff = (v: number | null): string => (v === 1 ? 'sí' : v === 0 ? 'no' : 'no informado');

export async function guideMultilogin(read: GuideReader): Promise<Guide> {
  const degraded: GuideDegraded[] = [];
  const checks: GuideCheck[] = [];
  const { setting, route } = makeLoaders(read, degraded);

  const login = await setting('multi_login');
  const sec = await route('securitySetting', 'Platform/V0/Permission/SecuritySetting', 'SecuritySetting');

  const flag = login ? num(login.MultiLoginConfig) : null;
  const lock = sec ? objOrNull(sec.AccountLock) : null;
  const clientLock = sec ? objOrNull(sec.ClientLock) : null;
  const clientLogout = sec ? objOrNull(sec.ClientLogout) : null;
  const two = sec ? objOrNull(sec.SecondaryAuth) : null;
  const session = sec ? objOrNull(sec.SessionValidityTime) : null;

  const failCount = lock ? num(lock.FailCount) : null;
  const lockDuration = lock ? num(lock.Duration) : null;
  const clEnable = clientLock ? num(clientLock.Enable) : null;
  const clConfig = clientLock ? num(clientLock.Config) : null;
  const clDuration = clientLock ? num(clientLock.Duration) : null;
  const coEnable = clientLogout ? num(clientLogout.Enable) : null;
  const twoEnable = two ? num(two.Enable) : null;
  const webSession = session ? num(session.WebSessionValidityTime) : null;

  checks.push({
    id: 'concurrent_login',
    what: 'Inicio de sesión concurrente (MultiLoginConfig)',
    state: login === null ? 'unknown' : flag === 1 ? 'warn' : flag === 0 ? 'ok' : 'unknown',
    now:
      login === null
        ? 'no se pudo leer'
        : flag === 1
          ? 'activado (la casilla "Concurrent Login" está marcada)'
          : flag === 0
            ? 'desactivado'
            : `valor ${flag ?? 'no informado'} (sin traducción medida)`,
    means:
      'El propio portal lo describe así: "When it is enabled, the account might be compromised." Con el inicio de sesión concurrente la misma cuenta puede abrir sesión desde varios sitios a la vez, así que una contraseña robada no se nota.',
    where: CONCURRENT_LOGIN_UI,
    fix: flag === 1 ? settingFix('multi_login', { MultiLoginConfig: 0 }) : null,
    cannotFix:
      login === null
        ? 'No se pudo leer el ajuste: mira `degraded`.'
        : flag === 0
          ? 'No hay nada que arreglar: desactivado es el ajuste seguro. Si el sitio necesita sesiones simultáneas, se activa en la UI bajo tu responsabilidad.'
          : flag === 1
            ? undefined
            : 'El valor no es 0 ni 1: no propongo un cambio a ciegas.',
  });

  checks.push({
    id: 'account_lock',
    what: 'Bloqueo de cuenta por intentos fallidos (AccountLock)',
    state: sec === null || lock === null || failCount === null ? 'unknown' : 'ok',
    now:
      sec === null
        ? 'no se pudo leer'
        : failCount === null
          ? 'no informado'
          : `${failCount} fallo(s) antes de bloquear${lockDuration !== null ? `; ${lockDuration} de bloqueo (unidad no medida)` : ''}`,
    means:
      'Es el número de fallos que aguanta una cuenta antes de bloquearse: cuanto más alto, más margen deja a una prueba de contraseñas.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'FailCount y Duration no son campos curados: se cambian en la UI.',
  });

  checks.push({
    id: 'client_lock',
    what: 'Bloqueo del cliente (ClientLock)',
    state: sec === null || clientLock === null || clEnable === null ? 'unknown' : 'ok',
    now:
      sec === null
        ? 'no se pudo leer'
        : clientLock === null
          ? 'el registro no trae el objeto (otro firmware puede devolver un número)'
          : `activado: ${onOff(clEnable)}; config ${clConfig ?? 'no informada'} (sin traducción medida); duración ${clDuration ?? 'no informada'} (unidad no medida)`,
    means:
      'Ajuste de bloqueo del cliente web. El nombre es del fabricante y su efecto exacto no está medido, así que solo se muestran los valores.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'No es un campo curado: se cambia en la UI.',
  });

  checks.push({
    id: 'client_logout',
    what: 'Cierre de sesión del cliente (ClientLogout)',
    state: sec === null || clientLogout === null || coEnable === null ? 'unknown' : 'ok',
    now:
      sec === null
        ? 'no se pudo leer'
        : clientLogout === null
          ? 'el registro no trae el objeto (otro firmware puede devolver un número)'
          : `activado: ${onOff(coEnable)}`,
    means: 'Ajuste de cierre de sesión del cliente web; el nombre es del fabricante y su efecto no está medido.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'No es un campo curado: se cambia en la UI.',
  });

  checks.push({
    id: 'secondary_auth',
    what: 'Verificación secundaria al iniciar sesión (SecondaryAuth)',
    state: sec === null || two === null || twoEnable === null ? 'unknown' : twoEnable === 0 ? 'warn' : 'ok',
    now:
      sec === null
        ? 'no se pudo leer'
        : two === null
          ? 'el registro no trae el objeto'
          : twoEnable === 0
            ? 'desactivada'
            : twoEnable === 1
              ? 'activada'
              : 'estado no informado',
    means:
      'Con ella el portal pide una segunda comprobación al entrar. Hay una ruta medida que la valida (POST Platform/V1/Permission/Security/CheckSecondaryAuthUser), pero no existe ninguna lectura ni escritura curada de este interruptor.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'No es un campo curado y la ruta que la valida es una comprobación, no una lectura: se activa en la UI.',
  });

  checks.push({
    id: 'session_validity',
    what: 'Caducidad de la sesión web (SessionValidityTime.WebSessionValidityTime)',
    state: sec === null || session === null || webSession === null ? 'unknown' : 'ok',
    now:
      sec === null
        ? 'no se pudo leer'
        : webSession === null
          ? 'no informada'
          : `${webSession} (unidad no medida)`,
    means: 'Tiempo de vida de la sesión del portal. La unidad no está medida, así que el número se muestra tal cual.',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'No es un campo curado: se cambia en la UI.',
  });

  checks.push({
    id: 'password_policy',
    what: 'Política de contraseñas (PasswordStrength / PasswordExpiry / PasswordExpiryRemind)',
    state: 'unknown',
    now: 'no se puede leer',
    means:
      'El cliente Bumblebee de este MCP redacta cualquier clave que contenga "password" (redactBb en packages/shared/src/bbClient.ts), así que la fuerza, la caducidad y el aviso llegan como "***".',
    where: SYSTEM_UI,
    fix: null,
    cannotFix: 'No hay ningún campo curado de contraseña y el registro llega redactado: se revisa en la UI.',
  });

  const nextSteps: string[] = [];
  if (flag === 1)
    nextSteps.push(
      'Si el sitio no necesita sesiones simultáneas, desactiva el inicio de sesión concurrente: la llamada está en canDo.',
    );
  if (twoEnable === 0)
    nextSteps.push('Valora activar la verificación secundaria en la UI: hoy no hay segunda comprobación al entrar.');
  nextSteps.push(
    'El bloqueo de cuenta, el del cliente y la caducidad de sesión se muestran pero no se pueden cambiar desde aquí: se ajustan en la UI.',
  );

  return assemble('multilogin', 'Inicio de sesión concurrente y sesión', checks, degraded, nextSteps, {
    sinDatos: login === null && sec === null,
    sinDatosText: 'No se pudo leer la configuración de inicio de sesión: mira `degraded` para ver qué ruta falló.',
    blocked: (n, list) => `El inicio de sesión está roto por ${n} cosa(s): ${list}.`,
    okSummary: 'El inicio de sesión concurrente está desactivado y los ajustes de sesión se pueden leer.',
  });
}

export async function guide(topic: GuideTopic, read: GuideReader): Promise<Guide> {
  if (topic === 'wan') return guideWan(read);
  if (topic === 'ntp') return guideNtp(read);
  if (topic === 'almacenamiento') return guideAlmacenamiento(read);
  if (topic === 'ha') return guideHa(read);
  if (topic === 'acceso') return guideAcceso(read);
  if (topic === 'openapi') return guideOpenapi(read);
  if (topic === 'notificaciones') return guideNotificaciones(read);
  if (topic === 'multilogin') return guideMultilogin(read);
  throw new Error(`guide: unknown topic ${topic}`);
}
