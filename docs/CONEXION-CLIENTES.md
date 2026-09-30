# Conectar los MCP a OpenCode y Claude Desktop (Windows)

Guía de cableado para una persona que instala desde cero. Sin secretos:
aquí solo hay nombres de variables, rutas y comandos. Los valores viven en
el `.env` de la raíz y en `secrets/*.env`, que nunca se commitean.

## 0. Antes de cablear nada

```powershell
cd C:\Users\angel\Documents\HikMCP
pnpm install                    # Node >= 22.12
pnpm bootstrap                  # build (el cliente corre dist/, no src/) + selfcheck
pnpm verify-registration        # debe decir 26 hikcentral, 16 hikdevice, 9 hikpartnerpro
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
| `hikcentral tools=24` en vez de 25 | catálogo cacheado de antes de `hc_site_health` — rebuild + restart |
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

## 3. Orden de diagnóstico (ambos clientes)

1. `pnpm verify-registration` → 26/16/9: binarios sanos, sigue al paso 2.
   Si falla: `pnpm -r --if-present build` y repite.
2. `pnpm selfcheck` → 0 errores: config sana. Los warnings
   `HC_READWRITE` / `HD_READWRITE` son esperables en laboratorio;
   `HD_NO_PROFILE_LIST` se quita fijando `HIKDEVICE_PROFILES`.
3. Recién entonces mira el cliente: cwd (OpenCode) o archivo real (Claude),
   restart/Quit, y sus logs. El 90 % de los "no conecta" muere aquí.
