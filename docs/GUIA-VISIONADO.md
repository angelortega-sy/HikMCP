# Ver cámaras y grabaciones en el navegador

Responde a la pregunta que más se repite: *«pásame el video, pero que lo pueda
abrir en el navegador»*. La respuesta corta: **casi siempre ya funciona sin
instalar nada**. Solo hace falta un puente cuando la cámara no está en
HikCentral.

## La regla

| Qué quieres | Qué pedir | Qué se instala |
| --- | --- | --- |
| Ver una cámara **en vivo** | `hc_view_camera` | nada |
| Ver una cámara **en vivo**, URL cruda | `hc_preview_urls` | nada (devuelve `rtsp://`, y **ningún navegador lo reproduce**) |
| Ver una **grabación** | `hc_video_playback_urls` con `protocol: "hls"` | nada |
| Ver una grabación de un **canal que no está en HikCentral** | `hd_video_search` → `pnpm setup-player` una vez | go2rtc |

Las dos primeras filas son **en vivo**; las dos últimas, **grabado**. Pedir el
player de en vivo cuando lo que se busca es una grabación es el error más
frecuente, y no lo detecta nadie: abre y se ve algo.

## Por qué HLS y no RTSP

Ningún navegador reproduce `rtsp://`. Es un protocolo de streaming de red, no
uno de reproducción web. Por eso existe HLS (`m3u8`): son archivos que el
navegador pide por HTTP normal.

Lo que hace cada lado:

- **HikCentral** tiene un media server propio que **sí** genera HLS. Es la vía
  sin instalación, y es la que usa esta guía.
- **El grabador (ISAPI) NO tiene HLS.** Medido el 2026-10-02: cero menciones de
  `m3u8` o `HLS` en los manuales oficiales completos. Sus grabaciones salen
  como `playback_uri` en RTSP y no hay forma de convertirlas desde el MCP.

## Camino 1: en el gateway (sin instalar nada)

Una **grabación**:

```
hc_video_playback_urls {
  cameraIndexCode: "179",          // sale de hc_camera_list, NO es el canal del NVR
  beginTime: "2026-10-01 15:45:00", // sin Z ni milisegundos: el gateway los rechaza
  endTime:   "2026-10-01 16:35:00",
  protocol: "hls",
  recordType: "0",
  transmode: 1
}
```

Devuelve un `m3u8` del media server. Se abre:

- **Safari**: pegando la URL. HLS es nativo ahí.
- **Chrome / Edge / Firefox**: con el player de `hc_view_camera` (que incluye
  `hls.js`) o con VLC.
- **Sin conexión**: el stream es `192.168.10.x`, o sea **solo desde la LAN o
  VPN**. Correcto y esperado.

Una cámara **en vivo**: `hc_view_camera` ya viene con `protocol: "hls"` por
defecto y genera la página del reproductor lista para abrir.

### Tres trampas medidas

1. **`cameraIndexCode` es del GATEWAY.** `hc_camera_list` te lo da. El número de
   canal del grabador (1–16) no sirve: son identificadores distintos.
2. **El gateway y el grabador marcan el mismo archivo con horas distintas.**
   Medido ~17 minutos de desfase. Si pides la ventana exacta que te dio
   `hd_video_search`, puedes caer en un hueco. Pide **~20 minutos más ancha**.
3. **`protocol` por defecto es `"rtsp"`.** Hay que pedir `"hls"` explícitamente.

## Camino 2: canal suelto del grabador (requiere puente)

Si la cámara **no** está en HikCentral, su única grabación es el RTSP de
`hd_video_search` y hace falta traducirlo:

```sh
pnpm setup-player                    # diagnóstico: qué falta y el comando exacto
pnpm setup-player --install          # descarga go2rtc a .cache/ (git-ignored)
pnpm setup-player --run "rtsp://192.168.10.164/Streaming/tracks/801/?starttime=..."
```

`--run` arranca el puente e imprime la URL de WebRTC para abrirla. También
funciona `--uninstall` para borrar `.cache/hikmcp/`.

`pnpm setup-player` **sin argumentos es un diagnóstico**, no un instalador: dice
qué falta y qué comando ejecutar. La descarga solo ocurre con `--install`, y
vive en `.cache/hikmcp/` (nada del sistema, nada commiteado).

El server no puede instalar esto por ti a propósito: descargar un binario de un
tercero no es una operación de solo lectura. Lo que sí hace es **decírtelo**:
`hd_doctor` reporta el hueco con el comando exacto.

### go2rtc o MediaMTX

Se eligió **go2rtc** porque es un binario único sin archivo de configuración y ya
trae WebRTC y HLS de salida, que es justo lo que falta. MediaMTX es un broker
completo: más potente, y para este caso exige escribir configuración a mano.

### ffmpeg

`ffmpeg` **no** es la solución al navegador: sirve para recortar, exportar MP4 o
hacer capturas. Si lo único que quieres es "verlo en el navegador", no hace
falta.

En esta máquina de laboratorio no hay `ffmpeg` ni VLC instalados, y aun así
todo lo del camino 1 funciona. Es la prueba de que el camino 1 no depende del
cliente.

## Diagnóstico

Si algo no cuadra, no adivines:

```sh
pnpm selfcheck        # config y build de los 3 servers
pnpm setup-player     # qué falta para ver grabaciones
pnpm verify-registration   # debe decir 27 hikcentral, 26 hikdevice, 17 hikpartnerpro
```

Y si la pregunta es «¿por qué la cámara X no se ve?», el prompt
`investigar-grabacion` (de `hikcentral`) recorre el árbol de decisión completo y
distingue en vivo de grabado.
