// Curated settings hca_write may patch as read-modify-write.
//
// Provenance (2026-12-11, HikCentral Professional V3.1.0.0, lab):
//   * every route below answered code 0 to `MT=GET` and the record shape here is
//     the one the platform returned (measured through hca_bb_call);
//   * the verb comes from the web client bundle (`VSM Servers/Web Service/www`,
//     MFE System): the client sends HTTP POST with `?MT=<VERB>` for everything;
//   * the write body is `{<wrapper>: <whole record with the patched fields>}`,
//     the same read-modify-write contract NTPSettings follows, because the
//     server validates the whole record. MultiLogin is the exception: its GET is
//     flat (`{"MultiLoginConfig": n}`) and the write wraps the fields under
//     `SysRequest` (`readFlat`), which is what the web client sends.
// Every route below was sent once as a no-op on 2026-12-11 (the value it already
// had) and read back: all 22 answered code 0, 18 of them with the record
// identical. MultiLogin was accepted with a flat body but reset the value to -1,
// which is how the `SysRequest` wrapper was found (the value was restored
// afterwards); SystemProperties flipped `NameConfiged` 0->1 (benign, server
// side); HPCConfig and AccessTypeConfig came back with the same values in a
// different key order.
//
// Routes that answer 217 to `MT=GET` (GBConfig, DataBaseMode, NetworkingParam,
// PortChange, StreamSettings, ping, RDLogDebuggingMode, ManuallyTimeSync) are
// deliberately absent: without a readable record a read-modify-write cannot be
// built, and sending a record blind is not something a tool should do.
// Records that carry credentials (ActiveDirectory, EmailSettings) are absent too.

export type SettingFieldType = 'int' | 'bool' | 'string';

export interface SettingField {
  type: SettingFieldType;
  min?: number;
  max?: number;
  maxLen?: number;
  /** What the field means, for the error messages and the tour. */
  label: string;
}

export interface SettingDanger {
  /** The exact phrase the user has to approve before anything is sent. */
  phrase: string;
  why: string;
}

export interface SettingDef {
  key: string;
  /** Route relative to /ISAPI/Bumblebee. */
  route: string;
  method: 'PUT' | 'POST';
  /** Key that wraps the record in the GET `Data` and in the write body. */
  wrapper: string;
  /** true when the GET answers flat ({"MultiLoginConfig": n}) while the write wraps it. */
  readFlat?: boolean;
  /** Only these fields may be patched; everything else goes back untouched. */
  fields: Record<string, SettingField>;
  danger?: SettingDanger;
  /** One line for the dry-run context. */
  note: string;
}

const bool = (label: string): SettingField => ({ type: 'bool', label });
const int = (label: string, min: number, max: number): SettingField => ({ type: 'int', min, max, label });
const text = (label: string, maxLen = 255): SettingField => ({ type: 'string', maxLen, label });

const danger = (key: string, why: string): SettingDanger => ({ phrase: `CAMBIA ${key}`, why });

export const SETTINGS: readonly SettingDef[] = [
  {
    key: 'multi_login',
    route: 'Platform/V1/SystemConfig/MultiLogin',
    method: 'PUT',
    wrapper: 'SysRequest',
    readFlat: true,
    fields: { MultiLoginConfig: int('política de inicio de sesión múltiple (medido: 1; la UI solo escribe 0 o 1)', 0, 1) },
    note: 'El GET es plano ({"MultiLoginConfig": n}) pero la escritura va envuelta: {"SysRequest": {...}}.',
  },
  {
    key: 'mask_config',
    route: 'Platform/V0/SystemConfig/MaskConfig',
    method: 'PUT',
    wrapper: 'MaskConfig',
    fields: { Enable: bool('ocultar información sensible') },
    note: 'Interruptor simple, reversible.',
  },
  {
    key: 'network_performance',
    route: 'Platform/V0/SystemConfig/NetworkPerformance',
    method: 'PUT',
    wrapper: 'NetworkPerformance',
    fields: { level: int('nivel de rendimiento de red (medido: 1)', 0, 3) },
    note: 'Interruptor simple, reversible.',
  },
  {
    key: 'calendar_config',
    route: 'Platform/V0/SystemConfig/CalendarConfig',
    method: 'PUT',
    wrapper: 'CalendarConfig',
    fields: { Type: int('tipo de calendario (medido: 1)', 0, 3) },
    note: 'Solo afecta a la presentación de fechas.',
  },
  {
    key: 'temperature_unit',
    route: 'Platform/V0/SystemConfig/TemperatureUnitConfig',
    method: 'PUT',
    wrapper: 'TemperatureUnitConfig',
    fields: { TemperatureLevel: int('unidad de temperatura (medido: 0)', 0, 2) },
    note: 'Solo afecta a la presentación.',
  },
  {
    key: 'week_schedule',
    route: 'Platform/V0/SystemConfig/WeekSchedule',
    method: 'PUT',
    wrapper: 'WeekScheduleConfig',
    fields: { FirstDay: int('primer día de la semana (medido: 0)', 0, 6) },
    note: 'Solo afecta a la presentación de calendarios.',
  },
  {
    key: 'system_properties',
    route: 'Platform/V0/SystemConfig/SystemProperties',
    method: 'PUT',
    wrapper: 'SystemProperties',
    fields: { SystemName: text('nombre del sistema', 64) },
    note: 'SystemGUID no se toca: es la identidad de la instalación.',
  },
  {
    key: 'receive_hpc_event',
    route: 'Platform/V1/SystemConfig/ReceiveHPCEvent',
    method: 'PUT',
    wrapper: 'ReceiveHPCEvent',
    fields: { Enable: bool('recibir eventos de HPC') },
    note: 'Interruptor de ingesta de eventos.',
  },
  {
    key: 'ssp_config',
    route: 'Platform/V0/SystemConfig/SSPConfig',
    method: 'PUT',
    wrapper: 'SSPEmailNotification',
    fields: {
      Enable: bool('aviso por correo de SSP'),
      AdvanceDays: int('días de antelación', 0, 365),
      RecipientList: text('destinatarios (separados por comas)'),
    },
    note: 'Notificación por correo; no envía nada hasta que Enable está a 1.',
  },
  {
    key: 'sup_config',
    route: 'Platform/V0/SystemConfig/SUPConfig',
    method: 'PUT',
    wrapper: 'SUPEmailNotification',
    fields: {
      Enable: bool('aviso por correo de SUP'),
      AdvanceDays: int('días de antelación', 0, 365),
      RecipientList: text('destinatarios (separados por comas)'),
    },
    note: 'Notificación por correo; no envía nada hasta que Enable está a 1.',
  },
  {
    key: 'scene_config',
    route: 'Platform/V1/SystemConfig/SceneConfig',
    method: 'PUT',
    wrapper: 'SceneConfig',
    fields: { Type: int('escena activa (medido: 0; soportadas: 1 y 2)', 0, 2) },
    danger: danger('scene_config', 'cambia la escena de la plataforma: puede alterar qué funciones y recursos están visibles'),
    note: 'SupportScenes es de solo lectura y se reenvía tal cual.',
  },
  {
    key: 'self_transfer_device',
    route: 'Platform/V1/SystemConfig/SelfTransferDevice',
    method: 'PUT',
    wrapper: 'SelfTransferDevice',
    fields: { Enable: bool('permitir que los equipos se transfieran solos'), SiteId: text('sitio destino', 64) },
    danger: danger('self_transfer_device', 'permite que los equipos se muevan de sitio por sí mismos'),
    note: 'Con Enable=1 y un SiteId, un equipo puede cambiar de sitio sin intervención.',
  },
  {
    key: 'isup_access_type',
    route: 'Platform/V0/SystemConfig/ISUPAccessType',
    method: 'PUT',
    wrapper: 'ISUPAccessType',
    fields: { Type: int('tipo de acceso ISUP (medido: 0)', 0, 2) },
    danger: danger('isup_access_type', 'cambia cómo se conectan los equipos por ISUP: puede dejarlos sin conexión'),
    note: 'IsSupport es de solo lectura y se reenvía tal cual.',
  },
  {
    key: 'device_access_way',
    route: 'Platform/V0/SystemConfig/DeviceAccessWay',
    method: 'POST',
    wrapper: 'DeviceAccessWay',
    fields: { Type: int('vía de acceso de los equipos (medido: 0)', 0, 2) },
    danger: danger('device_access_way', 'cambia la vía de acceso de los equipos: puede dejarlos sin conexión'),
    note: 'La UI guarda esta ruta con POST, no con PUT.',
  },
  {
    key: 'hpc_config',
    route: 'Platform/V1/SystemConfig/HPCConfig',
    method: 'PUT',
    wrapper: 'HPCConfig',
    fields: {
      Enable: bool('conexión con HPC'),
      SubDomain: text('subdominio', 128),
      StationName: text('nombre de estación', 128),
      InstallBusinessName: text('nombre del negocio', 128),
      AccessMode: int('modo de acceso', 0, 2),
      StationAccessMode: int('modo de acceso de la estación', 0, 2),
    },
    danger: danger('hpc_config', 'conecta la plataforma con un HPC externo: expone el sistema fuera de la instalación'),
    note: 'HPCKey y Valid no se tocan: son material de credencial y de estado.',
  },
  {
    key: 'openapi_settings',
    route: 'Platform/V0/SystemConfig/Open/OpenAPISettings',
    method: 'PUT',
    wrapper: 'OpenAPISettings',
    fields: {
      Enable: bool('OpenAPI habilitado'),
      InstallType: int('tipo de instalación', 0, 1),
      Address: text('dirección del gestor', 128),
      ManagerPort: int('puerto del gestor', 1, 65535),
      PartnerUserIDs: text('ids de usuario partner', 255),
    },
    danger: danger('openapi_settings', 'abre o cierra la API de la plataforma y puede cambiar su puerto y sus usuarios partner'),
    note: 'APIInfo/ConsumerInfo son de solo lectura y se reenvían tal cual.',
  },
  {
    key: 'access_type_config',
    route: 'Platform/V0/SystemConfig/AccessTypeConfig',
    method: 'PUT',
    wrapper: 'AccessTypeConfig',
    fields: {
      SecurityRequirement: int('requisito de seguridad del acceso (medido: 1)', 0, 2),
      SSLIPOrDomain: text('IP o dominio para HTTPS', 255),
      CretExpired: int('caducidad del certificado', 0, 1),
    },
    danger: danger('access_type_config', 'cambia cómo se accede al portal (HTTPS/IP): puede dejar el cliente web inaccesible'),
    note: 'DefaultIPOrDomain es una lista de solo lectura y se reenvía tal cual.',
  },
  {
    key: 'hot_spare_config',
    route: 'Platform/V0/SystemConfig/HotSpareConfig',
    method: 'PUT',
    wrapper: 'SystemHotSpare',
    fields: {
      IsConfigured: bool('clúster de repuesto configurado'),
      HotStandbyType: int('tipo de espera en caliente', 0, 2),
      Type: int('tipo de despliegue', 0, 2),
    },
    danger: danger('hot_spare_config', 'toca la topología de alta disponibilidad: puede afectar a la disponibilidad del servicio'),
    note: 'Las IPs y OffSiteHotStandby se reenvían tal cual: no se inventan.',
  },
  {
    key: 'wan_access',
    route: 'Platform/V1/SystemConfig/WanAccess',
    method: 'PUT',
    wrapper: 'WanAccess',
    fields: { Enable: bool('acceso desde WAN') },
    danger: danger('wan_access', 'expone la plataforma a Internet: es el cambio más delicado de esta lista'),
    note: 'WanPortGroupList (9 grupos de puertos) se reenvía tal cual; solo se puede tocar Enable.',
  },
  {
    key: 'local_cloud_storage',
    route: 'Platform/V1/SystemConfig/Storage/LocalCloudStorageStatus',
    method: 'POST',
    wrapper: 'StorageConfig',
    fields: { Enable: bool('almacenamiento cloud local') },
    danger: danger('local_cloud_storage', 'activa o desactiva el almacenamiento cloud local: afecta a dónde se guardan las grabaciones'),
    note: 'La UI guarda esta ruta con POST.',
  },
  {
    key: 'object_disk_config',
    route: 'Platform/V1/SystemConfig/Storage/ObjectDiskConfig',
    method: 'POST',
    wrapper: 'ObjectDiskConfig',
    fields: {
      Enable: bool('disco de objetos habilitado'),
      LimitSpace: int('límite de espacio (unidad no documentada; medido: 5)', 0, 100000),
      EnableLimitSpace: bool('aplicar el límite de espacio'),
      EnableCover: bool('sobrescribir lo antiguo cuando se llena'),
    },
    danger: danger('object_disk_config', 'cambia el límite y la sobrescritura del disco de objetos: puede borrar grabaciones antiguas'),
    note: 'La UI guarda esta ruta con POST. DiskPartition/DiskType se reenvían tal cual.',
  },
  {
    key: 'picture_disk_config',
    route: 'Platform/V0/SystemConfig/Storage/PictureDiskConfig',
    method: 'POST',
    wrapper: 'PictureDiskConfig',
    fields: {
      LimitSpace: int('límite de espacio (unidad no documentada)', 0, 100000),
      EnableLimitSpace: bool('aplicar el límite de espacio'),
    },
    danger: danger('picture_disk_config', 'cambia el límite del disco de imágenes: puede provocar borrado de capturas'),
    note: 'La UI guarda esta ruta con POST. DiskPartition/DiskType se reenvían tal cual.',
  },
];

export const SETTING_KEYS = SETTINGS.map((s) => s.key) as [string, ...string[]];

export const SETTING_BY_KEY = new Map(SETTINGS.map((s) => [s.key, s] as const));

/** The record_sync write is a real change pushed to the devices, so it is dangerous too. */
export const RECORD_SYNC_DANGER: SettingDanger = {
  phrase: 'CAMBIA record_sync',
  why: 'empuja el plan de grabación a los equipos: cambia lo que cada cámara graba',
};

/**
 * Coerce one caller value to the wire representation (booleans become 0/1) and
 * refuse anything outside the curated field definition.
 */
export function coerceSettingField(name: string, field: SettingField, raw: unknown): number | string {
  if (field.type === 'bool') {
    if (typeof raw === 'boolean') return raw ? 1 : 0;
    if (raw === 0 || raw === 1) return raw;
    throw new Error(`El campo ${name} (${field.label}) espera true/false o 0/1.`);
  }
  if (field.type === 'int') {
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw new Error(`El campo ${name} (${field.label}) espera un entero.`);
    }
    if (field.min !== undefined && raw < field.min) {
      throw new Error(`El campo ${name} (${field.label}) no puede ser menor que ${field.min}.`);
    }
    if (field.max !== undefined && raw > field.max) {
      throw new Error(`El campo ${name} (${field.label}) no puede ser mayor que ${field.max}.`);
    }
    return raw;
  }
  if (typeof raw !== 'string') throw new Error(`El campo ${name} (${field.label}) espera una cadena.`);
  if (field.maxLen !== undefined && raw.length > field.maxLen) {
    throw new Error(`El campo ${name} (${field.label}) no puede pasar de ${field.maxLen} caracteres.`);
  }
  return raw;
}

/**
 * Keys whose write body was sent once as a no-op on 2026-12-11 and answered
 * code 0. See the header for the three that came back with a benign server-side
 * side effect instead of an identical record.
 */
export const VERIFIED_KEYS: ReadonlySet<string> = new Set([
  'multi_login',
  'mask_config',
  'network_performance',
  'calendar_config',
  'temperature_unit',
  'week_schedule',
  'system_properties',
  'receive_hpc_event',
  'ssp_config',
  'sup_config',
  'scene_config',
  'self_transfer_device',
  'isup_access_type',
  'device_access_way',
  'openapi_settings',
  'hot_spare_config',
  'wan_access',
  'hpc_config',
  'access_type_config',
  'local_cloud_storage',
  'object_disk_config',
  'picture_disk_config',
]);
