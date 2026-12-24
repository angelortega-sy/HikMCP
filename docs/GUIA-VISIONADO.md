# Ver el video en el navegador: lo que funciona, lo que no, y por qué

Medido el 2026-10-02 contra el laboratorio (grabador DS-7616NXI-K2/16P/VPro
firmware **V4.90.310**, gateway HikCentral **V3.1.0.0**). Todo lo de aquí son
mediciones, no promesas: donde algo no funciona se dice que no funciona.

## La tabla primero

| Qué quieres ver | Herramienta | ¿Funciona? |
|---|---|---|
| **En vivo**, en el navegador | `hc_view_camera` | **Sí**, verificado |
| **En vivo**, URL cruda | `hc_preview_urls` con `protocol:'hls'` | **Sí**, verificado con `curl` |
| **Una grabación**, en el navegador | `hc_video_playback_urls` con `protocol:'hls'` | **NO en esta instalación** (ver abajo) |
| **Una grabación**, desde el grabador | `hd_video_search` → RTSP | El dato sí; el navegador **no lo reproduce** |
| **Una grabación** que no está en HikCentral | `pnpm setup-player` (go2rtc) | **Solo en vivo.** El playback grabado falla |

## Las tres verdades, medidas

### 1. El HLS del gateway funciona EN VIVO

```
$ curl -i "http://192.168.10.11:83/sms/HCPEurl/.../live.m3u8"
HTTP/1.1 200 OK
Content-Type: application/x-mpegURL
Access-Control-Allow-Origin: *
Server: Media

#EXTM3U
#EXT-X-VERSION:7
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-TARGETDURATION:1
```

El CORS `*` significa que **no hace falta proxy inverso** ni montar nada por
delante. Es la ruta que usa `hc_view_camera` para generar su player.

### 2. El HLS grabado del gateway da 404, y es bug del gateway

`hc_video_playback_urls` **sí devuelve** una URL con forma de m3u8 y **sí
devuelve la lista de tramos correcta** (mismos tamaños y horas que el grabador:
~1.06 GB por tramo). Pero esa URL **da 404**:

```
$ curl -i "http://192.168.10.11:83/sms/HCPEurl/.../playback.m3u8?playBackMode=1"
HTTP/1.1 404 Not Found
Access-Control-Allow-Origin: *
Server: Media
```

Lo decisivo: **es la misma URL para ventanas distintas.** Se pidió playback de
ayer 15:30-16:45 y de hoy 06:21-aAhora, y el token devuelto fue idéntico
(`commonvideobiz_MFUtiDRf1qxZ0AM82...`). Un gateway que devuelve la misma URL
para dos ventanas distintas no está generando playback: está devolviendo una
caché muerta.

**Esto es un defecto de esta instalación del gateway, no del MCP.** La tool
funciona: pide el endpoint documentado, parsea la respuesta y devuelve lo que le
dan. Lo que no llega nunca es el stream. Si tu gateway sí lo genera, esta ruta
te sirve sin instalar nada; aquí, no.

> La lista de tramos (`list`) sí es información útil y correcta, aunque el m3u8
> no exista. Para saber *qué* hay grabado, aunque no puedas verlo aquí.

### 3. El puente (go2rtc) sirve el vivo pero no el playback grabado

Medido con go2rtc v1.9.14 (`pnpm setup-player --install`), perfil `admin` del
grabador:

| Origen RTSP | Resultado |
|---|---|
| `/Streaming/channels/801` (**vivo**) | **`medias=2` negociadas, cero errores** |
| `/Streaming/tracks/801/?starttime=...` (**grabado**) | Bucle infinito de `size 1400 < 2564: RTP header size insufficient for extension` |

El grabador manda en la ruta de playback grabado una extensión RTP propietaria
que go2rtc no tolera. **No es un problema de red ni de go2rtc en general**: el
vivo funciona en la misma máquina, contra el mismo grabador, con el mismo
proceso.

Y no es culpa del códec: el HLS que anuncia go2rtc dice `hvc1.1.6.L153.B0`
(**H.265/HEVC**, no H.264), pero el vivo también es H.265 y sí negocia.

**Consecuencia honesta**: con este grabador, el puente sirve para ver el directo
de un canal suelto en el navegador. Para el playback grabado no sirve, y no hay
forma honesta de forzarlo desde aquí.

## Camino 1 — en vivo, sin instalar nada

```json
{"tool": "hc_view_camera", "cameraId": "179", "confirmed": true}
```

Safari abre el m3u8 directamente. Chrome, Edge y Firefox lo abren con el player
que genera la propia tool (el player existe porque una página abierta como
`file://` no puede pedir la playlist: el origen `file://` está bloqueado para
XHR).

Sin player, `hc_preview_urls` con `protocol:'hls'` te da la URL cruda. El
default es `rtsp`, y **ningún navegador reproduce `rtsp://`**.

## Camino 2 — un canal que no está en HikCentral

```sh
pnpm setup-player              # diagnóstico: qué falta y el comando
pnpm setup-player --install    # el único comando que descarga (go2rtc, pinneado)
pnpm setup-player --run "rtsp://usuario:clave@grabador/Streaming/channels/1"
```

Imprime la URL de HLS que hay que abrir. La clave va en un YAML con permisos
0600 dentro de `.cache/hikmcp/` (ignorado por git), **nunca** en la línea de
comandos, que queda en el historial y en el visor de procesos.

## Por qué go2rtc y no MediaMTX

go2rtc es un binario único que se configura con un YAML de diez líneas.
MediaMTX es un broker completo de streams, con su propio modelo de rutas,
puertos y permisos; para "convierte este RTSP en algo que un navegador pueda
ver" hay que escribir configuración, no ejecutar un comando.

## ffmpeg no es la solución al navegador

ffmpeg recorta, exporta a MP4 y remuxea. No convierte RTSP en HLS ni en WebRTC.
Sirve para la otra pregunta —"quiero este tramo en un archivo"—, que es distinta.
Un matiz: **el snapshot de go2rtc sí necesita ffmpeg** (`/api/frame.jpeg` shella
a `ffmpeg`), aunque el WebRTC y el HLS no.

## Lo que este repo se guarda de afirmar

`hd_video_search` devuelve `playback_uri` en RTSP y un bloque `browser_playback`
que nombra los pasos siguientes. Ese bloque **no promete** que el m3u8 exista: si
el gateway de tu instalación no genera el playback grabado, la respuesta
correcta es la que está aquí arriba, no un enlace que da 404.

Las mismas tres verdades están en `AGENTS.md` y en
`servers/hikcentral-mcp/LIMITACIONES.md`, para que ningún agente las contradiga.