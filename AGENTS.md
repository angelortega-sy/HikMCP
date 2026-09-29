# AGENTS.md — HikMCP

Monorepo previsto: 1 repo, 2 servidores MCP independientes (`servers/hikcentral-mcp/`, `servers/hikpartnerpro-mcp/`) + `packages/shared/` (auth, audit, approval). No unificar en un solo servidor: auth, red y blast-radius son distintos (on-prem vs cloud).

## Fuentes de verdad (leer antes de codificar)
- `doc/Hikcentral/openapi-api.yaml` — 234 endpoints, NO es OpenAPI estándar (claves `group:` + `api:`). Todo `POST` + `HTTPS` + `authenticationMode: "1"`. No trae `servers` ni auth; no usar generadores OAS.
- `doc/HikPartnerPro/include/HPNetSDK.h` — API C nativa Windows `__stdcall`, AK/SK 64 chars, preview/playback/download/voicetalk por callbacks a `HWND`. Solo Windows x64.
- Guías PDF en `doc/` usan fuentes CID sin ToUnicode: no extraer con regex/zlib, usar `pymupdf` (`pip install pymupdf`) o `pdftotext`.
- Auth real no está en el YAML: HikCentral = OpenAPI Gateway + `appKey/appSecret` + `X-CA-Signature` HMAC-SHA256+base64 (ver TPP/branch Hikvision). HPP OpenAPI = `appKey/secretKey` → `accessToken` válido 7 días.

## Reglas de seguridad (videovigilancia — obligatorias)
- Solo lectura por defecto. Toda tool de escritura/acción (`ptz`, `door/doControl`, `download`, `eventSubscription*`, `triggerAlarm`) debe pedir confirmación explícita del usuario antes de ejecutarse y soportar `dry_run`.
- Secretos solo por env/secret-store (`HIKCENTRAL_*`, `HPP_*`). Nunca en prompts, logs ni snapshots. Redactar caras, matrículas y PII en logs.
- HTTPS con verificación de cert, timeout corto, paginación manual (`pageNo/pageSize`), audit-log de cada acción.
- Video = solo URLs: los tools devuelven `url + authentication` (RTSP/WebSocket); el MCP nunca hace streaming binario ni renderiza. Eventos = callback REST (`eventDest`); el host debe exponer el endpoint.

## Convenciones MCP
- Servidores JSON-RPC por stdio (local) y Streamable HTTP (remoto). Mismo servidor vale para OpenCode, Claude Desktop/Code, Cursor: solo cambia el cliente.
- Prefijos de tools: `hc_*` (Central), `hpp_*` (PartnerPro). Fase 1 = solo OpenAPI REST. HPNetSDK (DLL/`HWND`) queda fuera de v1; si se aborda, vía proceso bridge Windows separado, nunca dentro del servidor MCP.
- Ollama local no habla MCP nativo: usarlo vía bridge (OpenCode/LibreChat/mcp-client) para privacidad total (HikCentral on-prem + MCP stdio + LLM local). HPP OpenAPI siempre requiere internet.
