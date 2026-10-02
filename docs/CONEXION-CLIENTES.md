# Conectar los MCP a OpenCode y Claude Desktop (Windows)

Guía de cableado para una persona que instala desde cero. Sin secretos:
aquí solo hay nombres de variables, rutas y comandos. Los valores viven en
el `.env` de la raíz y en `secrets/*.env`, que nunca se commitean.

## 0. Antes de cablear nada

```powershell
cd C:\Users\angel\Documents\HikMCP
pnpm install                    # Node >= 22.12
pnpm bootstrap                  # build (el cliente corre dist/, no src/) + selfcheck
pnpm verify-registration        # debe decir 27 hikcentral, 26 hikdevice, 17 hikpartnerpro
```

Si `verify-registration` da 26/16/9, los binarios están sanos y el problema
es del cliente (sesión, cwd o archivo de config), no del código. No toques
`src/` todavía.

## 1. OpenCode

El `opencode.jsonc` de la raíz ya trae los tres servers. Puntos que muerden:

1. **Abrir desde la raíz del repo.** El proyecto solo carga cuando el
   `directory` de la sesión es `C:\Users\angel\Documents\HikMCP`. Si abres
   OpenCode desde `C:\Users\angel`, los HikMCP no existen en esa sesión.
2. **Credenciales fuera del JSON.** El servicio en background no hereda tu
   shell: las referencias `{env:VAR}` no funcionan. Cada server lee el `.env`
   y `secrets/` solo. En el JSON solo van tunables (`HIKCENTRAL_TIMEOUT_MS`,
   `NODE_TLS_REJECT_UNAUTHORIZED` para laboratorio).
3. **Tras cada `build`, restart.** Recompilar con la sesión viva tumba los
   servers y OpenCode no los reconecta solo. Esperar no arregla nada:

```powershell
cd C:\Users\angel\Documents\HikMCP
opencode service restart
opencode service status
# cerrar la TUI y reabrirla desde esta carpeta
```

4. **Comprobar.** En `~/.local/share/opencode/log/opencode.log` debe salir
   un `mcp connected` por server con su conteo (26/16/9):

```powershell
Select-String -Path $HOME/.local/share/opencode/log/opencode.log `
  -Pattern "mcp (connected|connect failed)" | Select-Object -Last 10
```

5. **El `playwright` roto.** Si tu config global tiene
   `"command": ["npx"]` sin argumentos, cada arranque deja un
   `mcp connect failed ... Request timed out` de 30 s que tapa lo demás.
   Quítalo o ponle su paquete y args completos.

Síntomas típicos:

| Ves | Es |
| --- | --- |
| `hikcentral Connection closed` y `verify-registration` da ok | sesión vieja / cwd mal — restart desde la raíz |
| `hikcentral tools=24` en vez de 26 | catálogo cacheado de antes de las tools nuevas — rebuild + restart |
| `hikdevice tools=21` en vez de 25 | ídem, o un perfil con `HIKDEVICE_READONLY=1` (desregistra `hd_event_subscribe`) |
| Faltan tools que sí están en el repo | revisa `*_READONLY` en el `.env` que carga el cliente: el gate esconde las escrituras del `tools/list` a propósito |
| Solo conecta `hikdevice` | lo mismo: los otros dos se cayeron en un rebuild y no reintentaron |

## 2. Claude Desktop

Los MCP locales funcionan en **cuenta gratuita**. Cowork / conectores
remotos son otro tema y sí piden plan; esto no.

### 2.1 Qué archivo lee tu Claude

Hay dos sabores en Windows y leen archivos distintos:

| Instalador | Archivo real |
| --- | --- |
| Clásico (.exe) | `%APPDATA%\Claude\claude_desktop_config.json` |
| Microsoft Store | `C:\Users\<tu>\AppData\Local\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\claude_desktop_config.json` |

No adivines cuál tienes. El propio log lo dice:

```powershell
Select-String -Path "$env:LOCALAPPDATA\Claude\logs\main.log" `
  -Pattern "Reading claude_desktop_config.json" | Select-Object -Last 2
```

El caso real visto 2026-09-30: el archivo de `%APPDATA%` estaba perfecto
(3 servers, JSON válido) pero la UI decía "No se han agregado servidores"
y `mcp.log` estaba vacío — porque el Claude Store leía el otro archivo,
que no tenía `mcpServers`.

### 2.2 Contenido (los tres servers)

Rutas absolutas y `*_ENV_FILE` absolutos. Sin secretos dentro:

```json
{
  "mcpServers": {
    "hikcentral": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\angel\\Documents\\HikMCP\\servers\\hikcentral-mcp\\dist\\index.js"],
      "env": {
        "HIKCENTRAL_ENV_FILE": "C:\\Users\\angel\\Documents\\HikMCP\\.env",
        "HIKDEVICE_ENV_FILE": "C:\\Users\\angel\\Documents\\HikMCP\\.env",
        "HPP_ENV_FILE": "C:\\Users\\angel\\Documents\\HikMCP\\.env",
        "HIKDEVICE_SECRET_DIR": "C:\\Users\\angel\\Documents\\HikMCP\\secrets",
        "NODE_TLS_REJECT_UNAUTHORIZED": "0"
      }
    },
    "hikdevice": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\angel\\Documents\\HikMCP\\servers\\hikdevice-mcp\\dist\\index.js"],
      "env": {
        "HIKCENTRAL_ENV_FILE": "C:\\Users\\angel\\Documents\\HikMCP\\.env",
        "HIKDEVICE_ENV_FILE": "C:\\Users\\angel\\Documents\\HikMCP\\.env",
        "HPP_ENV_FILE": "C:\\Users\\angel\\Documents\\HikMCP\\.env",
        "HIKDEVICE_SECRET_DIR": "C:\\Users\\angel\\Documents\\HikMCP\\secrets"
      }
    },
    "hikpartnerpro": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\angel\\Documents\\HikMCP\\servers\\hikpartnerpro-mcp\\dist\\index.js"],
      "env": {
        "HIKCENTRAL_ENV_FILE": "C:\\Users\\angel\\Documents\\HikMCP\\.env",
        "HIKDEVICE_ENV_FILE": "C:\\Users\\angel\\Documents\\HikMCP\\.env",
        "HPP_ENV_FILE": "C:\\Users\\angel\\Documents\\HikMCP\\.env",
        "HIKDEVICE_SECRET_DIR": "C:\\Users\\angel\\Documents\\HikMCP\\secrets"
      }
    }
  }
}
```

Solo `hikcentral` lleva `NODE_TLS_REJECT_UNAUTHORIZED=0`, y solo porque el
gateway del laboratorio usa cert autofirmado. En producción se quita y se
usa `HIKCENTRAL_CA_FILE` + `NODE_EXTRA_CA_CERTS` al mismo PEM.

**No hace falta `cwd`.** Claude Desktop arranca el server con su propio
directorio de trabajo, y aun así las tres tools de búsqueda en manuales
(`hc_` / `hd_` / `hpp_knowledge_search`) encuentran el corpus: lo descubren
subiendo desde el `cwd` y, si no aparece, desde la ruta del propio módulo.
Si lo mueves a un sitio raro, el escape es `HIKMCP_KNOWLEDGE_DIR` apuntando a la
carpeta que contiene `manifest.json`. Si las tools de búsqueda responden con un
aviso en vez de una cita, ese aviso ahora dice **qué ruta** se miró.

Si tu archivo real ya tiene otras claves (`preferences`, etc.), no lo
sobrescribas: fusiona solo `mcpServers` (con respaldo):

```powershell
$src = "$env:APPDATA\Claude\claude_desktop_config.json"
$dst = "C:\Users\angel\AppData\Local\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\claude_desktop_config.json"
Copy-Item $dst "$dst.bak" -Force
$s = Get-Content $src -Raw | ConvertFrom-Json
$d = Get-Content $dst -Raw | ConvertFrom-Json
$d | Add-Member -NotePropertyName mcpServers -NotePropertyValue $s.mcpServers -Force
$d | ConvertTo-Json -Depth 10 | Set-Content $dst -Encoding utf8
(Get-Content $dst -Raw | ConvertFrom-Json).mcpServers.PSObject.Properties.Name -join ","
# debe imprimir: hikcentral,hikdevice,hikpartnerpro
```

O más simple: pulsa **Editar configuración** en la pantalla de MCP de
Claude (ese botón abre el archivo real, sea cual sea tu sabor) y pega ahí
el bloque `mcpServers`.

### 2.3 Recargar y comprobar

Claude solo lee el archivo al arrancar. Cerrar la ventana no basta:

1. Salir desde la bandeja (clic derecho → Quit), confirmar que no queda
   proceso `Claude` en el Administrador de tareas.
2. Reabrir Claude Desktop.
3. Ir a la pantalla de `Servidores MCP locales`: deben salir los tres, con
   `hikcentral En ejecución`.
4. En un chat nuevo, el icono de herramientas debe ofrecer `hc_*`, `hd_*`,
   `hpp_*`.

Logs si algo falla: `%LOCALAPPDATA%\Claude\logs\main.log` (arranque y qué
archivo leyó) y `%LOCALAPPDATA%\Claude\logs\mcp.log` (intentos de spawn).
Ojo: `%APPDATA%\Claude\logs` no existe en la versión Store; el bueno es el
de `LOCALAPPDATA`.

## 3. Cursor

**Abriendo el repo en Cursor no hay que configurar nada:** `.cursor/mcp.json`
(commiteado, sin credenciales) ya declara `hikcentral`, `hikdevice` y
`hikpartnerpro` con rutas `${workspaceFolder}`, y cada server lee `.env` y
`secrets/` del repo. Solo hace falta `pnpm bootstrap` antes (sin `dist/` no
arrancan) y activar los tres en **Settings → MCP**.

Para usarlos desde otro proyecto, Cursor acepta el mismo bloque `mcpServers`
de Claude Desktop, así que el contenido de la sección 2.2 se copia tal cual en
el archivo global:

| Sistema | Archivo |
| --- | --- |
| Windows | `%USERPROFILE%\.cursor\mcp.json` |
| macOS / Linux | `~/.cursor/mcp.json` |

Recarga con **Ctrl/Cmd+Shift+P → "MCP: Reload"** o reiniciando Cursor. No hay
botón de per-server restart: si una tool no aparece tras un rebuild, recargar
 Cursor entero.

## 4. ChatGPT y otros clientes de nube

**No se puede.** Los tres servidores son MCP por **stdio** (los lanza el cliente
como proceso local). ChatGPT Custom Connectors exige un endpoint **HTTPS
remoto** con OAuth 2.1, que es otra categoría de producto.

El repo no trae bridge a propósito, y la razón no es técnica: exponer
`hd_*` a internet significa poner credenciales de administrador de un grabador
—con SMART test, reinicio y edición de canales— detrás de un endpoint web
alcanzable por un modelo en la nube. Eso es otro orden de magnitud que un
proceso local que nadie más ve.

Si algún día hace falta, el orden sensato sería: bridge de solo lectura
(`*_READONLY=1` en los tres, y `hpp_isapi_passthrough` excluido del
allowlist), OAuth, y por encima de todo un allowlist de tools. Ese allowlist
todavía no existe en el repo.

## 5. Orden de diagnóstico (todos los clientes)

1. `pnpm verify-registration` → 27 hikcentral, 26 hikdevice, 17 hikpartnerpro:
   binarios sanos, sigue al paso 2. Si falla: `pnpm -r --if-present build` y
   repite.
2. `pnpm selfcheck` → 0 errores: config sana. Los warnings
   `HC_READWRITE` / `HD_READWRITE` / `HPP_READWRITE` son esperables en
   laboratorio; `HD_NO_PROFILE_LIST` se quita fijando `HIKDEVICE_PROFILES`.
3. Recién entonces mira el cliente: cwd (OpenCode) o archivo real (Claude,
   Cursor), restart/Quit, y sus logs. El 90 % de los "no conecta" muere aquí.
4. Si las tools conectan pero faltan escrituras, casi siempre es
   `*_READONLY=1` en el `.env` que carga el cliente, no un fallo.

## 6. Ver una cámara en el navegador (HLS, RTSP y el resto)

Dos tools, y la diferencia importa:

| Tool | `protocol` por defecto | Devuelve |
|---|---|---|
| `hc_view_camera` | **`hls`** | El player, listo para el navegador |
| `hc_preview_urls` | **`rtsp`** | La URL y la autenticación crudas |

Por eso «dame el stream» suele devolver un `rtsp://…`: es el default de
`hc_preview_urls`, no un capricho del modelo. **Ningún navegador reproduce
RTSP** (no se puede poner en un `<video>`). Para verlo en el navegador hay que
pedir `protocol: "hls"`, que es lo que hace `hc_view_camera` sola.

### Cómo se sirve el player

`hc_view_camera` devuelve **dos** cosas:

- `playerUrl` — la página servida desde un listener **efímero en `127.0.0.1`**
  (puerto aleatorio, token de un solo uso, se apaga sola a los 15 min). Es la
  que hay que abrir.
- `playerFile` — copia en disco (`%TEMP%/hikmcp-players`), respaldo.

El motivo de servirla: una página abierta como `file://` **no puede** pedir la
playlist en Chrome, Edge ni Firefox (hls.js la carga por XHR y el origen
`file://` está bloqueado), así que la cámara parecía caída justo en los
navegadores que necesitan hls.js. Safari reproducía HLS nativo y por eso no
tenía el problema. Con `open: true, confirmed: true` se lanza el navegador ya
apuntando a la URL servida.

### Qué abre cada protocolo

| Protocolo | ¿Navegador? | Con qué abrirlo |
|---|---|---|
| `hls` | **Sí** | Safari nativo; Chrome/Edge/Firefox con hls.js (lo pone el player); VLC |
| `rtsp` | No | VLC · VSPlayer (Hikvision) · ffmpeg · go2rtc/MediaMTX |
| `rtmp` | No | VLC · ffmpeg |
| `websocket` | No | El cliente de HikCentral (`ws://…:559` es propietario, **no** es WebRTC) |

Cada respuesta de `hc_preview_urls` y `hc_view_camera` trae `browser`,
`opens_with` y `advice`, así que no hay que adivinar. Para un navegador, pide
HLS; para un reproductor nativo, RTSP.

### Tres hechos medidos (2026-10-01, cámara 193)

- **El media server de HikCentral sí manda CORS.** Playlist, `hik-init.mp4` y
  los segmentos `seghik-N.m4s` responden con
  `access-control-allow-origin: *`. **No hace falta proxy inverso** ni montar
  nada por delante; si algún día desaparece, ahí sí tocaría proxy.
- **La playlist es una ventana deslizante que caduca en segundos.** Los
  segmentos son relativos y el mismo `seghik-2.m4s` da 200 al leerlo y 404 un
  par de segundos después. Nunca se cachea ni se reutiliza una URL: se pide
  fresca justo antes de reproducir (las tools ya lo hacen en cada llamada).
- **Mixed content solo si tú sirves la página por `https`.** Nuestro player va
  por `http://127.0.0.1`, así que playlist y stream son los dos `http` y el
  navegador no bloquea nada. Si incrustas el stream en una web tuya con HTTPS,
  ahí sí habría bloqueo y tocaría proxy HTTPS.

La IP del stream es privada (`192.168.10.x`): solo se ve desde dentro de esa
red o por VPN. Correcto y esperado, no es un fallo.

### Si quieres WebRTC de verdad (latencia < 1 s)

Fuera del MCP, a propósito: el proyecto entrega **URLs**, nunca transporta
binario. La receta es levantar `go2rtc` (un binario, el que usa Home Assistant)
o `MediaMTX`, darle como origen el RTSP que ya te da `hc_preview_urls`, y abrir
su salida WebRTC en el navegador. Ganas ~0,3–1 s frente al ~1–3 s del HLS con
segmentos fMP4 de 0,35 s. Dentro de la LAN no hace falta TURN.

## 7. Eventos del grabador: poll (Arming) o push (Listening)

El equipo puede contarte las alarmas de dos maneras, y no son intercambiables:

| | Arming Mode (poll) | Listening Mode (push) |
|---|---|---|
| Quién inicia | tu cliente MCP pide el stream | el grabador sube el evento solo |
| Herramienta | `hd_event_stream` | `hd_event_http_hosts` / `hd_event_http_set` / `hd_event_http_test` |
| Alcance que exige | ninguno: funciona en LAN aunque no seas alcanzable | **el NVR tiene que alcanzarte** (IP de LAN o VPN) |
| Duración | una ventana (`budgetMs`, máx. 30 s) y vuelve | continuo hasta que borres el listening server |

**La trampa que hay que entender antes de tocar nada**: en push es el *equipo*
quien hace el `POST`, así que **`127.0.0.1` no vale como receptor** — el NVR
apunta a su propia loopback. Hay que darle la IP de tu máquina en la LAN (o por
VPN). En poll no existe ese problema: tú preguntas, no expones nada.

### El receptor es un script, no una tool

Igual que `add-device`: el server MCP no abre puertos de larga vida. El receptor
es un proceso aparte, efímero, que tú lanzas y paras:

```bash
pnpm listen-events                    # escucha en 0.0.0.0:8899 e imprime JSON
pnpm listen-events --save-images ./captures   # guarda los JPEG que adjunte el evento
pnpm listen-events --port 9000 --path /events # puerto/ruta a medida
```

Al arrancar imprime las IPs de tu máquina y la URL que hay que darle al equipo
(`http://<tu-ip-de-LAN>:8899/`). Responde `200` a cada POST (si no, el equipo
reintenta) y entiende los tres formatos que manda ISAPI: `text/xml`, `text/json`
y `multipart/form-data` con imagen adjunta.

### Cablearlo (3 pasos, el equipo primero en dry_run)

```text
hd_event_http_hosts          → ¿qué listening servers hay? (slot por defecto: vacío)
hd_event_http_set  { "ipAddress": "192.168.10.11", "port": 8899, "dry_run": true }
                             → te enseña el body exacto sin enviarlo
hd_event_http_set  { "ipAddress": "192.168.10.11", "port": 8899,
                     "confirmed": true, "dry_run": false }
hd_event_http_test { "id": 1 }
                             → el equipo intenta alcanzarte y responde si pudo
```

Hay que dar **exactamente uno** de `ipAddress` (IPv4, el caso normal) o `host`
(nombre DNS): son mensajes distintos para el equipo y confundirlos no funciona.
`eventMode:"list"` + `eventTypes` limita qué sube el equipo (los nombres válidos
salen de `hd_event_capabilities`); por defecto sube todo.

`hd_event_http_set` es **write**: exige `confirmed:true` y viene con
`dry_run:true` por defecto. Con `HIKDEVICE_READONLY=1` ni se registra.

### Medido en este equipo (2026-10-01, V4.90.310)

- `GET /Event/notification/httpHosts` → **200 con operador y con invitado**;
  devuelve un slot vacío (`url:""`, `portNo:80`). La lectura no está protegida.
- `GET .../httpHosts/capabilities` → **403 con ambas cuentas**: los límites
  (n.º de hosts, longitud de URL, formatos admitidos) **no se pueden leer** en
  este firmware; la tool lo dice en vez de inventarlos.
- La escritura y el `test` **todavía no se han probado en vivo** contra este
  NVR: si devuelve `403`, el mensaje lo dice tal cual y avisa de que es una
  limitación del equipo (ya dio 403 en otras escrituras de `/Event/notification`),
  **no** de tus credenciales.

Si el `test` pasa pero no llega nada, mira en este orden: firewall de Windows
(puerto 8899 entrante), que el receptor sigue vivo, y que la cámara/evento esté
realmente configurado para subir (el manual recomienda `hd_event_capabilities`
para ver qué tipos de evento soporta tu equipo).
