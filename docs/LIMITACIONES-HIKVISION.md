# HikMCP — Limitaciones verificadas contra HikCentral Professional

**Para:** presentación a Hikvision
**Fecha:** 2026-09-29
**Autor:** equipo Syscom (HikMCP, servidor MCP oficial en desarrollo)
**Método:** todos los hallazgos se probaron contra un equipo real (HikCentral
Professional V3.1.0.0, NVR DS-7616NXI-K2/16P/VPro). Nada de lo que sigue es
teoría: cada punto tiene la petición y la respuesta real del gateway.

---

## 1. Resumen

Hicimos un servidor MCP que expone la API de HikCentral a cualquier cliente
(Claude, OpenCode, Cursor). Funciona: 84 herramientas de API, 798 tests, y **probadas
contra el equipo real** — incluyendo PTZ ejecutado de verdad y una descarga de
video real.

Descubrimos además que los equipos tienen una **segunda API** (ISAPI nativa,
puerto 80, autenticación Digest) que da datos que el gateway no expone — el
inventario real de cada cámara, por ejemplo. Le montamos su propio servidor.

El objetivo no es pedir endpoints nuevos. **Ya usamos la API completa y
responde.** De los cinco puntos de este documento, cuatro son de documentación o
de permisos; uno solo (el espacio en disco) es una pregunta sobre por qué está
así.

---

## 2. Lo que sí funciona (probado en vivo)

| Capacidad | Evidencia |
|---|---|
| Firmado `X-CA-Signature` HMAC-SHA256 | `common/version` → `code 0`, V3.1.0.0 |
| Listado de cámaras y equipos | 16 cámaras, 1 NVR identificado |
| Preview en 4 protocolos | `rtsp` / `websocket` / `hls` / `rtmp` |
| Playback histórico | ventanas de 30 min, `rtsp://` |
| **Descarga de video** | 2 pasos, MP4 real, HTTP 206, `video/mp4` |
| **Control PTZ** | ejecutado de verdad: giro izquierda, speed 30, `code 0` |
| Puertas, alarmas, ANPR | endpoints validados (`code 0`), sin equipos configurados |
| Consulta de eventos | `eventRecords/page` → `code 0`, 24 h y 30 días, 0 eventos |
| Zonas y sitios | 7 regiones + 1 sitio, `code 0` |
| Cámaras por zona | región 3 "Chihuahua" → las 16 cámaras |
| **ISAPI nativa del equipo** | Digest MD5 en puerto 80; funciona aunque la plataforma de gestión esté caída |
| **Inventario real por cámara** | IP, puerto, modelo, serial y firmware de las 16 cámaras — el gateway **no** lo da |
| **Estado real por canal** | 1 de 16 online (`192.168.1.83`); coincide con la cámara 193 del gateway |
| Auditoría y modo sólo-lectura | funcionando, secretos redactados |

---

## 3. Los 5 puntos que necesitamos de Hikvision

### 3.1 Un player o SDK documentado para HLS / WebSocket

**El problema.** `previewURLs` y `playbackURLs` devuelven **URLs, nunca video**.
Con `rtsp` no hay forma de ver nada sin un reproductor externo. Descubrimos
que el gateway **sí soporta `hls` y `websocket`**, pero eso no está en el YAML
que publican: lo encontramos probando.

```
rtsp       → rtsp://192.168.10.11:554/sms/HCPEurl/...
websocket  → ws://192.168.10.11:559/...
hls        → http://192.168.10.11:83/...        ← el único que abre un navegador
rtmp       → rtmp://192.168.10.11:1935/...
```

`ws` se rechaza con `code 2 [protocol parameter error]`.

**Actualización:** bajamos esta petición. Construimos `hc_view_camera`, que
genera un player HTML y abre la cámara en cualquier navegador — **probado en
vivo, sin instalar nada** (ni ffmpeg, ni VLC, ni plugin).

Un dato que cambió por completo el análisis: **la playlist HLS responde `200` sin el
header `Authorization`.** Eso permite abrirla directamente en el navegador, sin
proxy ni token. Si la hubiera exigido, el player no habría funcionado y
habríamos necesitado un SDK de verdad.

**Lo que pedimos ahora (más chico y más fácil de cerrar):**

1. **Documentar `hls` y `websocket`** en `previewURLs` y `playbackURLs`. El
   gateway los acepta; el YAML no los menciona. Hoy un integrador tiene que
   adivinarlos.
2. **Confirmar que HLS es el camino soportado para clientes web**, y documentar
   sus límites: `streamType` 0 vs 1, cuántos streams simultáneos, y si hay
   bitrate máximo.
3. **Aclarar `transmode`**: `previewURLs` lo acepta y no está descrito. No
   logré determinar qué cambia entre 0 y 1.

Nada de esto pide desarrollo nuevo: es documentación de comportamiento que ya
existe.

### 3.2 `encodeDeviceInfo` habilitado en V3.x

```
POST /api/resource/v1/encodeDevice/indexCode/{id}/encodeDeviceInfo
→ code 8: "This product version is not supported."
```

`encodeDeviceList` sí funciona y trae nombre, IP, puerto, modelo, serial,
protocolo y estado — suficiente para inventario. Pero el endpoint de detalle
debe funcionar en la versión actual. Además
`advance/encodeDeviceList` devuelve **exactamente lo mismo** que el normal: o
se documenta la diferencia, o sobra.

### 3.3 Eventos: hay dos modelos, no uno

Este punto también lo formulamos mal al principio. La suscripción por OpenAPI es:
el cliente declara `eventDest` y **HikCentral hace POST a una URL que el cliente
tiene que exponer**. Para un integrador en LAN con la gateway de por medio, eso
obliga a exponer un endpoint.

Leyendo el capítulo 12 de la guía oficial de ISAPI encontramos que el equipo
tiene **dos modelos de evento**, y el que nos importa resuelve el problema:

| | **Arming Mode** | **Listening Mode** |
|---|---|---|
| Quién pide | el cliente pide el stream al equipo | el equipo sube solo |
| Transporte | `GET /ISAPI/Event/notification/alertStream`, `/ISAPI/Event/notification/subscribeEvent` | POST a un host HTTP configurado en `/ISAPI/Event/notification/httpHosts` |
| ¿Necesita IP pública? | **No** — es polling desde la LAN | **Sí** — el equipo tiene que alcanzar nuestro host |
| Sirve para integrador LAN | **Sí** | No |

O sea: **para un integrador en LAN ya existe vía oficial y no exige exponer nada**
— es polling, no push. El push sigue siendo lo que falta para consumo en nube.

**Lo que pedimos:** documentar en el YAML de HikCentral el equivalente de *Arming
Mode* (consulta de eventos contra el equipo), porque hoy quien consulta eventos
tiene que ir por el endpoint de `eventRecords/page` de la gateway y no contra
el equipo. Y confirmar si el "Listening Mode" de ISAPI soporta firma del servidor
(webhook con HMAC), porque sin firma no es utilizable frente a internet.

### 3.4 Espacio en disco: **resuelto** — pedimos disculpas por este punto

Este punto apareció en una versión anterior de este documento como
"no hay ninguna vía". **Era un error nuestro**, y lo corregimos gracias a la
guía oficial de ISAPI. Lo documentamos porque el error es instructivo: la
documentación de ISAPI está separada del OpenAPI de HikCentral, y buscar por
intuición en vez de por el manual de la API nos llevó a un endpoint equivocado.

**Vía OpenAPI (gateway):** el único endpoint de almacenamiento,
`recordServer/recordServerList`, lista *servidores de grabación centralizados*.
Un NVR con disco local no se registra ahí, y el detalle de discos
(`hddList` con `capacity` / `freeSpaceNum` / `totalSpaceNum`) sólo existe dentro
de `recordServerInfo` de esos servidores centralizados. En nuestro equipo
devuelve `{"total":0}` sin clave `list`. **Esto sigue siendo cierto.**

**Vía ISAPI (nativa del equipo, puerto 80, Digest):** primero probamos
`/ISAPI/Storage/checks`, que nos devuelve `403` con la cuenta de administrador, y
concluimos que el dato no era accesible. **Nos equivocamos de ruta.** El capítulo
11 (Storage Management) de la guía oficial usa otro prefijo:

```
GET /ISAPI/ContentMgmt/Storage/hdd   -> 200
{
  "hdd": {
    "id": 2, "hddName": "hdd2", "hddType": "SATA", "status": "ok",
    "capacity": 3815447,        <- MB
    "freeSpace": 1399808,       <- MB
    "property": "RW"
  }
}
```

Traducido por nuestro cliente: **3.6 TB de capacidad, 1.4 TB libres (63% usado)**,
más los puntos de montaje (`/ContentMgmt/record/storageMounts`, 3 montajes) y los
tracks de grabación (`/ContentMgmt/record/tracks`, donde está configurado el
video). Con eso un integrador **sí puede** alertar por "NVR al 90% de capacidad".

**Lo que sí sigue inaccesible con credenciales de administrador:**

```
GET /ISAPI/ContentMgmt/Storage/quota  -> 403 Forbidden   (cuotas por disco)
GET /ISAPI/Storage/capabilities      -> 403 Forbidden
GET /ISAPI/System/SystemInfo         -> 403 Forbidden
```

Verificamos también que no es culpa del cliente: `/ISAPI/System/deviceInfo/../`
→ 403, y la guía de ISAPI explica los permisos en su capítulo 3.2 (User
Permission).

**Lo único que pedimos acá:** indicar si las cuotas por disco
(`/ContentMgmt/Storage/quota`) están disponibles para un usuario administrador en
V4.90.310, o si requieren un permiso/rol que no está documentado. Sin eso no se
puede automatizar la reparto de espacio entre cámaras.

### 3.5 ISAPI devuelve XML ignorando `Accept: application/json`

Descubrimos que los equipos hablan ISAPI nativa, con su propio esquema de
respuesta. Un detalle que nos costó trabajo:

```
Petición:  GET /ISAPI/System/deviceInfo
           Accept: application/json
Respuesta: content-type: application/xml; charset="UTF-8"
```

El header `Accept` **no** es el interruptor en este firmware. El mismo equipo
responde JSON en unos casos y XML en otros según el endpoint.

Esto importa para integradores: un cliente HTTP bien escrito tiene que detectar
el tipo por la respuesta real, no asumir JSON porque lo pidió. Nosotros
implementamos un parser XML propio (`packages/shared/src/isapi.ts`) con soporte
de CDATA, entidades, hermanos repetidos y rechazo de documentos truncados o mal
cerrados, y tests para cada caso.

**Pedimos:** documentar qué endpoints de ISAPI responden XML y cuáles JSON, y
confirmar si en versiones posteriores `Accept: application/json` es respetado.

---

## 4. El límite de red (contexto, no queja)

Nuestro servidor corre en la red del cliente, por diseño: es un sistema de
videovigilancia, el tráfico no sale de la LAN.

```
Gateway         127.0.0.1     loopback
Servidor        192.168.10.11 RFC1918
Video           192.168.10.11:83 / :554 / :559 / :1935
```

**No hay IP pública en ninguna interfaz.** Por eso:

- el video no se puede abrir desde un navegador fuera de la LAN;
- una instalación en la nube necesita VPN o proxy del integrador — decisión suya,
  no nuestra.

Esto **no es un defecto de la API**. Lo documentamos para que quede claro que
el transporte HTTP y el streaming son problemas de red, no de protocolo.

---

## 5. Detalle técnico de cada limitación

Ver `servers/hikcentral-mcp/LIMITACIONES.md` para las 12 limitaciones con el
intercambio completo de peticiones y respuestas.

### 5.1 Formato de fecha estricto (resuelto, pero documentado)

`playbackURLs` y `download` sólo aceptan `yyyy-MM-ddTHH:mm:ss±HH:MM`.

| Formato enviado | Resultado |
|---|---|
| `2026-09-29T13:51:20+00:00` | ✅ |
| `2026-09-29T13:51:20` | ❌ `code 2` |
| `2026-09-29T13:51:20.000+00:00` | ❌ `code 2` |
| `2026-09-29T13:51:20Z` | ❌ `code 2` |
| `2026-09-29 13:51:20` | ❌ `code 2` |
| epoch (ms o s) | ❌ `code 2` |

**El YAML se contradice:** la descripción dice `.SSS`, el ejemplo dice
`+HH:MM`. El gateway acepta el formato del ejemplo. Lo corregimos en cliente.

### 5.2 Descarga con tope de 1 minuto

`/api/video/v1/download` acepta ventanas de **hasta 1 minuto**. Un minuto
exacto funciona; 2 minutos ya no.

**Peor: el gateway usa el mismo mensaje para dos causas distintas:**

```
"Incorrect request parameter. [beginTime and endTime parameter error]"
```

…tanto para "fecha inválida" como para "ventana demasiado larga". Un
integrador no puede distinguirlas. Lo validamos en cliente y damos un mensaje
accionable, pero el diagnóstico del lado de Hikvision sería mejor.

`playbackURLs` **no** tiene este tope (ventanas de 30 min funcionan).

### 5.3 Otros puntos menores

| Punto | Comportamiento real |
|---|---|
| `capture` (snapshot) | `code 0` con `data: null` — no hay recurso configurado |
| `recordType: "1"` (auxiliar) | `code 140` si no está configurado |
| `pageSize` en listados | se respeta, pero nuestro helper agrega páginas |
| `advance/encodeDeviceList` | duplica el endpoint normal |
| ISAPI `Accept: application/json` | ignorado; el firmware responde XML (punto 3.5) |
| ISAPI `online` por canal | no está en `/channels`, sólo en `/channels/status` |

### 5.4 Terminales ACS: lo medido en un DS-K1T342MFWX-E1 (2026-10-05)

Todo lo siguiente se midió contra hardware real (terminal facial, fw V4.48.0),
no contra manuales:

- **La biometría local sí deja historial.** Las autenticaciones por cara
  aparecen en `POST /AccessControl/AcsEvent` con `FaceRect`, `verifyMode` y
  `mask` (serials 8043-8052: "Angel Ortega" #3, puerta 1). Si una pasada no
  aparece, es que el match nunca se completó: un terminal atorado en
  *"adjust face position"* no genera evento.
- **El liveness (anti-spoofing) no tiene ruta ISAPI en el corpus.** Cuando el
  terminal muestra el nombre pero responde *"Face Anti-Spoofing Detection
  Failed"*, el ajuste está en la web del equipo, no en la API.
- **`responseStatusStrg: MORE` es paginación, no rechazo.** Igual que en
  personas (`UserInfo/Search`): sólo algo fuera de `OK/MORE/NO MATCH` es un
  rechazo real. El paginado funciona con `offset` →
  `searchResultPosition` (verificado: `offset: 8045` devolvió serials 8046+).
- **El reloj del terminal puede ir muy mal sin NTP** (medido −12 h): los
  `dateTime` se comparan entre sí, nunca contra la hora de pared.
- **Los seriales no vienen ordenados** (medido `8050` antes que `8049`):
  ordenar por serial para "el último evento" puede fallar por uno.

**Fotos de eventos: no hay ninguna que sacar por historial** (mismo equipo,
fw, perfil `acs1` `192.168.10.166`, solo lectura, sin tocar config):

- **`AcsEvent` no trae foto.** Los items del historial llegan sin
  `pictureURL` ni `filename`; sólo `picturesNumber: 1` y `FaceRect`
  (`x`/`y`/`width`/`height`). El esquema del manual (`JSON_AcsEvent`, guía
  OpenAPI A.6.1) **sí** admite `pictureURL`, `filename` y `picEnable`, pero
  este firmware V4.48.0 no los emite: documentado ≠ implementado.
- **`picEnable: true` se ignora.** Aun pidiéndolo en `AcsEventCond`, la
  respuesta es siempre `application/json`, nunca `multipart/mixed` (probado
  también con `Accept: */*` y `Accept: multipart/mixed`).
- **Causa raíz (config del equipo, no API): no hay foto guardada.**
  `GET /ISAPI/AccessControl/AcsCfg` devuelve
  `saveVerificationPic: false` y `uploadVerificationPic: false`. Sin foto
  almacenada, ningún endpoint tiene qué servir.
- **El push tampoco está armado.** `GET /ISAPI/Event/notification/httpHosts`
  da `0.0.0.0:0` (destino sin configurar) y `capabilities` declara
  `pictureURLType: binary`: la única vía real de foto es **Arming Mode con
  push en vivo**, no el historial (lo confirma el manual de terminal: los
  eventos en vivo suben 2 JPEG —visible + térmica— en binario; el historial
  no).
- **El snapshot vivo sí responde, pero no es la foto del evento.**
  `GET /ISAPI/Streaming/channels/101/picture` devuelve `image/jpeg`
  (~61 KB): es una captura del canal en ese momento, no la cara que disparó
  el acceso.
- **Negativos medidos** (404 o *Invalid Operation*): `GET
  /AccessControl/AcsEvent` (esa ruta es `POST`), `GET
  /Intelligent/FDLib/FDSearch` (el manual la define `POST`), `GET
  /Intelligent/FDLib/1/picture/1`, `GET /Streaming/channels/1/picture`.
- **Nota de código:** `hd_acs_events` no manda `picEnable` ni mapea campos de
  imagen, y `parseIsapiBody` (`packages/shared/src/isapi.ts`) responde
  `BAD_BODY` ante `multipart/mixed`. Si algún día se habilita la foto por
  Arming, el parseo hay que tocarlo antes de prometerlo desde la tool.

---

## 6. Lo que está en nuestro lado

- **3 servidores MCP independientes** (`hc_*` gateway, `hd_*` equipo, `hpp_*` cloud),
  **84 herramientas de API** (29 hc_* + 37 hd_* + 18 hpp_*), más `hik_knowledge_search` en el umbrella, **798 tests automatizados**, modo sólo-lectura y auditoría
  por archivo (requisito de sistemas de videovigilancia).
- Descarga de video y PTZ probadas contra hardware real, no en `dry_run`.
- Multi-gateway y multi-equipo: perfiles nombrados, selector por llamada, un
  archivo de credenciales por equipo.
- Consulta de eventos (`hc_event_search`) verificada contra el gateway.
- Inventario real por cámara vía ISAPI (IP, modelo, serial, firmware y estado de
  las 16 cámaras), que la API del gateway no expone.
- Salud de disco vía ISAPI: capacidad, espacio libre, porcentaje usado, montajes,
  pistas de grabación y estado SMART del disco (`hd_storage_checks`,
  `hd_storage_mounts`, `hd_record_tracks`, `hd_smart_test`).

**Compactamos 24 de 234 endpoints del gateway, más 10 de ISAPI.** No es cobertura
completa y no pretende serlo: priorizamos lo que un integrador usa a diario.

Las dos APIs cubren cosas que cada una oculta: el gateway no ve el espacio en
disco local ni el inventario real por cámara, e ISAPI no ve zonas, puertas ni
ANPR. Un integrador que use sólo una de las dos está trabajando a ciegas.

---

## 7. Resumen para la diapositiva

> No pedimos endpoints nuevos: usamos las dos APIs (gateway e ISAPI) y ambas
> responden. Lo que pedimos son aclaraciones de documentación o de permisos:
> `hls`/`websocket` en el YAML, `encodeDeviceInfo` en V3.x, el equivalente
> *Arming Mode* de eventos documentado en el YAML, si las cuotas de disco
> (`/ContentMgmt/Storage/quota`) están disponibles para un administrador, y qué
> endpoints de ISAPI responden XML. El streaming y la ejecución remota son
> decisiones de red del cliente, no de la API.
