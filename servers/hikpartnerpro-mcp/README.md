# hikpartnerpro-mcp

Servidor MCP para HikPartner Pro (HPP OpenAPI V2.15.500).
Expone 10 tools: sitios, equipos, canales, firmware, estado de upgrade, eventos
MQ, URL de foto de alarma y el alta de un equipo en un sitio. La única tool que
escribe es `hpp_device_add`, con doble gate (`confirmed` + `dry_run`).

Es el único server que necesita **internet**: habla con la nube de Hik-Partner,
no con tu red local.

## Requisitos

- Node >= 22.12
- Credenciales HPP: en HikPartner Pro, **Site & Device → My Service → API
  Integration** (`appKey` + `secretKey`)

## Variables de entorno

| Variable | Descripción |
| --- | --- |
| `HPP_APP_KEY` | AppKey de la integración (obligatoria) |
| `HPP_APP_SECRET` | SecretKey de la integración (obligatoria) |
| `HPP_ENV_FILE` | otro `.env` en vez del de la raíz (opcional) |

El `accessToken` que se obtiene con ellas dura **7 días** y se refresca solo
(margen de 24 h). El host del token está fijo en `https://api.hik-partner.com`;
el resto de hosts se resuelven del `areaDomain` que devuelve la respuesta, y
nunca están hardcodeados.

## Configuración

### OpenCode

```jsonc
{
  "mcp": {
    "hikpartnerpro": {
      "type": "local",
      "command": ["node", "C:\\ruta\\a\\HikMCP\\servers\\hikpartnerpro-mcp\\dist\\index.js"],
      "cwd": ".",
      "enabled": true
    }
  }
}
```

### Claude Desktop (Windows)

`%APPDATA%\Claude\claude_desktop_config.json`:

```jsonc
{
  "mcpServers": {
    "hikpartnerpro": {
      "command": "node",
      "args": ["C:\\ruta\\a\\HikMCP\\servers\\hikpartnerpro-mcp\\dist\\index.js"]
    }
  }
}
```

Las credenciales **no van en ninguno de los dos**. Estos archivos de config se
commitean (en este repo, `opencode.jsonc` está versionado), así que ponlas en
un `.env` git-ignored en la raíz; el server las lee de ahí y el ambiente real
siempre gana sobre el archivo.

## Build

```sh
pnpm install
pnpm --filter @hikmcp/hikpartnerpro-mcp build
```

## Tools

| Tool | Qué hace |
| --- | --- |
| `hpp_whoami` | `areaDomain` del token, validez restante (`validity_ms` + `validity_days`) |
| `hpp_site_list` | Sitios del partner, paginado (`total` / `returned` / `has_more`) |
| `hpp_device_list` | Equipos, con filtro por `siteID` y `onlineOnly` |
| `hpp_camera_list` | Canales de un grabador por `deviceSerial` (solo los suscritos) |
| `hpp_device_info` | Firmware, categoría, modelo, fecha de alta |
| `hpp_upgrade_state` | Estado y progreso del upgrade de firmware |
| `hpp_events_poll` | Drena la cola MQ y hace el ACK; tope 100 eventos por llamada |
| `hpp_alarm_picture` | URL de la foto de evidencia (**puede ir cifrada**) |
| `hpp_knowledge_search` | busca en el corpus local de manuales de HPP (`.knowledge/raw`). **No toca la nube ni pide credenciales** |
| `hpp_device_add` | **WRITE**: da de alta un equipo en un sitio por `deviceSerial` + `validateCode` (los de la etiqueta). Exige `confirmed:true` y por defecto corre en `dry_run` |

## Seguridad

- Solo lectura **por defecto**. La única escritura es `hpp_device_add`, y va
  detrás de un doble gate: `confirmed: true` más `dry_run` (que por defecto es
  `true` y devuelve el cuerpo exacto sin enviarlo). No arma, no desarma, no
  manda audio, no crea ni borra sitios.
- El token nunca aparece en logs, en la salida de las tools ni en los errores.
- `hpp_events_poll` hace el ACK del lote siempre; si el ACK falla devuelve
  `duplicate_risk: true` en vez de tragárselo. Es preferible que el agente sepa
  que puede recibir duplicados a que se pierdan eventos en silencio.
- Audit-log JSON por llamada a **stderr** (stdout queda limpio para el protocolo
  MCP).
- El `.env` con credenciales nunca se commitea; `scripts/check-no-secrets.mjs`
  bloquea eso en CI.

## Verificación en vivo (manual, fuera de la suite)

```sh
node servers/hikpartnerpro-mcp/scripts/live-verify.mjs
```

Imprime los resultados con seriales enmascarados. Requiere credenciales reales
en el entorno. **Nunca en CI.**

## Trampas verificadas contra un gateway real

- El header es **`Authorization: Bearer {token}`**, no `Token:`.
- `Content-Type: application/json;charset=UTF-8`.
- `errorCode` es **string** (`"0"` = éxito), no número.
- `device/camera/list` devuelve un **array plano** (no `{total, rows}`) y pide
  `deviceSerial` en el body, no `serialNo`. El serial del equipo es
  `deviceSerial`.
- `mq/subscribe` exige `subType` + `subMode`, y se cierra con `mq/subscribe` +
  `subType: 0`. **No existe** `/v1/mq/unsubscribe`.
- Paginación: `pageSize` por defecto 50, máximo 500, tope de 50 páginas.

## Ver también

- `../../AGENTS.md` — el contrato verificado, para quien programe aquí.
- `../../README.md` — los tres servidores y por qué están separados.
