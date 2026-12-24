# HikMCP

Servidores MCP para operar videovigilancia Hikvision desde un agente de IA
(OpenCode, Claude, Cursor, cualquier cliente MCP). Cuatro servidores
independientes más un umbrella que los multiplexa, un paquete compartido,
cero dependencias de runtime en el cliente de red.

| Servidor | Plataforma | API | Tools | Verificado en vivo |
| --- | --- | --- | --- | --- |
| `servers/hikcentral-mcp` | HikCentral Professional (on-prem) | Artemis OpenAPI, HMAC | 35 `hc_*` (23 read + 7 write + 4 ACS híbridas + `hc_api_call`) | V3.1.0.0 |
| `servers/hikpartnerpro-mcp` | Hik-Partner Pro (cloud) | OpenAPI V2.15.500, Bearer | 18 `hpp_*` (13 read + 4 write + `hpp_api_call`) | gateway real |
| `servers/hikconnect-mcp` | Hik-Connect for Teams (cloud) | OpenAPI V2.15.500, AK/SK + cabecera `Token` | 26 `hkc_*` (16 read + 4 write + 4 ACS híbridas + `hkc_api_call` + `hkc_device_manage`) | guia de fabricante |
| `servers/hikdevice-mcp` | ISAPI nativa del grabador + ONVIF | Digest MD5, HTTP puerto 80 | 57 `hd_*` (34 read + 13 write + 9 ACS híbridas + `hd_isapi_call`, incluida `hd_guide`) | V4.90.310 |
| `servers/hik-router-mcp` | umbrella: multiplexa los cuatro + HikUI opcional | stdio | **153 tools** (145 de los hijos + 8 locales) | 153 en catálogo |
| `packages/shared` | - | - | - | 1.144 tests en total |

El umbrella `hikvision` publica **153 tools** y, si se arranca el hijo Python
`hikui`, **215**. Los 8 locales son `hik_knowledge_search`, `hik_doctor` y el
bus de eventos: `ev_sources`, `ev_poll`, `ev_recent`, `ev_incidents`,
`ev_incident`, `ev_webhook`.

## Lo que hay hoy, en corto

- **Bus de eventos unificado** con SQLite + FTS5 en `.cache/events/events.db`:
  normaliza eventos de HikCentral, Hik-Connect, Hik-Partner Pro e ISAPI,
  deduplica por `eventId`, sobrevive al reinicio y agrupa incidentes.
- **Webhook de callbacks** con `ev_webhook` (token o HMAC, límite de tasa y de
  eventos) y proxy HTTPS local con Caddy en `https://localhost:8443`. El
  callback real de HikCentral está probado punta a punta.
- **SADP** en `hikdevice-mcp`: descubrimiento UDP 3702/multicast, activación y
  cambio de IP, con `confirmed` + `dry_run` y sin devolver nunca la contraseña.
- **ONVIF** para cámaras de terceros: descubrimiento, info/perfiles, RTSP,
  snapshot y PTZ (escritura con doble gate).
- **Guía ISAPI** `hd_guide`: traduce un síntoma o un `statusCode`/`subStatusCode`
  (2.264 códigos del manual) a causa probable, comprobaciones de solo lectura,
  pantalla exacta del equipo y la escritura gateada que lo arregla. Detalle en
  `docs/GUIA-ISAPI-ERRORES.md`.
- **HikUI** (repo aparte, 62 tools) con OCR local en proceso aislado, esperas
  activas (`settle`) y `ui-map` con formularios, vídeo, paneles y modales.

## Todo lo que expone la API, no solo lo curado

Las tools con nombre propio cubren lo que se usa a diario. Para el resto, cada
server tiene **una** passthrough validada:

| tool | alcance | qué valida |
| --- | --- | --- |
| `hc_api_call` | las 234 rutas del `openapi-api.yaml` de HikCentral | la ruta debe estar en el catálogo; si no, sugiere las más cercanas |
| `hpp_api_call` | las 60 rutas de la guía OpenAPI V2.15.500 (sin la cola MQ) | igual, con plantillas `{id}` |
| `hkc_api_call` | las 117 rutas de la guía OpenAPI V2.15.500 de Hik-Connect for Teams (sin la cola MQ) | igual, con plantillas `{id}` y el verbo de la guía |
| `hd_isapi_call` | cualquier `ISAPI/...` del grabador o la cámara | sin `..` ni esquemas; denylist fija (formateo, factory reset, firmware, reboot, usuarios, export de config) |

Las lecturas corren directo. Las escrituras (clasificadas en el catálogo, o el
método en ISAPI) exigen `confirmed:true`, van en `dry_run` por defecto y el
`*_READONLY=1` del server las rechaza. Las respuestas grandes se truncan a 60 000
caracteres con `truncated:true`. El catálogo se regenera desde `doc/` con
`node scripts/build-endpoint-catalog.mjs` y queda versionado en
`packages/shared/src/catalog/`, así que funciona en un clon sin PDFs.

## Por qué cuatro servidores y no uno

Porque el **blast-radius** es distinto, y no es una decisión de gusto:

- `hc_*` mueve cosas de una **instalación**: puertas, PTZ, alarmas. La
  credencial (`appKey`/`appSecret`) es de la plataforma de gestión.
- `hpp_*` es una **cuenta cloud de partner**: arma y desarma paneles
  (`hpp_defence_set`), registra equipos, guarda el push webhook y tiene ISAPI
  transparente a un grabador remoto (`hpp_isapi_passthrough`, que con
  `PUT`/`POST`/`DELETE` alcanza el mismo hardware que `hd_*`). Con
  `HPP_READONLY=1` se queda en solo lectura. No crea ni borra sitios.
- `hkc_*` es la **nube de Hik-Connect for Teams**: áreas, recursos, personas,
  control de acceso, ANPR y Alarm Rule. Auth distinta (par AK/SK y cabecera
  `Token`, con un host regional por cuenta) y sin nada de este repo que toque
  hardware: con `HIKCONNECT_READONLY=1` se queda en solo lectura.
- `hd_*` habla con el **equipo**, con credenciales **admin del grabador**, y
  puede ejecutar un SMART test o reiniciar el NVR. Es el único que puede
  destruir hardware.

Un solo proceso significaría que un bug en el cliente MCP —o una inyección de
prompt— puede alcanzar las cuatro capacidades a la vez. Separados, un commit
flojo en `packages/shared` no puede tocar un disco. Cada servidor se instala
solo si el cliente tiene esa tecnología; no dependen entre sí.

## Puesta en marcha

La guía única (Claude, Cursor, OpenCode, Hermes, OpenRouter y el resto) es
[`docs/INSTALACION.md`](docs/INSTALACION.md).

```sh
pnpm install
pnpm bootstrap
pnpm setup-clients --only claude,cursor,opencode,hermes --profile operator --yes
```

`bootstrap` construye `dist/`, sincroniza el índice en modo suave y corre
`selfcheck`. `--profile operator` deja el umbrella en solo lectura y publica
solo el diagnóstico (doctores, salud, eventos). El catálogo completo es
`--profile full` o no pasar `--profile`. Las credenciales van aparte:
`pnpm setup-hikcentral` (ENTER salta el paso).

Para comprobar el montaje completo (runtime, build, secretos, clientes,
selfcheck y primera foto de salud) usa `pnpm onboard`; en Windows,
`install.ps1` del ZIP hace esa secuencia. El detalle está en
[`docs/INSTALACION.md`](docs/INSTALACION.md).

OpenRouter elige el modelo dentro de Hermes. No sustituye a este servidor: su
MCP remoto, si se usa, es otra entrada de `mcp_servers`.

### MCP remoto para ChatGPT (demo)

El router también puede hablar **Streamable HTTP** en vez de stdio:

```sh
HIKROUTER_PROFILE=operator HIKROUTER_POLICY=readonly \
HIKROUTER_INCLUDE=hikconnect,hikpartnerpro \
node servers/hik-router-mcp/dist/index.js --http
```

Escucha en `http://127.0.0.1:8790/mcp` y expone `GET /healthz`. Ajusta con
`HIKROUTER_HTTP_HOST`, `HIKROUTER_HTTP_PORT` y `HIKROUTER_HTTP_PATH`. Para una
prueba con ChatGPT, publica ese puerto con un túnel efímero
(`cloudflared tunnel --url http://127.0.0.1:8790`) y usa la URL pública + `/mcp`
como conector personalizado. **Sin auth** es solo para demo: loopback, túnel
temporal, perfil `operator`, política `readonly`, y cierra el túnel al terminar.

Para OAuth 2.1, arranca con el issuer público y una clave local:

```sh
HIKROUTER_AUTH=oauth \
HIKROUTER_OAUTH_ISSUER=https://TU-TUNEL.trycloudflare.com \
HIKROUTER_OAUTH_PASSWORD='una-clave-larga' \
HIKROUTER_PROFILE=operator HIKROUTER_POLICY=readonly \
HIKROUTER_INCLUDE=hikconnect,hikpartnerpro \
node servers/hik-router-mcp/dist/index.js --http
```

El router publica `/.well-known/oauth-protected-resource`,
`/.well-known/oauth-authorization-server`, `/authorize`, `/token` y
`/register` (registro dinámico). En ChatGPT elige autenticación **OAuth** y
deja que descubra el servidor; si la interfaz te pide Client ID/Secret, usa
`HIKROUTER_OAUTH_CLIENT_ID`, `HIKROUTER_OAUTH_CLIENT_SECRET` y
`HIKROUTER_OAUTH_REDIRECT_URIS=*` (solo demo). Los clientes DCR se guardan en
`.cache/oauth/clients.json` (`HIKROUTER_OAUTH_CLIENTS_FILE`) y sobreviven al
reinicio; los tokens y códigos no: reiniciar obliga a autorizar de nuevo. La
página de autorización se puede dejar abierta hasta 30 minutos
(`HIKROUTER_OAUTH_REQUEST_TTL`, 60..86400 s); si el router se reinicia, hay que
empezar el flujo otra vez desde ChatGPT. Si pulsas **Autorizar** dos veces, el
segundo envío devuelve el mismo código en lugar de caducar. Si vienes de una versión sin
persistencia, borra y recrea el conector una vez para que el cliente DCR quede
guardado.

Para desarrollar el repo:

```sh
pnpm lint && pnpm typecheck && pnpm test
```

El `build` es el paso que casi todo el mundo se salta. Los servers resuelven
`@hikmcp/shared` desde `dist/`, y el binario de cada server **es**
`dist/index.js`: sin build no hay typecheck, no hay tests y no hay server que
arranque. Repítelo después de cada cambio en `packages/shared`.

Un test suelto:

```sh
pnpm --filter @hikmcp/shared exec vitest run test/isapi.test.ts
```

`pnpm lint` es solo `scripts/check-no-secrets.mjs` (bloquea `.env`, `.pem` y
`.key` trackeados). No hay eslint ni prettier.

## Dar de alta un equipo (credenciales)

```sh
pnpm setup-secrets              # panel local: plataformas + equipos, probar/editar/eliminar
pnpm add-device                 # alternativa de terminal para un equipo ISAPI
pnpm add-device --list          # ver lo dado de alta
pnpm add-device --central       # credenciales del gateway HikCentral
pnpm add-device --hpp           # credenciales de Hik-Partner Pro
pnpm add-device --hkc           # credenciales de Hik-Connect Teams
```

`pnpm setup-secrets` abre una página en `127.0.0.1` con token de sesión. Guarda
cada tarjeta por separado, prueba la conexión sin reenviar el secreto guardado,
permite editar y eliminar equipos, y se cierra con **Finalizar** o tras 15
minutos de inactividad. Nunca muestra un secreto ya guardado. El botón
**Probar todos** prueba los equipos **en serie**, nunca en paralelo. Tras tres
fallos seguidos el panel impone un cooldown (60 s; 5 min al cuarto; 15 min al
quinto) para no bloquear la cuenta ISAPI, y muestra **Verificado/Error** con la
fecha y el motivo. Si un equipo lleva más de 30 días sin probarse, aparece un
recordatorio.

La vía de terminal pide la contraseña **sin mostrarla**; nunca pasa por el chat
ni por el modelo. Antes de guardar prueba la conexión contra el equipo y deja el
resultado en `secrets/devices/<alias>.env` (git-ignored, permisos 600). Surte
efecto en la siguiente llamada, sin reiniciar nada. Para rotar una contraseña o
una IP que cambió, se ejecuta otra vez con el mismo alias.

Las **plataformas** no son equipos: `--central` escribe
`HIKCENTRAL_HOST/APPKEY/APPSECRET` en `secrets/hikcentral.env` (o
`HIKCENTRAL_PROFILE_<ALIAS>_*` si pasas `--alias`), `--hpp` escribe
`HPP_APP_KEY`/`HPP_APP_SECRET` en `secrets/hikpartnerpro.env`, y `--hkc` escribe
`HIKCONNECT_*` en `secrets/hikconnect.env`. El `.env` de la raíz sigue teniendo
prioridad si define las mismas claves; `--dotenv <ruta>` y `HIKMCP_ENV_FILE` son
la vía heredada. Un gateway de laboratorio con certificado autofirmado necesita
`--insecure` (nunca en producción).

### Inventario por sitio (sin secretos)

```sh
pnpm inventory              # equipos agrupados por HIKDEVICE_SITE
pnpm inventory --json       # para script o ticket
pnpm inventory --strict     # sale 1 si hay equipos sin host, sin pass o sin sitio
pnpm inventory --probe      # topologia: modelo, serie, firmware y canales
```

Lee `secrets/devices/*.env` y devuelve solo metadatos: alias, sitio, host,
usuario, tipo, modelo, firmware, etiquetas y `has_pass`. **Nunca imprime la
contraseña.** El panel de `pnpm setup-secrets` tiene un campo **Sitio** para
asignarlo sin editar archivos. Para clasificar un equipo a mano, añade estas
claves opcionales a su archivo (el panel las conserva al editar):

```sh
HIKDEVICE_SITE=Matriz
HIKDEVICE_LABEL=Puerta principal
HIKDEVICE_TAGS=entrada,acceso
HIKDEVICE_MODEL=DS-2CD2143G2-I
HIKDEVICE_FIRMWARE=V5.7.3
```

`--probe` es la **única** opción que habla con los equipos: consulta el router
en serie, añade modelo, número de serie, firmware y el estado de cada canal
(online/offline) del NVR. En un ACS esas rutas de canales no existen; se
anota como nota informativa (sin aviso) y el resto del inventario sigue. `--probe-timeout`
fija los segundos por consulta (20 por defecto) y `--strict` también falla si
un NVR deja canales sin consultar. Sin `--probe` el comando es totalmente offline.

`--write` guarda la foto (con topología si usaste `--probe`) en
`.cache/inventory.json` (git-ignored).

## Escuchar los eventos del grabador (push)

El grabador puede avisar por su cuenta en cuanto pasa algo, sin que nadie se lo
pregunte (`hd_event_http_set`, *Listening Mode* de ISAPI). Como el que hace la
petición es **el equipo**, el receptor tiene que ser alcanzable *desde el NVR*:
vale una IP de LAN o una VPN, **nunca `127.0.0.1`**.

```sh
pnpm listen-events              # escucha en 0.0.0.0:8899 e imprime la IP que debes darle al equipo
pnpm listen-events --save-images
```

Imprime cada evento en JSON y responde 200; entiende XML, JSON y
`multipart/form-data` con la imagen adjunta. Es un script y no una tool a
propósito: el server MCP no abre puertos de larga vida. La otra vía es
`hd_event_stream`, que es un *poll* (Arming Mode): funciona sin exponer nada,
pero solo ve lo que llega mientras preguntas.

## Ver el video en el navegador (lo que más se pregunta)

Casi siempre **no hace falta instalar nada**:

- **Cámara en vivo**: `hc_view_camera` (ya sirve HLS por defecto).
- **Grabación**: `hc_video_playback_urls` con `protocol: "hls"`. El `m3u8` lo
  sirve el media server del gateway: Safari lo abre directo, Chrome/Edge/Firefox
  con el player de `hc_view_camera`.

La trampa: **`hc_view_camera` es EN VIVO**, y `hd_video_search` devuelve un
`playback_uri` en **RTSP**, que ningún navegador reproduce — porque ISAPI no
tiene HLS (verificado: cero menciones de `m3u8` en todos los manuales
oficiales). Si la cámara está en HikCentral, el playback grabado se resuelve
igual, vía el gateway. Solo un canal que **no** está en HikCentral necesita
puente:

```sh
pnpm setup-player                 # diagnóstico: qué falta y el comando exacto
pnpm setup-player --install       # descarga go2rtc a .cache/ (único comando que descarga)
pnpm setup-player --run "rtsp://..." 
```

**Bajar un clip a disco**: `hc_video_download` (máx. 60 s, escritura con
`confirmed:true` y `dry_run:false`) y luego `hc_video_download_status` con
`save:true`. Cuando `percent` llega a 100, el MP4 se guarda en
`.cache/hikmcp/videos/<downloadID>.mp4` (o en `HIKCENTRAL_VIDEO_DIR`) y la tool
devuelve `file` y `bytes`. Solo sigue URLs del propio gateway, con tope de
200 MB y 120 s.

`pnpm setup-player` **sin argumentos no instala nada**: diagnostica. Y
`hd_doctor` reporta el hueco si falta. Guía completa con las trampas medidas
(`cameraIndexCode` es del gateway, el desfase de ~17 min entre gateway y NVR,
los tiempos sin Z): **`docs/GUIA-VISIONADO.md`**.

## Buscar en los manuales, sin conexión

Los cuatro servers exponen una búsqueda offline de su propio producto:
`hc_knowledge_search`, `hd_knowledge_search`, `hpp_knowledge_search` y
`hkc_knowledge_search`.
El umbrella añade `hik_knowledge_search`, que recorre todo el corpus y marca
cada resultado con `product`, `authority` (`official` o `guide`) y
`specialized_tool`. Hik-Connect for Teams tiene su propio server: sus rutas
van a `hkc_api_call`, nunca a `hc_api_call`.
El umbrella añade además `hik_doctor`, que une los cinco doctores en un solo
informe priorizado.
No tocan el gateway, la nube ni el equipo, y no piden credenciales.

## Bus de eventos unificado

El umbrella normaliza los eventos de los cuatro productos en un solo sobre
(`eventId`, `source`, `type`, `severity`, `deviceSerial`, `areaId`, `cameraId`,
`channel`, `startTime`, `title`):

- `ev_sources` — qué fuentes están cargadas y qué tool usa cada una.
- `ev_poll` — drena las colas de Hik-Connect y HikPartner Pro y, si se piden,
  consulta HikCentral o captura Arming-Mode de un equipo por ISAPI. Los eventos
  de HikCentral se enriquecen con `cameraId`/`areaId`/`deviceSerial` y un título
  legible usando el catálogo de cámaras y equipos del gateway.
- `ev_recent` — historial persistente en SQLite local, con filtros por fuente,
  fecha, equipo, severidad y tipo. El argumento `query` hace búsqueda de texto
  FTS5 sobre título, tipo y serial, combinable con los filtros estructurados.
- `ev_incidents` — incidentes agrupados a partir del historial: mismo sujeto
  (serial, cámara o área) y misma familia de evento dentro de una ventana
  (`HIKMCP_INCIDENT_WINDOW_SECONDS`, 300 s por defecto). Devuelve severidad máxima,
  duración, número de eventos y fuentes; se marca cerrado tras
  `HIKMCP_INCIDENT_CLOSE_MINUTES` (30 min) sin eventos.
- `ev_incident` — detalle de un incidente por `id`: metadatos y sus eventos en
  orden cronológico.
- `ev_webhook` — receptor HTTP local para callbacks (`status`/`start`/`stop`).
  Acepta `POST /webhooks/:source` y guarda los eventos en el mismo historial
  SQLite/FTS5. Escucha en loopback por defecto; un bind no-loopback exige
  `HIKMCP_WEBHOOK_TOKEN` o firma HMAC con `HIKMCP_WEBHOOK_SECRET`. Incluye
  límite de tasa por IP (`HIKMCP_WEBHOOK_RATE_LIMIT`, 120/min) y de eventos por
  petición (`HIKMCP_WEBHOOK_MAX_EVENTS`, 500). Para publicarlo por HTTPS local
  con Caddy, TLS interno, firewall y confianza del certificado, ver
  [`docs/WEBHOOK-HTTPS-CADDY.md`](docs/WEBHOOK-HTTPS-CADDY.md).

Cada fuente falla por separado: una cola caída o un hijo sin configurar no tumba
la llamada. La deduplicación es por `eventId`, y la severidad solo se normaliza
cuando la fuente la trae; si no, queda `unknown`.

El historial vive en `.cache/events/events.db` por defecto y **sobrevive al
reinicio**. Se puede cambiar con `HIKMCP_EVENT_DB`; la retención es de 30 días
(`HIKMCP_EVENT_RETENTION_DAYS`) y el máximo de filas 100.000
(`HIKMCP_EVENT_MAX_ROWS`). Es SQLite, no una base vectorial: los eventos son
datos estructurados y temporales. La capa vectorial, si se añade, irá encima
para similitud sobre incidentes enriquecidos, no para cada evento crudo.

El corpus no va en git (`.knowledge/` y `doc/` están ignorados). Un clon lo
reconstruye desde el Drive de manuales y desde las guías de texto de
[API-DOCS](https://github.com/SYSCOM-Labs/API-DOCS/tree/main/HIKVISION), con el
SHA-256 fijado en `knowledge.lock.json`:

```sh
pnpm sync-knowledge               # baja, verifica y extrae
python scripts/extract-manuals.py # solo si los PDF ya están en doc/
```

Si mueves el corpus a otro sitio, apunta `HIKMCP_KNOWLEDGE_DIR` a la carpeta que
contiene `manifest.json`. Normalmente no hace falta: la búsqueda lo localiza
sola, subiendo desde el directorio de trabajo y, si no está ahí, desde la propia
ubicación del server — por eso también funciona en clientes que no fijan el
directorio de trabajo. `pnpm selfcheck` informa de cuántos documentos ha indexado.

Es **BM25 léxico + búsqueda semántica local**, y funciona sin conexión. La parte
léxica quita acentos, reduce plurales (`grabaciones` = `grabacion`) y traduce el
vocabulario del dominio a inglés, que es el idioma de los manuales (`matricula`
→ plate/anpr, `puerta` → door/acs, `grabacion` → record/playback). Un código
exacto (`LAP300001`, `statusCode 6`) sigue siendo lo que mejor rankea.

La parte semántica son embeddings ONNX **en el propio proceso** (nada de
servidor ni API): `pnpm build-embeddings` crea
`.knowledge/embeddings/index-<model>.bin`, y los dos rankings se fusionan con
RRF. Es **opt-in**: `bootstrap` no lo construye, porque medido con
`pnpm eval-knowledge` (29 preguntas de operador) el híbrido no mejora al léxico y
cuesta 4× latencia y ~377 MB de RAM por proceso. Si el índice no existe, está
desfasado o el encoder no está instalado, la tool responde en `mode:'bm25'` en
vez de fallar; `pnpm selfcheck` dice cuál de los dos modos está corriendo
(`HYBRID_INDEX`/`HYBRID_NONE`/`HYBRID_STALE`). El diseño, los números del eval y
el umbral para pasar a una base vectorial están en `docs/archive/ALMACEN-VECTORIAL.md`.

Además de `hits[]` (secciones del manual) devuelve `endpoints[]`: la ruta lista
para la passthrough del server (`read:false` = escritura). En hc y hpp sale del
catálogo versionado, así que **responde aunque no exista `.knowledge/`**; en hd
son las rutas `/ISAPI/...` citadas en los manuales, con los métodos que aparecen
al lado.

## Diagnóstico: `pnpm selfcheck`

Si algo no arranca, **no adivines**. Este comando revisa la instalación y dice
qué está mal:

```sh
pnpm selfcheck
```

más de 20 checks · sale con código 1 si hay errores · la salida **no contiene ningún
valor de secreto**, así que es pegable en un ticket tal cual.

Si el problema cruza varios productos, empieza por el doctor del umbrella:

```text
hik_doctor {}                 # hc_doctor + hca_doctor + hd_doctor + hpp_doctor + hkc_doctor
hik_doctor { "probe": true }  # además prueba la conectividad
hik_doctor { "ui": true }     # incluye hik_diagnose_all si Hikui está cargado

ev_sources {}                 # fuentes de eventos disponibles y estado del historial
ev_poll {}                    # drena HKC + HPP y normaliza el resultado
ev_recent { "limit": 20 }     # últimos eventos, más nuevo primero
ev_recent { "query": "intrusion", "source": "hikconnect" }  # búsqueda FTS5
ev_webhook { "action": "status" }                  # ¿está escuchando?
ev_webhook { "action": "start", "port": 8787 }     # levanta el callback HTTP
```

Devuelve un solo informe con `summary`, `actions` priorizadas y los fallos de
cada doctor; no lanza una escritura ni imprime secretos. El informe incluye la
política de escritura activa.

```
[WARN ] HC_READWRITE
  HikCentral is read/write: 7 write tools (PTZ, doors, alarm, download, download-stitch, event subscribe, event unsubscribe) are registered, and hc_api_call can reach the 90 write routes of the OpenAPI (confirmed:true + dry_run:false).
  -> Set HIKCENTRAL_READONLY=1 if nobody needs to move hardware.
...
más de 20 checks · 0 error(s) · 2 warning(s)

This report contains no secret values. Safe to paste into a ticket.
```

Coge los fallos que de verdad comete un autoinstalador:

- **`.env` con variables declaradas pero vacías** — el efecto de copiar
  `.env.example` y no rellenarlo.
- **`HIKCENTRAL_CA_FILE` sin `NODE_EXTRA_CA_CERTS`** — la CA queda configurada
  y nunca se usa, así que el TLS sigue fallando.
- **Equipos sin `HIKDEVICE_PROFILES`** — con varios grabadores, el server elige
  uno **arbitrario** en cada llamada.
- **`dist/` más viejo que `src/`** — un fallo invisible: la tool simplemente no
  aparece, porque el server corre el binario compilado.
- **Las 4 constantes de HPP que parecen variables de entorno**
  (`HPP_TIMEOUT_MS` y compañía) — las pones y no hacen nada.
- `NODE_TLS_REJECT_UNAUTHORIZED=0`, `.env` versionado, permisos abiertos en
  `secrets/`, Node demasiado viejo.

Es un script y no una tool MCP a propósito: corre **antes** de que el server
pueda arrancar, y es para la persona que instala, no para el agente.

> Se llama `selfcheck` y no `doctor` porque **`doctor` es un comando interno de
> pnpm**: un script con ese nombre queda tapado, y `pnpm doctor` ejecuta el de
> pnpm en lugar del nuestro. Si añades un script nuevo, comprueba que su nombre
> no choque con los comandos de pnpm.

### Salud con memoria: `pnpm health`

`selfcheck` mira la instalación; `health` mira la instalación **en marcha**. El
comando consulta `hc_site_health` y `hd_fleet_health` a través del router y
resume cámaras, grabadores y flota ISAPI:

```sh
pnpm health
pnpm health --save          # guarda una foto en .cache/health/ (600, sin secretos)
pnpm health --diff          # compara la última foto con la anterior
pnpm health --deep          # añade hd_site_health por equipo (disco/firmware; más lento)
pnpm health --save --diff   # guarda y compara en la misma pasada
```

La foto guarda el estado, no las credenciales: los campos con `pass`, `secret`,
`token`, `authorization` o `cookie` se eliminan antes de escribir. El diff
señala cámaras que se cayeron o volvieron, cambios de estado por equipo,
findings nuevos/resueltos y rutas JSON que cambiaron (con `--deep`, también
disco y firmware). Si no hay dos fotos, `--diff` lo dice y no inventa una
comparación.

`hik_doctor` lee la última foto y añade `health_since_last_visit` con la edad,
el estado del sitio y de la flota, y una acción si quedó en `critical`.
`pnpm evidence` ya incluye `latest`/`diff` si existen. El directorio se puede
cambiar con `HIKMCP_HEALTH_DIR` o `--dir`.

#### Canales esperados: `pnpm health baseline`

Un NVR sin cámaras conectadas reporta 15 canales offline para siempre. Eso no
es una caída: es el estado esperado. El baseline lo declara una vez y deja de
generar ruido:

```sh
pnpm health baseline list
pnpm health baseline set --device nvr --all-offline --note "Sin cámaras conectadas"
pnpm health baseline set --device nvr --channels 1,3-16
pnpm health baseline clear --device nvr
pnpm health baseline clear --device nvr --channels 1,3-16
```

`--all-offline` consulta el NVR y marca los canales que están offline ahora;
las demás variantes son offline y no tocan la red. El baseline vive en
`.cache/health/baseline.json` (600, sin contraseñas) y se aplica a `pnpm health`,
`pnpm health --diff`, `hik_doctor` y `pnpm evidence`: los canales esperados se
muestran aparte de los **caídos inesperados**. Sin baseline, todos los offline
cuentan como inesperados y el informe explica cómo marcarlos.

#### Alertas y programación: `pnpm health alert`

`pnpm health alert` compara la foto actual con la última guardada y avisa solo
de **transiciones**: el sitio o la flota empeoran, aparece un canal offline sin
baseline, una cámara nueva se cae, surge un hallazgo o un equipo pasa a
`critical`/`unreachable`. Un canal que sigue offline y ya estaba marcado no
vuelve a sonar. El baseline del NVR evita que sus 15 canales esperados generen
ruido.

```sh
pnpm health alert                    # calcula y guarda la foto; sin webhook solo imprime
pnpm health alert --dry-run --json   # no guarda ni envía; ideal para probar
pnpm health alert --fail             # exit 1 si hay alertas o un envío queda en cola
pnpm health alert --webhook <url>    # o define HIKMCP_ALERT_WEBHOOK
pnpm health alert --format auto      # auto|slack|teams|generic
pnpm health alert --cooldown 3600    # segundos; evita repetir la misma huella
pnpm health alert --flush            # reintenta la cola local de webhooks
```

El payload es el contrato v1 `{schema_version, id, occurred_at, severity,
sites, alerts, summary, text}`, con `site` y `dedupe_key` por alerta. `auto`
detecta Slack/Teams por host y `generic` sirve para n8n o un PSA. Si el destino
falla, la alerta queda en `.cache/health/outbox.json` (600) y se reintenta con
backoff; la URL nunca se imprime. El estado de deduplicación vive en
`.cache/health/alert-state.json` (600). Contrato completo y ejemplo n8n en
[`docs/WEBHOOKS.md`](docs/WEBHOOKS.md).

Para programarlo:

```sh
pnpm health schedule install --time 08:00 --webhook <url> --yes
pnpm health schedule status
pnpm health schedule remove --yes
```

`install` crea una tarea diaria de Task Scheduler en Windows y un wrapper en
`.cache/health/run-alert.ps1` (600); el webhook no se imprime. `schedule print`
sigue disponible para cron/POSIX o para revisar el comando. En POSIX `install`
solo imprime la línea de cron que debes añadir a mano.

Informe semanal:

```sh
pnpm health report --weekly
```

Genera `.cache/health/reports/report-<fecha>.html` y `.csv` (600), sin secretos,
con la evolución de sitio, flota, cámaras y canales.

Para enviarlo por los canales nativos, rellena `secrets/notifications.env` (600)
y ejecuta:

```sh
pnpm health notify test --telegram --email
pnpm health report --weekly --notify
```

`pnpm health alert --notify` envía las transiciones por los canales
configurados; el informe va con HTML en el cuerpo y CSV adjunto por email, y un
resumen por Telegram. Nunca se imprimen tokens ni contraseñas.

### Evidencia para un ticket: `pnpm evidence`

Cuando el problema necesita más contexto que un selfcheck, este comando arma un
bundle local y redactado:

```sh
pnpm evidence
pnpm evidence --with-screenshots --hikui-evidence <dir>
pnpm evidence --json          # solo el resumen, sin imprimir el bundle
```

Escribe `.cache/evidence/<fecha>/` (git-ignored) con el inventario redactado, el
informe de `hik_doctor`, el último `health`/`diff` si existe, la cola del audit
sin argumentos y, solo si lo pides, capturas de Hikui. Añade un `README.md` con
lo que se ejecutó y un `manifest.json` con SHA-256 de cada archivo; intenta
dejar también un ZIP al lado. Sustituye los valores exactos de secretos por
`[REDACTED]` y **no copia `secrets/`**. Las capturas pueden mostrar datos de la
UI: revísalas antes de compartir el ZIP.

## Configuración

Copia `.env.example` a `.env` en la raíz. **Nunca se commitea**; el guard de
secretos lo bloquea y `.gitignore` lo excluye.

```sh
HIKCENTRAL_HOST=https://tu-servidor   # sin /ISAPI, con https
HIKCENTRAL_APPKEY=...
HIKCENTRAL_APPSECRET=...
HIKCENTRAL_USERID=...                # solo para algunos endpoints
HIKCENTRAL_READONLY=1                # recomendado para terceros
HIKCENTRAL_TIMEOUT_MS=60000          # gateways on-prem lentos (>10s)
HIKCENTRAL_CA_FILE=/ruta/ca.pem      # + NODE_EXTRA_CA_CERTS al mismo PEM
HIKCENTRAL_AUDIT_FILE=C:/ruta/audit.log   # sin esto el audit va a stderr y el cliente no lo ve

HPP_APP_KEY=...
HPP_APP_SECRET=...
HPP_READONLY=1                       # recomendado para terceros (deja passthrough en solo GET)

HIKDEVICE_HOST=192.168.10.164        # sin https:// y sin /ISAPI
HIKDEVICE_USER=...                   # admin DEL GRABADOR, no de HikCentral
HIKDEVICE_PASS=...
HIKDEVICE_READONLY=1                 # recomendado para terceros
HIKDEVICE_PROFILES=sucursal-norte,matriz   # obligatorio con más de un equipo
```

Los cuatro `*_READONLY=1` vienen comentados en `.env.example` con la misma
recomendación: déjalos puestos si el cliente es alguien que no seas tú.

Los servidores también aceptan `HIKCENTRAL_ENV_FILE`, `HPP_ENV_FILE` y
`HIKDEVICE_ENV_FILE` para apuntar a otro `.env`. Busca en `cwd`, `..` y
`../..`; **el ambiente real siempre gana** sobre el archivo.

### Multi-equipo: un archivo de secretos por equipo

Un `.env` con todas las credenciales significa que una sola fuga compromete
toda la flota. Por eso hikdevice usa `secrets/devices/<alias>.env`, git-ignored:

```
secrets/devices/sucursal-norte.env   ->  hd_storage_checks { "device": "sucursal-norte" }
secrets/devices/matriz.env           ->  hd_storage_checks { "device": "matriz" }
```

Editar el archivo surte efecto en la **siguiente llamada** (el server cachea
por `mtime`): no hay que reiniciar ni el cliente MCP ni el server. Detalle en
`secrets/README.example.md`.

### Cablear el cliente

`opencode.jsonc` (en la raíz, commiteado) ya trae **un** server listo: el
umbrella (`hikvision`), que multiplexa los cuatro. **No pongas credenciales
ahí**: el servicio en background no hereda tu shell, así que las referencias
`{env:VAR}` de la documentación de OpenCode no funcionan — cada server las lee
del `.env` y de `secrets/`.

`hikpartnerpro` y `hikconnect` son los que salen a internet. Si no hay red o el
token caduca, su arranque falla y el cliente reporta `Connection closed`: es un
fallo esperable, no un bug. Configuración equivalente para Claude Desktop en
`servers/hikpartnerpro-mcp/README.md` y `servers/hikconnect-mcp/README.md`.

Guía única de instalación (clientes, Hermes, OpenRouter, perfil operador y
síntomas): `docs/INSTALACION.md`.

`pnpm setup-clients` escribe rutas absolutas de Node (`process.execPath`), así
que no depende del PATH del cliente. En OpenCode actualiza la config global
`~/.config/opencode/opencode.json` y fusiona el JSONC existente (conserva
`hikui`); en Cursor escribe la global y, si existe, la de proyecto
`.cursor/mcp.json` (la que tiene precedencia), y `.cursor/` ya es git-ignored;
en Codex reemplaza `[mcp_servers.hikvision]` y su `.env` en vez de rendirse. Por
defecto arranca cada entrada y muestra `verify ok: N tools`; `--no-verify` solo
escribe; si la verificación falla, sale 1. `pnpm audit-clients` sigue revisando
sombras.

## Uso junto con Hikui-mcp (automatización de la UI web)

Estos cuatro servers cubren lo que la **API** expone. Hay una parte de HikCentral que
solo vive en la **interfaz web** y no tiene endpoint: grabación cuando el playback
falla con **code 140**, alta de dispositivos por *Online Device*, la configuración
ISAPI del equipo desde la propia web, alarmas, etc. Para eso está **`Hikui-mcp`**:
un repo aparte, en **Python + Playwright**, que maneja HikCentral como lo haría una
persona (navegador *headed*) y expone **62 tools `hik_*`** — `hik_ui_open` /
`hik_ui_click` / `hik_ui_fill` para navegar y rellenar, `hik_ui_recording` para la
grabación, `hik_ui_add_device` para el alta, y el diagnóstico masivo
**`hik_diagnose_all`** + **`hik_repair_run`** (barrido de equipos y cámaras offline,
y plan de reparación por síntoma o `code 140`).

No es un quinto server de este monorepo: es **otro runtime** (Python, no Node) y
otra credencial (la de la web), así que **HikMCP sigue siendo 4 servers Node
independientes y no se fusiona con Python**. Lo que comparten es el **cliente MCP**:
opencode/Claude los agrega de forma nativa y el agente ve las tools de los dos.

### Cómo registrarlo

El `opencode.jsonc` de la raíz arranca un solo proceso, el umbrella
(`servers/hik-router-mcp`). La vía UI no viene encendida: vive en otro repo y
la ruta es de esta máquina, así que no se versiona. Cuando `../Hikui-mcp`
existe al lado de este clon, `pnpm setup-clients` la detecta y escribe las dos
variables. A mano, en el entorno del cliente:

```jsonc
"HIKROUTER_HIKUI_PYTHON": "C:\\ruta\\Hikui-mcp\\backend\\venv\\Scripts\\python.exe",
"HIKROUTER_HIKUI_SERVER": "C:\\ruta\\Hikui-mcp\\servers\\hikui\\server.py"
```

Requiere la venv de `Hikui-mcp` (`backend/venv`, con Playwright + Chromium) y sus
credenciales de la web en `Hikui-mcp/backend/.env` (nunca en este archivo). Sin
esas variables el umbrella arranca solo los 4 servers Node.

Antes de registrarlo, comprueba que la venv, Playwright y Chromium están sanos:

```sh
pnpm hikui-check            # 5 comprobaciones; no lee credenciales ni sale a la red
pnpm hikui-check --require  # sale 1 si Hikui no está instalado
```

`pnpm selfcheck` también reporta `HIKUI` (solo rutas, sin arrancar Python).

### Cómo se usan juntos: API primero, UI cuando la API no llega

Los **5 runtimes conviven**: `hc_*` (gateway Artemis), `hd_*` (ISAPI nativa), `hpp_*`
(cloud Partner Pro), `hkc_*` (cloud Hik-Connect for Teams) **y** `hik_*` (UI web). El agente decide el salto:

1. **Artemis / ISAPI primero** (`hc_*` / `hd_*`): rápido, estructurado, sin navegador.
2. **UI (`hik_*`) cuando la API no lo cubre o falla**: grabación (code 140),
   alta de dispositivos por *Online Device*, configuración ISAPI desde la web,
   alarmas.
3. El handoff lo cierra **`hik_diagnose_all`** (barrido masivo) y **`hik_repair_run`**
   (plan de reparación con pasos marcados `gated`).

Instalar `hikui` **no rompe** a los otros: solo añade tools al cliente. Y al
revés: registrar los 4 Node después tampoco afecta a `Hikui-mcp`.

> En corto: **HikMCP es la vía API (rápida y acotada); `Hikui-mcp` es la vía UI (la
> que hace las peticiones sobre la plataforma cuando la API no llega)**. Juntos
> cubren HikCentral entero.

## Modelo de seguridad

- **Solo lectura por defecto.** `HIKCENTRAL_READONLY=1`, `HIKDEVICE_READONLY=1`,
  `HPP_READONLY=1` y `HIKCONNECT_READONLY=1` desregistran las tools de escritura
  (enforcement, no cortesía: `runTool` también las rechaza si se invocan directo, sin tocar la
  red). En HPP y HKC el gate deja registrada la passthrough ISAPI pero **solo con
  `GET`**, que es el handoff de lectura a un grabador remoto; `PUT`/`POST`/
  `DELETE` es ISAPI crudo y va detrás del mismo flag.
- **Política global en el umbrella.** `HIKROUTER_POLICY=readonly` bloquea
  cualquier tool de escritura; `operator` bloquea las destructivas; `admin`
  permite escribir pero exige `approval: { reason, by? }` en cada destructiva
  (el `inputSchema` lo anuncia y el router lo quita antes de llamar al hijo).
  Sin preset se conserva el comportamiento anterior. `HIKROUTER_READONLY=1`
  sigue siendo el interruptor duro, y `HIKROUTER_WRITE_ALLOW` /
  `HIKROUTER_WRITE_BUDGET` limitan la lista y el número de escrituras. Cada
  decisión se audita sin argumentos a `HIKROUTER_AUDIT_FILE` o `MCP_AUDIT_FILE`
  con `operator`, `session`, `approval_by` y `approval_reason`.
- **Perfil operador.** `HIKROUTER_PROFILE=operator` recorta el `tools/list` a
  diagnóstico (salud, doctores, eventos). Una tool fuera de esa lista responde
  `PROFILE_BLOCKED`. `pnpm setup-clients --profile operator` lo escribe y
  fuerza la solo lectura. Ausente o `full`, el catálogo completo.
- Toda escritura exige **confirmación explícita** (`confirmed: true`) **y**
  soporta `dry_run`, que por defecto no envía nada.
- **Secretos solo por entorno.** Los errores listan nombres de variables, nunca
  valores. Nada de credenciales en prompts, logs ni snapshots.
- **Audit trail** a archivo (`HIKCENTRAL_AUDIT_FILE`, append) con redacción
  de caras, matrículas y PII. Los headers `authorization` nunca llegan al log,
  y tampoco la `authentication` de streaming ni el `validateCode` de HPP.
- **Video = solo URLs** (RTSP / WebSocket / HLS). El MCP jamás transporta
  binario por el protocolo ni hace streaming; `save:true` escribe el clip a
  disco local y devuelve solo la ruta. `hc_view_camera` genera un player HTML
  autocontenido sin escribir la autenticación a disco y lo **sirve desde un
  listener efímero en `127.0.0.1`** (token de un solo uso, se apaga solo):
  abierto como `file://` los navegadores que dependen de hls.js (Chrome, Edge,
  Firefox) no pueden pedir la playlist. Cada respuesta de protocolo dice con
  qué se abre (`browser`, `opens_with`, `advice`): un `rtsp://` no lo reproduce
  ningún navegador.
- **Un fallo parcial nunca se disfraza de ausencia.** Las tools de salud
  (`hc_site_health`, `hd_site_health`) reportan un 403 como
  `CAMERAS_UNREPORTED` / `STORAGE_UNREPORTED`, nunca como "no hay cámaras" o
  "no hay discos" — un agente no debe diagnosticar un sitio entero a partir de
  un permiso denegado.
- **TLS real:** `HIKCENTRAL_CA_FILE` + `NODE_EXTRA_CA_CERTS` al mismo PEM.
  `NODE_TLS_REJECT_UNAUTHORIZED=0` es solo para laboratorio.

## Lo que estas tools saben de verdad

El gateway manda, no la documentación del fabricante. Estas trampas están
verificadas contra hardware real y son la razón de que el proyecto sea fiable:

- ISAPI devuelve **XML aunque pidas `Accept: application/json`**. Por eso hay
  un parser propio en `packages/shared/src/isapi.ts`.
- `online` en `/ContentMgmt/InputProxy/channels/status` es el **string**
  `"true"`/`"false"`, no un booleano. `if (c.online)` marca todas las cámaras
  como conectadas.
- En la lista de cámaras del gateway, `status: 2` significa **CAÍDA**, no
  "mejor que online". Además el mismo YAML usa la convención opuesta
  (`0-online, 1-offline`) para los dispositivos móviles: mismo nombre de
  campo, semántica invertida. Los servidores lo hardcodean con la lectura
  verificada, no con un `status > 0`.
- El disco local se lee en `/ContentMgmt/Storage/hdd`. **No** en
  `/ISAPI/Storage/checks` (da 403 y no está documentado). Los números vienen
  en MB. El gateway **no** expone ese espacio en absoluto.
- `/api/resource/v1/regions` devuelve claves en **minúsculas**, no como en el
  YAML de ejemplo.
- `/api/resource/v1/cameras` **ignora `pageSize`**. Pides 3 y devuelve 16.
- En HPP el header es `Authorization: Bearer`, no `Token:`.

**No re-descubrir nada de esto.** Limitaciones completas con evidencia:
`servers/hikcentral-mcp/LIMITACIONES.md` y `docs/LIMITACIONES-HIKVISION.md`.
Códigos de error: `servers/hikcentral-mcp/APENDICE-A.md`.

## Mapa del repo

```
packages/shared/            auth (HMAC, Digest, AK/SK), paging, audit, redacción, XML de ISAPI
packages/shared/src/catalog/ catálogo de endpoints hc/hpp/hkc (generado, versionado)
servers/hikcentral-mcp/     35 tools  · README + LIMITACIONES + APENDICE-A
servers/hikpartnerpro-mcp/  18 tools  · alta de equipo, armado, webhook, ISAPI remoto
servers/hikconnect-mcp/     26 tools  · areas, recursos (alta/baja), equipos (alta/edición/borrado), snapshot, ACS (niveles, personas, fichajes, vehiculos), ANPR, cola MQ, ISAPI remoto
servers/hikdevice-mcp/      56 tools  · canales, eventos push, video grabado, ACS (permisos, política, tarjetas, biometria, lectores, puertas, grupos, intercom, voz), SMART test/reboot, SADP (descubrimiento, activación, cambio de IP) y ONVIF (descubrimiento, perfiles, RTSP, snapshot, PTZ)
servers/hik-router-mcp/     umbrella  · multiplexa los 4 servers Node (+ hikui si esta), hik_doctor, bus de eventos (ev_sources/ev_poll/ev_recent) y política de escritura
secrets/                    credenciales por equipo (git-ignored)
doc/                        PDFs del fabricante + el OpenAPI de HikCentral (git-ignored, local)
.cursor/mcp.json            los servers para Cursor (sin credenciales)
docs/superpowers/           specs y planes de implementación
```

## Empezar por aquí

> Dirección y plan de 90 días: [`docs/PLAN-90-DIAS.md`](docs/PLAN-90-DIAS.md).

Si algo no arranca o una tool no aparece, ve a `pnpm selfcheck` antes de nada.
Para la pregunta equivalente **desde dentro de la conversación**, los cuatro
servers tienen su doctor: `hd_doctor`, `hc_doctor`, `hpp_doctor` y `hkc_doctor` contestan por
qué no conectan usando la config que el proceso resolvió de verdad, y cada
hallazgo trae su arreglo.

Después, las dos primeras tools de la lista son las que dan la respuesta
completa con una sola llamada, y cada finding dice qué tool hay que usar para
profundizar.

1. `hc_site_health` — el estado del sitio **visto desde el gateway**: versión
   de la plataforma, grabadores, cámaras en línea o caídas, y una advertencia
   explícita cuando el gateway no puede dar el espacio en disco.
2. `hd_site_health` — el mismo grabador **visto por ISAPI**: espacio real en
   disco, SMART, causas por cámara cuando algo cae, y alarmas si se piden.
3. `hc_version` y `hc_camera_list` — para confirmar la conexión a pelo.
4. `hc_ptz_control` con `dry_run: true` — prueba el camino de escritura sin
   mover nada.
5. `hpp_events_poll` y `hkc_alarm_poll` — los dos servers que necesitan internet.

Las dos de salud se complementan: el gateway sabe cuántas cámaras hay y cuáles
caen, pero **no ve el disco**; ISAPI ve el disco y la causa de cada caída, pero
solo si ya sabes su IP. `hc_site_health` te da esa IP.

## Licencia

Apache-2.0 (ver `LICENSE`). Permite uso comercial y empaquetado propietario;
las contribuciones quedan bajo la misma licencia, con concesión de patentes.
