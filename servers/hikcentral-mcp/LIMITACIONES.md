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

## 8. No existe `hc_device_list`

Sólo hay inventario a nivel **cámara** (`hc_camera_list`). El YAML expone
`/api/resource/v1/devices` (equipos) pero **no está implementado** como tool.
Por eso la única forma de saber qué grabadores hay hoy es leer
`encodeDevIndexCode` de las cámaras. Limitante conocido, pendiente Fase B/C.

## 9. Descarga de video es de 2 pasos y con caducidad

`hc_video_download` (write, `confirmed`) → devuelve `downloadID` **válido 10
minutos**. Después `hc_video_download_status` (read) consulta
`{ percent, url }`. La URL de descarga también caduca. Hay que orchestrarla:
iniciar → esperar `percent=100` → descargar. `videoType: 0`=AVI, `1`=MP4
(defecto 1).

## 10. Eventos: la suscripción necesita un endpoint propio

`hc_event_subscribe` exige `eventDest` (una URL REST) y `token`. **El host que
corre este MCP debe exponer ese endpoint**; si no, los eventos se acumulan
lado del gateway sin que nadie los vea. El MCP no incluye un receptor de
callbacks: es responsabilidad del integrador.

Cerrar la suscripción es `hc_event_unsubscribe` con los mismos `eventTypes`
(llamar a subscribe con la lista vacía no vale).

## 11. Gates de seguridad que limitan la prueba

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

- 🔲 `hc_device_list` (inventario de equipos, no cámaras).
- 🔲 Reproductor/visor de video integrado o documentado para clientes sin ffmpeg.
- 🔲 Receptor de eventos (callback REST) de ejemplo, para probar suscripciones.
- 🔲 Ejercitar descarga y suscripción contra un equipo con video real + ACS.
