# Limitantes conocidos — HikCentral MCP

Verificados en vivo contra **HikCentral Professional V3.1.0.0** en `127.0.0.1:443`
el 2026-09-29. Todo lo de aquí es comportamiento observado, no supuesto.

## Inventario de referencia (para reproducir)

- 16 cámaras, **1 sola en línea** (`193` "Camara de conteo", `status: 1`).
  Las otras 15 (`178`–`192`) devuelven `status: 2` (offline).
- Las 16 comparten `encodeDevIndexCode: 30` → un solo grabador/encoder.
- `capabilitySet: ""` y `recordType: "0"` en todas.
- 0 puertas ACS, 0 personas, 0 grupos de vehículos:ACS/ANPR no está configurado
  en este equipo. Los endpoints responden `code 0` igual, así que **son
  correctos, no un bug** — simplemente no hay datos que devolver.

## 1. El video no se puede "ver" desde el MCP: es por diseño

El MCP **nunca** descarga ni hace streaming de video (regla de seguridad: el
cliente es responsable del material criptográfico). Las tools devuelven
`{ url, authentication }` y nada más.

Consecuencia práctica: para ver una cámara hace falta un reproductor externo
(VLC, ffplay, el plugin de Hikvision…). **En esta máquina no hay `ffmpeg`,
`ffprobe` ni `vlc` instalados** (verificado), así que desde aquí no se puede
reproducir un RTSP ni capturar un frame con herramientas del sistema.

Lo que sí funciona: el gateway entrega el stream y es alcanzable. La URL
`rtsp://192.168.10.11:554/...` resuelve y el stream contiene video real.

## 2. `hc_snapshot` devuelve `null` en esta instalación

`/api/video/v1/camera/capture` responde `code 0` con `data: null`. No es un
error de la tool: el gateway aceptó la llamada y no tiene foto para entregar.
Causa probable: la captura requiere que la cámara soporte el recurso de
snapshot y/o tenga un canal de Grabación de imágenes configurado, cosa que
este equipo no tiene (`capabilitySet` viene vacío).

**Limitante real**: no se puede obtener un JPEG con `hc_snapshot` aquí. La
alternativa es el stream (`hc_preview_urls` / `hc_video_playback_urls`).

## 3. `previewURLs` acepta 4 protocolos (esto SÍ se corrigió)

Verificado en vivo que el gateway acepta `rtsp`, `websocket`, `hls` y `rtmp`.
Rechaza `"ws"` con `code 2 [protocol parameter error]`.

Antes la tool tenía `protocol: 'rtsp'` fijo. **Corregido**: ahora
`hc_preview_urls` acepta `protocol` (`rtsp|websocket|hls|rtmp`), `streamType`
(0/1) y `transmode` (0/1).

- `hls` → devuelve `http://…:83/…` (reproducible en navegador o `ffplay`).
- `websocket` → devuelve `ws://…:559/…` (para el SDK JsDecoder de Hikvision).
- `rtsp` → `rtsp://…:554/…` (necesita reproductor externo).
- `rtmp` → `rtmp://…:1935/…`.

## 4. `playbackURLs`: el formato de fecha es estricto (esto SÍ se corrigió)

El gateway **solo** acepta `yyyy-MM-ddTHH:mm:ss±HH:MM` (ISO 8601 con offset
numérico, **sin milisegundos**). Verificado:

| Entrada                          | Resultado                                  |
| -------------------------------- | ------------------------------------------ |
| `2026-09-29T13:51:20`            | ✗ `code 2 [beginTime parameter error]`     |
| `2026-09-29T13:51:20.000`        | ✗ `code 2` (milisegundos rechazados)       |
| `2026-09-29T13:51:20Z`           | ✗ `code 2` (`Z` rechazado)                 |
| `2026-09-29 13:51:20` (espacio)  | ✗ `code 2`                                 |
| epoch (ms o s)                   | ✗ `code 2`                                 |
| `2026-09-29T13:51:20-06:00`      | ✓ funciona                                 |

El ejemplo del YAML (`…T00:00:00+08:00`) es correcto; su *prosa* menciona
`.SSS` y el gateway no está de acuerdo con la prosa.

**Corregido**: `packages/shared/src/hikTime.ts` (`normalizeGatewayTime`) acepta
las formas laxas que un LLM o un humano escribirían (hora local sin offset,
con `.SSS`, con `Z`, epoch, espacio) y siempre emite el formato estricto. Las
tools `hc_video_playback_urls` y `hc_video_download` lo aplican antes de
firmar. Se rechaza una ventana invertida *antes* de tocar el gateway.

## 5. `recordType: "1"` (grabación auxiliar) no existe aquí

`recordType: "0"` (grabación principal) funciona. `recordType: "1"` responde
`code 140: The recording setting does not exist.` No es un bug de la tool:
este equipo no tiene grabación auxiliar configurada. La tool lo expone porque
en otros equipos sí existe.

## 6. `recordType` (canal) es fijo en los listados

`hc_camera_list` devuelve las 16 cámaras del encoder 30, con `recordType: "0"`.
Para el canal secundario hay que pedir `recordType: "1"` en playback, pero no
aparece como canal separado en el listado de recursos. Es comportamiento del
gateway, no del MCP.

## 7. `pageSize` se ignora en el listado de cámaras

`hc_camera_list` pide `pageSize` y el gateway devuelve las 16 cámaras enteras
igual (`hcPostPaged` agrega páginas y devuelve todo). No es un bug — el total
de este equipo es 16 — pero **un equipo grande podría devolver cientos de
filas de una vez**. `hcPostPaged` tiene tope de 50 páginas para acotarlo.

## 8. Inventario de equipos: `hc_device_list` existe (esto SÍ se corrigió)

Antes sólo había `hc_camera_list`. Ahora `hc_device_list` pega a
`/api/resource/v1/encodeDevice/encodeDeviceList` y trae el equipo real:

```
encodeDevIndexCode 30 · encodeDevName "Chihuahua" · 192.168.10.164:8000
encodeDevCode DS-7616NXI-K2/16P/VPro 1620260314CCRRGR7399999WC
treatyType hiksdk_net · status 1 (online)
```

Las 16 cámaras cuelgan de ese mismo `encodeDevIndexCode: "30"` (NVR de 16
canales, una sola unidad física).

Dos endpoints del YAML **no sirven** en esta versión (V3.1.0.0), verificado en vivo:

| Endpoint | Resultado real |
|---|---|
| `/api/resource/v1/encodeDevice/indexCode/{id}/encodeDeviceInfo` | `code 8` "This product version is not supported." |
| `/api/resource/v1/encodeDevice/advance/encodeDeviceList` | funciona pero devuelve **exactamente lo mismo** que el normal |

Por eso no existe `hc_device_info`: la lista ya trae nombre, IP, puerto, modelo,
serial, protocolo y estado; la tool de detalle sólo añadiría un error.

## 9. Descarga de video: 2 pasos, caducidad y **ventana máx. de 1 minuto**

`hc_video_download` (write, `confirmed`) → devuelve `downloadID` **válido 10
minutos**. Después `hc_video_download_status` (read) consulta
`{ percent, url }`. La URL de descarga también caduca. Hay que orchestrarla:
iniciar → esperar `percent=100` → descargar. `videoType: 0`=AVI, `1`=MP4
(defecto 1).

**El limitante duro: la ventana no puede pasar de 1 minuto.** Verificado:

| Ventana | Resultado                                        |
| ------- | ------------------------------------------------ |
| 1 s     | ✓ `downloadID`                                   |
| 30 s    | ✓ `downloadID`                                   |
| 30 s–1 min | ✓ `downloadID`                                 |
| 2 min   | ✗ `code 2 [beginTime and endTime parameter error]`|
| 5 min / 10 min / 1 h | ✗ el mismo error                    |

El mismo `code 2` con el mensaje **"beginTime and endTime"** aparece tanto si
el formato de fecha es inválido como si la ventana excede 1 minuto — es el
mismo mensaje para dos causas distintas. `beginTime == endTime` (punto) también
falla. Ojo: este límite **no** aplica a `playbackURLs`, que sí acepta horas
(una URL de playback cubre toda la ventana; el recorte a 1 min es sólo del
download).

Descarga verificada completa el 2026-09-29: `downloadID` → `percent=0` →
`percent=100` → URL → `HTTP 206`, `video/mp4` (se leyeron los primeros 1024
bytes reales del archivo).

## 10. Eventos: la suscripción necesita un endpoint propio

`hc_event_subscribe` exige `eventDest` (una URL REST) y `token`. **El host que
corre este MCP debe exponer ese endpoint**; si no, los eventos se acumulan
lado del gateway sin que nadie los vea. El MCP no incluye un receptor de
callbacks: es responsabilidad del integrador.

Cerrar la suscripción es `hc_event_unsubscribe` con los mismos `eventTypes`
(llamar a subscribe con la lista vacía no vale).

## 11. Ejercitadas de verdad contra el gateway (2026-09-29)

Todas las 18 tools se invocaron contra el equipo real. Resultado:

| Tool                                     | Resultado                                        |
| ---------------------------------------- | ------------------------------------------------ |
| `hc_version`                             | ✓ V3.1.0.0                                       |
| `hc_device_list`                         | ✓ 1 equipo: "Chihuahua" DS-7616NXI-K2/16P/VPro   |
| `hc_camera_list`                         | ✓ 16 cámaras                                     |
| `hc_preview_urls`                        | ✓ rtsp / websocket / hls / rtmp                 |
| `hc_preset_list`                         | ✓ `total: 0` (sin presets configurados)          |
| `hc_snapshot`                            | ⚠ `code 0` con `data: null` (ver §2)             |
| `hc_video_playback_urls`                 | ⚠ `list` correcta; el m3u8 grabado da **404** (§10) |
| `hc_video_download` + `_status`          | ✓ MP4 real descargado (§9)                       |
| `hc_ptz_control`                         | ✓ **ejecutado de verdad** (giro izq., speed 30)   |
| `hc_door_control` / `hc_alarm_trigger`   | ⚠ `dry_run` correcto; no hay ACS/alarmas (§1)    |
| `hc_door_list` / `hc_person_search`      | ✓ `[]` — 0 elementos, ACS/ANPR sin configurar     |
| `hc_vehicle_group_list` / `_search`       | ✓ `[]` — 0 grupos de vehículos                    |
| `hc_event_subscribe` / `_unsubscribe`     | ⚠ `dry_run` correcto; falta receptor (§10)       |

El `token` de `hc_event_subscribe` aparece como `***` en la auditoría: la
redacción de secretos funciona.

## 13. El gateway anuncia HLS grabado pero en esta instalación no lo genera

Medido el **2026-10-02** contra este laboratorio (gateway **V3.1.0.0**, grabador
firmware **V4.90.310**, cámara `cameraIndexCode` 179). No re-derivar: es una
medición, y contradice lo que este repo afirmaba hasta esa fecha.

| Ruta | `curl` a la URL que devuelve la tool | Resultado |
|---|---|---|
| `hc_preview_urls` `protocol:'hls'` (**vivo**) | `http://192.168.10.11:83/sms/HCPEurl/.../live.m3u8` | **200**, `application/x-mpegURL`, `Access-Control-Allow-Origin: *` |
| `hc_video_playback_urls` `protocol:'hls'` (**grabado**) | `http://192.168.10.11:83/sms/HCPEurl/.../playback.m3u8?playBackMode=1` | **404 Not Found**, `Server: Media`, cuerpo vacío |

Lo decisivo es que **el gateway devuelve la misma URL para ventanas distintas**:
se pidió playback de ayer `15:30-16:45` y de hoy `06:21`-ahora, y el token fue
idéntico (`commonvideobiz_MFUtiDRf1qxZ0AM82...`). Un endpoint que da la misma
URL para dos ventanas no está generando playback: está devolviendo una caché
muerta.

Lo que **sí** es correcto es el campo `list`: los 3 tramos de hoy (05:44:50,
06:54:53, 08:12:22, con `size` ~1.06 GB) coinciden con lo que devuelve el
grabador por ISAPI. El dato es bueno; el stream no llega.

**Esto es un defecto de esta instalación del gateway, no de este MCP.** La tool
llama al endpoint documentado, valida la ventana y parsea la respuesta; lo que
falta es el m3u8. Con otro gateway puede funcionar: por eso la tool no lo trata
como error, solo lo documenta. Detalle completo en `docs/GUIA-VISIONADO.md`.

## 14. El puente go2rtc no sirve el playback grabado de este grabador

Medido el **2026-10-02** con go2rtc **v1.9.14** (`pnpm setup-player --install`),
origen `/Streaming/…` del grabador:

| Origen RTSP | Resultado |
|---|---|
| `/Streaming/channels/801` (vivo) | **`medias=2` negociadas, cero errores** |
| `/Streaming/tracks/801/?starttime=…` (grabado) | bucle de `size 1400 < 2564: RTP header size insufficient for extension` |

El grabador manda en la ruta de playback grabado una extensión RTP que go2rtc no
tolera. No es red ni un defecto de go2rtc en general: el vivo funciona en la misma
máquina contra el mismo grabador con el mismo proceso. Tampoco es el códec: el
HLS que anuncia go2rtc es **H.265** (`hvc1.1.6.L153.B0`) y el vivo también lo es.

Consecuencia: con este grabador el puente sirve para el **directo** de un canal
suelto, y **no** para el playback grabado.

Dos trampas del propio puente, medidas:
- `/api/frame.jpeg` **shella a `ffmpeg`** (500 `executable file not found` sin él).
  El WebRTC y el HLS no lo necesitan; el snapshot sí.
- El HLS se sirve en el **puerto de la API**, no en el listener `hls`:
  `http://127.0.0.1:<api>/api/stream.m3u8?src=<nombre>`.

## 12. Gates de seguridad que limitan la prueba

- Las 6 tools de escritura exigen `confirmed:true` y `runTool` las rechaza en
  `HIKCENTRAL_READONLY=1`. Para probarlas de verdad hay que hacerlas con
  `dry_run:false` y `confirmed:true` explícitos, contra un equipo real.
- Este equipo **no tiene puertas ACS ni alarmas configuradas**, así que
  `hc_door_control` y `hc_alarm_trigger` no se pueden ejercitar más allá del
  `dry_run` (el `code 0` del gateway confirma que el endpoint existe).

## Resumen de lo corregido en esta ronda

- ✅ `previewURLs`: `protocol`/`streamType`/`transmode` configurables (4 protocolos).
- ✅ `playbackURLs`/`download`: formato de fecha normalizado al formato estricto.
- ✅ Ventana invertida rechazada antes de tráfico.
- ✅ `hikTime.ts` con 14 tests; `media_events.test.ts` ampliado.

## Resumen de lo que sigue pendiente (por acumulación de esfuerzo)

- 🔲 `hc_device_list` (inventario de equipos, no cámaras) — **es el hueco más visible**: hoy no hay forma de listar grabadores.
- ✅ Receptor de eventos (callback REST) de ejemplo → **cerrado 2026-10-01**:
  `scripts/listen-events.mjs` (`pnpm listen-events`) y `hd_event_watch`, que
  verificó en vivo 43 POSTs reales del grabador.
- ⚠️ Guía de visionado para clientes sin ffmpeg/VLC → **abierta 2026-10-02**, ver
  `docs/GUIA-VISIONADO.md`. Medido en este laboratorio: el **vivo** funciona sin
  instalar nada (`hc_preview_urls protocol:"hls"` → `curl` da **200** con
  `Access-Control-Allow-Origin: *`; Safari directo, Chrome/Edge/Firefox con el
  player de `hc_view_camera` o hls.js). El **playback grabado NO**: en esta
  instalación el gateway devuelve la **misma URL cacheada** para ventanas
  distintas (ayer 15:30 y hoy 06:21) y esa URL da **404**. La `list` de tramos sí
  es correcta y útil; el m3u8 no llega. No es límite de esta tool: la respuesta
  del gateway es lo que llega.
- 🔲 `hc_door_control` / `hc_alarm_trigger` contra un equipo con ACS y alarmas reales.
- 🔲 Verificación en un segundo gateway (perfiles multi-gateway hay que probarlos con 2 equipos).
