# Seguridad — HikMCP

Videovigilancia: estos servidores tocan cámaras, grabadores y credenciales.
Si encuentras una vulnerabilidad, **no abras un issue público**.

## Reportar

Escribe a los mantenedores del repositorio con:

- descripción del problema y qué servidor afecta (`hikcentral-mcp`, `hikdevice-mcp`, `hikpartnerpro-mcp`, `shared`)
- pasos mínimos para reproducirlo (sin credenciales reales)
- impacto estimado (lectura de secretos, ejecución no autorizada, PII expuesta)

Recibirás acuse y una estimación de plazo. Publica el detalle solo después
de que exista una versión con el arreglo.

## Lo que nunca debe salir del laboratorio

- Contenido de `.env`, `secrets/*.env` o `config.local.json`
- Valores de `HIKCENTRAL_CA_FILE`, tokens HPP, usuarios/claves ISAPI
- Caras, matrículas o cualquier PII capturada por cámaras
- El `authentication` del player HLS (`hc_view_camera`) — nunca va a disco

El guard `pnpm lint` bloquea `.env`, `secrets/*.env`, `config.local.json`,
`.pem` y `.key` trackeados. El audit (`HIKCENTRAL_AUDIT_FILE`) ya sale
redactado: además de claves, tokens y `authorization`, tapa la
`authentication` de streaming y el `validateCode` de HPP. La salida de la tool
sí conserva `authentication`, porque `hc_video_download` la necesita como
entrada; los `dry_run` muestran `***` en lugar de contraseñas y `validateCode`.

## Modelo de amenaza de las passthrough

`hc_api_call`, `hpp_api_call` y `hd_isapi_call` dan al agente toda la API, así
que una inyección de prompt alcanza más que con las tools curadas. Controles:

- **Rutas cerradas.** hc y hpp solo aceptan rutas del catálogo versionado
  (`packages/shared/src/catalog/`). hd exige `ISAPI/...` y rechaza `..`,
  `%2e`/`%2f`, barras invertidas, `#` y esquemas.
- **Denylist fija en ISAPI**, aunque haya `confirmed:true`: formateo de disco,
  factory reset, firmware, reboot (usa `hd_reboot`), activación, usuarios y
  export/import de configuración. La cola MQ de HPP queda en `hpp_events_poll`.
- **Escrituras** = `confirmed:true` + `dry_run` (por defecto `true`) + rechazo
  con `*_READONLY=1`. La clasificación lectura/escritura del catálogo es
  heurística por nombre: ante la duda clasifica como escritura.
- **Respuestas acotadas** a 60 000 caracteres (`truncated:true`).

Recomendación para terceros: los tres `*_READONLY=1` puestos. Así las
passthrough se quedan en lectura.

## Superficies de red locales

- `hc_view_camera` sirve el player en `127.0.0.1`, puerto aleatorio, con un
  token que vale **para una sola petición** (la segunda da 404) y se apaga
  solo.
- `hc_video_download_status save:true` solo sigue una `url` cuyo host sea el
  del gateway (`HIKCENTRAL_HOST`), con tope de 200 MB y 120 s, y escribe en
  `.cache/hikmcp/videos/` (git-ignored) con el `downloadID` saneado como nombre.
- `pnpm listen-events` y `hd_event_watch` escuchan en **`0.0.0.0`** porque el
  NVR tiene que alcanzarlos. **No tienen autenticación** (ISAPI no firma el
  push): cualquiera en la LAN puede inyectar eventos falsos. Úsalos en una red
  de confianza, el tiempo justo, y no les des otra IP que la de la LAN del
  laboratorio.
- `NODE_TLS_REJECT_UNAUTHORIZED=0` ya no viene en `opencode.jsonc`. Si un
  gateway de laboratorio tiene certificado autofirmado, ponlo en tu `.env`
  local (lo marca `selfcheck` como `TLS_DISABLED`), o mejor, usa
  `HIKCENTRAL_CA_FILE` + `NODE_EXTRA_CA_CERTS`.
