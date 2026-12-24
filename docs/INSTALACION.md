# Instalación

Una sola página para dejar HikMCP en Claude, Cursor, OpenCode, Hermes y el
resto de clientes MCP. El detalle de cada formato vive en `pnpm setup-clients`;
esta página es el orden que evita el fallo de la primera vez.

HikMCP es un servidor local (stdio). El modelo —Claude, un modelo de
OpenRouter, Gemini— solo decide cuándo llamar una tool. No hace falta publicar
nada en un registro ni meter la clave del modelo dentro de este repo.

## Requisitos

- Node >= 22.12 y pnpm 10.34.6 (el campo `packageManager` del repo).
- El cliente ya instalado (Claude Desktop, Cursor, OpenCode, Hermes, …).
- Para Hermes con OpenRouter: Hermes Agent de Nous Research, y
  `OPENROUTER_API_KEY` en el env de Hermes (`hermes config env-path`). Esa
  clave no entra en el `.env` de HikMCP.

## Tres comandos

Desde la raíz del clon:

```sh
pnpm install
pnpm bootstrap
pnpm setup-clients --only claude,cursor,opencode,hermes --profile operator --yes
```

`bootstrap` construye `dist/` (sin eso el cliente arranca un archivo que no
existe), sincroniza el índice de manuales en modo suave y corre `selfcheck`.

`--profile operator` deja el umbrella en solo lectura y publica solo las tools
de diagnóstico (doctores, salud del sitio, bus de eventos). Es el perfil para
Hermes y para cualquier agente que actúe solo. Quien integra y necesita las
143 tools omite `--profile` o pasa `--profile full`.

Otros clientes, misma orden, otros ids:

```sh
pnpm setup-clients --only gemini-cli,codex,claude-code --profile operator --yes
pnpm audit-clients
```

`audit-clients` dice qué archivo lee cada cliente y cuáles son sombras de una
instalación anterior. Sin `--only`, `setup-clients` pregunta en la terminal.

Credenciales, fuera del chat y fuera del JSON del cliente:

```sh
pnpm setup-hikcentral
```

Pregunta HikCentral, Hik-Partner Pro, Hik-Connect, un equipo y los clientes.
ENTER salta el paso. Alternativa: `pnpm setup-secrets` (panel en
`127.0.0.1`) o `pnpm add-device`.

## Instalador y onboarding

Si recibes un ZIP, descomprímelo y ejecuta:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

El instalador comprueba Node y pnpm, instala dependencias, compila `dist/`,
ejecuta `pnpm onboard` y termina con los siguientes pasos. Para incluir el
corpus de manuales (descarga grande) añade `-WithKnowledge`.

En un clon ya existente, el diagnóstico es el mismo comando:

```sh
pnpm onboard              # runtime, build, secretos, clientes, selfcheck y primera salud
pnpm onboard --fix        # además crea .env y compila dist/ si faltan
pnpm onboard --no-health  # no toca la red
```

`onboard` no pide ni imprime credenciales: si falta configuración te dice qué
comando local abre el panel. Si hay credenciales, guarda la primera foto de
salud en `.cache/health/`.

Para preparar el ZIP desde el repo (sin secretos, cache ni builds):

```sh
pnpm pack-portable
```

Queda en `.cache/portable/HikMCP-<version>.zip`.

Desinstalar sin borrar credenciales:

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

Quita la tarea programada y `dist/`/`node_modules/`; conserva `.env`,
`secrets/` y `.cache/`. Añade `-Purge` para borrar también esos tres. Las
entradas `hikvision` de cada cliente no se tocan.

## Qué queda escrito

Una entrada `hikvision` que lanza el umbrella:

`node servers/hik-router-mcp/dist/index.js`

La ruta de Node es absoluta (`process.execPath`), así que no depende del PATH
del cliente. Las credenciales no se copian: la entrada apunta a
`HIKCENTRAL_ENV_FILE`, `HPP_ENV_FILE` y `HIKDEVICE_ENV_FILE` con la ruta
absoluta del `.env` de este clon. Los equipos ISAPI viven en
`secrets/devices/<alias>.env`.

Con `--profile operator` o `--readonly` también quedan:

| Variable | Efecto |
|---|---|
| `HIKROUTER_PROFILE=operator` | el `tools/list` se queda en diagnóstico |
| `HIKROUTER_POLICY=readonly` | el umbrella niega toda escritura |
| `HIKROUTER_POLICY=operator` | permite leer y bloquea las escrituras destructivas |
| `HIKROUTER_POLICY=admin` | permite escribir; cada destructiva exige `approval.reason` |
| `HIKROUTER_READONLY=1` | el umbrella niega toda escritura antes del hijo |
| `HIKCENTRAL_READONLY=1` | el gateway no registra escrituras |
| `HIKDEVICE_READONLY=1` | el equipo no registra escrituras |
| `HPP_READONLY=1` | la nube partner no registra escrituras |
| `HIKCONNECT_READONLY=1` | Hik-Connect no registra escrituras |

Con `HIKROUTER_POLICY=admin` cada tool destructiva anuncia y exige
`approval: { reason, by? }`; el router lo quita antes de llamar al hijo.
`HIKROUTER_OPERATOR` y `HIKROUTER_SESSION` identifican al aprobador en el audit.

El perfil operador incluye, cuando el hijo correspondiente está cargado:
`hik_doctor`, `hik_knowledge_search`, `ev_sources`, `ev_poll`, `ev_recent`,
`ev_incidents`, `ev_incident`, `hc_doctor`, `hc_site_health`,
`hc_event_search`, `hd_doctor`, `hd_device_info`, `hd_channel_status`,
`hd_site_health`, `hd_fleet_health`, `hpp_doctor`, `hpp_whoami`,
`hpp_site_health`, `hkc_doctor`, `hkc_whoami`, `hkc_device_list`,
`hkc_alarm_log`. Una tool fuera de esa lista responde `PROFILE_BLOCKED`
aunque el modelo recuerde el nombre. La lista canónica está en
`servers/hik-router-mcp/src/profile.ts`.

`ev_webhook` no entra en el perfil. El receptor local se enciende aparte, con
`pnpm setup-clients --webhook`, y sigue en loopback.

## Dónde lo guarda cada cliente

| Cliente | Id | Archivo | Reinicio |
|---|---|---|---|
| Claude Desktop | `claude` | Windows clásico: `%APPDATA%\Claude\claude_desktop_config.json`. Windows Store: `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\claude_desktop_config.json`. macOS: `~/Library/Application Support/Claude/`. Linux: `~/.config/Claude/` | Cerrar y abrir Claude |
| Cursor | `cursor` | `~/.cursor/mcp.json`. Si existe `<repo>/.cursor/mcp.json`, ese gana | Settings → MCP → refresh |
| OpenCode | `opencode` | `~/.config/opencode/opencode.json` (el `opencode.jsonc` del repo es el del proyecto) | `opencode service restart` desde la raíz, y reabrir la TUI |
| Hermes | `hermes` | Windows: `%LOCALAPPDATA%\hermes\config.yaml`. El resto: `~/.hermes/config.yaml`. Clave `mcp_servers` | Reiniciar Hermes y `hermes mcp list` |
| Codex CLI | `codex` | `~/.codex/config.toml` | `codex mcp list` |
| Claude Code | `claude-code` | `~/.claude.json` | `claude mcp list` |
| Gemini CLI | `gemini-cli` | Windows: `%APPDATA%\gemini\settings.json`. El resto: `~/.gemini/settings.json` | `/mcp list` |
| VS Code (este repo) | `vscode` | `<repo>/.vscode/mcp.json` | Recargar la ventana |

El mismo comando acepta también `windsurf`, `cline`, `roo`, `droid`, `warp`,
`qwen-code`, `kimi-code-cli`, `kiro-cli`, `mcporter`, `antigravity`,
`antigravity-cli`, `copilot-cli`, `zed`, `amp`, `crush`, `kilo`, `fx`,
`grok-build`, `goose` y el snippet de `copilot`. `pnpm audit-clients` imprime
la ruta real de cada uno.

Hermes, además, recibe `timeout: 180` y `connect_timeout: 90` (segundos). Una
consulta a HikCentral puede pasar de los 120 s por defecto, y el arranque de
los cuatro hijos puede pasar de 60 s en frío.

## Hermes y OpenRouter

OpenRouter elige el modelo. Hermes arranca HikMCP. Son dos piezas distintas y
las dos pueden estar en el mismo `config.yaml`.

1. La clave del modelo va al env de Hermes, no a este repo:

```sh
hermes config env-path
hermes config set model.default <autor>/<modelo>
```

2. HikMCP entra con el comando de arriba (`--only hermes`). El script no toca
   la entrada de OpenRouter.

3. El MCP remoto de OpenRouter (`https://mcp.openrouter.ai/mcp`) lista
   modelos, precios y crédito. Si lo quieres, es otra clave `mcp_servers`,
   añadida a mano:

```yaml
mcp_servers:
  openrouter:
    url: https://mcp.openrouter.ai/mcp
    auth: oauth
```

Esa entrada no ve cámaras ni puertas. HikMCP no la escribe.

4. Hermes publica las tools con prefijo `mcp_<servidor>_`. Con el servidor
   `hikvision`, el modelo ve `mcp_hikvision_hik_doctor` y no `hik_doctor`.
   `hermes mcp list` muestra el nombre real. Un modelo barato de OpenRouter
   se pierde con las 143 tools: por eso el perfil operador.

5. El runtime de Hermes lee `mcp_servers` dentro de `config.yaml`. Un
   `mcp.json` suelto no llega al agente.

## MCP remoto para ChatGPT (demo)

ChatGPT no lanza procesos stdio: necesita una URL HTTPS con Streamable HTTP.
Para una demo desechable, el router puede escuchar en loopback y un túnel
efímero lo publica.

```powershell
$env:HIKROUTER_AUTH = 'none'
$env:HIKROUTER_PROFILE = 'operator'
$env:HIKROUTER_POLICY = 'readonly'
$env:HIKROUTER_INCLUDE = 'hikconnect,hikpartnerpro'
node servers/hik-router-mcp/dist/index.js --http
```

En otra terminal:

```sh
cloudflared tunnel --url http://127.0.0.1:8790
```

En ChatGPT, crea un conector personalizado con la URL pública que imprime
`cloudflared` + `/mcp` y autenticación **None**. Comprueba
`GET http://127.0.0.1:8790/healthz` en la máquina del router (fuera de
loopback `/healthz` es mínimo a propósito: solo `{ok:true, service}`) y
pide `hik_doctor`, `hkc_device_list` o `hpp_site_health`.

Opciones: `HIKROUTER_HTTP_HOST` (default `127.0.0.1`), `HIKROUTER_HTTP_PORT`
(default `8790`) y `HIKROUTER_HTTP_PATH` (default `/mcp`). Un host que no sea
loopback exige `HIKROUTER_HTTP_ALLOW_REMOTE=1`.

**Sin `HIKROUTER_AUTH` el router no arranca en modo `--http`.** `none` es la
salida explícita solo para demo: loopback, túnel temporal, perfil `operator`,
política `readonly` y cierra el túnel al terminar (deja un aviso en el log).
Para uso continuo activa OAuth 2.1:

```powershell
$env:HIKROUTER_AUTH = 'oauth'
$env:HIKROUTER_OAUTH_ISSUER = 'https://TU-TUNEL.trycloudflare.com'
$env:HIKROUTER_OAUTH_PASSWORD = Read-Host 'Clave OAuth (min. 8)'
$env:HIKROUTER_OAUTH_CLIENT_ID = 'hikmcp-demo'
$env:HIKROUTER_OAUTH_REDIRECT_URIS = 'https://chatgpt.com/connector/oauth/...'
$env:HIKROUTER_PROFILE = 'operator'
$env:HIKROUTER_POLICY = 'readonly'
node servers/hik-router-mcp/dist/index.js --http
```

`HIKROUTER_OAUTH_ISSUER` es obligatorio (la URL HTTPS pública, no
`localhost`); sin él el router no arranca. `HIKROUTER_OAUTH_REDIRECT_URIS`
lleva el callback exacto del conector, sin comodines (`'*'` es un error de
configuración). El router publica `/.well-known/oauth-protected-resource`,
`/.well-known/oauth-authorization-server`, `/authorize`, `/token` y `/revoke`;
`/register` (registro dinámico de clientes) responde 403 porque el DCR viene
**apagado** por defecto (la metadata ni lo anuncia). En ChatGPT elige **OAuth**
con cliente definido por el usuario (Client ID `hikmcp-demo`); si la interfaz
pide Client Secret, define también `HIKROUTER_OAUTH_CLIENT_SECRET`. Solo si
durante unas pruebas necesitas DCR, enciéndelo con
`HIKROUTER_OAUTH_ALLOW_DCR=1` y apágalo al terminar. Los clientes DCR se guardan en `.cache/oauth/clients.json`
(`HIKROUTER_OAUTH_CLIENTS_FILE`) y sobreviven al reinicio; los tokens y códigos
no: al reiniciar hay que autorizar otra vez.
El issuer debe ser la URL HTTPS pública, no `localhost`. La página de
autorización se puede dejar abierta hasta 30 minutos
(`HIKROUTER_OAUTH_REQUEST_TTL`, 60..86400 s); si el router se reinicia, el flujo
caduca y hay que empezar de nuevo desde ChatGPT. Si pulsas **Autorizar** dos
veces, el segundo envío devuelve el mismo código en lugar de caducar. Si vienes de una versión sin
persistencia, borra y recrea el conector una vez para que el cliente DCR quede
guardado.

Detrás de un proxy inverso (nginx o Caddy) publica solo la superficie
MCP/OAuth (`/mcp`, `/.well-known/*`, `/authorize`, `/token`, `/register`,
`/revoke`) con TLS y sin publicar `/healthz` (fuera de loopback es mínimo a
propósito). Configura el proxy para reenviar `X-Forwarded-For`; sin eso el
límite por IP del router no distingue clientes. Como el proxy habla con el
router desde `127.0.0.1`, `HIKROUTER_OAUTH_TRUSTED_PROXIES` ya lo incluye por
defecto; si cambias el upstream a otra IP, añádela ahí.

## Windows: limpiar variables viejas

Si el `.env` no cambia nada, gana una variable del usuario en el registro.
Míralas en PowerShell (usuario normal, no administrador):

```powershell
reg query HKCU\Environment | Select-String "HIK|HPP"
```

Si sale algo de una instalación anterior, quítalo y abre una terminal nueva
antes de seguir. `pnpm selfcheck` lo dice como `ENV_SHADOWED` o
`ENV_IN_REGISTRY`.

Copia `.env` y `secrets/` antes de tocarlos: están en `.gitignore` y git no
los recupera.

## Comprobar

```sh
pnpm selfcheck
```

En el cliente, después del reinicio de la tabla:

- Hermes: `hermes mcp list` muestra `hikvision`.
- Claude Code: `claude mcp list`.
- Codex: `codex mcp list`.
- OpenCode: en el log, `mcp connected` para `hikvision`.
- Cualquiera: pide `hik_doctor`. Tiene que responder sin credenciales. Si el
  nombre no existe, prueba el prefijo de Hermes.

`verify ok: N tools` al final de `setup-clients` es el arranque real del
umbrella. Con perfil operador, N es el recorte (los hijos que no están
compilados no aportan las suyas). Con perfil completo, N es el catálogo del
umbrella.

## Si algo sale mal

| Síntoma | Qué hacer |
|---|---|
| La tool no aparece | Reinicia el cliente. En OpenCode, `opencode service restart` desde la raíz. Cerrar la TUI no basta |
| `dist/` no existe o la tool es vieja | `pnpm bootstrap` otra vez. Un build tumba la sesión MCP viva |
| El cliente no lee el archivo que editaste | `pnpm audit-clients`. Claude de la Store no lee `%APPDATA%\Claude`. En Cursor, el `mcp.json` del proyecto pisa al global |
| El `.env` no manda | `pnpm selfcheck` y la sección de Windows de arriba |
| Hermes conecta y el modelo no llama nada | `hermes mcp list` (prefijo `mcp_hikvision_`) y confirma `--profile operator` |
| `PROFILE_BLOCKED` | Esa tool no está en el perfil. Quita `HIKROUTER_PROFILE` o vuelve a correr `setup-clients --profile full` |
| HikCentral lento y la llamada se corta | En Hermes el tope es `timeout` (segundos) de esa entrada. El script deja 180 |

Mover el clon de carpeta obliga a repetir `pnpm setup-clients`: las rutas
quedan absolutas.
