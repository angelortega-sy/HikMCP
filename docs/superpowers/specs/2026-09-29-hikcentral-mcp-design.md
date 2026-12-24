# HikCentral MCP v1 — Design (enfoque A, tools curados)

Fecha: 2026-09-29. Alcance: HikCentral primero, TypeScript/Node, stdio local, lectura + PTZ. Gestor: **pnpm** (no npm).

## 1. Arquitectura + secretos
```
HikMCP/
  servers/hikcentral-mcp/   # 6 tools hc_*, transporte stdio (Streamable HTTP en fase posterior)
  packages/shared/          # signer X-CA-Signature, paginador, audit-log, approval/dry_run
  docs/superpowers/specs/   # este spec
  .env.example              # solo nombres de vars, sin valores
  .gitignore                # .env, .env.*, *.pem, *.key, config.local.json, node_modules/, dist/
```
- Secretos solo vía `process.env`: `HIKCENTRAL_HOST`, `HIKCENTRAL_APPKEY`, `HIKCENTRAL_APPSECRET`, `HIKCENTRAL_USERID`. Validación al arranque sin imprimir valores; redacción de PII (caras, matrículas) en logs.
- Demo local: `.env` ignorado. Compartido/remoto futuro: DPAPI / Windows Credential Manager o vault; nunca fichero plano commiteado.

## 2. Data flow + firma
LLM → MCP stdio → `shared/signer` (HMAC-SHA256+base64 con `appSecret`: `appKey` + timestamp + body) → `POST https://<HOST>/api/...` con `X-CA-Key`, `X-CA-Signature`, `X-CA-Timestamp`, header `userId` → parse `{code:"0", data}` → JSON recortado + audit.
- `hc_ptz_control` exige `confirmed:true`; sin confirmación no se firma ni se envía. Soporta `dry_run:true`.
- Paginación manual (`pageNo/pageSize`, loop hasta `total`). Timeout 10s, TLS verificado. Reintento solo en lectura, nunca en PTZ.

## 3. Tools + errores
- `hc_version` (health Gateway), `hc_camera_list(pageNo,pageSize)`, `hc_preview_urls(cameraIds[])` (devuelve URL+auth RTSP/WebSocket, no stream), `hc_preset_list(cameraId)`, `hc_snapshot(cameraId)`, `hc_ptz_control(cameraId, action, speed, confirmed, dry_run)`.
- Errores: `code!="0"` → mensaje Hikvision + `requestId` sin secretos; fallo firma/hora → "revisar appKey/hora Gateway"; timeout de red explícito; PTZ sin `confirmed` → rechazo local sin llamada.

## 4. Testing + gates (pnpm)
- `vitest`: signer con vectores fijos, parser YAML verifica los 6 paths, paginación mockeada.
- Integración demo manual contra Gateway del usuario: `hc_version` + `hc_camera_list` con `.env` local; PTZ primero `dry_run:true`, luego real con confirmación.
- Gates: `pnpm lint && pnpm typecheck && pnpm test`. Fuente YAML: `doc/Hikcentral/openapi-api.yaml` (formato propietario `group:`/`api:`, no usar generadores OAS). HPNetSDK y HPP quedan fuera de v1.
