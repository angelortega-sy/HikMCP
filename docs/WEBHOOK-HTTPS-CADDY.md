# Webhook por HTTPS local con Caddy

Esta guía deja el receptor `ev_webhook` detrás de un proxy TLS local con Caddy.
El receptor sigue escuchando **solo en loopback**; Caddy es la única puerta HTTPS.

```text
HikCentral / Hik-Connect / HikPartner Pro / ISAPI
                    |
                    |  HTTPS (8443 o 443)
                    v
            Caddy + TLS local
                    |
                    |  HTTP loopback
                    v
        ev_webhook  127.0.0.1:8787
                    |
                    v
        SQLite + FTS5  .cache/events/events.db
```

## Archivos

| Archivo | Para qué |
|---|---|
| `scripts/caddy/Caddyfile` | Configuración del proxy y del TLS. |
| `scripts/caddy-webhook.ps1` | Arranca, detiene, valida y muestra el estado de Caddy. |
| `.cache/caddy/` | PID y logs de Caddy (no se versiona). |
| `docs/WEBHOOK-HTTPS-CADDY.md` | Esta guía. |

## 1. Arrancar

Desde la raíz del repo:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\caddy-webhook.ps1 -Action validate
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\caddy-webhook.ps1 -Action start
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\caddy-webhook.ps1 -Action status
```

Salida esperada:

```text
Caddy listening on https://localhost:8443
Upstream: http://127.0.0.1:8787
```

El webhook se arranca aparte con la tool:

```json
{ "action": "start", "host": "127.0.0.1", "port": 8787 }
```

Comprobar salud:

```powershell
curl.exe -k https://localhost:8443/health
```

`-k` solo es para la primera prueba: el certificado es de la CA interna de Caddy
y todavía no está instalado como confiable. Después de instalar la CA, algunos
clientes de Windows (schannel/curl) pueden pedir `--ssl-no-revoke` porque la CA
interna no publica CRL/OCSP. Eso es solo para pruebas locales; para callbacks
reales conviene un certificado público con revocación.

## 2. Confiar en el certificado

Caddy crea su CA local en:

```text
C:\Users\<usuario>\AppData\Roaming\Caddy\pki\authorities\local\root.crt
```

### En este equipo (Windows)

Abrir PowerShell **como administrador**:

```powershell
.\scripts\caddy-webhook.ps1 -Action trust
```

Eso importa `root.crt` directamente en `Cert:\LocalMachine\Root`. El
`Caddyfile` usa `admin off`, así que **no** se debe usar `caddy trust`: ese
comando necesita la API de administración de Caddy, que está deshabilitada a
propósito.

Alternativa manual:

```powershell
Import-Certificate `
  -FilePath "$env:APPDATA\Caddy\pki\authorities\local\root.crt" `
  -CertStoreLocation Cert:\LocalMachine\Root
```

### En la máquina o plataforma que llama

Hay que copiar **solo** `root.crt` (nunca `root.key`) y instalarlo como CA
confiable en el equipo que origina el callback.

- Windows: importar en `Cert:\LocalMachine\Root`.
- Linux:
  ```bash
  sudo cp root.crt /usr/local/share/ca-certificates/hikmcp-caddy-root.crt
  sudo update-ca-certificates
  ```
- HikCentral appliance: muchas versiones **no permiten** instalar una CA
  personalizada. En ese caso usa un certificado público (por ejemplo Let's
  Encrypt con DNS challenge) o un proxy con certificado público. No uses `-k`
  en producción.

## 3. URLs de callback

Con el host y puerto por defecto:

```text
https://localhost:8443/webhooks/hikcentral
https://localhost:8443/webhooks/hikconnect
https://localhost:8443/webhooks/hikpartnerpro
https://localhost:8443/webhooks/hikdevice
https://localhost:8443/health
```

Para que otra máquina pueda resolverlo, usa un nombre DNS o una IP de la LAN:

```powershell
$env:HIKMCP_CADDY_HOST = "hikmcp.local"
$env:HIKMCP_CADDY_PORT = "8443"
powershell -File .\scripts\caddy-webhook.ps1 -Action start
```

Y agrega `hikmcp.local` al DNS/hosts de la máquina que llama. El certificado
interno se emite para ese nombre; si usas otro, vuelve a emitirlo.

## 4. Firewall

No abras `8787`: debe quedar en loopback.

Para LAN, abre solo el puerto de Caddy y solo desde la IP de HikCentral:

```powershell
New-NetFirewallRule `
  -DisplayName "HikMCP Webhook HTTPS" `
  -Direction Inbound `
  -Protocol TCP `
  -LocalPort 8443 `
  -Action Allow `
  -RemoteAddress 192.168.10.20
```

Para Internet se necesita:

- DNS público apuntando a la IP pública.
- NAT/port-forward de `443` al puerto de Caddy.
- Certificado público válido (no CA interna), o instalar la CA en el emisor.
- Preferentemente un reverse proxy público (Caddy/nginx) con TLS y límites.

Nunca expongas `127.0.0.1:8787` directamente a Internet.

## 5. Autenticación

El webhook acepta dos mecanismos, configurables en el entorno del proceso MCP
(`opencode.jsonc` → `mcp.servers.hikvision.environment`, o el entorno del
servicio). No pongas secretos en archivos versionados.

### Token

```text
HIKMCP_WEBHOOK_TOKEN=<token-largo-aleatorio>
```

El emisor manda:

```http
Authorization: Bearer <token>
```

También se acepta `x-hikmcp-token`. `?token=` ya no se acepta salvo
`HIKMCP_WEBHOOK_ALLOW_QUERY_TOKEN=1` (ver `docs/WEBHOOKS.md`): la query queda
en logs e historial, así que prefiere la cabecera o la firma.

### Firma HMAC

```text
HIKMCP_WEBHOOK_SECRET=<secreto-largo-aleatorio>
```

El emisor calcula:

```text
HMAC-SHA256(secret, "<timestamp>.<cuerpo-json-crudo>")
```

y manda:

```http
x-hikmcp-timestamp: 1760000000
x-hikmcp-signature: sha256=<hex>
```

El timestamp debe estar dentro de ±5 minutos. El cuerpo se firma **antes** de
parsear JSON, así que el proxy no debe modificarlo.

Si defines token o secreto, el webhook los exige. Sin ninguno, solo acepta
loopback.

## 6. Límites

```text
HIKMCP_WEBHOOK_RATE_LIMIT=120      # peticiones/minuto por IP; 0 desactiva
HIKMCP_WEBHOOK_MAX_EVENTS=500      # eventos por petición
HIKMCP_WEBHOOK_HOST=127.0.0.1      # el listener, no Caddy
HIKMCP_WEBHOOK_PORT=8787           # auto-arranque si está definido
```

Caddy también limita el cuerpo a `1MB`. El webhook responde:

- `202` aceptado,
- `400` JSON inválido o fuente desconocida,
- `401` token/firma inválidos,
- `413` cuerpo o lote demasiado grande,
- `429` rate limit, con `Retry-After`.

## 7. Detener

```powershell
powershell -File .\scripts\caddy-webhook.ps1 -Action stop
```

Y en el MCP:

```json
{ "action": "stop" }
```

## 8. Notas importantes

- **Hik-Connect y HikPartner Pro**: webhook y polling MQ son incompatibles. Si
  activas su webhook, deja de llegar `ev_poll`. Elige uno.
- **HikCentral**: el callback se configura con `hc_event_subscribe` y requiere
  una URL alcanzable. Si HikCentral está en la misma LAN, usa la IP/nombre local
  y confía en la CA de Caddy; si está fuera, usa certificado público.
- **HikDevice/ISAPI**: el push HTTP se configura con `hd_event_http_set`; apunta
  al endpoint `/webhooks/hikdevice`.
- El historial sigue siendo el mismo SQLite/FTS5; `ev_recent` funciona igual,
  venga el evento por polling o por webhook.
- Los logs de Caddy están en `.cache/caddy/caddy.out.log` y
  `.cache/caddy/caddy.err.log`.
