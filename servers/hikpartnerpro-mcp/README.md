# hikpartnerpro-mcp

Servidor MCP **solo lectura** para HikPartner Pro (HPP OpenAPI V2.15.500). Expone 8 tools: sitios, equipos, canales, firmware, estado de upgrade, eventos MQ y URL de foto de alarma. **Ninguna tool escribe** — no arma, no desarma, no manda audio, no crea sitios.

## Requisitos

- Node >= 22.12
- Credenciales HPP: en HikPartner Pro, **Site & Device -> My Service -> API Integration**

## Variables de entorno

| Variable | Descripcion |
| --- | --- |
| `HPP_APP_KEY` | AppKey de la integracion (obligatoria) |
| `HPP_APP_SECRET` | SecretKey de la integracion (obligatoria) |

## Configuracion

### OpenCode

```json
{
  "mcp": {
    "hikpartnerpro": {
      "type": "local",
      "command": ["node", "C:\\ruta\\a\\HikMCP\\servers\\hikpartnerpro-mcp\\dist\\index.js"],
      "environment": {
        "HPP_APP_KEY": "...",
        "HPP_APP_SECRET": "..."
      },
      "enabled": true
    }
  }
}
```

### Claude Desktop (Windows)

`%APPDATA%\Claude\claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "hikpartnerpro": {
      "command": "node",
      "args": ["C:\\ruta\\a\\HikMCP\\servers\\hikpartnerpro-mcp\\dist\\index.js"],
      "env": {
        "HPP_APP_KEY": "...",
        "HPP_APP_SECRET": "..."
      }
    }
  }
}
```

## Build

```bash
pnpm install
pnpm --filter @hikmcp/hikpartnerpro-mcp build
```

## Tools

| Tool | Que hace |
| --- | --- |
| `hpp_whoami` | areaDomain del token, validez restante, cuenta |
| `hpp_site_list` | Sitios del partner, paginado (`total`/`returned`/`has_more`) |
| `hpp_device_list` | Equipos, con filtro por `siteID` y `onlineOnly` |
| `hpp_camera_list` | Canales de un grabador por `deviceSerial` (solo los suscritos) |
| `hpp_device_info` | Firmware, categoria, modelo, fecha de alta |
| `hpp_upgrade_state` | Estado y progreso de upgrade de firmware |
| `hpp_events_poll` | Drena la cola MQ y hace el ACK; tope 100 eventos por llamada |
| `hpp_alarm_picture` | URL de la foto de evidencia (**puede ir cifrada**) |

## Seguridad

- Solo lectura. Ningun endpoint de escritura se expone.
- El token (7 dias de validez) nunca aparece en logs, en la salida de las tools ni en los errores.
- `hpp_events_poll` hace el ACK del lote siempre; si falla, devuelve `duplicate_risk: true` en vez de tragarselo.
- Audit-log JSON por llamada a **stderr** (stdout queda limpio para el protocolo MCP).
- `.env` con credenciales nunca se commitea.

## Verificacion live (manual, fuera de la suite)

```bash
node servers/hikpartnerpro-mcp/scripts/live-verify.mjs
```

Imprime los resultados con seriales enmascarados. Requiere credenciales reales en el entorno.

## TLS

Se verifica el certificado por defecto. En demos con certificado autofirmado hace falta `NODE_TLS_REJECT_UNAUTHORIZED=0` **solo para esa sesion** — no lo pongas en produccion.
