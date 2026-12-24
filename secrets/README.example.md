# Credenciales HikMCP — un secreto por archivo

Este directorio está **git-ignored**: solo se versiona este `README.example.md`.
El patrón es deliberado. Un `.env` con todas las credenciales significa que
**una sola fuga compromete toda la flota**. Con un archivo por ámbito, la fuga
cae sobre un solo ámbito y el resto sigue en pie.

```
secrets/
  hikcentral.env      ->  gateway HikCentral (HIKCENTRAL_HOST/APPKEY/APPSECRET)
  hikpartnerpro.env   ->  nube HPP (HPP_APP_KEY/HPP_APP_SECRET)
  hikconnect.env      ->  nube HKC (HIKCONNECT_APP_KEY/_SECRET_KEY/_AREA_DOMAIN)
  devices/
    matriz.env        ->  device: "matriz" (HIKDEVICE_HOST/USER/PASS[/TYPE])
    sucursal-sur.env  ->  device: "sucursal-sur"
```

Los servers cargan, en orden: variables de entorno reales, `.env` raíz,
y por último `secrets/<producto>.env` (solo rellena lo que falte). Los equipos
se leen de `secrets/devices/` (con regreso al layout viejo `secrets/*.env`
si no existe el subdir). Nada de esto pasa por el chat.

## Dar de alta o rotar

**Lo normal: no edites a mano. La IA nunca debe ver un secreto.**

```sh
pnpm setup-secrets    # panel local (127.0.0.1 + token): una tarjeta por
                      # producto y una lista de equipos, cada una con su
                      # "probar conexion" y su "guardar". Escribe estos archivos
                      # con permiso 600 y se cierra al finalizar (o por
                      # inactividad). Probar reutiliza el secreto ya guardado
                      # sin devolverlo al navegador.
pnpm add-device --alias matriz --host 192.168.10.164   # un equipo (terminal)
pnpm add-device --central | --hpp | --hkc              # una plataforma
pnpm add-device --list                                 # que hay (sin valores)
pnpm inventory                                         # flota por sitio (sin pass)
```

Todos piden la contraseña sin eco (o en el panel local) y **prueban la
conexión antes de guardar** (te dicen modelo/número de serie o rechazan sin
guardar). El panel también tiene un campo **Sitio** para agrupar la flota en
`pnpm inventory`. Editar a mano también vale: el server lo detecta por `mtime` y surte
efecto en la siguiente llamada, sin reiniciar nada.

**Por qué no se le pide a la IA**: todo lo que escribes en el chat viaja al
proveedor del modelo y queda en el log. Una contraseña tecleada ahí ya está
expuesta. La IA te dice *qué* comando ejecutar; el secreto nunca pasa por ella.

## Formato de cada archivo de equipo

```sh
HIKDEVICE_USER=admin
HIKDEVICE_PASS=cambiala-en-el-equipo
HIKDEVICE_HOST=192.168.10.164   # opcional si el .env raiz fija HIKDEVICE_HOST
HIKDEVICE_TYPE=nvr               # nvr|camera|acs|intercom|switch|other (metadata)
HIKDEVICE_AUTH=auto              # auto|digest|session (por defecto auto)
HIKDEVICE_SITE=Matriz            # opcional: agrupa en pnpm inventory
HIKDEVICE_LABEL=Puerta principal # opcional: nombre legible
HIKDEVICE_TAGS=entrada,acceso    # opcional
HIKDEVICE_MODEL=DS-K1T341        # opcional
HIKDEVICE_FIRMWARE=V1.2.3        # opcional
```

También valen los nombres cortos `USER=` / `PASS=` / `HOST=`.

## Lo que queda en el `.env` raíz (no es secreto)

| Variable | Para qué |
| --- | --- |
| `HIKDEVICE_HOST` | host por defecto cuando el archivo no lo fija |
| `HIKDEVICE_PROFILES` | lista de aliases si no usas archivos |
| `HIKDEVICE_READONLY` | `1` desregistra las tools de escritura |
| `HIKDEVICE_TIMEOUT_MS` | timeout por request al equipo |
| `HIKDEVICE_AUTH` | `auto` (Digest + fallback a sesión), `digest` o `session` |
| `HIKDEVICE_SECRET_DIR` | dónde buscar equipos (por defecto `secrets/devices`) |
| `HIK*_ENV_FILE` | un `.env` alternativo al de la raíz (legacy) |

## Endurecimiento opcional

Los archivos son legibles por cualquiera con acceso al disco del operador. En
Windows heredan el permiso de la carpeta; en Linux, `chmod 600 secrets/*/*.env`.

## Notificaciones por email y Telegram (opcional)

Crea `secrets/notifications.env` (git-ignored, 600) si quieres que las alertas
salgan por correo o Telegram. Nunca pongas estos valores en el chat:

```sh
HIKMCP_NOTIFY_CHANNELS=telegram,email

# Telegram: bot de @BotFather + chat_id
HIKMCP_TELEGRAM_BOT_TOKEN=
HIKMCP_TELEGRAM_CHAT_ID=

# SMTP: Gmail/Microsoft 365/SendGrid/etc. con app password
HIKMCP_SMTP_HOST=
HIKMCP_SMTP_PORT=587
HIKMCP_SMTP_SECURE=starttls
HIKMCP_SMTP_USER=
HIKMCP_SMTP_PASS=
HIKMCP_SMTP_FROM=
HIKMCP_SMTP_TO=
```

Prueba sin esperar a una caída:

```sh
pnpm health notify test --telegram --email
```

Luego usa `pnpm health alert --notify` o `pnpm health report --weekly --notify`.
El informe semanal viaja como HTML en el cuerpo y CSV adjunto por email; por
Telegram se envía un resumen de texto. `schedule install` ya programa las
alertas con `--notify`. Si un token se filtra, revócalo en BotFather o cambia
la contraseña de aplicación.
