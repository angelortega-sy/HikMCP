# hikpartnerpro-mcp

Servidor MCP para HikPartner Pro (HPP OpenAPI V2.15.500).
Expone 18 tools (incluida `hpp_api_call`, la passthrough a las 60 rutas documentadas): sitios, equipos, canales, firmware, estado de upgrade, eventos
MQ, URL de foto de alarma, alta de un equipo, salud agregada del parque, armado,
webhook push e ISAPI transparente a equipos remotos. Escriben 4
(`hpp_device_add`, `hpp_defence_set`, `hpp_webhook_save`,
`hpp_isapi_passthrough`), todas con doble gate (`confirmed` + `dry_run`).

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
| `HPP_READONLY` | `1` desregistra las 3 tools que escriben en la cuenta cloud (`hpp_device_add`, `hpp_defence_set`, `hpp_webhook_save`) y limita `hpp_isapi_passthrough` a `GET`. Acepta `1`/`true`/`yes` |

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
| `hpp_doctor` | **sin nube ni credenciales.** Por qué no conecta este server: variables declaradas pero vacías, si falta el `appKey`, si estás poniendo `HPP_TIMEOUT_MS` u otras `HPP_*` que son **constantes** (se ignoran y dan falsa confianza), y si `HPP_READONLY=1` está ocultando las 3 escrituras y dejando el passthrough en solo `GET`. `probe:true` pide un token de verdad, lo que detecta un `appKey` de otra región (se ve como datos vacíos, no como error) y una clave revocada. Cada hallazgo trae su `fix`. Nunca imprime un valor de secreto |
| `hpp_device_add` | **WRITE**: da de alta un equipo en un sitio por `deviceSerial` + `validateCode` (los de la etiqueta). Exige `confirmed:true` y por defecto corre en `dry_run` |
| `hpp_site_health` | Salud del parque **agregada desde `device/list`** (online/offline/unknown por sitio). El endpoint `site/health/report` fue eliminado en la guía V2.15.500 |
| `hpp_defence_get` | Modo de armado actual (`DEVICE_DEFENCE`/`MUTE_DEFENCE`/`DISARM`) de uno o varios equipos |
| `hpp_defence_set` | **WRITE**: arma, arma en silencio o desarma equipos. Exige `confirmed:true`, `dry_run` por defecto |
| `hpp_webhook_query` | Config actual del push webhook. **Incompatible con el poll MQ en la misma AppKey**: solo uno recibe eventos |
| `hpp_webhook_save` | **WRITE**: guarda el push webhook (una config por cuenta, solo https). Exige `confirmed:true`, `dry_run` por defecto; activarlo corta `hpp_events_poll` |
| `hpp_isapi_passthrough` | ISAPI crudo a un equipo remoto por cloud (`GET` directo; `PUT`/`POST`/`DELETE` con `confirmed` + `dry_run`). Handoff para `hd_*` donde no hay red local |

## Seguridad

- Solo lectura **por defecto**. Escriben `hpp_device_add`, `hpp_defence_set`,
  `hpp_webhook_save` y `hpp_isapi_passthrough` (solo `PUT`/`POST`/`DELETE`),
  detrás de un doble gate: `confirmed: true` más `dry_run` (que por defecto es
  `true` y devuelve el cuerpo exacto sin enviarlo). No crea ni borra sitios.
- `HPP_READONLY=1` es el gate duro, y funciona aunque el server arranque sin
  credenciales: no registra las 3 tools que escriben (no aparecen en
  `tools/list`, así que un agente ni puede reintentarlas) y `runTool` las rechaza
  igual, por si alguien las invoca por nombre. `hpp_isapi_passthrough` se queda
  registrada pero **solo `GET`**: es el handoff de lectura hacia `hd_*` y quitarlo
  dejaría al cliente sin forma de consultar un equipo remoto. Con `PUT`/`POST`/
  `DELETE` es ISAPI crudo contra el grabador (disco, firmware, lo que sea), o sea
  más superficie que todo el catálogo curado de `hd_*` junto.
- `hpp_webhook_save` no expone `signSecret`: si se omite, la nube usa el SK.
  Un secreto no viaja por chat ni por args.
- `hpp_isapi_passthrough` no acepta usuario/password (operar un AX Pro con
  usuario pediría password por chat). El serial viaja en el header
  `X-Devserial`, nunca en el body.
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
