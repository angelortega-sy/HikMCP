# Conectar HikMCP a ChatGPT (conector remoto)

Esta guía es para la demo single-tenant: un router HikMCP detrás de un túnel HTTPS y un
conector personalizado de ChatGPT. No es un despliegue multi-tenant.

## 1. Arranca el router

Sin OAuth (solo demo local en loopback tras un túnel, nunca para producción):

```powershell
$env:HIKROUTER_AUTH = 'none'
$env:HIKROUTER_PROFILE = 'operator'
$env:HIKROUTER_POLICY = 'readonly'
$env:HIKROUTER_INCLUDE = 'hikconnect,hikpartnerpro'
node servers/hik-router-mcp/dist/index.js --http
```

Sin `HIKROUTER_AUTH` el router **no arranca** en modo `--http`: hay que
poner `oauth` (recomendado) o `none` a propósito. `none` deja un aviso en el
log (stderr); úsalo solo tras un túnel temporal y ciérralo al terminar.

Con OAuth 2.1 (recomendado, también para la demo):

```powershell
$env:HIKROUTER_AUTH = 'oauth'
$env:HIKROUTER_OAUTH_ISSUER = 'https://TU-TUNEL.trycloudflare.com'
$env:HIKROUTER_OAUTH_PASSWORD = Read-Host 'Clave OAuth (min. 8)'
$env:HIKROUTER_OAUTH_CLIENT_ID = 'hikmcp-demo'
# Si usas secreto:
# $env:HIKROUTER_OAUTH_CLIENT_SECRET = Read-Host 'Client secret (min. 8)'
# El callback EXACTO que muestra el conector (sin comodines: '*' es un error
# de configuración y el router no arranca):
$env:HIKROUTER_OAUTH_REDIRECT_URIS = 'https://chatgpt.com/connector/oauth/...'
$env:HIKROUTER_PROFILE = 'operator'
$env:HIKROUTER_POLICY = 'readonly'
$env:HIKROUTER_INCLUDE = 'hikconnect,hikpartnerpro'
node servers/hik-router-mcp/dist/index.js --http
```

Publica el puerto local con un túnel:

```powershell
cloudflared tunnel --url http://127.0.0.1:8790
```

El túnel cambia de URL cada vez que se reinicia. Actualiza `HIKROUTER_OAUTH_ISSUER` y el
conector si cambia.

## 2. URL del conector

La URL del servidor MCP debe terminar en **`/mcp`**:

```text
https://TU-TUNEL.trycloudflare.com/mcp
```

No uses la raíz ni `/healthz`: `/healthz` es solo diagnóstico y no habla MCP.

## 3. Ajustes OAuth en ChatGPT

Usa **cliente OAuth definido por el usuario**. Es más estable que DCR para conectores
personalizados.

| Campo | Valor |
|---|---|
| Método de registro | Cliente OAuth definido por el usuario |
| Client ID | `hikmcp-demo` |
| Client Secret | vacío, o el mismo que `HIKROUTER_OAUTH_CLIENT_SECRET` |
| Token auth | `none` si no hay secreto; `client_secret_post` si hay secreto |
| Authorization URL | `https://TU-TUNEL.trycloudflare.com/authorize` |
| Token URL | `https://TU-TUNEL.trycloudflare.com/token` |
| Scope | `mcp:read` |
| OIDC | desactivado |
| Recurso | `https://TU-TUNEL.trycloudflare.com/mcp` |

La callback de ChatGPT (`https://chatgpt.com/connector/oauth/...`) va en
`HIKROUTER_OAUTH_REDIRECT_URIS` tal cual, sin comodines. El registro dinámico
de clientes (DCR) viene **apagado**: `/register` responde 403 y la metadata no
lo anuncia. Para esta guía no hace falta (el cliente es estático y
pre-registrado con su callback); si durante unas pruebas necesitas DCR,
enciéndelo con `HIKROUTER_OAUTH_ALLOW_DCR=1` y apágalo al terminar.

Los clientes DCR se guardan en `.cache/oauth/clients.json` (o
`HIKROUTER_OAUTH_CLIENTS_FILE`), pero los tokens y códigos viven en memoria: al reiniciar
hay que autorizar de nuevo.

## 4. Autorizar y usar

1. Guarda el conector y conéctalo.
2. Abre la página de autorización y escribe la clave OAuth.
3. Abre un **chat nuevo**, abre el menú de herramientas/conectores y activa el conector.
4. Prueba:

```text
Usa hkc_device_list y dime qué equipos hay.
Usa hik_doctor y resume los problemas.
```

La página de Ajustes del conector no lista las tools; se usan dentro del chat.

## 5. Diagnóstico rápido

| Síntoma | Causa probable | Arreglo |
|---|---|---|
| “No hemos podido confirmar la conexión” | URL sin `/mcp`, OIDC activo o app cacheada | Corregir URL a `/mcp`, OIDC off, borrar y recrear el conector |
| Conecta pero no hay tools | Conector no habilitado en el chat | Chat nuevo → menú de herramientas → activar HikMCP |
| “Faltan datos de la devolución de llamada” | Mezcla de DCR y cliente estático, o callback viejo | Cliente definido por el usuario, recrear conector |
| “unknown client_id” | Router reiniciado sin ese cliente | Arrancar con `HIKROUTER_OAUTH_CLIENT_ID` (+ su callback en `HIKROUTER_OAUTH_REDIRECT_URIS`); DCR solo con `HIKROUTER_OAUTH_ALLOW_DCR=1` para pruebas |
| “expired_request” | Página abierta >30 min o router reiniciado | Repetir el flujo desde ChatGPT |
| “Server not initialized” | Build viejo o carrera de sesión | Actualizar y reiniciar el router; usar el build nuevo |
| “invalid_client” | Token auth no coincide con el secreto | `none` sin secreto; `client_secret_post` con secreto |
| 401 en `/mcp` | Token ausente o caducado | Reautorizar el conector |

Comprueba siempre (en la máquina del router, loopback):

```powershell
curl.exe http://127.0.0.1:8790/healthz
```

En loopback responde versión, `auth`, sesiones y política. Desde fuera
(detrás del túnel o del proxy) `/healthz` es mínimo a propósito: solo
`{ok:true, service}`. No lo publiques en tu proxy inverso (nginx/Caddy): el
diagnóstico completo solo existe en loopback.

## 6. Seguridad

- No pegues contraseñas, client secrets ni tokens en el chat.
- `HIKROUTER_OAUTH_ISSUER` es obligatorio con `HIKROUTER_AUTH=oauth`: debe ser
  la URL HTTPS pública, no `localhost`. Sin issuer el router no arranca.
- Rota la clave OAuth si se filtró.
- El modo HTTP es single-tenant y los tokens viven en memoria.
- Cierra `cloudflared` al terminar la demo.
- No uses `NODE_TLS_REJECT_UNAUTHORIZED=0` fuera de laboratorio.
