#!/usr/bin/env node
// Sonda de privilegios: mide qué puede hacer REALMENTE una cuenta ISAPI.
//
// Por qué existe: la guia oficial de ISAPI (cap. 3.2) define tres niveles
// (Administrator / Operator / Viewer), pero este firmware no expone el modelo
// de permisos: GET /ISAPI/Security/UserPermission/{admin,operator,viewer}Cap
// responde 503 y /Security/capabilities no trae los nodos isSpt*. O sea, la
// API no puede responder "que puede ver un Viewer" sin تجربة. Solo se puede
// preguntar al equipo, tool por tool.
//
// Uso:
//   node scripts/probe-privileges.mjs <alias-de-equipo>
//   node scripts/probe-privileges.mjs            (usa el primero disponible)
//
// Promesa: este script NO imprime valores de secreto. Solo nombres de usuario,
// IPs, codigos de error y el recuento. Se puede pegar en un ticket.

import { loadEnvFile, createDeviceProfileLoader } from '@hikmcp/shared';
import { runTool } from '../dist/tools.js';

loadEnvFile(process.env, process.cwd(), process.env.HIKDEVICE_ENV_FILE);
const loader = createDeviceProfileLoader(process.env, process.cwd());
const profiles = loader.load();
if (!profiles.length) {
  console.error('No hay perfiles de dispositivo. Revisa .env o secrets/*.env');
  process.exit(1);
}
const wanted = process.argv[2];
const profile = wanted ? profiles.find((p) => p.name === wanted) : profiles[0];
if (!profile) {
  console.error(`Alias desconocido '${wanted}'. Disponibles: ${profiles.map((p) => p.name).join(', ')}`);
  process.exit(1);
}

// Cada tool con los argumentos MINIMOS y masseguros que existen. Ninguna de
// estas llamadas escribe en el equipo:
//   - las de lectura van tal cual
//   - hd_event_stream lleva presupuesto corto para que la sonda sea rapida
//   - hd_event_subscribe y hd_reboot van con dry_run:true, asi que el server
//     devuelve el PUT que haria sin enviarlo
//   - hd_smart_test usa action:'status', que es un GET
const PROBES = [
  ['hd_device_info', {}, 'read'],
  ['hd_system_info', {}, 'read'],
  ['hd_storage_checks', {}, 'read'],
  ['hd_input_channels', {}, 'read'],
  ['hd_channel_status', {}, 'read'],
  ['hd_network_interfaces', {}, 'read'],
  ['hd_storage_mounts', {}, 'read'],
  ['hd_record_tracks', {}, 'read'],
  ['hd_event_capabilities', {}, 'read'],
  ['hd_event_stream', { budgetMs: 1000, maxParts: 3 }, 'read'],
  ['hd_site_health', {}, 'read'],
  ['hd_event_subscribe', { eventTypes: ['VMD'], confirmed: true, dry_run: true }, 'write-dryrun'],
  ['hd_reboot', { confirmed: true, dry_run: true }, 'write-dryrun'],
];

// El codigo HTTP sobrevive dentro del mensaje de HcError, asi que se clasifica
// por el texto. 403 = la cuenta existe pero no le dejan; 401 = no autenticada
// (mal usuario/contrasena); 404 = autentico pero el recurso no existe.
function classify(err) {
  const m = String(err?.message ?? err);
  if (/\b403\b|denied|not allowed|forbidden|permission/i.test(m)) return { state: 'DENIED', why: m };
  if (/\b401\b|unauthorized|authenticat/i.test(m)) return { state: 'UNAUTH', why: m };
  if (/\b404\b|not found|no such/i.test(m)) return { state: 'MISSING', why: m };
  if (/Refused:|dry_run/.test(m)) return { state: 'GATED', why: m };
  return { state: 'ERROR', why: m };
}

// El id de disco NO se puede hardcodear: este firmware responde 503 (no 404)
// ante un recurso inexistente, asi que un hddId inventado se veria como un
// fallo de permisos cuando en realidad es una sonda mal dirigida. Se descubre.
let hddId = null;
let hddNote;
try {
  // OJO: hd_storage_checks devuelve { disks, total } con la forma ya
  // transformada por deriveDisks(), no el { hdd } crudo de ISAPI.
  const res = await runTool('hd_storage_checks', {}, profile);
  const list = Array.isArray(res?.disks) ? res.disks : [];
  if (list[0]?.id != null) {
    hddId = list[0].id;
    hddNote = `disco ${hddId} (${list[0].hddName ?? 'sin nombre'})`;
  } else {
    hddNote = 'el equipo no reporta discos: hd_smart_test queda sin sondear';
  }
} catch (e) {
  hddNote = `no se pudo leer el disco (${classify(e).state}): hd_smart_test queda sin sondear`;
}
if (hddId != null) PROBES.splice(10, 0, ['hd_smart_test', { hddId, action: 'status' }, 'read']);

const rows = [];
for (const [name, args, kind] of PROBES) {
  const t0 = Date.now();
  try {
    await runTool(name, args, profile);
    rows.push({ name, kind, state: 'OK', ms: Date.now() - t0, why: '' });
  } catch (e) {
    const { state, why } = classify(e);
    rows.push({ name, kind, state, ms: Date.now() - t0, why });
  }
}

// El nivel declarado por el propio equipo, si esta cuenta puede leerlo. Es la
// fuente autoritativa: los permisos de escritura NO se pueden sondear sin
// escribir de verdad, asi que el rol que reporta el NVR es la respuesta.
let declared = null;
try {
  const { isapiGet } = await import('@hikmcp/shared');
  const u = await isapiGet({ host: profile.host, user: profile.user, pass: profile.pass }, '/Security/users/1');
  declared = u?.userLevel ?? null;
} catch (e) {
  declared = `no legible (${classify(e).state})`;
}

const RANK = { OK: 0, GATED: 1, MISSING: 2, DENIED: 3, UNAUTH: 4, ERROR: 5 };
const pad = (s, n) => String(s).padEnd(n);
const reads = rows.filter((r) => r.kind === 'read');
const okReads = reads.filter((r) => r.state === 'OK');

console.log(`\nSonda de privilegios HikMCP`);
console.log('='.repeat(72));
console.log(`Equipo    : ${profile.name}  (${profile.host})`);
console.log(`Usuario   : ${profile.user}`);
console.log(`Nivel declarado por el equipo: ${declared ?? 'desconocido'}`);
console.log(`Ancla de la sonda SMART: ${hddNote}`);
console.log('='.repeat(72));
console.log('');
for (const r of rows) {
  console.log(`  [${pad(r.state, 7)}] ${pad(r.name, 24)} ${pad(r.kind, 12)} ${r.ms}ms`);
  if (r.state !== 'OK') console.log(`             ${r.why.slice(0, 160)}`);
}

console.log('');
console.log('-'.repeat(72));
console.log(`Lectura: ${okReads.length}/${reads.length} tools accesibles con esta cuenta.`);
const denied = reads.filter((r) => r.state === 'DENIED' || r.state === 'UNAUTH');
const errored = reads.filter((r) => r.state === 'ERROR' || r.state === 'MISSING');
// "Denegada" y "rota" son cosas distintas y no se pueden mezclar: una es
// limite de la cuenta, la otra un recurso o un firmware que no responde. Un
// veredicto que las junte declara sana una sonda que no midio nada.
if (denied.length) {
  console.log(`Sin permiso (limite de la cuenta): ${denied.map((r) => r.name).join(', ')}`);
  console.log('  Cada tool denegada es un endpoint que exige mas privilegios de los que');
  console.log('  tiene esta cuenta. Sin ellas el MCP sigue sirviendo para diagnostico');
  console.log('  parcial, pero hd_site_health saldra con findings de tipo *_UNREPORTED.');
}
if (errored.length) {
  console.log(`Con error (NO es un limite de permisos): ${errored.map((r) => r.name).join(', ')}`);
  console.log('  Revisa el motivo de cada una antes de sacar conclusiones sobre la cuenta.');
}
if (!denied.length && !errored.length) {
  console.log('Sin denegadas ni errores: esta cuenta cubre el informe de salud completo.');
}
if (errored.length) {
  console.log('');
  console.log('Nota de firmware: algunos firmwares de Hikvision responden 503 y no 404 ante');
  console.log('un recurso inexistente, y 503 tambien ante endpoints que el equipo no');
  console.log('implementa. Un 503 aqui NO significa "sin permisos".');
}
console.log('');
console.log('Escritura: NO sondeada.');
console.log('  Las 3 tools de escritura van con dry_run:true, asi que el server devuelve el');
console.log('  PUT que haria sin enviarlo: no prueban nada sobre permisos. Medir escritura');
console.log('  exigiria escribir de verdad. El nivel declarado arriba es la respuesta fiable.');
console.log('');
console.log('Este reporte no contiene valores de secreto. Safe to paste into a ticket.');
console.log('');

