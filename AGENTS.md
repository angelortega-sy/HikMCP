# AGENTS.md — HikMCP

Monorepo pnpm: 3 servidores MCP independientes + `packages/shared/` + `servers/hik-router-mcp/` (umbrella que los multiplexa).

| server | prefijo | speaks | blast-radius |
|---|---|---|---|
| `servers/hikcentral-mcp/` | `hc_*` (29) | gateway Artemis OpenAPI (HMAC) | puertas/PTZ/alarmas de un sitio |
| `servers/hikpartnerpro-mcp/` | `hpp_*` (18) | HPP OpenAPI cloud (Bearer) | cuenta partner cloud |
| `servers/hikdevice-mcp/` | `hd_*` (37) | ISAPI nativa del equipo (Digest + sesión `WebSession`, puerto 80) | disco/firmware: puede formatear |
| `servers/hik-router-mcp/` | - (no añade tools) | multiplexa los 3 servers + `hikui` | ninguno propio: agrega catálogos y enruta por nombre |

No unificar: auth, red y blast-radius distintos (on-prem vs cloud vs device). Cada server se instala solo si el cliente tiene esa tecnología.

## Guarda de release (proyecto privado, no publicar)

- Repo privado: NADA de npm/registry/`server.json`/`mcpName`. Eso se quitó el 2026-10-01 (revert de `236b055`) porque se añadió sin autorización.
- NUNCA bumpear `VERSION`, tocar `package.json`, ni publicar sin pedido explícito. Pregunta antes con `question` si algo sugiere "publicar" o "versionar".

## Comandos

Requiere Node >=22.12, pnpm 10.34.6. Orden de gates: `build -> lint -> check-versions -> verify-registration -> typecheck -> test`.

```sh
pnpm install
pnpm bootstrap                  # build + selfcheck (único comando de instalación)
pnpm lint                       # solo check-no-secrets (bloquea .env/.pem/.key)
pnpm check-versions             # VERSION == 6 manifests
pnpm verify-registration        # spawn real + tools/list vs TOOL_DEFS (sin creds)
pnpm typecheck
pnpm test                       # 776 tests (shared 320 + hpp 68 + hc 155 + hd 223 + router 10)
pnpm selfcheck                  # 18 checks, sin secretos, exit 1 si hay errores
pnpm add-device                 # ISAPI -> secrets/<alias>.env (600), nunca vía chat
pnpm add-device --central | --hpp | --web | --list
pnpm listen-events              # receptor push ISAPI en 0.0.0.0:8899 (nunca 127.0.0.1)
pnpm setup-player               # diagnostico de visionado: que falta y el comando (no instala)
pnpm setup-player --install     # unico comando que descarga: go2rtc a .cache/hikmcp/ (git-ignored)
pnpm ingest-docs                # texto (.md/.txt/.json/.yaml) -> .knowledge/ (mismo corpus que los PDF)
pnpm build-embeddings           # indice ONNX local (busqueda hibrida); descarga el modelo 1 vez, offline despues
pnpm jarvis [--once|--watch SEC|--deep]  # monitor Fase 4: cliente MCP del umbrella, ronda read-only + alertas (.jarvis/, git-ignored)
pnpm setup-clients                 # selector interactivo (clack): instala el umbrella en ~27 clientes MCP (json/toml/yaml, merge + .bak, sin secretos)
```

Foco por paquete: `pnpm --filter @hikmcp/shared exec vitest run test/<file>.test.ts` · build de un server: `pnpm --filter @hikmcp/hikcentral-mcp build` (emite `dist/index.js`, el bin).

## Gotchas que rompen builds o diagnósticos

- **Build primero, siempre.** Servers resuelven `@hikmcp/shared` desde `dist/`. En clon limpio y tras cada cambio en `packages/shared`: `pnpm -r --if-present build` antes de `typecheck`/`test`. `dist/` viejo = tool "no aparece" sin error. `selfcheck` avisa `BUILD_STALE_*`.
- **Rebuild tumba los servers.** `dist/` nuevo mata conexiones MCP vivas; OpenCode/Claude no reconectan solos. Fix: `opencode service restart` desde la raíz (no basta cerrar TUI). Ver `docs/CONEXION-CLIENTES.md`.
- **`pnpm doctor` y `pnpm setup` son builtins que tapan tus scripts.** Por eso existen `selfcheck` y `bootstrap`. Igual: Node intercepta `--env-file` → el flag del script se llama `--dotenv`.
- **Config perezosa.** Los 3 servers arrancan sin credenciales (catálogo completo; la llamada falla con `isError` nombrando vars). Lazy resolve por llamada, hot-reload de `secrets/*.env` por mtime. `verify-registration` no necesita env y corre en CI.
- **Env loading** (`packages/shared/src/envFile.ts`): busca `.env` en `cwd`, `..`, `../..`; `HIK*_ENV_FILE` override; env real siempre gana. `secrets/` igual vía `secretDirCandidates()`.
- **`HIKDEVICE_PROFILES` obligatorio con >1 equipo.** Sin él el server elige uno arbitrario si la tool omite `device`. `selfcheck` avisa `HD_NO_PROFILE_LIST`.
- **`secrets/` solo perfiles.** `readDeviceSecretDir` (`packages/shared/src/isapi.ts`) lee TODOS los `*.env` y revienta si alguno no define `HIKDEVICE_USER`/`PASS` — un scratch de credenciales ahí rompe TODAS las `hd_*` con error CONFIG. Scratch fuera de `secrets/`.
- **`search()` no indica conexión** (0 tools aun sano). Llama una tool; `Unknown tool` = desconectado.
- **`tsconfig.build.json` separado es obligatorio** — sin él `outDir` rompe el bin.
- **`opencode.jsonc` ya trae los 3 servers** con `cwd:"."` y `timeout.startup:60000`. No pongas credenciales ahí (`{env:VAR}` no hereda al servicio background); cada server lee `.env`/`secrets/`.

## Añadir una tool (5 pasos, en orden)

`TOOL_DEFS` (o `TOOL_NAMES` en hpp) -> `switch` en `runTool` -> línea de registro en `src/index.ts` (`if (visible.has('x')) wrap(...)`) -> test de lista -> test del gate `registers every tool` (spawna server real por stdio). Si el gate falla te falta `index.ts`. `annotations` derivan de `TOOL_DEFS` (`annFor`); `prompts` (`server.prompt`) NO los cubre `verify-registration` — no añadas prompts sin test de `prompts/list`.

## Seguridad (no negociable)

- Solo lectura por defecto. Escritura = `confirmed:true` + `dry_run` (default true). `HIKCENTRAL_READONLY=1` / `HIKDEVICE_READONLY=1` / `HPP_READONLY=1` desregistran writes (enforce en `runTool`, no solo catálogo). Los 3 se leen del env al boot, así que sirven aunque el server arranque sin credenciales. En HPP el gate deja `hpp_isapi_passthrough` registrada pero **solo GET** (es el handoff de lectura a `hd_*`); `PUT`/`POST`/`DELETE` es ISAPI crudo contra el grabador remoto, más superficie que todo `hd_*` junto.
- Secretos solo por env / `secrets/*.env` (git-ignored, 600). Errores nombran vars, nunca valores. `authorization` nunca al audit. `pnpm add-device` nunca vía chat.
- Video = solo URLs. `isapiStream` es la única lectura larga: `AbortController` creado ANTES del fetch + `budgetMs`/`maxParts` o cuelga el cliente (`truncated:true` es lo normal). `hc_view_camera` sirve player en `127.0.0.1` con token 1 uso de verdad (segunda petición = 404; file:// no reproduce HLS en Chrome/Firefox). `hc_video_download_status save:true` es la única escritura a disco de video: solo sigue URLs cuyo host es `HIKCENTRAL_HOST`, tope 200 MB / 120 s, a `.cache/hikmcp/videos/` (o `HIKCENTRAL_VIDEO_DIR`).
- **Passthrough** (`hc_api_call`, `hpp_api_call`, `hd_isapi_call`): `write:false, hybrid:true` en `TOOL_DEFS`; `annFor` trata `hybrid` como escritura (no anuncia `readOnlyHint`). hc/hpp solo rutas del catálogo; hd valida con `checkIsapiRoute` (denylist: formateo, factory reset, firmware, reboot, usuarios, config). Escritura = mismo gate que el resto (`confirmed` + `dry_run` default true + READONLY).
- **`dry_run` default `true` en TODAS las escrituras.** Un test que quiera el envío real pasa `dry_run:false` explícito. `audit` usa `redactForAudit` (tapa además `authentication`/`validateCode`); la salida de la tool conserva `authentication` porque `hc_video_download` la necesita.
- TLS: `HIKCENTRAL_CA_FILE` + `NODE_EXTRA_CA_CERTS` al mismo PEM (Node lo lee solo al arrancar). `NODE_TLS_REJECT_UNAUTHORIZED=0` solo lab — `selfcheck` lo marca `TLS_DISABLED`.
- `redact()` tapa cualquier clave con `token`/`secret` como substring — un número no-secreto jamás se llama así (`validity_ms`, no `token_valid_ms`).

## Contratos verificados en vivo (no re-descubrir)

Fuente completa: `servers/hikcentral-mcp/LIMITACIONES.md`, `docs/LIMITACIONES-HIKVISION.md`. Lo que rompe diagnósticos si se olvida:

- ISAPI devuelve **XML aunque pidas JSON** (`xmlToObject`/`parseIsapiBody` en `packages/shared/src/isapi.ts`). String `<...` se envía como `application/xml`. Contenedor vacío = `{}`.
- **Auth ISAPI: dos estrategias** (`packages/shared/src/isapi.ts`). `HIKDEVICE_AUTH=auto|digest|session` (default `auto`, por equipo en `secrets/<alias>.env` o `HIKDEVICE_PROFILE_<ALIAS>_AUTH`). `auto` = **Digest MD5** y, **solo si el 401 no trae challenge Digest usable**, cae al **login de sesión** de ISAPI (`GET /Security/sessionLogin/capabilities` → SHA-256 `user+salt+pass` → `+challenge` → `iterations-2` rondas → `POST /Security/sessionLogin` → cookie `WebSession`). Un equipo con Digest no paga petición extra ni cambia de comportamiento. `digest` = como antes; `session` = solo cookie. Cookie cacheada 5 min, compartida entre llamadas paralelas, re-login una vez si el equipo la rechaza. `resetIsapiSessions()` (test) limpia el caché. `hd_doctor` lo reporta en `HD_AUTH_MODE`.
- `online` ISAPI es **string** `"true"/"false"` (truthy); `status:2` en gateway = **offline** (y en móviles `0-online/1-offline`, semántica invertida). Usa `gatewayState()` / `channelState()` / `describeChannel()`.
- **Permisos ISAPI: la UI miente.** Guest (5/23 permisos) responde igual que Operator (10/12 lecturas OK); solo Administrator desbloquea. Controles reales: nivel de cuenta + `READONLY=1`. Sonda: `node servers/hikdevice-mcp/scripts/probe-privileges.mjs <alias>`.
- HTTP firmware: **403** = permiso denegado, **503** = no implementado o id inexistente (descubre el id real, no lo inventes), 404 casi nunca. Medido 2026-10-05 en V4.90.310: una ruta inventada (`/ISAPI/NoExiste/XYZ`) también da **403**, así que 403 no distingue "sin permiso" de "no existe" — las tools ACS reportan esa ambigüedad en vez de afirmar "no es ACS".
- Fechas gateway: `yyyy-MM-ddTHH:mm:ss±HH:MM` sin ms, sin `Z` (`normalizeGatewayTime`). Download ventana max 60s.
- Disco local solo en `/ContentMgmt/Storage/hdd` (MB); `/ISAPI/Storage/checks` da 403. Gateway no expone disco (`NO_DISK_TELEMETRY` en `hc_site_health` con IPs para handoff a `hd_*`).
- `unknown` si falta campo, nunca `offline`. Fallo parcial = `*_UNREPORTED` + `degraded[]`, nunca lista vacía.
- `HPP_TIMEOUT_MS` etc. son **constantes**, no env vars. `hpp_whoami` requiere `ensureAuth()`, no `currentAuth()`. `hpp_site_health` agrega `device/list` (el `health/report` se eliminó ago-2026). Webhook y poll MQ son **incompatibles** en la misma AppKey. `hpp_isapi_passthrough` valida el URI **antes** del token (`ISAPI/` + sin `..`) y responde raw fuera del envelope.
- `hd_channel_add` es `PUT` a `/channels/<id>` de un solo nodo `<InputProxyChannel>` (manual §15.2.8, namespace `hikvision.com/ver20`, sin `<?xml?>`), no `POST` ni lista completa: los canales del NVR son slots fijos y la lista completa podría limpiar los demás. El nodo lleva la forma de la web (`name`, `<streamType>auto</streamType>`, tails `certificateValidationEnabled`/`defaultAdminPortEnabled`; usuario en claro, sin hash). Pasa `srcInputPort:1` si la cámara es de un solo canal (el default es el id del canal). Verificado en vivo 2026-10-01 con admin (ch15→192.168.1.83: OK, online). **Slot plug&play = solo lectura**: editar sus parámetros da 403 (lo dice el manual del NVR) — primero flipear a `manual` con `connMode` manteniendo la IP, y después editar. **Dos canales no comparten IP**: el segundo PUT da 403 hasta liberar la dirección. Revert a plug&play sin dirección = 400 (manda dirección+creds y el NVR las sustituye al adoptar: reasigna IP PoE y renombra solo). `hd_channel_remove` es `DELETE` (**403 con operator Y con admin** = firmware; DELETE real del canal 16 rechazado 2026-10-01, round-trip bloqueado, canal intacto). `hd_channel_search` tarda 6–7s (sube `HIKDEVICE_TIMEOUT_MS` si caduca).
- **Mover cámara = danza de 3 PUTs, VERIFICADA en vivo 2026-10-02** (ch2→ch12, cámara 192.168.1.83, NVR DS-7616NXI-K2/16P/VPro fw V4.90.310, perfil admin): (1) destino a `manual` manteniendo su IP (ch12 con .254.13: OK — esto destraba el resto); (2) origen a `plug&play` con PUT completo (addressing + usuario + `connMode:plugplay`; el NVR sustituye al adoptar — el ch2 pedido con .254.2 quedó en **.254.18**, no la mandada); (3) destino a la IP liberada (ch12→.83: OK, online, NVR rellena modelo/serie/fw solo). **Lección que corrige el diagnóstico anterior: el 403 con operator en PUT de canales es CUENTA, no firmware** (los PUT de códec 801/802 pasaron con admin; el 403 del ch12 era la IP duplicada, no permisos). `capabilities` da 403 incluso con admin y su etiqueta `[operator]` es fija de la tool: no sirve para inferir la cuenta. La IP .254.2 estaba libre porque el ch1 se movió a .16; el ch16 tiene la .254.3 (slot del 2): pendiente cuando llegue la cámara nueva al PoE 2. Hueco de grabación entre (2) y (3): hacerlos seguidos. **Password de cámara nunca en el chat** (`hd_channel_move`: `useRecorderPassword` reusa `cfg.pass` en el server. Se probó diálogo nativo del OS y se descartó 2026-10-02: en sesiones sin escritorio interactivo el WinForms abre en un lado invisible — la herramienta no puede garantizar dónde pinta).
- **Cambio de códec H.265→H.264 por ISAPI (`/ISAPI/Streaming/channels/<801|802>`), verificado 2026-10-02**: el equipo **duplica solo el `vbrUpperCap`** (sub 512→1024, main 8192→16384 kbps); resto intacto incluido SmartCodec (ahora H.264+). Decisión para clientes Windows (Edge/Chrome no decodifican HEVC por MSE): sub a H.264 = ver remoto arreglado para todos sin instalar nada; main a H.264 = ver en navegador pero más disco (~doble bitrate) y hasta ~16 Mbps por cámara 4K. El player web con H.265 sirve playlist y segmentos (los segundos avanzan) pero no pinta frames: la tool debe advertirlo en vez de servir un player mudo (pendiente v1.7.1).
- `hd_event_http_set` va como `PUT` del wrapper `<HttpHostNotificationList>` (namespace `isapi.org/ver20`): nodo pelado o JSON = 400. `hd_event_http_test` da 403 con operator Y con admin (firmware, verificado): la prueba e2e es una alarma real con `pnpm listen-events` corriendo. `hd_event_trigger_set` hace merge (`GET` del trigger + conserva + suma): el `PUT` pela todo el trigger, mandar solo lo nuevo borraría el linkage existente.
- **Push e2e VERIFICADO en vivo 2026-10-01**: con VMD-8 + center-8 armados, el NVR (`192.168.10.164`) hizo POST a `192.168.10.11:8899` 43 veces (`eventType: VMD`, `eventState: active`, `channelID: 8`, `dynChannelID: 8`, `targetType: human`), y `eventPush` trae `VMD&&<serial>,<ts>,8,1.0` = el linkage center-8. El receptor debe escuchar en `0.0.0.0` (nunca 127.0.0.1) y el slot ISAPI apunta a la IP LAN del PC, no a `localhost`.
- **`hd_event_watch` (Listening Mode desde el MCP) VERIFICADO en vivo 2026-10-01**: con `budgetMs: 2000` capturó un POST real del NVR (`eventType: VMD`, `eventState: active`, `channel: 8`, `eventDescription: "Motion alarm"`, `ipAddress: 192.168.10.164`, `dateTime: 2026-10-01T16:14:10-06:00`) sin terminal ni script. Hace bind del **`portNo` del slot**, no de un puerto libre (el destino está fijo en el equipo), avisa con `target_is_this_machine:false` si la `ipAddress` del slot no es una IP local, y EADDRINUSE casi siempre es un `pnpm listen-events` vivo: pararlo o cambiar el puerto del slot. La lógica de parseo (Buffers, para no corromper el JPEG) vive en `packages/shared/src/eventHttp.ts` y la comparten el script y la tool, así que la tool hereda los 43 POSTs verificados.
- `hc_site_health` (gateway) + `hd_site_health` (ISAPI) son complementarias: gateway no ve disco, ISAPI no sabe IPs. Handoff gateway → IPs → hikdevice.
- **`hd_video_search` (`POST /ISAPI/ContentMgmt/search`), medido en V4.90.310**: el track de un canal es `canal x 100 + 1` (canal 8 = **801**; el id crudo da `400 statusCode 6: Invalid track id`). El firmware **ignora el offset y el `TimeType`** y compara los dígitos contra su **reloj LOCAL** (corregido 2026-10-02 con el gateway de referencia: el tramo `09:34:32-06:00..10:53:57-06:00` del gateway es `09:34:32Z..10:53:57Z` en el NVR; `10:00Z` lo encuentra, su UTC real `16:00Z` no). La `Z` de petición y respuesta es mentira. La tool manda naive tal cual; con zona o `timeZone:"UTC"` convierte el instante a dígitos locales con el offset de `/System/time` **parseado del string `localTime`** (no `getTimezoneOffset()`, que es la zona del PC del MCP), y anota cada segmento con `start_local`/`start_utc` (`timeZone` es POSIX y `windowsZone` es prosa, no sirven). `matchList` es un CONTENEDOR: los items están en `matchList.searchMatchItem`. `responseStatus` es el **string** `'true'`. `record/tracks` miente (`Enable=false`, `Size=1`) aunque haya video. `playbackURI` es RTSP (formato compacto `20170314T103201Z`), ningún navegador lo reproduce. **ISAPI no tiene historial de eventos**: el cap. 12 es solo push y streaming, por eso se investiga por ventana de video y no por la alarma.
- `*_doctor` es una tool de **solo lectura y sin credenciales** a propósito: un doctor que necesita credenciales funcionantes no puede reportar que ese es el problema. Cada check devuelve un `DoctorFinding` con `fix`, nunca lanza, y `probe:true` es lo único que toca la red. Regla heredada de `doctor.mjs`: **un finding nombra variables, ficheros, hosts y conteos; jamás un valor**, para que la salida sea pegable en un ticket.
- **Playback grabado en navegador, medido 2026-10-02 — LAS TRES VERDADES, no re-derivarlas**: (a) **HLS vivo del gateway funciona**: `curl` a la `live.m3u8` da **200** con `Access-Control-Allow-Origin: *` (Safari directo, el resto con el player de `hc_view_camera`); NO hace falta proxy. (b) **HLS grabado del gateway NO funciona en esta instalación**: devuelve la **misma URL cacheada** para ventanas distintas (ayer 15:30 y hoy 06:21 → token idéntico) y esa URL da **404** (`Server: Media`, cuerpo vacío). El campo `list` de `hc_video_playback_urls` **sí** es correcto (3 tramos, ~1.06 GB, mismas horas que el grabador). Es un defecto del gateway, no del MCP, y la tool lo reporta sin inventarse nada: **nunca prometas que el m3u8 grabado existe**. (c) **El puente go2rtc sirve el vivo pero no el playback grabado de este firmware** (V4.90.310): `/Streaming/channels/801` → `medias=2` sin errores; `/Streaming/tracks/801/?starttime=…` → bucle de `size 1400 < 2564: RTP header size insufficient for extension`. No es red ni el H.265 (el vivo también es H.265 y sí negocia): es una extensión RTP propietaria del grabador en la ruta de playback. Además: `/api/frame.jpeg` **shella a `ffmpeg`** (no lo tiene esta máquina) y el HLS se sirve en el **puerto de la API** (`/api/stream.m3u8?src=<nombre>`), no en el listener `hls`. Guía: `docs/GUIA-VISIONADO.md`; detalle en `LIMITACIONES.md` §13-§14.
- `pnpm setup-player` **sin argumentos es diagnóstico**, no instalador (solo `--install` descarga). `findBridge()` en `packages/shared/src/bridge.ts` es el ÚNICO sitio que responde "¿hay go2rtc?" y lo comparten el script y `hd_doctor` para que no puedan discrepar. El doctor reporta `HD_NO_PLAYBACK_BRIDGE` como **info** (no warn) porque un aviso en cada instalación enseña a ignorar los avisos, y solo importa si la cámara no está en el gateway. La descarga **exige sha256 verificado** (`BRIDGE_LOCK` en `packages/shared/src/bridgeLock.ts`): go2rtc **no publica `checksums.txt`** (medido, la URL da 404), así que el pin es **TOFU** — detecta descarga truncada/zip corrupto/asset cambiado, **no** un upstream comprometido. Sin hash para tu plataforma, `install()` **rechaza** salvo `--allow-unverified`.
- Knowledge: **BM25 léxico + híbrido semántico opcional** (`packages/shared/src/know/{search,embeddings}.ts`). El léxico pliega acentos, stemming ligero ES/EN y mapa `SYNONYMS` ES→EN del dominio; un código exacto sigue rankeando primero. El híbrido (`pnpm build-embeddings`) añade embeddings ONNX **locales y offline** (`@huggingface/transformers` como **optionalDependency**) y fusiona ambos rankings con **RRF**. Es **auto y aditivo**: solo actúa si existe `.knowledge/embeddings/index-*.bin` con el `fingerprint` del corpus y el encoder está instalado; si no, BM25 puro (`mode:'bm25'`). `HIKMCP_EMBED=0` lo apaga; `HIKMCP_EMBED_MODEL` (default **multilingüe**: preguntas ES, manuales EN), `HIKMCP_EMBED_DTYPE`, `HIKMCP_EMBED_ENDPOINT` (mirror cuando `cdn-lfs.huggingface.co` no resuelve). El modelo se carga de `.knowledge/embeddings/models` con `allowRemoteModels=false`. Devuelve `hits[]` + `endpoints[]` + `mode`. `embeddingIndexStatus()` dice si el índice existe y está fresco; el doctor (`pnpm selfcheck`, dentro de `pnpm bootstrap`) lo reporta como `HYBRID_INDEX` / `HYBRID_STALE` / `HYBRID_NONE` / `HYBRID_OFF`, para que un índice ausente o desfasado salga como finding en vez de degradar en silencio a BM25. `docPrefix` compara contra la clave normalizada (`\`→`/`, sin `doc/`). Descubrimiento: `cwd` → `import.meta.url`, exige `manifest.json`, override `HIKMCP_KNOWLEDGE_DIR`.

## Fuentes de verdad

- `doc/Hikcentral/openapi-api.yaml` (234 endpoints, no OAS estándar, todo POST). **`doc/` está git-ignored** (local): un clon no tiene PDFs ni YAML. En esta máquina los binarios del HPNetSDK (Win32/Win64, ~204 MB) se **purgaron el 2026-10-16** por ser SDK nativo fuera de alcance; solo quedan los PDFs de referencia (`doc/` pasó de ~341 MB a ~137 MB).
- Catálogo de endpoints: `node scripts/build-endpoint-catalog.mjs` → `packages/shared/src/catalog/{hc,hpp}Endpoints.ts` (**generado y versionado**, para que las passthrough funcionen en un clon). hc desde el YAML, hpp desde `.knowledge/raw/Hik-Partner Pro OpenAPI*.txt` (corre antes `extract-manuals.py`). `classify()` es heurística por nombre/segmento; la duda cae en escritura.
- Catálogo ISAPI (**aumento, nunca gate**): `node scripts/build-isapi-catalog.mjs` → `packages/shared/src/catalog/isapiEndpoints.ts` (generado desde los PDFs ISAPI de `.knowledge/`, corre antes `extract-manuals.py`). `hd_isapi_call` lo usa para clasificar read/write y sugerir rutas cercanas (`known`/`suggest`); **la denylist sigue siendo la puerta**.
- `VERSION` en `packages/shared/src/version.ts` + `pnpm check-versions` (5 manifests deben coincidir). Semver: 1.1.0 feature, 1.0.1 fix/docs, 2.0.0 breaking.
- Specs/planes: `docs/superpowers/`. Corpus: `scripts/extract-manuals.py` -> `.knowledge/` (git-ignored). Índice híbrido (opcional): `pnpm build-embeddings` -> `.knowledge/embeddings/` (git-ignored).

## Diagnóstico rápido

| síntoma | comando |
|---|---|
| tool no aparece | `pnpm verify-registration` (registro vs sesión vieja) |
| config dudosa | `pnpm selfcheck` (pegable en ticket, sin secretos) |
| permisos ISAPI | `node servers/hikdevice-mcp/scripts/probe-privileges.mjs <alias>` |
| live verify | `node servers/hikcentral-mcp/scripts/live-verify.mjs` / `hikpartnerpro-mcp/scripts/live-verify.mjs` (con creds reales, nunca en CI) |
| versiones desalineadas | `pnpm check-versions` |
