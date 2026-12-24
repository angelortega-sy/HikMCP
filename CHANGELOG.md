# Changelog — HikMCP

Formato: `añadido / cambiado / arreglado / seguridad` por versión.
Versiones: un solo número para todo el monorepo.

## [1.6.1] — 2026-10-01

### Seguridad

- `HPP_READONLY=1`: el server de HikPartner Pro ya tenía tools que escriben
  desde v1.6.0 pero era el único sin gate de solo-lectura. Con la variable, las
  tres tools que escriben en la cuenta cloud (`hpp_device_add`,
  `hpp_defence_set`, `hpp_webhook_save`) no se registran —no aparecen en
  `tools/list`, así que un agente no puede ni pedirlas— y `runTool` las rechaza
  igual por si se invocan por nombre. `hpp_isapi_passthrough` se queda
  registrada pero **limitada a `GET`**: es el handoff de lectura hacia `hd_*`, y
  con `PUT`/`POST`/`DELETE` es ISAPI crudo contra el grabador remoto, más
  superficie que todo el catálogo curado de `hd_*` junto. El gate se lee del env
  al arrancar, así que funciona aunque falten credenciales. `pnpm selfcheck`
  reporta `HPP_READONLY` / `HPP_READWRITE`.
- `.env.example` documenta los tres gates (`HIKCENTRAL_READONLY`,
  `HPP_READONLY`, `HIKDEVICE_READONLY`), el audit a disco, las CA y los
  timeouts. Antes solo listaba credenciales, así que el modelo de seguridad solo
  vivía en el README.

### Arreglado

- Conteos de tools y de tests desfasados en `README.md` (decía 10 `hpp_*`,
  22 `hd_*` y 441 tests) y en `docs/CONEXION-CLIENTES.md`. `README.md` además
  afirmaba que `hpp_*` "no arma, no desarma": falso desde 1.6.0.

## [1.6.0] — 2026-10-01

Seis herramientas nuevas en Hik-Partner Pro y verificación en vivo del push de
alarmas por ISAPI.

### Añadido

- `hpp_site_health`: salud del parque agregada por sitio (online / offline /
  unknown). El endpoint `site/health/report` fue **eliminado** en la guía
  V2.15.500, así que se agrega desde `device/list`. `deviceOnlineStatus` 2 o
  ausente cuenta como unknown, nunca offline.
- `hpp_defence_get` / `hpp_defence_set`: modo de armado actual y armado /
  armado en silencio / desarmado de equipos. `set` es escritura, con
  `confirmed:true` y `dry_run` por defecto.
- `hpp_webhook_query` / `hpp_webhook_save`: configuración del push webhook (una
  por cuenta, `callbackUrl` solo https). `save` es escritura. El secreto de firma
  no se expone: si se omite, la nube usa el SecretKey.
- `hpp_isapi_passthrough`: ISAPI crudo hacia un equipo remoto por cloud
  (`GET`/`PUT`/`POST`/`DELETE`, header `X-Devserial`, cuerpo XML/JSON). Es el
  handoff hacia `hd_*` para sitios sin red local. `PUT`/`POST`/`DELETE` son
  escritura, con `confirmed:true` y `dry_run` por defecto.

### Arreglado

- `hd_event_http_set` envía el wrapper `<HttpHostNotificationList>`
  (namespace `isapi.org/ver20`): el nodo pelado o en JSON devolvía 400.
- `hd_channel_add` usa `PUT /ContentMgmt/InputProxy/channels/<id>` de un solo
  nodo, con `connMode` manual/plug&play y la forma de XML de la web. Verificado
  en vivo: los slots plug&play son de solo lectura (403 al editarlos), dos
  canales no pueden compartir IP, y `hd_channel_remove` da 403 incluso como
  administrador en este firmware.
- `hc_preview_urls` y `hc_view_camera` adjuntan el estado de la cámara
  (`offline`/`unknown`) con un `warning`, en vez de devolver una URL que no
  reproduce nada.

### Seguridad

- Los `403` de `hd_event_http_test`, `hd_event_subscribe` y el borrado de canal
  se midieron también con cuenta de administrador: son límites del firmware
  V4.90.310, no del nivel de cuenta. La única prueba end-to-end del push es una
  alarma real.

## [1.5.2] — 2026-10-01

### Añadido

- `hd_event_trigger_set`: agrega acciones al linkage de un trigger
  (`PUT /Event/triggers/<id>`, p. ej. `VMD-8`) sin quitar las que ya tiene —
  lee el trigger, conserva sus notificaciones y suma las pedidas. El `PUT` pela
  el trigger entero, así que mandar solo lo nuevo borraría el linkage anterior.
  Sirve para activar `center` (notificar al centro de vigilancia, que es lo que
  empuja la alarma al host HTTP) manteniendo `record`. Exige `confirmed:true` y
  va en `dry_run` por defecto.

## [1.5.1] — 2026-10-01

### Arreglado

- `hd_event_http_set` y `hd_channel_add` corregidos contra el grabador real
  (`connMode` manual/plug&play, tails de la forma web, `srcInputPort`
  explícito para cámaras de un solo canal).
- Gates de `prompts/list` y `prompts/get` sobre los servidores reales: antes
  `verify-registration` no cubría los prompts, así que un prompt roto no
  rompía la CI.

## [1.5.0] — 2026-10-01

Funciones nuevas compatibles: alta de credenciales de plataformas, canales del grabador y alta de equipo en la nube.

### Añadido

- `pnpm add-device --central` y `--hpp`: el mismo asistente de credenciales
  (`scripts/add-device.mjs`) guarda también las de las plataformas. `--central`
  escribe `HIKCENTRAL_HOST/APPKEY/APPSECRET` en el `.env` del repo (o
  `HIKCENTRAL_PROFILE_<ALIAS>_*` más el alta del alias en `HIKCENTRAL_PROFILES`)
  y comprueba la firma HMAC contra `/api/common/v1/version` antes de guardar;
  `--hpp` escribe `HPP_APP_KEY`/`HPP_APP_SECRET` y verifica pidiendo un token a
  la nube. A diferencia de los equipos ISAPI, estas credenciales van al `.env` y
  no a `secrets/`, porque son de la instalación entera. `--dotenv <ruta>` permite
  apuntar a otro fichero y `--insecure` (solo laboratorio) acepta el certificado
  autofirmado del gateway.
- `pnpm add-device --list` lista también las plataformas (alias y host; de HPP
  solo dice si la APP_KEY está configurada) y nunca muestra valores.

- `hd_channel_search` (lectura): lista las cámaras IP que el grabador alcanza y
  aún no están en un canal, traducidas a `address`/`protocol`/`managePort`/
  `model`/`serial`/`firmware`/`mac` y **sin** las credenciales de la cámara. Una
  lista vacía es una respuesta válida (nada que adoptar), no un error. Tarda
  6,4–7,5 s, porque es el equipo quien reexplora la LAN: con el timeout por
  defecto de 10 s roza el límite, así que si caduca se sube `HIKDEVICE_TIMEOUT_MS`.
- `hd_channel_add` y `hd_channel_remove` (escritura, doble gate con `confirmed`
  y `dry_run`): dan de alta una cámara IP en un canal del grabador y la quitan
  (`DELETE /ContentMgmt/InputProxy/channels/<id>`). El alta muestra el XML
  exacto antes de enviarlo y nunca devuelve la contraseña de la cámara.
  **El alta es un `PUT` con el documento de lista, no un `POST`**: medido contra
  el equipo, `POST /ContentMgmt/InputProxy/channels` responde 400 `Invalid XML
  Content` en seis formas distintas, mientras que `PUT` con
  `<InputProxyChannelList>` (namespace `hikvision.com/ver20`) devuelve 200. Con
  cuenta **Administrator** el alta funciona; con **operador** da 403 y la
  **baja responde 403 incluso con Administrator**, así que en este firmware solo
  la adopción está disponible.
- `packages/shared`: un contenedor XML **vacío** se lee como `{}` en vez de
  fallar (el NVR responde `<VideoSourceList/>` cuando no hay nada que adoptar) y
  un `body` que llega como string empezando por `<` se envía verbatim con
  `Content-Type: application/xml`, porque los POST de este firmware rechazan
  JSON con `statusCode 5 Invalid XML Format`. Nuevo helper `isapiDelete`.
- `hpp_device_add` (escritura, doble gate con `confirmed` y `dry_run`): la
  primera tool que escribe en el server de Hik-Partner Pro. Da de alta un equipo
  en un sitio de la cuenta cloud (`POST /v2/device/add`) a partir del
  `deviceSerial` y el `validateCode` de la etiqueta del equipo. `dry_run` (por
  defecto) imprime el cuerpo exacto sin enviarlo; el `validateCode` nunca se
  devuelve. El resultado viene partido en `added[]` y `failed[]` porque la nube
  responde con `addSuccessList`/`addFailedList` y el motivo del rechazo viaja en
  la mitad de fallos.

## [1.4.0] — 2026-10-01

Funciones nuevas compatibles: eventos **push** del grabador (Listening Mode de
ISAPI) y el receptor `pnpm listen-events`.

Eventos **push** del grabador: los dos modos del capítulo 12 de ISAPI quedan
cubiertos (Arming Mode era poll; ahora también Listening Mode).

### Añadido

- **Listening Mode: el grabador avisa por su cuenta.** Tres tools nuevas en
  `hikdevice-mcp`: `hd_event_http_hosts` (lee los listening servers configurados
  y traduce cada slot a `state` `configured`/`empty` + `target` + `advice`),
  `hd_event_http_set` (escritura con doble gate — `confirmed` + `dry_run` — que
  configura a qué dirección sube el equipo los eventos) y `hd_event_http_test`
  (comprueba que el equipo alcanza el receptor ya configurado).
- **`pnpm listen-events`** (`scripts/listen-events.mjs`): receptor para los
  eventos que sube el equipo. Escucha en `0.0.0.0:8899`, imprime las IPs de LAN
  que hay que darle al NVR, responde 200 a cada POST y entiende XML, JSON y
  `multipart/form-data` con la imagen adjunta (`--save-images` la guarda). Es un
  script y no una tool a propósito: el server MCP no abre puertos de larga vida,
  igual que `pnpm add-device`.

### Notas

- **Listening Mode invierte la dirección**: el que hace la petición es el
  *grabador*, así que el receptor tiene que ser alcanzable desde el NVR (IP de
  LAN o VPN, **nunca `127.0.0.1`**). Arming Mode (`hd_event_stream`) es un poll y
  no expone nada, por eso se mantiene.
- Medido en vivo el 2026-10-01 contra el NVR del laboratorio: `GET
  /Event/notification/httpHosts` responde 200 tanto con cuenta operador como con
  guest, y `GET .../httpHosts/capabilities` responde 403 en ambas, así que los
  límites del listening server no se pueden leer en ese firmware y la tool lo
  dice en vez de inventarlos. La escritura y el `test` son lo único pendiente de
  medir en vivo.

## [1.3.1] — 2026-10-01

Correcciones y mejoras compatibles: el corpus de manuales se encuentra también
sin `cwd` del cliente, y ver una cámara ya funciona en Chrome/Edge/Firefox.

### Arreglado

- **El corpus de manuales no se encontraba si el cliente lanzaba el server con
  otro directorio de trabajo.** Con Claude Desktop las tres tools
  `*_knowledge_search` respondían `indexed_docs: 0` aunque el corpus estuviera en
  `.knowledge/`, porque la única vía era `process.cwd()` y Claude no fija `cwd`
  (OpenCode sí, vía `opencode.jsonc`). Ahora el corpus se descubre subiendo desde
  el `cwd` y, si no aparece, desde la propia ruta del módulo (misma regla que
  `secrets/` y `.env`), exigiendo `manifest.json` para que un `.knowledge/` vacío
  no tape el real. `HIKMCP_KNOWLEDGE_DIR` sigue ganando como override explícito.
- El mensaje sin corpus ahora **dice dónde se buscó** y menciona
  `HIKMCP_KNOWLEDGE_DIR`; antes solo pedía generarlo, así que el cliente no podía
  distinguir «no hay corpus instalado» de «no lo estoy encontrando».

### Añadido

- `pnpm selfcheck`: check `KNOWLEDGE` — informa del corpus de manuales detectado
  (número de documentos y ruta) o avisa de que las tres tools de búsqueda
  responderán con un aviso en vez de una cita.
- **El player de `hc_view_camera` se sirve desde un listener efímero en
  `127.0.0.1`** (puerto aleatorio, token de un solo uso, se apaga solo a los
  15 min) y devuelve `playerUrl` además de `playerFile`. Motivo: una página
  abierta como `file://` **no puede** pedir la playlist HLS en Chrome, Edge ni
  Firefox (hls.js la carga por XHR y el origen `file://` está bloqueado), así
  que la cámara parecía rota justo en los navegadores que necesitan hls.js.
  Safari seguía funcionando porque reproduce HLS nativo. El fichero se mantiene
  como respaldo, y `open:true` abre la URL servida.
- `hc_preview_urls` y `hc_view_camera` **traducen el protocolo**: cada respuesta
  añade `protocol`, `browser` (si un navegador puede reproducirlo), `opens_with`
  (con qué abrirlo) y `advice`. Antes devolvían solo la URL cruda: un
  `rtsp://…` pelado parece igual de usable que un HLS y **ningún navegador
  reproduce RTSP**, que es el motivo de que el `protocol` por defecto de
  `hc_preview_urls` engañe.
- Las descripciones de ambas tools en el catálogo MCP explican por fin esto
  (antes eran el nombre pelado, así que el modelo no tenía ninguna pista), y el
  panel de protocolos no reproducibles del player añade VSPlayer y la receta
  go2rtc/MediaMTX para ver RTSP en el navegador por WebRTC.

## [1.3.0] — 2026-10-01

Funciones nuevas compatibles: RAG léxico offline en los tres dominios y el alta
de credenciales en el navegador.

### Añadido

- `hc_knowledge_search` (hikcentral, lectura): búsqueda léxica offline sobre el
  corpus local de manuales de HikCentral (`.knowledge/raw`). **No toca el
  gateway ni pide credenciales**, así que responde conceptos de plataforma,
  menús, endpoints y códigos de error de la documentación oficial incluso sin
  gateway alcanzable.
- `hpp_knowledge_search` (hikpartnerpro, lectura): lo mismo para el corpus de
  HPP (OpenAPI Developer Guide y manuales). **No toca la nube ni pide
  credenciales**. Con esto el motor `know/search.ts` queda expuesto en los tres
  servers.
- El helper `wrapLocal` de hikcentral y hpp registra estas tools sin resolver
  gateway ni cliente, que es lo que las hace utilizables en una instalación
  todavía sin configurar.
- `pnpm add-device --web` (scripts/add-device.mjs): la misma alta de credenciales
  en un formulario del navegador. El listener es efímero, escucha **solo en
  `127.0.0.1`** con puerto aleatorio y un **token de un solo uso**, y se cierra
  al guardar o al agotar `--timeout` (300 s). No añade ninguna tool al catálogo
  MCP: la contraseña sigue sin pasar por el chat.

## [1.2.0] — 2026-10-01

Funciones nuevas compatibles: RAG léxico offline (piloto en hikdevice) y alta
de credenciales sin pasar por el chat.

### Añadido

- `hd_knowledge_search` (hikdevice, lectura): búsqueda léxica offline sobre el
  corpus de manuales ISAPI local (`.knowledge/raw`, generado con
  `scripts/extract-manuals.py`). Responde códigos de error, endpoints y enums
  con la sección de la guía. **No toca equipo ni pide credenciales**, así que
  funciona incluso antes de que el grabador sea alcanzable. Si el corpus no
  existe, dice cómo generarlo.
- Motor de búsqueda léxico en `@hikmcp/shared` (`know/search.ts`):
  tokenizador que conserva códigos/modelos/IPs, chunking por párrafos, boost
  de encabezado, dedupe por contenido e índice cacheado por mtime del
  manifiesto. Cero dependencias, sin red.
- `pnpm add-device` (`scripts/add-device.mjs`): asistente de alta o rotación de
  las credenciales de un equipo ISAPI. Pide la contraseña **por terminal, sin
  eco**, prueba la conexión contra el equipo antes de guardar y escribe
  `secrets/<alias>.env` con permisos 600. Es un **script y no una tool MCP** a
  propósito: un secreto tecleado en el chat viaja al proveedor del modelo y
  queda en el log de la sesión. `--list` muestra los equipos dados de alta.

## [1.1.0] — 2026-10-01

Funciones nuevas compatibles: know/ (piloto + lote 2) y config perezosa.

### Cambiado

- Config perezosa: los tres servers arrancan sin credenciales, sirven el
  catálogo completo y la llamada falla con `isError: true` nombrando las vars
  (`Missing env (values hidden): ...`). Añadir un `.env` funciona sin
  reiniciar el cliente. `pnpm verify-registration` ya no necesita env
  ficticio y corre en CI (tras `check-versions`).

### Arreglado

- `hpp_whoami` mostraba la validez como `***`: el campo se llamaba
  `token_valid_ms` y `redact()` tapa cualquier clave con ese substring. Ahora
  devuelve `validity_ms` + `validity_days` (visibles) y la descripción ya no
  promete "cuenta": `/v1/token/get` no devuelve usuario.
- El 404 HTTP de HPP salía sin sufijo `Know:`: venía de `parseEnvelope`, no
  del envelope con `errorCode`. Cableado ahí + entrada `HTTP_404` (serial
  inexistente = serial mal copiado o equipo no vinculado). Probado en vivo
  2026-10-01.

### Añadido

- `hd_net_check` (hikdevice, lectura): TCP directo desde el host del MCP al
  grabador + cámaras descubiertas por IP. Veredictos `host_up` / `ports_closed`
  / `host_down` correlacionados con el estado del canal: separa cable caído de
  cámara viva no adoptada. Sin credenciales, sin env vars nuevas.
  Verificado en vivo 2026-09-30: 17 targets, 2 up, 15 down (el sitio conocido).
- know/ lote 2 (20 entradas HPP del Apéndice A.1, `live: false`): auth de
  llave, cuenta, token, rate limit, vínculo de equipo y red (los de red con
  `drill_into: hd_net_check`).

## [1.0.0] — 2026-09-30

Primera versión ofrecible a clientes.

### Añadido

- 3 servidores MCP: `hikcentral-mcp` (25 tools), `hikdevice-mcp` (14 tools),
  `hikpartnerpro-mcp` (8 tools).
- `pnpm selfcheck`: autodiagnóstico de instalación (16 checks, sin secretos).
- `pnpm verify-registration`: verifica tools declaradas vs registradas por stdio.
- `docs/CONEXION-CLIENTES.md`: cableado OpenCode + Claude Desktop.
- Licencia Apache-2.0, `SECURITY.md`, `CONTRIBUTING.md`.

### Verificado en vivo

- HikCentral Professional V3.1.0.0: 18/19 lecturas OK, 16 cámaras (1 online).
- NVR por ISAPI: disco local, 53 event types, Arming Mode funcional.
- HPP cloud: 2 sitios, firmware y estado de actualización reales.
