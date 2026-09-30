# AGENTS.md — HikMCP

Monorepo pnpm: **3 servidores MCP independientes** + `packages/shared/` (auth, audit, paging, envFile, isapi).

| server | prefijo | speaks | blast-radius |
|---|---|---|---|
| `servers/hikcentral-mcp/` | `hc_*` | gateway Artemis OpenAPI (HMAC) | puertas/PTZ/Alarmas de un sitio |
| `servers/hikpartnerpro-mcp/` | `hpp_*` | HPP OpenAPI cloud (Bearer) | cuenta de partner cloud |
| `servers/hikdevice-mcp/` | `hd_*` | ISAPI nativa del equipo (Digest) | disco/firmware: **puede formatear** |

**No unificar**: auth, red y blast-radius son distintos (on-prem vs cloud vs device). Cada server se instala solo si el cliente tiene esa tecnología; no dependen entre sí. Prefijos `hc_*` / `hpp_*` / `hd_*`.

## Comandos (verificados 2026-09-29, Node >=22.12, pnpm 10.34.6)
- Gates raíz (orden): `pnpm lint` → `pnpm typecheck` → `pnpm test` (**286 tests**: shared 157, central 62, hikdevice 45, hpp 22). Central expone **24 tools** (18 read + 6 write); hikdevice **13 tools** (10 read + `hd_event_subscribe`, `hd_smart_test`, `hd_reboot`); hpp **8 tools**.
- Foco por paquete: `pnpm --filter @hikmcp/shared exec vitest run test/<file>.test.ts` (igual para `@hikmcp/hikcentral-mcp`, `@hikmcp/hikpartnerpro-mcp`, `@hikmcp/hikdevice-mcp`).
- Build server: `pnpm --filter @hikmcp/hikpartnerpro-mcp build` (emite `dist/index.js`, el `bin`).
- `pnpm lint` = solo `scripts/check-no-secrets.mjs` (bloquea `.env`, `config.local.json`, `.pem`, `.key` trackeados). No hay eslint/prettier. CI: `.github/workflows/ci.yml` (build → lint → typecheck → test).
- `tsconfig.build.json` separado es obligatorio: sin él `outDir: dist` se resuelve desde `tsconfig.base.json` y rompe el `bin`.
- Los servers resuelven `@hikmcp/shared` desde `dist/`: en clon limpio (y **tras cada cambio en `packages/shared`**) corre `pnpm -r --if-present build` ANTES de `typecheck`/`test`. El CI ya lo hace en ese orden; si un script manual importa de `dist/`, rebuild primero o estarás depurando código viejo.
- Live verify HPP (manual, con credenciales reales, nunca en CI): `node servers/hikpartnerpro-mcp/scripts/live-verify.mjs`.
- Live verify Central (igual, manual): script en `servers/hikcentral-mcp/scripts/live-verify.mjs`, carga el `.env` raíz. Gateway local verificado 2026-09-29: HikCentral Professional V3.1.0.0, 16 cámaras, ptz dry_run OK. Peculiaridades: cert autofirmado → `NODE_TLS_REJECT_UNAUTHORIZED=0` solo para esa run; gateway lento (>10s) → `HIKCENTRAL_TIMEOUT_MS` (default 10000 en cliente, el script pone 60000 si no está seteado).
- **No hay live-verify para hikdevice**: se ejercita con un script temporal contra `runTool` + `secrets/*.env`, y se borra. Los tests de `hd_*` mockean `isapiGet`/`isapiPut`/`isapiStream`; el comportamiento real de red solo se ve en el NVR.

## Estado ramas
- `main` = `origin/main`, sin trabajo pendiente de push. El server HPP ya está mergeado. `docs/superpowers/{specs,plans}` cubre solo Central y HPP: **hikdevice no tiene spec ni plan escrito**.

## Modelos / tokens (incidente 2026-09-29)
- Plugin `superpowers` ELIMINADO de `~/.config/opencode/opencode.jsonc` (era el que ordenaba el final review "on the most capable model" y disparó Grok 4.7: 6m25s, ~mitad de la cuota mensual). Modelo default fijado a `opencode-go/deepseek-v4-flash` top-level.
- REGLA QUE MANDA: NUNCA cambiar de modelo ni despachar subagents fuera de `opencode-go/deepseek-v4-*` sin preguntar antes con la tool `question` (grok/gpt/luna prohibidos salvo petición explícita). Si algo pide otro modelo: no hacerlo y avisar ("oye, esto pide X, ¿lo autorizas?").
- El final review de `feat/hikpartnerpro-mcp` ya se hizo inline sin subagents: no re-lanzarlo.
- Cuando el usuario pida "analizar / dime qué opinas", entrega análisis + recomendación de ruta **inline**: no despaches subagents para eso.

## Contrato HPP verificado en vivo (el código manda, la doc de terceros miente)
- Auth: `Authorization: Bearer {token}` (no `Token:`); token host fijo `https://api.hik-partner.com`, resto de hosts desde `areaDomain` (nunca hardcodeados); `Content-Type: application/json;charset=UTF-8`; timeout 10s.
- Lista paginada: `data.rows` + `data.total`; pero `device/camera/list` devuelve **array plano** y pide `deviceSerial` en el body (no `serialNo`); serial del equipo = `deviceSerial`.
- `errorCode` es **string** (`"0"` éxito). `mq/subscribe` exige `subType` + `subMode`; se cierra con `mq/subscribe` + `subType: 0` (NO existe `/v1/mq/unsubscribe` — el plan Task 5 dice `unsubscribe`, el test `events.test.ts:45-51` es la verdad).
- Paginación: `pageSize` default 50 / max 500 / tope 50 páginas; envelope `{ total, returned, has_more }`. `hpp_events_poll`: tope 100 eventos, ACK garantizado, `duplicate_risk` si el ACK falla.

## Contrato HikCentral verificado en vivo (V3.1.0.0, 2026-09-29)
- **Fechas**: `playbackURLs`/`download` sólo aceptan `yyyy-MM-ddTHH:mm:ss±HH:MM` (offset numérico, **sin milisegundos**, `Z` rechazada). `packages/shared/src/hikTime.ts:normalizeGatewayTime` convierte las formas laxas; nunca construyas la fecha a mano.
- **Video = URLs**: el MCP jamás hace streaming. `previewURLs` acepta `rtsp|websocket|hls|rtmp` (`ws` NO); `hls`→`http://…:83`, `websocket`→`ws://…:559`, `rtmp`→`rtmp://…:1935`.
- `hc_view_camera` (HLS por defecto) genera un player HTML autocontenido en `%TEMP%/hikmcp-players` (o `HIKCENTRAL_PLAYER_DIR`), sin dependencias npm: usa hls.js por CDN con `lowLatencyMode` (los segmentos fMP4 de ~0.35s existen con los defaults y dan `bufferStalledError`). **La playlist HLS responde 200 SIN header Authorization** → se abre en cualquier navegador, sin proxy. El player NUNCA escribe el `authentication` a disco. `open:true` (lanza el navegador del SO) exige `confirmed:true`; por eso la tool es read, no write.
- `recordType: "0"`=principal funciona; `"1"`=auxiliar da `code 140` si no está configurado. `hc_snapshot` devuelve `code 0` con `data: null` si no hay recurso de snapshot.
- Equipos: `hc_device_list` (`/api/resource/v1/encodeDevice/encodeDeviceList`) trae nombre/IP/puerto/modelo/serial/estado. `encodeDeviceInfo` da `code 8` en V3.1.0.0 y `advance/encodeDeviceList` duplica el normal → no hay tool de detalle.
- Zonas/sitios: `/api/resource/v1/regions` devuelve claves **minúsculas** (`indexCode`/`name`), no `IndexCode`/`Name` como el `resDemo` del YAML. `siteIndexCode` está marcado `required:true` en el YAML pero el gateway responde sin él → queda opcional. `recordServer/recordServerList` devuelve `{total:0}` **sin clave `list`** cuando no hay nada, y sale vacío en NVRs con disco local (el `hddList` sólo existe en `recordServerInfo` de servidores centralizados) → **no hay forma vía OpenAPI de ver el espacio en disco de un NVR con disco local**.
- Eventos: `eventRecords/page` exige TODOS estos campos o `code 2` (`pageSize` sí o sí; `eventTypes` en plural, CSV; `srcType` ∈ `region|acsDevice|door|encodeDevice|camera`). `subSrcType`/`subSrcIndexs` sólo para listas negra/blanca ANPR. `eventRecords/controlling` (ACK) pide `eventIndexCodes` + `controlType` y da `code 128` si ese evento ya no existe.
- Descarga en 2 pasos: `downloadID` válido **10 min** y **ventana máx. 1 min por llamada** (`code 2 "beginTime and endTime"` para 2 min+, el mismo mensaje que fecha inválida → se valida en cliente). Eventos: `eventDest` debe ser un endpoint REST **del host que corre el MCP**; el MCP no incluye receptor.
- Limitantes completos con evidencia: `servers/hikcentral-mcp/LIMITACIONES.md`.

## Contrato ISAPI / hikdevice-mcp (verificado 2026-09-29)
- **Segunda API, distinta del gateway**: ISAPI es la API nativa del equipo. Vive en `http://<host>/ISAPI` (**puerto 80**, HTTP plano, NO https) y el handshake es **HTTP Digest MD5 con `qop=auth`**, no HMAC. Verificado: puerto 80 → `401` con `WWW-Authenticate: Digest realm="…", algorithm=MD5, qop="auth"`; puertos 8000/443/8443/554 → sin respuesta. El NVR del operador es `192.168.10.164`.
- Funciona **aunque la plataforma de gestión esté caída** — por eso es server aparte y no un tool más de Central.
- `packages/shared/src/isapi.ts` (`readDeviceConfig`/`isapiRequest`/`isapiGet|Put|Post`/`isapiStream`/`readDeviceProfiles`/`resolveDeviceProfile`/`parseDigestChallenge`/`digestResponse`/`parseIsapiBody`/`xmlToObject`): Digest MD5 con `node:crypto`, **cero deps**; handshake de 2 patas (401 → recomputar → reenviar); soporta RFC 2069 (sin qop) y `qop=auth`; **rechaza `qop=auth-int` explícitamente** en vez de mandar un hash malo. Hash contra los vectores del RFC 2617 §3.5 y RFC 2069.
- **ISAPI devuelve XML, no JSON.** Verificado en V4.90.310: mandando `Accept: application/json` igual responde `content-type: application/xml; charset="UTF-8"` — el header NO es el interruptor en este firmware. Por eso `parseIsapiBody` (JSON si empieza por `{`/`[`, XML si empieza por `<`, si no `BAD_BODY`) y el parser propio `xmlToObject` (CDATA, entidades, hermanos repetidos → array, conserva ceros a la izquierda, rechaza tag de cierre que no corresponde y documento truncado). Hay tests de todo esto.
- `SECRET_KEYS` incluye `authorization` → un header Digest nunca llega al audit.
- Tools: `hd_device_info`, `hd_system_info`, `hd_storage_checks`, `hd_storage_mounts`, `hd_record_tracks`, `hd_input_channels`, `hd_channel_status`, `hd_network_interfaces`, `hd_event_capabilities`, `hd_event_stream` (read) + `hd_event_subscribe`, `hd_smart_test`, `hd_reboot` (**las 3 writes**, `confirmed` + `dry_run`, doble gate). `HIKDEVICE_READONLY=1` las desregistra.
- **Inventario real por cámara**: `hd_input_channels` (`/ContentMgmt/InputProxy/channels`) trae IP, puerto de gestión, modelo, serial y firmware de cada cámara — el OpenAPI de HikCentral NO lo da (allí todas comparten el `encodeDevIndexCode` del grabador). `hd_channel_status` (`/…/channels/status`) trae el `online` real, `chanDetectResult` y `SecurityStatus`; el campo `online` **no** existe en `/channels`.
- **Disco local — la ruta correcta es `/ContentMgmt/Storage/hdd`**, NO `/ISAPI/Storage/checks` (ése da 403 y NO está documentado; no lo "arregles" de vuelta). Es el motivo de existir el server: **el espacio en disco de discos LOCALES, que el OpenAPI de HikCentral no expone**. `hd_storage_checks` normaliza `hdd` a array (soporta objeto único y repetidos) y deriva `capacityGB`/`freeGB`/`usedPercent`; los números del firmware vienen **en MB**. `hd_storage_mounts` (`/ContentMgmt/record/storageMounts`) y `hd_record_tracks` (`/ContentMgmt/record/tracks?format=json`) dan dónde está el video. `hd_smart_test` (`SMARTTest/status|start`) con `dry_run` default **true**.
- **403 = permisos, no error**: `/ContentMgmt/Storage/quota`, `/ISAPI/Storage/capabilities` y `/System/SystemInfo` responden **403 con cuenta admin** en V4.90.310 (la guía de ISAPI lo explica en su cap. 3.2 "User Permission"). `hd_system_info` hace fallback a `/System/deviceInfo` + `/System/time`. Lo que SÍ funciona: `deviceInfo`, `time`, `ContentMgmt/Storage/hdd`, `storageMounts`, `record/tracks`, `SMARTTest/status`, `InputProxy/channels/status`.
- **Eventos ISAPI (cap. 12 de la guía oficial)**: hay dos modos. *Arming Mode* = el cliente pide el stream al equipo → **poll, funciona en LAN sin IP pública**; *Listening Mode* = el equipo sube solo a un HTTP host configurado (`/ISAPI/Event/notification/httpHosts`) → sí exige alcanzabilidad. **Arming Mode ya está implementado**; Listening Mode no.
  - `hd_event_capabilities` → `/Event/notification/subscribeEventCap`: el NVR del operador reporta **53 event types** (`VMD`, `diskfull`, `videoloss`, `IO`, `ANPR`, `facedetection`, `fireDetection`, …). Léelo antes de inventar nombres de evento.
  - `hd_event_stream` → `isapiStream()` en `packages/shared/src/isapi.ts` (con `parseMultipart`): `GET /Event/notification/alertStream` responde `content-type: multipart/mixed;boundary=boundary` y **nunca cierra** (heartbeat ~10s). El presupuesto (`budgetMs` 500–30000, default 5000) es la única salida. `truncated: true` es el resultado **normal**, no un error.
  - **Bug ya encontrado y arreglado (no lo reintroduzcas)**: el `AbortController` se creaba *después* del `fetch` y nunca se pasaba como `signal`, así que `abort()` no alcanzaba el request y `reader.read()` esperaba para siempre. El controller **se crea antes** del fetch y va en `signal`. Cubierto por `packages/shared/test/stream.test.ts`.
  - En tests, un `fetch` falso **debe** honrar `init.signal` (errorar el body al abortar), si no reproduces el hang por el motivo equivocado y el test miente.
  - `hd_event_subscribe` (`PUT /Event/notification/subscribeEvent`, body `{eventList:{event:[{type}]}}`) es **write**: doble gate, `dry_run` default true.
- **Observado en vivo el 2026-09-29**: con el stream ya arreglado, `hd_event_stream` (`budgetMs: 4000`) contra el NVR del operador devuelve `events: 0, parts: 0, truncated: true` — el equipo está quieto. El default de 5s **no alcanza** para ver el heartbeat de ~10s: para vigilar hay que subir `budgetMs` a 15000+ o llamar la tool en bucle.
- Multi-equipo con **un archivo de secretos por equipo** en `secrets/` (git-ignored, `HIKDEVICE_SECRET_DIR`, default `<cwd>/secrets`): `secrets/lab.env` con `HIKDEVICE_USER`/`HIKDEVICE_PASS` (+ `HIKDEVICE_HOST` opcional). Así una fuga afecta a **un** equipo, no a la flota. `createDeviceProfileLoader` cachea por mtime → **hot reload**: editar el archivo aplica en la siguiente llamada, sin reiniciar el cliente MCP. El patrón por variables `HIKDEVICE_PROFILES`/`HIKDEVICE_PROFILE_<ALIAS>_{HOST,USER,PASS}` sigue soportado como alternativa. Selector `device` por llamada.
- Credenciales nunca en logs ni en el `.env` commiteado; ver `secrets/README.example.md`.

## Fuentes de verdad (leer antes de codificar)
- `doc/Hikcentral/openapi-api.yaml` — 234 endpoints, NO OpenAPI estándar (claves `group:` + `api:`). Todo `POST` + `authenticationMode: "1"`. Sin `servers` ni auth; no usar generadores OAS.
- `doc/HikPartnerPro/include/HPNetSDK.h` — API C Windows `__stdcall` fuera de v1; si se aborda, bridge Windows separado, nunca en el MCP.
- PDFs en `doc/` usan fuentes CID sin ToUnicode: extraer con `pymupdf` o `pdftotext`, no regex/zlib.
- Auth real no está en el YAML: Central = `appKey/appSecret` + `X-CA-Signature` HMAC-SHA256+base64; HPP = `appKey/secretKey` → `accessToken` 7 días.
- Specs: `docs/superpowers/specs/`, planes: `docs/superpowers/plans/`. Historial de una task ya ejecutada (briefs, logs de tests, diffs de review): `.superpowers/sdd/<fecha>-<server>/` (git-ignored).
- Limitaciones de plataforma con evidencia, para no re-descubrir: `servers/hikcentral-mcp/LIMITACIONES.md`, `docs/LIMITACIONES-HIKVISION.md`.

## Seguridad (videovigilancia — obligatoria)
- Solo lectura por defecto. Escritura/acción (`ptz`, `door/doControl`, `download`, `triggerAlarm`) = confirmación explícita + `dry_run`. `HIKCENTRAL_READONLY=1` las desregistra (enforcement); `runTool` las rechaza aunque se llamen directo. Patrón extendido en Fase B a cada write nueva.
- Secretos solo env (`HIKCENTRAL_*`, `HPP_*`); errores listan NOMBRES de vars, nunca valores. Nada en prompts/logs/snapshots. Redactar caras, matrículas, PII. Audit a archivo con `HIKCENTRAL_AUDIT_FILE` (append, redactado).
- TLS: `HIKCENTRAL_CA_FILE` + `NODE_EXTRA_CA_CERTS` al mismo PEM (Node lo lee solo al arrancar; el server hace fail-fast si falta el wiring). `NODE_TLS_REJECT_UNAUTHORIZED=0` prohibido fuera de laboratorio.
- Video = solo URLs (RTSP/WebSocket/HLS); el MCP nunca hace streaming binario. Eventos del gateway = callback REST (`eventDest`, requiere que el host del MCP sea alcanzable). Eventos ISAPI = poll (Arming Mode), sin exposer nada.
- `packages/shared/src/isapi.ts`: **cero dependencias** (Digest MD5 con `node:crypto`, parser XML propio). `isapiStream` es la única lectura larga: cualquier código nuevo que abra una conexión que el equipo no cierra necesita AbortController + presupuesto, o cuelga el cliente MCP (ver el bug de `hd_event_stream` arriba).
- `packages/shared`: `signer.ts` ya exporta `CONTENT_TYPE` → la de HPP se llama `HPP_CONTENT_TYPE` (si no, TS2308 por `export *`).

## Convenciones MCP
- stdio (local) y Streamable HTTP (remoto); mismo server para OpenCode/Claude/Cursor, solo cambia el cliente. Prefijos `hc_*` / `hpp_*` / `hd_*`.
- `TOOL_NAMES` (hikcentral, hpp) y `TOOL_DEFS` (hikdevice) son la puerta: el test falla si se registra una tool no listada (y si su nombre implica write). Añadir una tool = tocar esa lista + el test, o CI cae.
- `opencode.jsonc` (raíz, commiteado) cablea **`hikcentral` y `hikdevice`** como servers locales (`node servers/<x>-mcp/dist/index.js`, `cwd: "."`, sin secretos). **`hpp` no está cableado** (requiere internet + credenciales cloud). Las referencias `{env:VAR}` de la doc de OpenCode NO sirven aquí: el servicio en background no hereda el shell del usuario (bug real visto 2026-09-29: `Connection closed`). Tras tocar `packages/shared` o un server, rebuild: el server corre `dist/`, no el fuente.
- En este entorno las tools `hc_*` y `hd_*` están conectadas de verdad (gateway local + NVR `192.168.10.164`): usarlas para verificar en vivo en vez de escribir un script temporal.
- **El catálogo de tools se fija cuando el cliente MCP conecta**: añadir una tool y rebuildear NO la hace aparecer en la sesión actual (el server ya está corriendo y su `tools/list` se cachea). Ejemplo real 2026-09-29: las 3 tools `hd_event_*` existen y pasan los tests, pero la sesión solo ve las 10 viejas. Para verlas hay que **rebuild + reconectar el server MCP**; para probarlas sin esperar, script temporal contra `runTool`.
- `packages/shared/src/envFile.ts`: por eso **los tres** servers llaman `loadEnvFile(process.env, cwd, HIKCENTRAL_ENV_FILE|HPP_ENV_FILE|HIKDEVICE_ENV_FILE)` antes de leer config. Busca `.env` en `cwd`, `..`, `../..`; **el ambiente real siempre gana**; nunca loggea valores (solo nombres, por stderr). Cero dependencias nuevas.
- Fase 1 = solo OpenAPI REST. Ollama local vía bridge (OpenCode/LibreChat/mcp-client); HPP siempre requiere internet.
