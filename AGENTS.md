# AGENTS.md — HikMCP

Monorepo pnpm con 4 servers MCP de API, un paquete compartido y un umbrella (`servers/hik-router-mcp/`) que los multiplexa.

| server | tools | prefijo | habla con | blast-radius |
|---|---|---|---|---|
| `servers/hikcentral-mcp/` | 35 (23 read + 7 write + 4 ACS + `hc_api_call`) | `hc_*` | gateway Artemis OpenAPI (HMAC) | puertas/PTZ/alarmas de un sitio |
| `servers/hikcentral-admin-mcp/` | 9 (8 read + `hca_write`) | `hca_*` | API interna Bumblebee del portal (`/ISAPI/Bumblebee/...`, login por cookies) | plataforma HikCentral completa: áreas, elementos, NTP y alarmas |
| `servers/hikdevice-mcp/` | 57 (34 read + 13 write + 9 ACS + `hd_isapi_call`) | `hd_*` | ISAPI nativa del equipo (Digest o sesión `WebSession`, puerto 80) y ONVIF para terceros | disco/firmware: puede formatear o reiniciar |
| `servers/hikpartnerpro-mcp/` | 18 (13 read + 4 write + `hpp_api_call`) | `hpp_*` | HPP OpenAPI cloud (Bearer) | cuenta partner cloud |
| `servers/hikconnect-mcp/` | 26 (16 read + 4 write + 4 ACS + `hkc_api_call` + `hkc_device_manage`) | `hkc_*` | Hik-Connect for Teams (AK/SK + cabecera `Token`) | cuenta cloud de áreas/equipos/ACS/ANPR |
| `servers/hik-router-mcp/` | +8 propias (`hik_knowledge_search`, `hik_doctor`, `ev_sources`, `ev_poll`, `ev_recent`, `ev_incidents`, `ev_incident`, `ev_webhook`) | `hik_*` / `ev_*` | multiplexa los 4 + `hikui` opcional | diagnóstico agregado; bus de eventos, incidentes y callbacks; política de escritura |

El umbrella expone **153 tools** sin el hijo Python (35+57+18+26+9+8) y **215** con `hikui` (62 `hik_*`/`hik_ui_*`). Prompts (hc/hd/hpp/hkc): 4/5/2/2. Recurso MCP: `hikmcp://knowledge`. El bus de eventos normaliza las colas de HKC/HPP, la búsqueda de HikCentral (enriquecida con cámara/área/serial del gateway) y la captura Arming-Mode de ISAPI en un solo sobre; su historial es SQLite local (`.cache/events/events.db`, `HIKMCP_EVENT_DB`) con FTS5 y sobrevive al reinicio. Los incidentes agrupan eventos del mismo sujeto y familia dentro de una ventana (`ev_incidents`, `ev_incident`). `ev_webhook` recibe callbacks HTTP en el mismo historial; bind loopback por defecto, token o firma HMAC fuera de loopback, con límite de tasa y de eventos por petición.

**No fusionar servers**: auth, red y blast-radius distintos. Un bug o una inyección en el cliente no debe alcanzar hardware y nube a la vez.

## Dirección de producto (90 días)

HikMCP es el **kit de operaciones local-first** para integradores Hikvision; Hikui es el fallback UI. El plan priorizado, métricas y criterios de aceptación están en `docs/PLAN-90-DIAS.md` (28 oct 2026 – 26 ene 2027).

Prioridades del ciclo: baseline de canales esperados, salud programada y alertas, instalador/onboarding, evidencia con marca, multi-sitio y rotación, gobernanza e integraciones. **No** en este ciclo: VMS/dashboard permanente, credenciales en la nube, multi-tenant, otras marcas ni más tools.

Regla de alcance: cada cambio debe reducir el tiempo entre “sitio con problema” y “diagnóstico + evidencia”, o debe permitir que un instalador resuelva un problema de configuración sin salir del MCP (una guía que dice qué falta, dónde está en la UI y qué acción gateada lo arregla). Superficie sin guía ni evidencia no entra.

## Arranque y gates

Node >=22.12, pnpm 10.34.6 (`packageManager`). No hay script `build` en la raíz:

```sh
pnpm install
pnpm -r --if-present build      # PRIMERO: los servers resuelven @hikmcp/shared desde dist/
pnpm lint && pnpm typecheck && pnpm test
```

- Orden en CI (`.github/workflows/ci.yml`): `build → lint → check-versions → verify-registration → typecheck → test`.
- `pnpm bootstrap` = `sync-knowledge` + build + `selfcheck`; es el único comando de instalación.
- `pnpm lint` es solo `scripts/check-no-secrets.mjs` (bloquea `.env`/`.pem`/`.key` trackeados). No hay eslint ni prettier.
- `pnpm test` = 1.283 tests (shared 390, hd 299, hc 202, hpp 68, hkc 79, hca 72, router 73, scripts 100).
- Un test: `pnpm --filter @hikmcp/shared exec vitest run test/isapi.test.ts`. Un server: `pnpm --filter @hikmcp/hikcentral-mcp build` (emite `dist/index.js`, el bin).
- `pnpm selfcheck` = más de 20 checks sin secretos, exit 1 si hay errores; su salida es pegable en un ticket. Incluye un check de Hikui (solo rutas) y `pnpm hikui-check` hace la prueba profunda de Python/Playwright/Chromium.
- `pnpm onboard` comprueba runtime, dependencias, `dist/`, secretos, clientes MCP y `selfcheck`, y guarda la primera foto de salud si hay credenciales; `--fix` solo crea `.env` y compila. `pnpm pack-portable` arma `.cache/portable/HikMCP-<version>.zip` sin secretos ni cache; `install.ps1` / `uninstall.ps1` son el alta y la retirada en Windows.
- `pnpm evidence` = bundle redactado en `.cache/evidence/<fecha>/` (inventario, `hik_doctor`, health+diff si existe, cola del audit sin args, capturas Hikui opt-in, README y manifest SHA-256) y ZIP si puede. No copia `secrets/` y sustituye valores exactos por `[REDACTED]`.
- `pnpm health` consulta `hc_site_health` + `hd_fleet_health` por el router; `--save` guarda una foto redactada en `.cache/health/` (600), `--diff` compara con la anterior, `--deep` añade `hd_site_health` por equipo. `pnpm health baseline list|set|clear` marca canales offline esperados en `.cache/health/baseline.json` (sin secretos): `set --device nvr --all-offline` o `--channels 1,3-16`. `health` y `--diff` separan esperados de inesperados; `hik_doctor` incluye `health_since_last_visit` con canales y `evidence` recoge `latest`/`diff`.
- `pnpm health alert` avisa solo de transiciones (sitio/flota empeoran, canal nuevo inesperado, cámara nueva offline, finding nuevo, equipo a critical/unreachable) y aplica cooldown en `.cache/health/alert-state.json`; acepta `--webhook` o `HIKMCP_ALERT_WEBHOOK`, `--format auto|slack|teams|generic`, `--dry-run`, `--json`, `--fail` y `--flush`. El payload v1 (`schema_version`, `id`, `site`, `severity`, `dedupe_key`) está en `docs/WEBHOOKS.md`; si el destino falla queda en `.cache/health/outbox.json` (600, backoff 5 min→1 h, 20 intentos/7 días) y la URL nunca se imprime. `pnpm health schedule print` imprime la tarea diaria de Task Scheduler (Windows) o la línea cron, sin instalar nada ni incrustar el webhook.
- `node servers/hik-router-mcp/dist/index.js --http` arranca el umbrella en Streamable HTTP (`127.0.0.1:8790/mcp` por defecto, `GET /healthz`) para conectores remotos tipo ChatGPT. Es single-tenant. Sin auth por defecto (solo demo con tunel, `operator` y `readonly`); con `HIKROUTER_AUTH=oauth` + `HIKROUTER_OAUTH_PASSWORD` (>=8) + `HIKROUTER_OAUTH_ISSUER` publica metadata OAuth, `/authorize` con PKCE S256, `/token`, DCR `/register` y exige Bearer en `/mcp` (tokens en memoria; los clientes DCR se guardan en `.cache/oauth/clients.json` o `HIKROUTER_OAUTH_CLIENTS_FILE` y sobreviven al reinicio). Host no loopback exige `HIKROUTER_HTTP_ALLOW_REMOTE=1`.
- `pnpm setup-hikcentral` es el instalador guiado en español para quien no programa: pregunta paso a paso (HikCentral, HPP, HKC, equipo, clientes); ENTER salta el paso; lanza `add-device`/`setup-clients` como subproceso; `--dry` solo enseña el guion.
- `pnpm setup-clients` escribe rutas absolutas (`process.execPath`) en Claude, Cursor, OpenCode, Hermes (`%LOCALAPPDATA%\hermes\config.yaml` / `~/.hermes/config.yaml`, clave `mcp_servers`) y el resto de la lista; Cursor global+proyecto; por defecto arranca cada entrada (`verify ok: N tools`) y sale 1 si falla. `--profile operator` pone `HIKROUTER_PROFILE=operator` y los `*_READONLY` (incluido `HIKROUTER_READONLY` y `HIKCONNECT_READONLY`). `.cursor/` es local. Guía: `docs/INSTALACION.md`.
- `pnpm health schedule install|remove|status` instala, consulta o quita la tarea diaria en Windows (wrapper `.cache/health/run-alert.ps1` 600, webhook fuera de los argumentos); `pnpm health report --weekly` genera HTML+CSV en `.cache/health/reports/`. Email SMTP/Telegram se prueban con `pnpm health notify test` y se activan con `--notify`; queda la aceptación de 7 días.
- `pnpm verify-registration` arranca cada server real por stdio y compara `tools/list` + `prompts/list` con `TOOL_DEFS`; no necesita credenciales y **no cubre el router**.
- `pnpm hikui-check` valida la venv/Playwright/Chromium de Hikui sin credenciales; `pnpm inventory` produce una foto redactada de los equipos agrupada por `HIKDEVICE_SITE`, y `pnpm inventory --probe` añade topología real (modelo, serie, firmware y canales online/offline) consultando el router en serie. `--probe` es la única opción que toca la red; un ACS anota las rutas de canales como no aplicables (sin aviso) y no tumba el inventario.
- `pnpm doctor` y `pnpm setup` son builtins de pnpm que tapan los scripts del repo: por eso existen `selfcheck` y `bootstrap`. Node intercepta `--env-file`, así que el flag del script se llama `--dotenv`.

## Mapa del código

- `packages/shared/src/` — HTTP/auth/contratos/catálogos/búsqueda. Es la única implementación de `isapi.ts`, `envFile.ts`, `eventHttp.ts`, `bridge.ts` y `know/`.
- Cada server: `src/index.ts` (registro MCP + schemas zod; `if (visible.has('x')) wrap(...)`) y `src/tools.ts` (`TOOL_DEFS` + `switch` en `runTool`). hpp/hkc usan `src/toolNames.ts`.
- `packages/shared/src/catalog/` — **generado y versionado** (funciona en un clon sin PDFs): hc 234 rutas, hpp 60, hkc 117, ISAPI 3811 (1081 read-only).
- Router: multiplexa hijos por stdio; dueño de cada tool = prefijo; orden API-first (`hikcentral → hikcentral-admin → hikdevice → hikpartnerpro → hikconnect → hikui`); un hijo caído se reporta por stderr y no tumba el umbrella. Tool nueva en un hijo **aparece sola** en el umbrella; el umbrella añade `hik_doctor` (fan-out de los cinco doctores), el bus de eventos `ev_sources`/`ev_poll`/`ev_recent` y aplica la política global de escritura antes de despachar.
- El bin de un server es `dist/index.js`: `dist/` viejo o ausente = tool que "no aparece" sin error. `tsconfig.build.json` separado es obligatorio.

## Añadir una tool (5 pasos, en orden)

`TOOL_DEFS` (o `TOOL_NAMES`) → `switch` en `runTool` → línea de registro en `src/index.ts` → test de la lista → test del gate `registers every tool` (spawna el server real). Si el gate falla, te falta `index.ts`. `annotations` salen de `TOOL_DEFS` (`annFor`); los `prompts` (`server.prompt`) **no** los cubre `verify-registration`, así que no añadas prompts sin test de `prompts/list`. `visibleTools(profile)` puede ocultar tools; el gate compara contra lo declarado.

Presupuesto de contexto: el `tools/list` del umbrella pesa ~116 KB ≈ 29k tokens **en cada sesión**; cada tool nueva suma ~200-400 tokens. El inputSchema pesa más que la descripción: **agrupa acciones en una tool** (las 16 tools ACS de las fases B+C costaron +7,3k tokens).

## Seguridad (no negociable)

- Solo lectura por defecto. Escritura = `confirmed:true` + `dry_run` (default **true**, también en tests: el envío real exige `dry_run:false`). `HIKCENTRAL_READONLY=1` / `HIKDEVICE_READONLY=1` / `HPP_READONLY=1` / `HIKCONNECT_READONLY=1` desregistran writes en `runTool`; se leen del env al boot. `HIKCENTRAL_ADMIN_READONLY=1` desregistra `hca_write`.
- `hca_write` (Bumblebee): allowlist curada de **29 rutas** sobre el denylist duro, read-modify-write (el servidor valida el registro completo), y auditoría de cada decisión (denegado, dry-run y enviado). Las 6 originales (POST `LogicalResource/Areas`, PUT/DELETE `Areas/{id}`, PUT `Elements/{id}`, PUT `SystemConfig/NTPSettings`, PUT `AlarmLog/Affirm`), más `setting_set` (22 ajustes de `Platform/*/SystemConfig/**` y de almacenamiento; solo los campos curados de `settings.ts`) y `record_sync` (POST `BaseVideo/V0/RecordSetting/Rule/SyncDeviceRecordings`). Las 13 acciones marcadas `danger` exigen además `danger_ack` con la frase exacta `CAMBIA <key>`: sin ella no se envía nada y la respuesta pide confirmación al usuario. Contrato medido en una ruta (2026-12-11, no-op, code 0); las rutas que responden 217 a `MT=GET` quedan fuera porque sin GET no hay read-modify-write.

- **Política global del umbrella**: `HIKROUTER_POLICY=readonly|operator|admin` es el preset. `readonly` deniega toda escritura; `operator` deniega las destructivas (todo write lleva `destructiveHint`); `admin` permite escribir pero exige `approval:{reason, by?}` en cada destructiva y la anuncia en el `inputSchema`. Sin preset se mantiene el comportamiento anterior; `HIKROUTER_READONLY=1`, `HIKROUTER_WRITE_ALLOW` y `HIKROUTER_WRITE_BUDGET` siguen mandando, y un preset desconocido cae a `readonly`. El audit (`HIKROUTER_AUDIT_FILE` o `MCP_AUDIT_FILE`) guarda `operator` (`HIKROUTER_OPERATOR` o usuario del SO), `session` (`HIKROUTER_SESSION`), `approval_by`/`approval_reason` y nunca los argumentos; una denegación por `HIKROUTER_PROFILE` también se audita. `HIKROUTER_PROFILE=operator` recorta `tools/list` y `tools/call` al diagnóstico (`PROFILE_BLOCKED` fuera de la lista; `full` o ausente = catálogo completo). La clasificación de escritura usa `destructiveHint`/`readOnlyHint` y, para Hikui (sin annotations), un set de tools mutantes.
- **El agente nunca ve un código crudo solo**: si el firmware devuelve un enum/estado numérico, se conserva el valor pero siempre con su traducción al lado (`gatewayState`/`channelState`/`describeChannel`).
- Las tools híbridas (ACS, passthrough) son `write:false, hybrid:true`: **siguen visibles** con `*_READONLY=1` y cada rama de escritura comprueba `cfg.readOnly` por su cuenta. `annFor` trata `hybrid` como escritura.
- Passthrough: `hc_api_call` / `hpp_api_call` / `hkc_api_call` solo aceptan rutas del catálogo; `hd_isapi_call` valida con `checkIsapiRoute` (denylist: formateo, factory reset, firmware, reboot, usuarios, config/export). Con READONLY, `hpp_isapi_passthrough` y `hkc_isapi_passthrough` quedan en GET.
- Secretos solo por env o `secrets/` (git-ignored, 600). `pnpm add-device` / `pnpm setup-secrets` nunca por chat. Errores nombran variables, nunca valores. `pnpm audit-clients` dice qué archivo lee cada cliente y cuáles son sombras.
- `redact()` tapa cualquier clave cuyo nombre contenga `token`/`secret`; por eso un número no secreto jamás se llama así (`validity_ms`, no `token_valid_ms`). `redactForAudit` tapa además `authentication`/`validateCode`; la salida de la tool conserva `authentication` porque `hc_video_download` la necesita.
- TLS: `NODE_EXTRA_CA_CERTS` + `HIKCENTRAL_CA_FILE` al mismo PEM (Node lo lee solo al arrancar). `NODE_TLS_REJECT_UNAUTHORIZED=0` solo en lab; `selfcheck` lo marca `TLS_DISABLED`.
- Video = solo URLs. `isapiStream` es la única lectura larga: `AbortController` antes del fetch + `budgetMs`/`maxParts` (`truncated:true` es normal). `hc_view_camera` sirve el player en `127.0.0.1` con token de un uso (file:// no reproduce HLS). La única escritura de video a disco es `hc_video_download_status save:true`: solo hosts de `HIKCENTRAL_HOST`, tope 200 MB/120 s, a `.cache/hikmcp/videos/` o `HIKCENTRAL_VIDEO_DIR`.

## Config y env

- Config perezosa: los 4 servers arrancan sin credenciales y fallan por llamada con `isError` nombrando variables. Hot-reload de equipos por mtime.
- `hikcentral-admin-mcp` (Bumblebee): `HIKCENTRAL_WEB_HOST` / `HIKCENTRAL_WEB_USER` / `HIKCENTRAL_WEB_PASS` (portal web; login Crypto + SHA-256 iterado y cookies de sesión), `HIKCENTRAL_WEB_TIMEOUT_MS`, `HIKCENTRAL_ADMIN_READONLY=1`, auditoría en `HIKCENTRAL_AUDIT_FILE` / `MCP_AUDIT_FILE`; `HIKROUTER_EXCLUDE=hikcentral-admin` lo quita del umbrella. `hca_tour` mapea la UI (277 secciones, 18 módulos) y dice qué tools tocan cada sección.
- Layout de secretos: `secrets/hikcentral.env`, `hikpartnerpro.env`, `hikconnect.env` + `secrets/devices/<alias>.env`. Cada server carga su product-file tras el `.env` (solo rellena lo que falte; raiz y env real mandan). Alta/rotacion: `pnpm setup-secrets` (panel local 127.0.0.1+token, guardado por tarjeta, "probar conexion" reutiliza el secreto guardado sin enviarlo al navegador) o `pnpm add-device` (terminal); los dos escriben ahi y sacan las claves del `.env` raiz para no duplicar fuentes. `pnpm inventory` los agrupa por sitio sin leer la contrasena. Hot-reload de equipos por mtime. El panel guarda `last_verified_at`, el ultimo error y el cooldown en `.cache/setup-secrets-state.json` (sin secretos); tras tres fallos seguidos espera 60 s, y sube a 5/15 min para evitar bloquear la cuenta ISAPI.
- `envFile.ts` busca `.env` en `cwd`, `..`, `../..`; override `HIKCENTRAL_ENV_FILE` / `HPP_ENV_FILE` / `HIKCONNECT_ENV_FILE` / `HIKDEVICE_ENV_FILE`; el env real siempre gana.
- `secrets/devices/` es **solo perfiles de equipo**: `readDeviceSecretDir` lee todos los `*.env` y revienta si alguno no define `HIKDEVICE_USER`/`HIKDEVICE_PASS`, lo que rompe todas las `hd_*` con error CONFIG. Nada de scratch ahi (los `.env` de producto viven un nivel arriba y el loader los ignora).
- `HIKDEVICE_PROFILES` es obligatorio con más de un equipo; sin él la tool sin `device` elige uno arbitrario (`selfcheck` avisa `HD_NO_PROFILE_LIST`).
- `HIKDEVICE_AUTH=auto|digest|session` (default `auto`, también por perfil con `HIKDEVICE_PROFILE_<ALIAS>_AUTH`).

## Gotchas de build y sesión

- **Reconstruir tumba las conexiones MCP vivas.** Tras un build: `opencode service restart` desde la raíz (cerrar la TUI no basta). Sin eso el cliente sigue sirviendo el catálogo anterior aunque `dist/` ya tenga la tool nueva.
- `search()` con 0 tools **no** indica desconexión. Llama una tool; `Unknown tool` = desconectado.
- `opencode.jsonc` tiene **una** entrada `hikvision` = el umbrella, `cwd:"."`, `timeout.startup:60000`. No pongas credenciales ahí: `{env:VAR}` no se hereda al servicio en background, y cada server lee `.env`/`secrets/`.

## Contratos medidos (no re-descubrir)

Detalle completo en `servers/hikcentral-mcp/LIMITACIONES.md` y `docs/LIMITACIONES-HIKVISION.md`; aquí solo lo que rompe un diagnóstico.

**ISAPI / gateway**
- ISAPI responde **XML aunque pidas JSON**; un string que empieza por `<` se envía como `application/xml`; contenedor vacío = `{}` (`xmlToObject`/`parseIsapiBody`).
- Auth `auto` = Digest MD5 y solo cae al login de sesión si el 401 no trae challenge Digest usable (SHA-256 + rondas + cookie `WebSession`, cacheada 5 min). Cookie compartida entre llamadas; re-login una vez si el equipo la rechaza.
- `online` ISAPI es string `"true"/"false"`; en gateway `status:2` = **offline**; en móviles `0/1` va invertido. Usa `gatewayState()`/`channelState()`/`describeChannel()`.
- Permisos: la UI miente (Guest responde como Operator en casi todas las lecturas); solo Administrator desbloquea. Sonda: `node servers/hikdevice-mcp/scripts/probe-privileges.mjs <alias>`.
- HTTP firmware: **403** = sin permiso **o ruta inexistente** (no distingue); **503** = no implementado o id inválido; 404 casi nunca. Descubre ids reales, no los inventes.
- Fechas gateway: `yyyy-MM-ddTHH:mm:ss±HH:MM` sin ms ni `Z`. Descarga: ventana máxima 60 s (`hc_video_download_stitch` parte tramos largos en segmentos sueltos); `downloadID` caduca a los 10 min.
- Disco local solo en `/ContentMgmt/Storage/hdd` (MB). El gateway no expone disco (`NO_DISK_TELEMETRY` con IPs para handoff): `hc_site_health` no ve discos y `hd_site_health` no sabe IPs, se complementan.
- Campo ausente = `unknown`, nunca `offline`. Fallo parcial = `*_UNREPORTED` + `degraded[]`, nunca lista vacía.

**Canales y códec (NVR)**
- `hd_channel_add` = `PUT /channels/<id>` con **un** nodo `<InputProxyChannel>` (namespace `hikvision.com/ver20`, sin `<?xml?>`), no `POST` ni la lista completa: los slots son fijos y mandar la lista podría limpiar los demás. `srcInputPort:1` si la cámara es de un canal.
- Un slot **plug&play es de solo lectura** (editar da 403): primero flipear a `manual` conservando la IP. Dos canales no comparten IP (el segundo PUT da 403 hasta liberar la dirección). Revert a plug&play sin dirección = 400. `hd_channel_remove` da 403 con operator y con admin = firmware. `hd_channel_search` tarda 6-7 s.
- Mover cámara = 3 PUTs verificados: destino a `manual` conservando su IP → origen a `plug&play` con PUT completo → destino toma la IP liberada. El NVR puede sustituir la IP que mandes al adoptar. Hueco de grabación entre los dos últimos: hacerlos seguidos.
- El 403 en PUT de canales con operator es **cuenta**, no firmware (corrige el diagnóstico viejo). La etiqueta `[operator]` de `capabilities` es fija de la tool y no sirve para inferir la cuenta.
- Password de cámara nunca en el chat: `hd_channel_move` con `useRecorderPassword` reusa la del grabador. (El diálogo nativo del OS se descartó: en sesiones sin escritorio abre invisible.)
- Cambio de códec H.265→H.264 duplica **solo** `vbrUpperCap`; el resto queda intacto. Edge/Chrome no decodifican HEVC por MSE: `hc_view_camera` avisa en `warning` si el m3u8 trae `hvc1`/`hev1` (solo si pudo leerlo).

**Eventos push (ISAPI)**
- El receptor bindea `0.0.0.0` (nunca `127.0.0.1`) y el slot ISAPI apunta a la IP LAN del PC. `hd_event_watch` bindea el **`portNo` del slot**, avisa con `target_is_this_machine:false` si esa IP no es local, y `EADDRINUSE` casi siempre es un `pnpm listen-events` vivo.
- `hd_event_http_set` exige el wrapper `<HttpHostNotificationList>` (`PUT`, namespace `isapi.org/ver20`); nodo pelado o JSON = 400. `hd_event_http_test` da 403 con operator y admin = firmware: la prueba real es una alarma con `pnpm listen-events`.
- `hd_event_trigger_set` hace **merge** (GET + conserva + suma): el PUT pela el trigger y mandar solo lo nuevo borra el linkage.
- Parseo de Buffers (para no corromper el JPEG) en `packages/shared/src/eventHttp.ts`, compartido por script y tool.

**Video**
- Primer poll de descarga **siempre** `percent:"0"` (el job solo se encola; el segundo, 20-40 s después, ya dice 100). Usa `wait:<segundos>`; un 0 aislado no prueba nada.
- `url`+`authentication` de `playbackURLs` son por cámara, no por ventana. Que no traiga `list[]` no significa "sin grabación". `recordLocation:1` no impide el download on-prem. `code 140` tiene dos causas (sub-stream sin `recordType:1` y `storageLocation:1` no soportado).
- Al llegar a `percent:100` el archivo servido es **provisional** (cabecera `IMKH`, no reproduce). `saveDownload()` reintenta la misma URL hasta que el contenedor sea real (`ftyp`/`RIFF` + `content-length`), con `HIKCENTRAL_VIDEO_SETTLE_DELAY_MS` (5 s por defecto) y devuelve `attempts`.
- `hd_video_search`: track = `canal*100+1` (canal 8 = 801). El firmware **ignora el offset y `TimeType`** y compara los dígitos contra su **reloj local**; la `Z` de petición y respuesta es mentira. La tool convierte con el offset de `/System/time` y anota `start_local`/`start_utc`. Los items están en `matchList.searchMatchItem`; `responseStatus` es el string `'true'`; `record/tracks` miente. `playbackURI` es RTSP, ningún navegador lo abre. ISAPI no tiene historial de eventos (solo push).
- Playback en navegador: el HLS **en vivo** del gateway funciona (200 + CORS); el HLS **grabado** da 404 en esta instalación y devuelve la misma URL cacheada para ventanas distintas → **nunca prometas que ese m3u8 existe**. go2rtc sirve el vivo pero no el playback de este firmware; `/api/frame.jpeg` shella a `ffmpeg` y el HLS sale en el puerto de la API. Ver `docs/GUIA-VISIONADO.md`.

**ACS**
- Terminal (medido en DS-K1T342MFWX-E1): `GET /AccessControl/capabilities?format=json` devuelve una **raíz plana** con 121 flags `isSupport*` (valores string). Buscar "el primer hijo con objeto" devuelve `EmployeeNoInfo` y deja todos los flags en `null`: itera la raíz plana.
- Los bodies de tarjeta no son los del manual: alta `PUT /AccessControl/CardInfo/SetUp` con `{CardInfo:{employeeNo,cardNo,cardType:"normalCard",checkCardNo:true,checkEmployeeNo:true}}`; borrado `PUT /AccessControl/CardInfo/Delete` con `{CardInfoDelCond:{CardNoList:[{cardNo}]}}`; `CardInfo/Count` responde `{CardInfoCount:{cardNumber}}`.
- `UserRightHolidayGroupCfg` y `UserRightHolidayPlanCfg` son recursos distintos (grupo vs fechas); los flags son `isSupportCardRight*` (CardRight, no UserRight).
- `scan:true` no puede deducir "existe" de un 200: el equipo devuelve la plantilla por defecto para cualquier id. Clasifica `configured`/`unconfigured`/`not_readable` y acota con `scanMax` (16 por defecto, 128 tope).
- `AcsWorkStatus` trae el lector en `cardReaderOnlineStatus`. `GET /VideoIntercom/deviceCommunication` no devuelve la contraseña SIP en lectura.
- El terminal **no crea** plantillas de permiso, solo las configura: `hd_acs_rights` es "estos ids existen, configúralos". Toda escritura es read-modify-write (omitir un campo no lo borra).
- HKC ACS (`hkc_acs_access|persons|events|vehicles`): bodies literales de la guía V2.15.500. La paginación no es uniforme (`pageIndex`/`pageSize` + `totalCount`, pero `vims/v1/tempauth/list` usa `pageNum` y no trae total); `persons/list` y `certificaterecords/search` llevan filtro anidado; los niveles de acceso van dentro del body (`{accessLevelSearchRequest:{...}}`) y vuelven en `accessLevelResponse.accessLevelList` (`totalNum`); `persons/list` devuelve `personList` en la raíz; el campo real es **`aceessLevelList`** (doble "e", nombre del fabricante); `clientLocalTime` con offset numérico, nunca `toISOString()`; `tempauth/add` **no existe** (solo list/get/update/delete).

**HPP / HKC**
- `HPP_TIMEOUT_MS` y similares son **constantes**, no env vars. `hpp_whoami` necesita `ensureAuth()`, no `currentAuth()`. `hpp_site_health` agrega `device/list` (el `health/report` se eliminó). Webhook y poll MQ son **incompatibles** en la misma AppKey. `hpp_isapi_passthrough` valida el URI antes del token y responde raw.
- HKC: AK/SK → `POST /api/hccgw/platform/v1/token/get` → `{accessToken, expireTime (epoch s, 7 días), areaDomain}`; el resto usa cabecera **`Token:`**. El host lo manda el `areaDomain` de la respuesta, no se hardcodea (`hkc_whoami` muestra los dos). `online` de cámara es string `"1"/"0"`, `onlineStatus` de equipo es número; el serial del detalle es `deviceSerialNo`. Cola MQ: 3 días y un lote con `messages/complete` no se vuelve a pedir. HLS/RTMP no existen en India/Rusia y el cifrado de stream los desactiva. `isapi/proxypass` = `{method,url,id,contentType,body?}` con `url` = uri ISAPI e `id` = device id.

**Doctores y búsqueda**
- `*_doctor`: solo lectura y sin credenciales a propósito (un doctor que necesita credenciales no puede reportar que ese es el problema). Nunca lanza; `probe:true` es lo único que toca red. Un finding nombra variables, ficheros, hosts y conteos; **jamás valores**.
- Knowledge: BM25 léxico (acentos plegados, stemming ES/EN, sinónimos ES→EN) + híbrido ONNX local **opt-in** con fusión RRF. El híbrido solo actúa si existe `.knowledge/embeddings/index-*.bin` con el fingerprint del corpus y el encoder instalado; si no, `mode:'bm25'`. `bootstrap` **no** construye el índice: `pnpm eval-knowledge` no le vio ventaja (hit@1 48% vs 45%, +377 MB, 4× latencia). Variables: `HIKMCP_EMBED=0`, `HIKMCP_EMBED_MODEL` (default multilingüe), `HIKMCP_EMBED_DTYPE`, `HIKMCP_EMBED_ENDPOINT`, `HIKMCP_RRF_SEMANTIC` (0.33; con 1:1 un candidato flojo desbancaba un código exacto). `selfcheck` reporta `HYBRID_INDEX|HYBRID_STALE|HYBRID_NONE|HYBRID_OFF`.
- Clasificación del corpus (`know/product.ts`): `product` ∈ hikcentral | hikpartnerpro | isapi | hikconnect | other; `authority` = `official` salvo `ApiDocs/` (guía SYSCOM, penalizada x0.85); `specialized_tool` = `*_knowledge_search` del producto, `null` solo para `other`.
- `pnpm setup-player` sin argumentos es **diagnóstico**, no instalador (`--install` es lo único que descarga). `findBridge()` es la única respuesta a "¿hay go2rtc?" y la comparten script y `hd_doctor`; `HD_NO_PLAYBACK_BRIDGE` es info. El pin es TOFU (go2rtc no publica checksums); sin hash, `install()` rechaza salvo `--allow-unverified`.

## Corpus y catálogos

- `doc/` y `.knowledge/` están git-ignored: un clon limpio no tiene PDFs ni YAML. `pnpm sync-knowledge` los baja y verifica SHA-256 contra `knowledge.lock.json`. `doc/` es **efímero** (se puede borrar; el sync lo reconstruye idéntico): lo vivo es `.knowledge/` + el lock commiteado.
- Regenerar catálogos: `extract-manuals.py` primero (deja `.knowledge/raw/` y `manifest.json`); después `node scripts/build-endpoint-catalog.mjs` (hc desde `doc/Hikcentral/openapi-api.yaml`, hpp/hkc desde las guías ya extraídas en `.knowledge/raw/`) y `node scripts/build-isapi-catalog.mjs` (exige `manifest.json`). Si el corpus va por delante, los catálogos salen viejos.
- `extract-manuals.py` extrae PDF y xlsx. La colección Postman de ACS (`ISAPI Control de Acceso.postman_collection.json`, vía `pnpm ingest-docs`) es la única fuente de los cuerpos reales de tarjeta/huella/rostro/visitante.
- El catálogo ISAPI es **aumento, nunca gate**: clasifica read/write y sugiere rutas cercanas (`known`/`suggest`); la denylist sigue siendo la puerta.

## Release (repo privado)

- Nada de npm/registry/`server.json`/`mcpName`: se quitó el 2026-10-01 tras añadirse sin autorización.
- **Nunca** bumpear `VERSION`, tocar `package.json` ni publicar sin pedido explícito: pregunta antes con `question` si algo sugiere "publicar" o "versionar".
- `VERSION` vive en `packages/shared/src/version.ts`; `pnpm check-versions` exige que coincidan **8 manifests**. Semver: 1.1.0 feature compatible, 1.0.1 fix/docs, 2.0.0 breaking. (`CONTRIBUTING.md` aún dice 5 manifests: manda `check-versions`.)

## Diagnóstico rápido

| síntoma | comando |
|---|---|
| tool no aparece | `pnpm verify-registration` (registro vs sesión vieja) |
| error o síntoma ISAPI | `hd_guide` (síntoma o statusCode/subStatusCode; guía la UI y la escritura gateada) |
| config dudosa | `pnpm selfcheck` (pegable en ticket, sin secretos) |
| permisos ISAPI | `node servers/hikdevice-mcp/scripts/probe-privileges.mjs <alias>` |
| live verify (con creds, nunca en CI) | `node servers/hikcentral-mcp/scripts/live-verify.mjs`, `servers/hikpartnerpro-mcp/scripts/live-verify.mjs` |
| versiones desalineadas | `pnpm check-versions` |
| cliente no ve el catálogo nuevo | `opencode service restart` desde la raíz |

## Dónde está el detalle

`docs/LIMITACIONES-HIKVISION.md` (contratos medidos, ACS, playback), `servers/hikcentral-mcp/LIMITACIONES.md` (§9 descarga, §13-14 player), `docs/INSTALACION.md` (clientes, Hermes, OpenRouter, perfil operador), `docs/GUIA-VISIONADO.md` (playback en navegador), `skills/hikmcp/SKILL.md` (instalación para agentes). `docs/CONEXION-CLIENTES.md` y `docs/GUIA-MONTAJE-DESDE-CERO.md` redirigen a la guía única. Archivo histórico en `docs/archive/`: `CONTRATO-TOOLS.md`, `ROADMAP-UNIFICACION.md`, `JARVIS.md`, `ALMACEN-VECTORIAL.md`, `ALCANCE-CLAUDE-DESKTOP.md`.
