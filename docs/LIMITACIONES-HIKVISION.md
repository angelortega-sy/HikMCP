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
(Claude, OpenCode, Cursor). Funciona: 18 herramientas, 136 tests, y **probadas
contra el equipo real** — incluyendo PTZ ejecutado de verdad y una descarga de
video real.

El objetivo no es pedir endpoints nuevos. **Ya usamos la API completa y
responde.** Los tres puntos de este documento son de red, de cliente y de
documentación.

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
| Auditoría y modo sólo-lectura | functioning, secretos redactados |

---

## 3. Los 3 puntos que necesitamos de Hikvision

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

### 3.3 Un canal oficial para eventos push

Hoy la suscripción es: el cliente declara `eventDest` y **HikCentral hace POST
a una URL que el cliente tiene que exponer**. Nosotros no podemos RECEPCIONAR
eso desde un servicio en la nube: la IP pública del integrador no existe, o no
es estable, o cambia.

**Pedimos:** un canal de eventos con firma del servidor (webhook) que permita
registrar el endpoint con la Gateway de por medio, o eventos push a una cola
que el integrador pueda consumir desde su red. Sin esto, la función de
suscripción a eventos no es utilizable fuera de la LAN.

---

## 4. El límite de red (contexto, no queja)

Nuestro servidor corre en la red del cliente, por diseño: es un sistema de
videovigilancia, el traffic no sale de la LAN.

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

---

## 6. Lo que está en nuestro lado

- 24 herramientas, 164 tests automatizados, modo sólo-lectura y auditoría por
  archivo (requisito de sistemas de videovigilancia).
- Descarga de video y PTZ probadas contra hardware real, no en `dry_run`.
- Multi-gateway: perfiles nombrados, selector por llamada.
- Consulta de eventos (`hc_event_search`) verificada contra el gateway.

**Compactamos 24 de 234 endpoints.** No es cobertura completa y no pretende
serlo: priorizamos lo que un integrador usa a diario.

**El espacio en disco de un NVR no se puede consultar por OpenAPI.** El único
endpoint de almacenamiento (`recordServer/recordServerList`) lista *servidores de
grabación centralizados*; un NVR con disco local no se registra ahí, y el
detalle de discos (`hddList`) sólo existe en `recordServerInfo` de esos
servidores. Para un integrador esto significa que no puede alertar por "NVR al
90% de capacidad" sin salir de la API.

---

## 7. Resumen para la diapositiva

> No pedimos endpoints nuevos. Pedimos que la documentación refleje lo que el
> gateway **ya** acepta (`hls`, `websocket`), que `encodeDeviceInfo` funcione
> en V3.x, y que haya un canal de eventos que no obligue al integrador a exponer
> un endpoint público. El streaming y la ejecución remota son decisiones de red
> del cliente, no de la API.
