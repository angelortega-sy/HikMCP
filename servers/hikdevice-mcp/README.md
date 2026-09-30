# hikdevice-mcp

Servidor MCP para hablar con el **grabador** por su API nativa ISAPI. 14 tools
(11 lectura + 3 escritura). Verificado en vivo sobre un DS-7616NXI-K2/16P/VPro,
firmware V4.90.310.

> ## Las credenciales de aquí no son las de HikCentral
>
> `HIKDEVICE_USER` / `HIKDEVICE_PASS` son la cuenta **admin del grabador**, con
> permisos para SMART test y reinicio. No son un `appKey` de plataforma: quien
> tenga este archivo puede formatear un disco o tumbar el equipo. Trátalo como
> lo que es. Si solo vas a consultar, `HIKDEVICE_READONLY=1` deja las tres
> writes fuera, pero **el resto de la cuenta sigue siendo admin**.

## Por qué un server aparte

ISAPI no es el OpenAPI del gateway. Es otra API, otra capa, otra autenticación:

- **HTTP plano en el puerto 80**, no HTTPS. Sin `/ISAPI` en la URL.
- **HTTP Digest MD5** (`qop=auth`), no HMAC. Implementado con `node:crypto`,
  cero dependencias.
- **Funciona aunque la plataforma de gestión esté caída.** Si el gateway de
  HikCentral no responde, este servidor sigue Contestando. Esa es la razón de
  que exista separado y no como un tool más de `hikcentral`: si el gateway
  cae, `hd_*` no.

El blast-radius también es distinto: es el único de los tres que puede tocar
hardware.

## Variables de entorno

| Variable | Default | Descripción |
| --- | --- | --- |
| `HIKDEVICE_HOST` | — | IP del grabador. Sin `https://` y sin `/ISAPI` |
| `HIKDEVICE_USER` | — | Usuario **admin del equipo** |
| `HIKDEVICE_PASS` | — | Su contraseña |
| `HIKDEVICE_READONLY` | — | `1` desregistra `hd_event_subscribe`, `hd_smart_test` y `hd_reboot` |
| `HIKDEVICE_TIMEOUT_MS` | `10000` | Timeout por petición ISAPI |
| `HIKDEVICE_SECRET_DIR` | `./secrets` | Dónde buscar los archivos por equipo |
| `HIKDEVICE_ENV_FILE` | — | Ruta explícita a un `.env` alterno |
| `HIKDEVICE_PROFILES` | — | Lista de alias separada por comas (alternativa al directorio de secretos) |

Copia `.env.example` de la raíz a `.env` y rellena. Ver
`secrets/README.example.md` para el patrón multi-equipo.

## Tools

**Lectura (11)**

| Tool | Endpoint ISAPI | Qué da |
| --- | --- | --- |
| `hd_device_info` | `/System/deviceInfo` | Modelo, serial, firmware |
| `hd_system_info` | `/System/SystemInfo` → fallback | Hora del equipo y uptime |
| `hd_site_health` | composición | **El estado del sitio en una llamada.** Empieza por aquí |
| `hd_storage_checks` | `/ContentMgmt/Storage/hdd` | Discos, capacidad, % usado |
| `hd_storage_mounts` | `/ContentMgmt/record/storageMounts` | Dónde está montado el video |
| `hd_record_tracks` | `/ContentMgmt/record/tracks?format=json` | Pistas de grabación |
| `hd_input_channels` | `/ContentMgmt/InputProxy/channels` | IP, puerto, modelo y serial de **cada** cámara |
| `hd_channel_status` | `/ContentMgmt/InputProxy/channels/status` | `online` real y causa de cada caída |
| `hd_network_interfaces` | `/System/Network/interfaces` | Interfaces de red |
| `hd_event_capabilities` | `/Event/notification/subscribeEventCap` | Qué eventos soporta (53 en el NVR del operador) |
| `hd_event_stream` | `/Event/notification/alertStream` | Alertas durante una ventana acotada |

**Escritura (3)** — `confirmed: true` + `dry_run` en las tres

| Tool | Endpoint | Riesgo |
| --- | --- | --- |
| `hd_smart_test` | `/ContentMgmt/Storage/hdd/{id}/SMARTTest/{status\|start}` | noninvasive, pero carga el disco. `dry_run` por defecto |
| `hd_event_subscribe` | `PUT /Event/notification/subscribeEvent` | Cambia cómo el equipo reporta alarmas |
| `hd_reboot` | `PUT /System/reboot` | **Corta todo el video en vivo y la grabación** |

## Empieza por `hd_site_health`

Correlaciona disco + canales + montajes + identificación en paralelo y devuelve
un veredicto con findings ordenados por severidad. Cada finding dice qué tool
responde la pregunta (`drill_into`), así que el agente sabe qué pedir después
en vez de adivinar.

Es la tool que hace útil todo lo demás, porque separa dos cosas que se confunden
constantemente:

- **Un disco lleno** (`DISK_USAGE` / `DISK_FULL`) → problema de capacidad.
- **Un endpoint que no respondió** (`STORAGE_UNREPORTED`) → problema de
  permisos. El NVR devuelve 403 en varias rutas incluso con cuenta admin.

Nunca convierte un 403 en "no hay discos". Si lo hiciera, un agente concluiría
que el sitio no tiene almacenamiento cuando en realidad no pudo preguntar.

Parámetros útiles: `diskWarnPercent` (80) y `diskCriticalPercent` (90) — porque
"lleno" es política del sitio, no del firmware. E `includeEvents: true` para
abrir además una ventana de alarmas.

## Eventos: Arming Mode es un poll

ISAPI tiene dos modos de eventos:

- **Arming Mode** — el cliente pide el stream al equipo. Es lo que implementa
  `hd_event_stream` y **funciona en LAN sin IP pública**. No expone nada.
- **Listening Mode** — el equipo sube solo a un host HTTP que le configures.
  Exige alcanzabilidad de red. No implementado.

`GET /Event/notification/alertStream` responde `multipart/mixed` y **nunca
cierra** la conexión: es un stream de larga duración con heartbeat cada ~10s.
Por eso la tool es un *poll* con presupuesto (`budgetMs`, 500–30000, default
5000): abre, recolecta lo que llegue, corta y devuelve.

`truncated: true` es el resultado **normal**, no un error — significa que el
presupuesto se agotó antes de que el equipo cerrara. Con el default de 5s no
alcanzas a ver el heartbeat; para vigilar, sube a 15000+ o llama la tool en
bucle.

## Multi-equipo

Un `.env` con todas las credenciales significa que una sola fuga compromete
toda la flota. Por defecto se usa **un archivo por equipo** en `secrets/`:

```
secrets/sucursal-norte.env   ->  hd_storage_checks { "device": "sucursal-norte" }
secrets/matriz.env           ->  hd_storage_checks { "device": "matriz" }
```

El server cachea por `mtime`: editar o añadir un archivo surte efecto en la
**siguiente llamada**, sin reiniciar el cliente MCP ni el server.

## Cablear el cliente

```jsonc
// opencode.jsonc — las credenciales NO van aquí, van en .env / secrets/
"hikdevice": {
  "type": "local",
  "command": ["node", "servers/hikdevice-mcp/dist/index.js"],
  "cwd": ".",
  "environment": { "HIKDEVICE_TIMEOUT_MS": "10000" },
}
```

Cada `hd_*` acepta un `device` opcional para elegir equipo. Ojo: el catálogo de
tools se fija cuando el cliente MCP **conecta**. Si añades una tool y rebuildeas,
no aparece hasta que reconectas el server.

## Trampas verificadas

No re-descubrir estas; están en el código y en los tests con su evidencia:

- **ISAPI devuelve XML aunque pidas `Accept: application/json`.** En V4.90.310
  el header no es el interruptor. Hay un parser propio en `shared/src/isapi.ts`.
- **`online` es el string `"true"` / `"false"`, no un booleano.** `if (c.online)`
  marca todas las cámaras como conectadas, porque `"false"` es truthy.
- **`online` no existe** en `/ContentMgmt/InputProxy/channels`, solo en
  `/…/channels/status`. La ausencia es `unknown`, nunca `offline`.
- **El disco local está en `/ContentMgmt/Storage/hdd`**, no en
  `/ISAPI/Storage/checks` (esa da 403 y no está documentada). Los números
  vienen en MB.
- **403 significa permisos, no error.** `/ContentMgmt/Storage/quota`,
  `/ISAPI/Storage/capabilities` y `/System/SystemInfo` responden 403 con cuenta
  admin.

## Verificación en vivo

No hay `scripts/live-verify.mjs` en este server todavía. Los tests mockean
`isapiGet` / `isapiPut` / `isapiStream`, así que el comportamiento real de red
solo se ve contra el equipo. Para eso sirve la comparación de arriba.
