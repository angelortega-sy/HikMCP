# hikcentral-mcp

Servidor MCP para la plataforma **HikCentral Professional** on-prem (Artemis
OpenAPI, autenticación HMAC-SHA256). 35 tools (incluida `hc_api_call`, la passthrough a las 234 rutas del OpenAPI): inventario del sitio, búsqueda
de personas y vehículos, zonas, PTZ, puertas, eventos y descarga de video.
Verificado en vivo contra **HikCentral Professional V3.1.0.0**.

## Tools

### Lectura (23)

| Tool | Qué responde |
| --- | --- |
| `hc_site_health` | **empieza por aquí.** Veredicto compuesto del sitio: versión de plataforma, grabadores, cámaras y el aviso de que este gateway no ve el disco local. |
| `hc_version` | versión del servidor |
| `hc_device_list` | grabadores: nombre, IP, puerto, modelo, serial y `state` ya traducido (`online`/`offline`/`unknown`) junto al `status` crudo |
| `hc_camera_list` | cámaras del sitio, cada una con `state` traducido al lado del `status` crudo |
| `hc_site_list` | sitios |
| `hc_region_list` | zonas / regiones |
| `hc_region_cameras` | cámaras de una zona |
| `hc_record_server_list` | servidores de grabación **centralizados** (no el disco local del NVR) |
| `hc_preview_urls` | URLs de stream (rtsp / websocket / hls / rtmp). El MCP nunca transporta binario. |
| `hc_view_camera` | genera un player HTML autocontenido para ver en el navegador |
| `hc_snapshot` | captura still |
| `hc_door_list` | puertas del sitio (dispositivos de control de acceso) |
| `hc_preset_list` | presets de PTZ |
| `hc_person_search` | búsqueda de personas |
| `hc_vehicle_search` | búsqueda de vehículos por matrícula |
| `hc_vehicle_group_list` | grupos de vehículos |
| `hc_video_playback_urls` | URLs de un rango de video |
| `hc_video_download_status` | estado de una descarga en curso |
| `hc_event_search` | búsqueda de eventos (**exige `eventTypes` explícitos; no hay query de "todos"**) |
| `hc_acs_events` | historial de fichajes del gateway (`/api/acs/v1/door/events`): persona, puerta, temperatura y máscara. **Exige `doorIndexCodes` y al menos un criterio** (eventType, personName, personId o personCode) |
| `hc_acs_devices` | dispositivos ACS y puertas físicas del sitio (`acsDeviceList`, `acsDoorList`, y el detalle por indexCode) |
| `hc_knowledge_search` | busca en el corpus local de manuales de HikCentral (`.knowledge/raw`). **No toca el gateway ni pide credenciales**, así que responde aunque no haya gateway a mano |
| `hc_doctor` | **sin gateway ni credenciales.** Por qué no conecta este server, según la config que el proceso resolvió de verdad: variables declaradas pero vacías, perfiles, `HIKCENTRAL_CA_FILE` sin `NODE_EXTRA_CA_CERTS` (la CA nunca se usa), `NODE_TLS_REJECT_UNAUTHORIZED`, audit que se va a `stderr` porque no hay `HIKCENTRAL_AUDIT_FILE`, el timeout de 10 s por defecto, y si `HIKCENTRAL_READONLY=1` está ocultando las 7 escrituras. `probe:true` añade un TCP al 443 y una petición firmada de verdad, que separa "config mal" de "red caída" y delata el reloj desfasado (la firma HMAC lleva timestamp). Cada hallazgo trae su `fix`. Nunca imprime un valor de secreto |

### Control de acceso (ACS) — 4 tools híbridas

Se ven **también con `HIKCENTRAL_READONLY=1`** (son de lectura), pero las
ramas de escritura piden `confirmed: true` + `dry_run` y se niegan si el
server está en solo lectura.

| Tool | Qué hace |
| --- | --- |
| `hc_acs_groups` | grupos de privilegio: listar, ver los miembros, crear, renombrar, borrar y meter o sacar personas (`/api/acs/v1/privilege/group/*`) |
| `hc_acs_persons` | personas del sitio: listar, filtrar, alta, edición, foto facial, huella y QR estático/dinámico (`/api/resource/v1/person/*`) |
| `hc_acs_visitors` | visitantes: lista, citas, registros, grupos, QR, check-out y alta/baja de cita (`/api/visitor/v1/*`) |
| `hc_acs_vehicles` | vehículos y listas negras: exige `vehicleGroupIndexCode`, y la lista negra pagina con `pageIndex` (no `pageNo`) (`/api/resource/v1/vehicle/*`, `/api/vehicle/v1/vehicle/blocklist/*`) |

### Escritura (7) — doble gate

Exigen `confirmed: true` y soportan `dry_run` (que por defecto **no mueve
nada**). `HIKCENTRAL_READONLY=1` las desregistra **y** `runTool` las rechaza
aunque se invoquen directo.

| Tool | Efecto |
| --- | --- |
| `hc_ptz_control` | mueve la cámara (con `stop` y velocidad) |
| `hc_door_control` | **abre una puerta** |
| `hc_alarm_trigger` | dispara una alarma |
| `hc_event_subscribe` | registra un callback de eventos |
| `hc_event_unsubscribe` | lo da de baja |
| `hc_video_download` | inicia una descarga en el servidor (ventana máxima 60 s por llamada del gateway) |
| `hc_video_download_stitch` | parte una ventana larga en trozos de ≤60 s y lanza una descarga por trozo (`dry_run` devuelve el plan sin tráfico) |

## Configuración

```sh
HIKCENTRAL_HOST=https://tu-servidor   # con https, sin /ISAPI
HIKCENTRAL_APPKEY=...
HIKCENTRAL_APPSECRET=...
HIKCENTRAL_USERID=...                # solo algunos endpoints
HIKCENTRAL_READONLY=1                # recomendado para terceros
HIKCENTRAL_TIMEOUT_MS=60000          # gateways on-prem lentos (>10s por respuesta)
HIKCENTRAL_CA_FILE=/ruta/ca.pem      # + NODE_EXTRA_CA_CERTS al mismo PEM
HIKCENTRAL_AUDIT_FILE=/ruta/audit.log
HIKCENTRAL_PLAYER_DIR=...            # donde va el HTML de hc_view_camera
HIKCENTRAL_ENV_FILE=                 # otro .env en vez del de la raíz
```

**TLS:** el server hace *fail-fast* si `HIKCENTRAL_CA_FILE` está puesto sin
`NODE_EXTRA_CA_CERTS` apuntando al mismo PEM, porque Node solo lee esa variable
al arrancar. `NODE_TLS_REJECT_UNAUTHORIZED=0` es **solo laboratorio**.

## Cablear el cliente

`opencode.jsonc` (raíz del repo) ya lo trae listo. A mano:

```jsonc
{ "mcp": { "hikcentral": {
  "type": "local",
  "command": ["node", "ruta/a/HikMCP/servers/hikcentral-mcp/dist/index.js"],
  "cwd": ".",
  "environment": { "HIKCENTRAL_TIMEOUT_MS": "60000" }
}}}
```

Claude Desktop (`claude_desktop_config.json`, Windows):

```jsonc
{ "mcpServers": { "hikcentral": {
  "command": "node",
  "args": ["C:\\ruta\\a\\HikMCP\\servers\\hikcentral-mcp\\dist\\index.js"],
  "env": { "HIKCENTRAL_TIMEOUT_MS": "60000" }
}}}
```

**No pongas credenciales en `environment`/`env`**: el servicio en background no
hereda tu shell. El server las lee del `.env` de la raíz, y el ambiente real
siempre gana sobre ese archivo.

## Verificación en vivo

```sh
node servers/hikcentral-mcp/scripts/live-verify.mjs
```

Carga el `.env` de la raíz. Con credenciales reales y **nunca en CI**. Pide
`NODE_TLS_REJECT_UNAUTHORIZED=0` si el gateway tiene cert autofirmado, y sube
`HIKCENTRAL_TIMEOUT_MS` si es lento.

## Trampas verificadas en V3.1.0.0

- **`status: 2` en la lista de cámaras = CAÍDA**, no "mejor que 1". Y el mismo
  YAML del fabricante usa la convención **opuesta** para dispositivos móviles.
  **Nunca escribas `status >= 1 ? online : offline`**: queda al revés en toda
  cámara caída. Usa `gatewayState()` de `src/siteHealth.ts`.
- `/api/resource/v1/regions` devuelve claves en **minúsculas** (`indexCode`,
  `name`), no como en el YAML de ejemplo.
- **`recordServerList` vacío + grabadores presentes = disco local.** Es la firma
  de que la grabación vive en el NVR, y este gateway **no puede verlo**. Para el
  espacio en disco, `hd_storage_checks` del server hikdevice.
- `/api/resource/v1/cameras` **ignora `pageSize`**.
- `recordType: "0"` (principal) funciona; `"1"` (auxiliar) da `code 140` si no
  está configurado.
- `hc_snapshot` devuelve `code 0` con `data: null` cuando no hay recurso de
  captura. No es un error.
- **Fechas:** solo `yyyy-MM-ddTHH:mm:ss±HH:MM`, offset numérico, **sin
  milisegundos** y `Z` rechazada. Usa `normalizeGatewayTime()` de shared; no
  construyas la fecha a mano.
- **Descarga en 2 pasos:** el `downloadID` vale 10 minutos y la ventana máxima
  por llamada es 1 minuto.
- **Eventos:** `eventRecords/page` exige *todos* sus campos o devuelve `code 2`.
  El `eventDest` del subscribe debe ser un endpoint REST alcanzable **desde el
  host que corre el MCP**; este server no incluye receptor.

## Documentación

- `LIMITACIONES.md` — limitantes completos del gateway, con evidencia.
- `APENDICE-A.md` — códigos de error.
- `HISTORIAL-ACTUALIZACIONES.md` — qué cambió con cada versión.
- `../../docs/LIMITACIONES-HIKVISION.md` — limitaciones de plataforma.
- `../../AGENTS.md` — el contrato verificado, para quien programe aquí.

## El agente no lee este README

Un cliente que conecta el MCP no lee la documentación, así que el significado de
los códigos del firmware viaja **en la respuesta**, no en un archivo aparte.
`hc_camera_list` y `hc_device_list` añaden `state` (`online`/`offline`/`unknown`)
al lado del `status` crudo del grabador, porque `2` significa **caída** y un
valor mayor se lee como "mejor" cuando es justo lo contrario:

```
status=1 state=online   Camara de conteo
status=2 state=offline  Camera 01
```

Un estado ilegible se marca `unknown`, nunca `offline`. El valor crudo se
conserva: el del dispositivo manda, la traducción se suma.

## Handoff con hikdevice

`hc_site_health` ve el sitio entero y devuelve las **IPs de los grabadores**;
`hd_site_health` ve el disco, el SMART y la causa de cada caída. Es el mismo
equipo físico y las respuestas se corroboran: el gateway dice *cuántas* cámaras
caen, ISAPI dice *por qué* y cuánto disco queda.

## Si una tool no aparece en tu cliente

Si tu cliente MCP no lista una tool que este README documenta, casi siempre es
lo que pasó con `hc_site_health`: la tool existía en el código, en los tests y
en los docs, pero **no estaba registrada** en `index.ts`, así que ningún
cliente podía llamarla. Todos los tests pasaban porque verificaban la lista de
nombres, no lo que el server realmente servía.

Cómo diagnosticarlo en 30 segundos:

```bash
node scripts/verify-registration.mjs      # imprime lo que sirve cada server
```

Debe decir `27 hikcentral`, `26 hikdevice`, `17 hikpartnerpro`. Si un número no
cuadra con el catálogo de tools del README, falta una línea
`if (visible.has('x')) wrap('x', {...})` en `src/index.ts`. Hay un test que
comprueba exactamente esto en ambos servers.
