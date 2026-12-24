# HikDevice MCP — Design Spec

**Date:** 2026-10-01
**Status:** implementado y verificado en vivo (cierra el spec pendiente; documenta lo construido)
**Repo:** https://github.com/4ngel0rtega/HikMCP
**Hermanos:** `servers/hikcentral-mcp/` (gateway on-prem), `servers/hikpartnerpro-mcp/` (cloud)

## Objetivo

Un servidor MCP que exponga el **grabador** por su API nativa (ISAPI) a agentes de IA: inventario real por cámara, espacio en disco local, estado de cada canal, alta/baja de canales, SMART, reboot y eventos (poll + push). 22 tools `hd_*` (16 lectura + 6 escritura con doble gate). Verificado en vivo contra un `DS-7616NXI-K2/16P/VPro` con firmware `V4.90.310`.

## No-objetivos

- **Un server único para Central + HPP + device.** Auth, red y blast-radius son distintos (HMAC on-prem vs Bearer cloud vs Digest en el equipo). Ver AGENTS.md.
- **Video como bytes.** Como en Central: solo lectura de config/estado; el stream se deja al reproductor, nunca se fetchea salvo `isapiStream` acotada (`budgetMs`/`maxParts`, `truncated:true` es lo normal).
- **Formateo/borrado de disco desde el agente.** La superficie de escritura se limita a suscripción de eventos, listening hosts, canales, SMART y reboot. Nada que destruya grabaciones.

## Contrato verificado en vivo (fuente de verdad)

El manual ISAPI describe el protocolo pero **el firmware real se desvía en puntos que rompen diagnósticos**. Verificados contra el equipo con credenciales reales y mandan sobre cualquier doc:

| Aspecto | Doc / intuición | Real verificado |
| --- | --- | --- |
| Formato de respuesta | JSON si se pide | **XML aunque pidas JSON** (`xmlToObject`/`parseIsapiBody` en `packages/shared/src/isapi.ts`) |
| `online` en ISAPI | booleano | **string** `"true"/"false"` (truthy en JS); usar `channelState()`/`describeChannel()`, nunca comparaciones ad-hoc |
| Permisos: Guest vs Operator | Guest lee menos | **La UI miente: Guest (5/23) responde igual que Operator** (10/12 lecturas OK); solo Administrator desbloquea. Controles reales: nivel de cuenta + `READONLY=1`. Sonda: `scripts/probe-privileges.mjs <alias>` |
| Alta de canal | `POST` de un nodo | **`PUT` de `<InputProxyChannelList>` completa**; POST responde 400 "Invalid XML Content" en todas las formas probadas |
| Baja de canal | `DELETE` funciona con admin | **403 con cuenta operator** (pendiente re-medir con admin antes de culpar al firmware) |
| Namespace XML | `isapi.org` / libre | **`hikvision.com/ver20`**; sin `<?xml?>` (el equipo la cuenta como segundo root: "Tag 11 is invalid") |
| Password de cámara | libre | **8..16 chars** según las capabilities del propio equipo; 1 char se rechaza como XML inválido |
| Disco | `/ISAPI/Storage/checks` | **Da 403**; el único path válido es `/ContentMgmt/Storage/hdd`, números **en MB** |
| HTTP firmware | 404 = no existe | **403** = permiso denegado, **503** = no implementado o id inexistente (descubrir el id real, no inventarlo), 404 casi nunca |
| `hd_channel_search` | instantáneo | **Tarda 6–7s** (el equipo reexplora la LAN); lista vacía = respuesta válida (nada sin adoptar), no error |
| `hd_event_subscribe` | configurable con admin | **403 con operator Y con admin** (GET también; re-medido 2026-10-01 = firmware). Arming Mode (`hd_event_stream` + `hd_event_capabilities`) no afectado |
| `hd_event_http_set` con 200 | push funciona | **Un PUT 200 no prueba reachability**. En este firmware el `.../httpHosts/<id>/test` da **403 con operator y con admin** (verificado 2026-10-01): la única prueba e2e es una alarma real con el receptor corriendo (`pnpm listen-events`) |
| `hd_event_http_set` body | nodo `HttpHostNotification` pelado | El endpoint configura TODOS los hosts: quiere el wrapper **`HttpHostNotificationList`** (pelado = 400). Misma lección que `channel_add` |
| TCP refused en `hd_net_check` | host caído | **No**: `host_up` / `ports_closed` / `host_down` son distintos; un refused es IP viva sin servicio |
| `hd_event_stream` sin cierre | stream completo | **`truncated:true` es lo normal**; `isapiStream` nunca cierra sola, exige `AbortController` + `budgetMs`/`maxParts` o cuelga el cliente |

## Arquitectura

`servers/hikdevice-mcp/`, servidor MCP **stdio**, hermano independiente. No se fusiona: habla Digest contra `http://<host>/ISAPI` en **puerto 80, HTTP plano**, y **funciona aunque la plataforma de gestión esté caída** — la disponibilidad no debe depender del gestor.

```
servers/hikdevice-mcp/
├── src/tools.ts                  # TOOL_DEFS (22) + runTool + cuerpos zod + XML
├── src/index.ts                  # McpServer stdio, wrap/wrapLocal, 3 prompts
├── scripts/probe-privileges.mjs  # sonda de permisos por nivel de cuenta
├── README.md                     # contrato usuario + tabla de tools
└── test/
    ├── prompts.test.ts           # prompts/list + prompts/get contra server real
    └── index.test.ts             # gate registers-every-tool (spawn por stdio)
```

**Reutiliza** `packages/shared`: `isapi.ts` (Digest, `xmlToObject`, `parseIsapiBody`, `isapiGet/Put/Stream`), `redact`, `auditLog`, `createDeviceProfileLoader`, `loadEnvFile`, `searchManuals`. **No reutiliza** `hcClient.ts`/`hppClient.ts`: otro auth, otro formato, otra red.

## Auth

1. HTTP Digest MD5 contra el equipo (puerto 80). Credenciales **del grabador** (`HIKDEVICE_USER`/`PASS` = cuenta admin del NVR, no de HikCentral, no intercambiables).
2. **Un secret file por equipo** (`secrets/<alias>.env`, 600, vía `pnpm add-device`, nunca vía chat): una filtración expone un equipo, no la flota.
3. `HIKDEVICE_PROFILES` **obligatorio con >1 equipo**; sin él el server elige uno arbitrario si la tool omite `device` (`selfcheck` avisa `HD_NO_PROFILE_LIST`).
4. Config perezosa: arranque sin credenciales (catálogo completo; la llamada falla con `isError` nombrando vars). Hot-reload de `secrets/*.env` por mtime, sin restart. Env real siempre gana sobre archivo.
5. `device` en cada tool es solo alias, nunca credenciales. Con un solo equipo se acepta e ignora.

## Tools (22: 16 lectura + 6 escritura)

### Lectura

| Tool | Endpoint ISAPI | Notas |
| --- | --- | --- |
| `hd_device_info` | `/System/deviceInfo` | modelo, serial, firmware |
| `hd_system_info` | `/System/SystemInfo` + `/System/time` | Con fallback (`SystemInfo` da 403 con admin) |
| `hd_storage_checks` | `/ContentMgmt/Storage/hdd` | MB del firmware → GB/% derivados |
| `hd_input_channels` | `/ContentMgmt/InputProxy/channels` | IP, puerto gestión, modelo, serial, firmware |
| `hd_channel_status` | `…/channels/status` | `state` + `detect` (causa) + `advice` (qué revisar) ya traducidos |
| `hd_channel_search` | `/ContentMgmt/InputProxy/search` | Candidatas adoptables; **nunca devuelve user/password** |
| `hd_network_interfaces` | `/System/Network/interfaces` | |
| `hd_net_check` | TCP directo | `host_up`/`ports_closed`/`host_down`; refused ≠ caído |
| `hd_knowledge_search` | — (corpus local) | Léxica offline sobre la guía ISAPI; **sin equipo ni credenciales** (`wrapLocal`) |
| `hd_storage_mounts` | `/ContentMgmt/record/storageMounts` | Dónde se escribe realmente |
| `hd_record_tracks` | `/ContentMgmt/record/tracks?format=json` | |
| `hd_event_capabilities` | `/Event/notification/subscribeEventCap` | Qué tipos de evento soporta el equipo |
| `hd_event_stream` | `/Event/notification/alertStream` | Arming Mode; ventana acotada, `truncated:true` normal |
| `hd_event_http_hosts` | `/Event/notification/httpHosts` | Slots etiquetados `configured`/`empty` (slot vacío ≠ error) |
| `hd_event_http_test` | `…/httpHosts/<id>/test` | Única prueba e2e de push; receptor primero |
| `hd_site_health` | Compone 4 lecturas + stream opt-in | Veredicto con findings (`drill_into` por finding) |

### Escritura (doble gate: `confirmed:true` + `dry_run` default true)

| Tool | Efecto |
| --- | --- |
| `hd_event_subscribe` | Activa tipos de evento (`PUT /Event/notification/subscribeEvent`); 403 conocido en este firmware |
| `hd_event_http_set` | **Reemplaza** toda la lista de listening hosts (eso significa PUT aquí); IP/host alcanzable DESDE el equipo, nunca 127.0.0.1 |
| `hd_channel_add` | Alta de cámara (`PUT` lista XML); password nunca en el retorno; 403 con operador |
| `hd_channel_remove` | Baja (`DELETE`); **403 con operator Y con admin** (DELETE real del canal 16 rechazado 2026-10-01 = firmware; el canal quedó intacto, round-trip bloqueado) |
| `hd_smart_test` | `status` (read) vs `start` (gira el disco a tope, degrada grabación mientras corre) |
| `hd_reboot` | `PUT /System/reboot`; interrumpe todo el video y grabación |

`HIKDEVICE_READONLY=1` desregistra las 6 (enforce en `runTool`, no solo catálogo).

## Datos y formas de retorno

- **`unknown` si falta campo, nunca `offline`.** Fallo parcial = `*_UNREPORTED` + `degraded[]` con endpoint y error, nunca lista vacía.
- `hd_site_health` es el punto de entrada: umbrales de disco como inputs (política del sitio, no hecho del firmware), `includeEvents` off por defecto (el poll cuesta segundos reales), `eventBudgetMs` 500–30_000.
- Passwords/secretos nunca en retornos (`redact` por subcadena; `validity_ms`, nunca `token_*`, para números no-secretos).
- Audit-log vía `shared` en cada tool; `authorization` nunca llega al audit.

## Prompts (3, con gates)

`salud-equipo` (health → findings → drill), `diagnostico-canales` (status × net_check: cable/PoE vs credenciales/protocolo), `inspeccionar-almacenamiento` (checks → mounts/tracks → SMART). Cubiertos por `test/prompts.test.ts` contra server real por stdio: `verify-registration` no los cubre, no añadir prompts sin su test.

## Tests

116 tests. Esquema: `fetch` inyectado (ningún test toca hardware real), fixtures de XML verificado en vivo, tabla de errores HTTP (403/503/404), gate `registers every tool` por stdio, prompts gates por stdio. Live: `scripts/probe-privileges.mjs <alias>` y creds reales, manual, fuera de la suite.

## Puertas de calidad

`build -> lint -> check-versions -> verify-registration (22/22) -> typecheck -> test`, en verde antes de commit. `pnpm selfcheck` (17 checks) pegable en ticket.

## Fuera de alcance

- Live verify de Listening Mode contra hardware real (paso 2 de la cola del usuario, requiere receptor + `hd_event_http_test` e2e).
- Borrado/formateo de disco desde el agente.
- Fusión con los otros dos servers (ver No-objetivos).
