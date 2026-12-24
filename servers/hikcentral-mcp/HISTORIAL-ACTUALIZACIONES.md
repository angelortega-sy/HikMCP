# HISTORIAL-ACTUALIZACIONES — hikcentral-mcp

## 2026-09-29 — Endurecimiento Fase A
- `HIKCENTRAL_READONLY=1`: las tools write no se registran y `runTool` las rechaza (defensa en profundidad). Test-puerta en `test/index.test.ts`.
- `HIKCENTRAL_CA_FILE`: fail-fast si el PEM no existe o si falta `NODE_EXTRA_CA_CERTS` (verificado: Node solo lee el bundle al arrancar, no sirve setearlo en runtime).
- `HIKCENTRAL_AUDIT_FILE` (o `MCP_AUDIT_FILE`): el audit-trail además se anexa a archivo, con PII redactada.
- `HIKCENTRAL_TIMEOUT_MS`: timeout configurable (default 10000; el script live usa 60000).
- `TOOL_DEFS` como única fuente de verdad de tools expuestas + flags write.

## 2026-09-29 — Verificación viva inicial
- 6 tools Fase 1 verificadas contra HikCentral Professional V3.1.0.0 local: `hc_version`, `hc_camera_list` (16 cámaras, paginación real), `hc_preview_urls`, `hc_preset_list`, `hc_snapshot`, `hc_ptz_control` (dry_run, cero tráfico).
- Hallazgos: cert autofirmado `CN=SYS-Service`, respuestas de 12–16s, firma exige `Content-Type: application/json;charset=UTF-8` exacto (si no → code 68).
