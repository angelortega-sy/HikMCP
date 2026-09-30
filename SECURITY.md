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

El guard `pnpm lint` bloquea `.env`, `config.local.json`, `.pem` y `.key`
trackeados. El audit (`HIKCENTRAL_AUDIT_FILE`) ya sale redactado.
