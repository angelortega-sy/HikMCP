# hikcentral-mcp

Servidor MCP para **HikCentral Professional** on-prem. 24 tools (18 lectura +
6 escritura). Verificado en vivo contra V3.1.0.0.

Habla el OpenAPI de Artemis con firma HMAC-SHA256 (`X-CA-Signature`). No es la
API nativa del grabador: para eso está `hikdevice-mcp`.

## Variables de entorno

| Variable | Default | Descripción |
| --- | --- | --- |
| `HIKCENTRAL_HOST` | — | URL del gateway, con `https://` y sin `/ISAPI` |
| `HIKCENTRAL_APPKEY` | — | AppKey de la integración |
| `HIKCENTRAL_APPSECRET` | — | AppSecret (se firma con esto, nunca se envía) |
| `HIKCENTRAL_USERID` | — | Requerido por algunos endpoints |
| `HIKCENTRAL_READONLY` | — | `1` desregistra las 6 tools de escritura |
| `HIKCENTRAL_TIMEOUT_MS` | `10000` | Los gateways on-prem suelen tardar más de 10s |
| `HIKCENTRAL_CA_FILE` | — | PEM de tu CA. Requiere también `NODE_EXTRA_CA_CERTS` |
| `HIKCENTRAL_AUDIT_FILE` | — | Ruta del log de auditoría (append, redactado) |
| `HIKCENTRAL_PLAYER_DIR` | `<tmpdir>/hikmcp-players` | Dónde genera `hc_view_camera` su player |
| `HIKCENTRAL_PROFILES` | — | Varios gateways en paralelo, por alias |
| `HIKCENTRAL_ENV_FILE` | — | Ruta explícita a un `.env` alterno |

**TLS:** `HIKCENTRAL_CA_FILE` y `NODE_EXTRA_CA_CERTS` deben apuntar al mismo
PEM. Node solo lee `NODE_EXTRA_CA_CERTS` al arrancar, así que el server valida
el wiring al inicio y falla rápido si falta. `NODE_TLS_REJECT_UNAUTHORIZED=0`
es solo para laboratorio con cert autofirmado.

## Tools

**Lectura (18)**

| Tool | Qué hace |
| --- | --- |
| `hc_version` | Versión de la plataforma. Buen primer diagnóstico |
| `hc_site_list` | Sitios / zonas |
| `hc_region_list` | Regiones (devuelven claves en **minúsculas**) |
| `hc_region_cameras` | Cámaras de una región |
| `hc_device_list` | Grabadores: nombre, IP, modelo, serial, estado |
| `hc_camera_list` | Cámaras del sistema, paginable |
| `hc_preview_urls` | URLs de video (RTSP / WebSocket / HLS / RTMP) |
| `hc_view_camera` | Genera un player HTML autocontenido y lo abre |
| `hc_video_playback_urls` | URLs de reproducción para una ventana temporal |
| `hc_video_download_status` | Estado de una descarga en curso |
| `hc_preset_list` | Preajustes PTZ de una cámara |
| `hc_snapshot` | Captura estática (devuelve `data: null` si el recurso no existe) |
| `hc_door_list` | Control de acceso: puertas |
| `hc_person_search` | Búsqueda de personas en el histórico |
| `hc_vehicle_search` | Búsqueda de vehículos por matrícula |
| `hc_vehicle_group_list` | Grupos de vehículos |
| `hc_record_server_list` | Servidores de grabación (⚠ ver limitaciones) |
| `hc_event_search` | Histórico de eventos |

**Escritura (6)** — `confirmed: true` + `dry_run` en todas

| Tool | Riesgo |
| --- | --- |
| `hc_ptz_control` | Mueve una cámara. Físico e inmediato |
| `hc_door_control` | Abre una puerta. Seguridad física |
| `hc_alarm_trigger` | Dispara una alarma manual |
| `hc_video_download` | Descarga de video, en 2 pasos |
| `hc_event_subscribe` | Suscribe callbacks de eventos |
| `hc_event_unsubscribe` | Cancela la suscripción |

`HIKCENTRAL_READONLY=1` las desregistra. No es cortesía: el dispatcher también
rechaza una write aunque se invoque directo.

## Video = solo URLs

El MCP **nunca** transporta binario ni hace streaming. `hc_preview_urls` y
`hc_video_playback_urls` devuelven URLs; del transporte se encarga el cliente
(RTSP, VLC, ffplay, un navegador).

`hc_view_camera` genera un player HTML autocontenido (hls.js por CDN, sin
dependencias npm) en un archivo temporal. Es una tool de *lectura*, y sigue
siéndolo aunque lance el navegador: por eso `open: true` exige `confirmed: true`
y, si falta, devuelve la ruta del player con un aviso en vez de abrir nada. El
player **nunca** escribe la autenticación a disco.

## Eventos: el gateway no empuja nada

`hc_event_subscribe` no abre un stream: le dice al gateway que mande eventos a
un endpoint REST, y **`eventDest` debe ser alcanzable desde la red del
gateway**. El MCP no incluye receptor. En LAN, eso significa que el equipo que
corre el MCP tiene que ser visible para el gateway.

Si lo que quieres es consumo unidireccional desde LAN, `hd_event_stream`
(Arming Mode por ISAPI) es el camino correcto.

## Cablear el cliente

```jsonc
// opencode.jsonc — las credenciales NO van aquí: van en el .env de la raíz,
// porque el servicio en background no hereda tu shell.
"hikcentral": {
  "type": "local",
  "command": ["node", "servers/hikcentral-mcp/dist/index.js"],
  "cwd": ".",
  "environment": {
    "HIKCENTRAL_TIMEOUT_MS": "60000",   // gateways on-prem tardan >10s
    // NODE_TLS_REJECT_UNAUTHORIZED: "0",  // solo laboratorio, cert autofirmado
  },
}
```

En Claude Desktop, el equivalente va en `claude_desktop_config.json`:

```jsonc
{
  "mcpServers": {
    "hikcentral": {
      "command": "node",
      "args": ["C:\\ruta\\a\\HikMCP\\servers\\hikcentral-mcp\\dist\\index.js"],
      "env": { "HIKCENTRAL_TIMEOUT_MS": "60000" }
    }
  }
}
```

## Verificación en vivo

```sh
node servers/hikcentral-mcp/scripts/live-verify.mjs
```

Manual, con credenciales reales, nunca en CI. Carga el `.env` de la raíz.

Para una comprobación rápida a mano:

1. `pnpm -r --if-present build`
2. `hc_version` → debe devolver la versión de la plataforma.
3. `hc_camera_list` con `pageSize: 5` → lista recortada y redactada.
4. `hc_ptz_control` con `dry_run: true` → sin tráfico. Luego real con
   `confirmed: true`.

## Limitaciones

**Léete `LIMITACIONES.md` antes de integrar.** Hay restricciones de la
plataforma que no se pueden rodear desde el cliente, entre ellas:

- No hay forma vía OpenAPI de ver el espacio en disco de un NVR con **disco
  local**. `hc_record_server_list` sale vacío en esos equipos. Para eso está
  `hikdevice-mcp`.
- Las fechas solo aceptan `yyyy-MM-ddTHH:mm:ss±HH:MM`: offset numérico, sin
  milisegundos, `Z` rechazada.
- La descarga de video es en 2 pasos, el `downloadID` dura 10 minutos y cada
  llamada cubre como máximo 1 minuto de video.
- `recordType: "1"` (auxiliar) devuelve `code 140` si no está configurado.

Los códigos de error del cliente están en `APENDICE-A.md`.
