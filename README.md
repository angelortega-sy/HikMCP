# HikMCP

Servidores MCP para operar videovigilancia Hikvision desde un agente de IA
(OpenCode, Claude, Cursor, cualquier cliente MCP). Tres servidores
independientes, un paquete compartido, cero dependencias de runtime en el
cliente de red.

| Servidor | Plataforma | API | Tools | Verificado en vivo |
| --- | --- | --- | --- | --- |
| `servers/hikcentral-mcp` | HikCentral Professional (on-prem) | Artemis OpenAPI, HMAC | 29 `hc_*` (21 read + 7 write + `hc_api_call`) | V3.1.0.0 |
| `servers/hikpartnerpro-mcp` | Hik-Partner Pro (cloud) | OpenAPI V2.15.500, Bearer | 18 `hpp_*` (13 read + 4 write + `hpp_api_call`) | gateway real |
| `servers/hikdevice-mcp` | ISAPI nativa del grabador | Digest MD5, HTTP puerto 80 | 37 `hd_*` (26 read + 10 write + `hd_isapi_call`) | V4.90.310 |
| `packages/shared` | - | - | - | 798 tests en total |

## Todo lo que expone la API, no solo lo curado

Las tools con nombre propio cubren lo que se usa a diario. Para el resto, cada
server tiene **una** passthrough validada:

| tool | alcance | qué valida |
| --- | --- | --- |
| `hc_api_call` | las 234 rutas del `openapi-api.yaml` de HikCentral | la ruta debe estar en el catálogo; si no, sugiere las más cercanas |
| `hpp_api_call` | las 60 rutas de la guía OpenAPI V2.15.500 (sin la cola MQ) | igual, con plantillas `{id}` |
| `hd_isapi_call` | cualquier `ISAPI/...` del grabador o la cámara | sin `..` ni esquemas; denylist fija (formateo, factory reset, firmware, reboot, usuarios, export de config) |

Las lecturas corren directo. Las escrituras (clasificadas en el catálogo, o el
método en ISAPI) exigen `confirmed:true`, van en `dry_run` por defecto y el
`*_READONLY=1` del server las rechaza. Las respuestas grandes se truncan a 60 000
caracteres con `truncated:true`. El catálogo se regenera desde `doc/` con
`node scripts/build-endpoint-catalog.mjs` y queda versionado en
`packages/shared/src/catalog/`, así que funciona en un clon sin PDFs.

## Por qué tres servidores y no uno

Porque el **blast-radius** es distinto, y no es una decisión de gusto:

- `hc_*` mueve cosas de una **instalación**: puertas, PTZ, alarmas. La
  credencial (`appKey`/`appSecret`) es de la plataforma de gestión.
- `hpp_*` es una **cuenta cloud de partner**: arma y desarma paneles
  (`hpp_defence_set`), registra equipos, guarda el push webhook y tiene ISAPI
  transparente a un grabador remoto (`hpp_isapi_passthrough`, que con
  `PUT`/`POST`/`DELETE` alcanza el mismo hardware que `hd_*`). Con
  `HPP_READONLY=1` se queda en solo lectura. No crea ni borra sitios.
- `hd_*` habla con el **equipo**, con credenciales **admin del grabador**, y
  puede ejecutar un SMART test o reiniciar el NVR. Es el único que puede
  destruir hardware.

Un solo proceso significaría que un bug en el cliente MCP —o una inyección de
prompt— puede alcanzar las tres capacidades a la vez. Separados, un commit
flojo en `packages/shared` no puede tocar un disco. Cada servidor se instala
solo si el cliente tiene esa tecnología; no dependen entre sí.

## Puesta en marcha

```sh
pnpm install                    # Node >= 22.12, pnpm 10.34.6
pnpm bootstrap                  # build OBLIGATORIO + selfcheck; un solo comando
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
pnpm add-device                 # interactivo: alias, host, usuario, contraseña
pnpm add-device --web           # lo mismo, en un formulario del navegador
pnpm add-device --central       # credenciales del gateway HikCentral
pnpm add-device --hpp           # credenciales de la nube Hik-Partner Pro
pnpm add-device --list          # ver los equipos ya dados de alta
```

Pide la contraseña **por terminal y sin mostrarla**; nunca pasa por el chat ni
por el modelo. Antes de guardar prueba la conexión contra el equipo, y deja el
resultado en `secrets/<alias>.env` (git-ignored, permisos 600). Surte efecto en
la siguiente llamada, sin reiniciar nada. Para rotar una contraseña o una IP que
cambió, se ejecuta otra vez con el mismo alias.

`--web` abre la misma operación en el navegador para quien prefiera un
formulario. El servidor efímero escucha **solo en `127.0.0.1`**, con puerto
aleatorio y un **token de un solo uso** en la URL (sin token responde 403); se
cierra al guardar o al agotar `--timeout` (300 s por defecto), así que no queda
nada escuchando. `--no-open` evita que se lance el navegador solo.

El mismo asistente guarda las credenciales de las **plataformas**, que no son
equipos: `--central` escribe `HIKCENTRAL_HOST/APPKEY/APPSECRET` (o
`HIKCENTRAL_PROFILE_<ALIAS>_*` si pasas `--alias`) y comprueba la firma HMAC
contra el gateway antes de guardar; `--hpp` escribe `HPP_APP_KEY`/
`HPP_APP_SECRET` pidiendo un token a la nube. Estas van al `.env` del repo, no a
`secrets/`, y `--dotenv <ruta>` permite apuntar a otro fichero. Un gateway de
laboratorio con certificado autofirmado necesita `--insecure` (nunca en
producción).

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

Los tres servers exponen una búsqueda offline de su propio producto:
`hc_knowledge_search`, `hd_knowledge_search` y `hpp_knowledge_search`.
El umbrella añade `hik_knowledge_search`, que recorre todo el corpus y marca
cada resultado con `product`, `authority` (`official` o `guide`) y
`specialized_tool`. Hik-Connect for Teams aparece etiquetado y sin tool: no
hay que mandar sus rutas a `hc_api_call`.
No tocan el gateway, la nube ni el equipo, y no piden credenciales.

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

Es búsqueda léxica (BM25), no semántica, pero entiende preguntas de operador:
quita acentos, reduce plurales (`grabaciones` = `grabacion`) y traduce el
vocabulario del dominio a inglés, que es el idioma de los manuales (`matricula`
→ plate/anpr, `puerta` → door/acs, `grabacion` → record/playback). Un código
exacto (`LAP300001`, `statusCode 6`) sigue siendo lo que mejor rankea.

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

17 checks · sale con código 1 si hay errores · la salida **no contiene ningún
valor de secreto**, así que es pegable en un ticket tal cual.

```
[WARN ] HC_READWRITE
  HikCentral is read/write: 7 write tools (PTZ, doors, alarm, download, download-stitch, event subscribe, event unsubscribe) are registered, and hc_api_call can reach the 90 write routes of the OpenAPI (confirmed:true + dry_run:false).
  -> Set HIKCENTRAL_READONLY=1 if nobody needs to move hardware.
...
14 checks · 0 error(s) · 2 warning(s)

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

Los tres `*_READONLY=1` vienen comentados en `.env.example` con la misma
recomendación: déjalos puestos si el cliente es alguien que no seas tú.

Los servidores también aceptan `HIKCENTRAL_ENV_FILE`, `HPP_ENV_FILE` y
`HIKDEVICE_ENV_FILE` para apuntar a otro `.env`. Busca en `cwd`, `..` y
`../..`; **el ambiente real siempre gana** sobre el archivo.

### Multi-equipo: un archivo de secretos por equipo

Un `.env` con todas las credenciales significa que una sola fuga compromete
toda la flota. Por eso hikdevice usa `secrets/<alias>.env`, git-ignored:

```
secrets/sucursal-norte.env   ->  hd_storage_checks { "device": "sucursal-norte" }
secrets/matriz.env           ->  hd_storage_checks { "device": "matriz" }
```

Editar el archivo surte efecto en la **siguiente llamada** (el server cachea
por `mtime`): no hay que reiniciar ni el cliente MCP ni el server. Detalle en
`secrets/README.example.md`.

### Cablear el cliente

`opencode.jsonc` (en la raíz, commiteado) ya trae **los tres** servers
listos: `hikcentral`, `hikdevice` y `hikpartnerpro`. **No pongas credenciales
ahí**: el servicio en background no hereda tu shell, así que las referencias
`{env:VAR}` de la documentación de OpenCode no funcionan — cada server las lee
del `.env` y de `secrets/`.

`hikpartnerpro` es el único que sale a internet. Si no hay red o el token
caduca, su arranque falla y el cliente reporta `Connection closed`: es un
fallo esperable, no un bug. Configuración equivalente para Claude Desktop en
`servers/hikpartnerpro-mcp/README.md`.

Guía paso a paso con comandos (cwd, restart del servicio, las dos rutas de
config de Claude Desktop clásico vs Store, y tabla de síntomas):
`docs/CONEXION-CLIENTES.md`.

## Uso junto con Hikui-mcp (automatización de la UI web)

Estos tres servers cubren lo que la **API** expone. Hay una parte de HikCentral que
solo vive en la **interfaz web** y no tiene endpoint: grabación cuando el playback
falla con **code 140**, alta de dispositivos por *Online Device*, la configuración
ISAPI del equipo desde la propia web, alarmas, etc. Para eso está **`Hikui-mcp`**:
un repo aparte, en **Python + Playwright**, que maneja HikCentral como lo haría una
persona (navegador *headed*) y expone **59 tools `hik_*`** — `hik_ui_open` /
`hik_ui_click` / `hik_ui_fill` para navegar y rellenar, `hik_ui_recording` para la
grabación, `hik_ui_add_device` para el alta, y el diagnóstico masivo
**`hik_diagnose_all`** + **`hik_repair_run`** (barrido de equipos y cámaras offline,
y plan de reparación por síntoma o `code 140`).

No es un cuarto server de este monorepo: es **otro runtime** (Python, no Node) y
otra credencial (la de la web), así que **HikMCP sigue siendo 3 servers Node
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
esas variables el umbrella arranca solo los 3 servers Node.

### Cómo se usan juntos: API primero, UI cuando la API no llega

Los **4 servers conviven**: `hc_*` (gateway Artemis), `hd_*` (ISAPI nativa), `hpp_*`
(cloud) **y** `hik_*` (UI web). El agente decide el salto:

1. **Artemis / ISAPI primero** (`hc_*` / `hd_*`): rápido, estructurado, sin navegador.
2. **UI (`hik_*`) cuando la API no lo cubre o falla**: grabación (code 140),
   alta de dispositivos por *Online Device*, configuración ISAPI desde la web,
   alarmas.
3. El handoff lo cierra **`hik_diagnose_all`** (barrido masivo) y **`hik_repair_run`**
   (plan de reparación con pasos marcados `gated`).

Instalar `hikui` **no rompe** a los otros tres: solo añade tools al cliente. Y al
revés: registrar los 3 Node después tampoco afecta a `Hikui-mcp`.

> En corto: **HikMCP es la vía API (rápida y acotada); `Hikui-mcp` es la vía UI (la
> que hace las peticiones sobre la plataforma cuando la API no llega)**. Juntos
> cubren HikCentral entero.

## Modelo de seguridad

- **Solo lectura por defecto.** `HIKCENTRAL_READONLY=1`, `HIKDEVICE_READONLY=1`
  y `HPP_READONLY=1` desregistran las tools de escritura (enforcement, no
  cortesía: `runTool` también las rechaza si se invocan directo, sin tocar la
  red). En HPP el gate deja registrada `hpp_isapi_passthrough` pero **solo con
  `GET`**, que es el handoff de lectura a un grabador remoto; `PUT`/`POST`/
  `DELETE` es ISAPI crudo y va detrás del mismo flag.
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
packages/shared/            auth (HMAC, Digest), paging, audit, redacción, XML de ISAPI
packages/shared/src/catalog/ catálogo de endpoints hc/hpp (generado, versionado)
servers/hikcentral-mcp/     29 tools  · README + LIMITACIONES + APENDICE-A
servers/hikpartnerpro-mcp/  18 tools  · alta de equipo, armado, webhook, ISAPI remoto
servers/hikdevice-mcp/      37 tools  · canales, eventos push, video grabado y SMART test/reboot
secrets/                    credenciales por equipo (git-ignored)
doc/                        PDFs del fabricante + el OpenAPI de HikCentral (git-ignored, local)
.cursor/mcp.json            los tres servers para Cursor (sin credenciales)
docs/superpowers/           specs y planes de implementación
```

## Empezar por aquí

Si algo no arranca o una tool no aparece, ve a `pnpm selfcheck` antes de nada.
Para la pregunta equivalente **desde dentro de la conversación**, los tres
servers tienen su doctor: `hd_doctor`, `hc_doctor` y `hpp_doctor` contestan por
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
5. `hpp_events_poll` — el único server que necesita internet.

Las dos de salud se complementan: el gateway sabe cuántas cámaras hay y cuáles
caen, pero **no ve el disco**; ISAPI ve el disco y la causa de cada caída, pero
solo si ya sabes su IP. `hc_site_health` te da esa IP.

## Licencia

Apache-2.0 (ver `LICENSE`). Permite uso comercial y empaquetado propietario;
las contribuciones quedan bajo la misma licencia, con concesión de patentes.
