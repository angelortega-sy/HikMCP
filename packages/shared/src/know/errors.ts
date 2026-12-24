/**
 * Tabla de errores conocidos: código crudo → significado + quién lo resuelve.
 *
 * Extiende la regla "crudo + traducción" a los errores: la tool conserva el
 * código del firmware y esta tabla le pone el significado al lado, con la
 * fuente (manual verificado en .knowledge/) y si se vio en vivo.
 *
 * Primer lote = códigos verificados contra hardware real (2026-09-30/10-01)
 * cruzados con: Hik-Partner Pro OpenAPI Guide V2.15.500 App. A.1,
 * ISAPI Developer Guide "Error Codes in ResponseStatus" p.725,
 * openapi-api.yaml + gateway V3.1.0.0 en vivo.
 * El lote hkc vive en hkcErrors.ts: Apéndice A.4 completo de la guía de
 * Hik-Connect for Teams V2.15.500 (219 códigos), con las filas medidas en
 * vivo pisando al manual.
 * No inventes entradas: cada una cita su fuente.
 */
import { hkcErrorEntries } from './hkcErrors.js';

export type ErrorDomain = 'hc' | 'hpp' | 'isapi' | 'hkc';
export type ErrorFixer = 'agent' | 'operator' | 'vendor';

export interface ErrorEntry {
  domain: ErrorDomain;
  /** Código tal como lo devuelve el firmware ("128", "LAP500004", "0x20000004"). */
  code: string;
  /** Significado corto, en palabras del manual. */
  meaning: string;
  /** Quién lo resuelve: agent (reintentar/corregir llamada), operator (ir al sitio), vendor (bug/límite). */
  fix_by: ErrorFixer;
  /** Qué hacer, en una línea. */
  advice: string;
  /** Tool que lo aclara o lo rodea. */
  drill_into?: string;
  /** Fuente verificable, no "internet". */
  source: string;
  /** true = visto contra hardware real, no solo leído. */
  live: boolean;
}

const ENTRIES: ErrorEntry[] = [
  // ---- HikCentral gateway (códigos numéricos del Artemis OpenAPI) ----
  { domain: 'hc', code: '2', meaning: 'Parámetro inválido o faltante', fix_by: 'agent', advice: 'Revisa los campos obligatorios (pageSize, eventTypes, srcType) antes de reintentar.', source: 'openapi-api.yaml + gateway V3.1.0.0 en vivo', live: true },
  { domain: 'hc', code: '8', meaning: 'Fallo interno del gateway en ese endpoint', fix_by: 'vendor', advice: 'encodeDeviceInfo siempre da 8 en V3.1.0.0: usa hc_device_list, no hay detalle.', source: 'gateway V3.1.0.0 en vivo 2026-09-29', live: true },
  { domain: 'hc', code: '128', meaning: 'El recurso no existe', fix_by: 'agent', advice: 'Casi siempre es un id inventado: descubre el id real primero (cámara online, hddId de hd_storage_checks).', source: 'gateway V3.1.0.0 en vivo 2026-09-30', live: true },
  { domain: 'hc', code: '129', meaning: 'El recurso está offline', fix_by: 'operator', advice: 'La cámara está caída. drill_into para causa (ISAPI) y red.', drill_into: 'hd_channel_status', source: 'gateway V3.1.0.0 en vivo (hc_snapshot)', live: true },
  { domain: 'hc', code: '140', meaning: 'La configuración de grabación no existe en esa instalación (sub-stream sin configurar, o storageLocation que el equipo no tiene)', fix_by: 'agent', advice: 'Usa recordType "0" (principal) y quita storageLocation: si el gateway responde 140, lo que falta es una CONFIGURACIÓN, no el video.', source: 'gateway V3.1.0.0 en vivo 2026-09-29 (recordType=1) + playbackURLs en vivo 2026-10-19 (recordType=1 y storageLocation=1 -> 140; storageLocation=0 y mergeSegment=1 -> OK)', live: true },
  // ---- HikPartner Pro (errorCode string; "0" = éxito, no se tabula) ----
  { domain: 'hpp', code: 'LAP000001', meaning: 'Parameter error', fix_by: 'agent', advice: 'Revisa nombres de campo del body (deviceSerial, no serialNo).', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP006006', meaning: 'Network exception', fix_by: 'operator', advice: 'El equipo no es alcanzable desde la nube: verifica red eléctrica y enlace.', drill_into: 'hd_net_check', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP006009', meaning: 'The device does not exist or no permission is granted', fix_by: 'agent', advice: 'Verifica el deviceSerial y que la cuenta lo tenga vinculado.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP500004', meaning: 'Open token expired or incorrect (valid for 7 days)', fix_by: 'agent', advice: 'El cliente refresca solo el token; si persiste, revisa HPP_APP_KEY/SECRET.', drill_into: 'hpp_whoami', source: 'HPP OpenAPI Guide V2.15.500 App. A.1 + hpp_whoami en vivo', live: true },
  { domain: 'hpp', code: 'EVZ20002', meaning: 'Device does not exist', fix_by: 'agent', advice: 'Serial mal copiado o equipo dado de baja en la cuenta.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'EVZ20007', meaning: 'The device is offline', fix_by: 'operator', advice: 'Equipo sin enlace a la nube: red local o alimentación.', drill_into: 'hd_net_check', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'HTTP_404', meaning: 'Recurso no encontrado a nivel HTTP (sin envelope errorCode)', fix_by: 'agent', advice: 'Serial mal copiado o equipo no vinculado a la cuenta; equivale a EVZ20002 pero sin cuerpo.', source: 'HPP nube en vivo 2026-10-01 (serial inexistente)', live: true },
  // ---- Lote 2 (2026-10-01): auth/llave, rate limit y vínculo de equipo, del mismo Apéndice ----
  { domain: 'hpp', code: 'LAP300001', meaning: 'AK not found', fix_by: 'agent', advice: 'HPP_APP_KEY mal copiada o de otra cuenta: compara el valor con el portal.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP300002', meaning: 'AK and SK mismatch', fix_by: 'agent', advice: 'El par no coincide: key de una app con secret de otra. Regenera o re-copia el par completo.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP300003', meaning: 'HPP account bound to the AK does not exist', fix_by: 'operator', advice: 'Cuenta dada de baja o AK revocada: revisa en el portal de Partner Pro.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP001005', meaning: 'The account is locked', fix_by: 'operator', advice: 'Cuenta bloqueada por intentos o por admin: desbloqueo en el portal, no hay retry que sirva.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP033005', meaning: 'Getting token failed', fix_by: 'agent', advice: 'Revisa HPP_APP_KEY/SECRET y que el host del token responda; mira hpp_whoami para el estado.', drill_into: 'hpp_whoami', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP500001', meaning: 'Service unavailable', fix_by: 'agent', advice: 'La nube HPP está caída o en mantenimiento: espera y reintenta, no toques la config.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP500002', meaning: 'Open token is empty', fix_by: 'agent', advice: 'El cliente refresca solo el token; si persiste tras reintentar, revisa HPP_APP_KEY/SECRET.', drill_into: 'hpp_whoami', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP500007', meaning: 'Call count exceeds limit', fix_by: 'agent', advice: 'Rate limit de la nube: baja la frecuencia (events_poll en bucle es el sospechoso habitual).', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'EVZ10029', meaning: 'API calling frequency exceeded limit', fix_by: 'agent', advice: 'Igual que LAP500007: espacia las llamadas en vez de reintentar de inmediato.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP006001', meaning: 'Adding device failed', fix_by: 'operator', advice: 'El alta manual falló: verifica serial + código de verificación de la etiqueta del equipo.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP006002', meaning: 'Unknown device', fix_by: 'agent', advice: 'Serial mal copiado: verifica dígito por dígito contra la etiqueta o hd_device_info.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP006008', meaning: 'Device serial already exists', fix_by: 'agent', advice: 'Ese serial ya está dado de alta: no lo re-agregues, busca el equipo existente.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'LAP034000', meaning: 'No permission to access the device', fix_by: 'operator', advice: 'La cuenta no tiene ese equipo asignado: rol o vínculo en el portal.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'EVZ20006', meaning: 'Network exception (device side)', fix_by: 'operator', advice: 'El equipo no llega a la nube: red local o alimentación; confirma con hd_net_check.', drill_into: 'hd_net_check', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'EVZ20008', meaning: 'Device response timed out', fix_by: 'operator', advice: 'El equipo tardó de más: red saturada o equipo colgado; confirma con hd_net_check.', drill_into: 'hd_net_check', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'EVZ20010', meaning: 'Incorrect device verification code', fix_by: 'operator', advice: 'El código de verificación no coincide: lee la etiqueta física del equipo, no la memoria.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'EVZ20013', meaning: 'Device added by another account', fix_by: 'operator', advice: 'Ese equipo pertenece a otra cuenta: transferencia o desvinculación en el portal.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'EVZ20014', meaning: 'Incorrect device serial No.', fix_by: 'agent', advice: 'Serial mal formado: verifica contra hd_device_info antes de reintentar.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'VMS022554', meaning: 'Physical resources do not exist', fix_by: 'agent', advice: 'Id inventado o recurso borrado: descubre el id real primero (equivale al 128 del gateway).', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  { domain: 'hpp', code: 'VMS050034', meaning: 'Linked device not found', fix_by: 'agent', advice: 'El enlace apunta a un equipo que ya no existe: re-vincula o limpia la referencia.', source: 'HPP OpenAPI Guide V2.15.500 App. A.1', live: false },
  // ---- Hik-Connect for Teams (errorCode string del gateway hccgw) ----
  ...hkcErrorEntries(),
  // ---- ISAPI (ResponseStatus statusCode + HTTP del firmware V4.90.310) ----
  { domain: 'isapi', code: '1', meaning: 'OK', fix_by: 'agent', advice: 'statusCode 1 con subStatusCode ok: la operación completó.', source: 'ISAPI Guide, Error Codes in ResponseStatus p.725', live: true },
  { domain: 'isapi', code: '2', meaning: 'Device Busy (p. ej. upgrading, deviceBusy 0x20000004)', fix_by: 'agent', advice: 'Espera y reintenta; si es upgrading, no toques nada.', source: 'ISAPI Guide, Error Codes in ResponseStatus p.725', live: false },
  { domain: 'isapi', code: '3', meaning: 'Device Error (hardware: deviceError 0x30000001)', fix_by: 'operator', advice: 'Fallo de hardware o flash: revisión física del equipo.', source: 'ISAPI Guide, Error Codes in ResponseStatus p.725', live: false },
  { domain: 'isapi', code: '4', meaning: 'Invalid Operation', fix_by: 'agent', advice: 'La operación no aplica a ese recurso/estado: revisa capacidades antes.', drill_into: 'hd_event_capabilities', source: 'ISAPI Guide, Error Codes in ResponseStatus p.725', live: false },
  { domain: 'isapi', code: '7', meaning: 'Reboot Required', fix_by: 'operator', advice: 'El cambio exige reinicio: hd_reboot con doble gate.', drill_into: 'hd_reboot', source: 'ISAPI Guide, Error Codes in ResponseStatus p.725', live: false },
  { domain: 'isapi', code: '403', meaning: 'Permiso denegado (HTTP, cuenta válida)', fix_by: 'operator', advice: 'NO es credencial mala: usa cuenta Administrator o acepta el límite (p. ej. hd_smart_test con Operator).', source: 'firmware V4.90.310 en vivo 2026-09-30 (sonda de privilegios)', live: true },
  { domain: 'isapi', code: '503', meaning: 'No implementado O recurso inexistente', fix_by: 'agent', advice: 'Descubre el id real primero (un hddId falso se ve igual que falta de permiso).', source: 'firmware V4.90.310 en vivo 2026-09-30', live: true },
];

const BY_DOMAIN: Record<ErrorDomain, Map<string, ErrorEntry>> = {
  hc: new Map(), hpp: new Map(), isapi: new Map(), hkc: new Map(),
};
for (const e of ENTRIES) BY_DOMAIN[e.domain].set(e.code, e);

/** Busca un código en su dominio. undefined = no tabulado, no inventes. */
export function lookupError(domain: ErrorDomain, code: string | number): ErrorEntry | undefined {
  return BY_DOMAIN[domain].get(String(code));
}

/** Una línea "código: significado (quién)" para pegar junto al valor crudo. */
export function describeError(domain: ErrorDomain, code: string | number): string {
  const e = lookupError(domain, code);
  if (!e) return `${code}: sin tabla (no inventar)`;
  return `${e.code}: ${e.meaning} [${e.fix_by}] ${e.advice}`;
}

/**
 * Añade `errorExplanation` al lado de cada `errorCode` distinto de "0" en un
 * payload anidado (listas por equipo, failed[], niveles de acceso...). La
 * plataforma devuelve envelope "0" con fallos por fila; sin esto el agente ve
 * el código crudo y no sabe si se arregla con otra llamada o en el sitio.
 *
 * Muta el objeto recibido (viene de un JSON.parse fresco) y lo devuelve.
 * Acotado en profundidad y longitud para no recorrer payloads gigantes.
 */
export function annotateErrorCodes<T>(domain: ErrorDomain, value: T, depth = 0): T {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const limit = Math.min(value.length, 200);
    for (let i = 0; i < limit; i++) annotateErrorCodes(domain, value[i], depth + 1);
    return value;
  }
  const obj = value as Record<string, unknown>;
  const code = obj.errorCode ?? obj.errorcode;
  if ((typeof code === 'string' || typeof code === 'number') && String(code) !== '0') {
    obj.errorExplanation = describeError(domain, code);
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'errorExplanation') continue;
    if (v !== null && typeof v === 'object') annotateErrorCodes(domain, v, depth + 1);
  }
  return value;
}
