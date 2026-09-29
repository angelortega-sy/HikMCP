# HikMCP

Servidores MCP para operar Hikvision con agentes de IA — con seguridad de nivel integrador, no scripts sueltos.

| Servidor | Plataforma | Tools | Estado |
| -------- | ---------- | ----- | ------ |
| `servers/hikcentral-mcp` | HikCentral Professional (on-prem) | 6 (`hc_*`) | Verificado en vivo contra V3.1.0.0 |
| `servers/hikpartnerpro-mcp` | Hik-Partner Pro (cloud) | 8 (`hpp_*`) | Verificado en vivo contra gateway real |
| `packages/shared` | Auth, paginación, audit, redacción PII | — | 41 tests |

## Modelo de seguridad

- **Solo lectura por defecto**: `HIKCENTRAL_READONLY=1` elimina las tools de escritura del servidor.
- Toda escritura exige **confirmación explícita** (`confirmed:true`) y soporta **`dry_run`**.
- Secretos solo por variables de entorno. El audit-trail redacta PII y puede anexarse a archivo (`HIKCENTRAL_AUDIT_FILE`).
- Video = solo URLs (RTSP/WebSocket). El MCP nunca transporta binario.
- Detalle por servidor: `servers/hikcentral-mcp/README.md`, `servers/hikpartnerpro-mcp/README.md`. Códigos de error: `servers/hikcentral-mcp/APENDICE-A.md`.

## Uso rápido

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test
```

Configura tu `.env` (jamás se commitea; ver `scripts/check-no-secrets.mjs`):

```sh
HIKCENTRAL_HOST=https://tu-servidor
HIKCENTRAL_APPKEY=...
HIKCENTRAL_APPSECRET=...
HIKCENTRAL_READONLY=1        # recomendado para terceros
HIKCENTRAL_TIMEOUT_MS=60000  # gateways on-prem lentos
HIKCENTRAL_CA_FILE=/ruta/ca.pem  # + NODE_EXTRA_CA_CERTS al mismo PEM
```

## Documentación relacionada

- Plan de endurecimiento: `docs/superpowers/plans/hikcentral-hardening.md`
- Docs de referencia (SYSCOM): https://github.com/SYSCOM-Labs/API-DOCS
