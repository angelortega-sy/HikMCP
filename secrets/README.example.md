# Credenciales de dispositivos Hikvision (ISAPI) — un archivo por equipo

Este directorio está **git-ignored**: solo se versiona este `README.example.md`.
El patrón es deliberado. Un `.env` con todas las credenciales significa que
**una sola fuga compromete toda la flota**. Con un archivo por equipo, la fuga
cae sobre un solo equipo y el resto sigue en pie.

```
secrets/
  sucursal-norte.env   ->  device: "sucursal-norte"
  sucursal-sur.env     ->  device: "sucursal-sur"
  matriz.env           ->  device: "matriz"
```

## Formato de cada archivo

```sh
# Credenciales ADMIN del equipo. Distintas de las de HikCentral
# (AppKey/AppSecret), que son de la plataforma de gestión.
HIKDEVICE_USER=admin
HIKDEVICE_PASS=cambiala-en-el-equipo

# Opcional. Si lo omites, el host sale del HIKDEVICE_HOST del .env raíz.
HIKDEVICE_HOST=192.168.10.164

# Opcional. Tipo de equipo: nvr|camera|acs|intercom|switch|other.
# Solo metadata para onboarding y diagnostico (el doctor lo lista); no cambia auth.
HIKDEVICE_TYPE=nvr

# Opcional. Estrategia de auth ISAPI: auto|digest|session (por defecto auto).
# auto = Digest y, solo si el equipo no ofrece challenge Digest, login de sesion
#        (cookie WebSession). digest = solo Digest. session = solo sesion.
# HIKDEVICE_AUTH=auto
```

También se aceptan los nombres cortos `USER=` / `PASS=` / `HOST=`.

## Cómo se usan

```jsonc
// desde el agente, no desde la config del cliente
hd_storage_checks { "device": "sucursal-norte" }   // explícito
hd_storage_checks { }                              // usa el primero
```

## Rotación y altas

**Lo normal: no edites el archivo a mano, usa el asistente.**

```sh
pnpm add-device --alias sucursal-norte --host 192.168.10.164
pnpm add-device --web                       # lo mismo, en el navegador (127.0.0.1)
pnpm add-device --central                   # gateway: appKey/appSecret (va al .env)
pnpm add-device --hpp                       # nube: APP_KEY/APP_SECRET (va al .env)
pnpm add-device --list                      # alias, host y usuario (nunca la contraseña)
```

Pide la contraseña por la terminal sin eco, **prueba la conexión contra el
equipo antes de guardar** (te dice modelo y número de serie) y escribe el
archivo con permisos 600. Si el NVR cambió de IP, vuelve a correrlo con el mismo
alias y la IP nueva.

Con `--web` el mismo asistente sirve un formulario en el navegador. El listener
es efímero y **solo de `127.0.0.1`**, con puerto aleatorio y un token de un solo
uso en la URL (403 sin él); muere al guardar o al agotar `--timeout` (300 s).
Tampoco aquí el secreto pasa por el chat.

Los equipos ISAPI viven aquí, uno por archivo. Las **plataformas** no: `--central`
y `--hpp` escriben en el `.env` del repo, porque son credenciales de la
instalación entera (el gateway o la cuenta de partner) y no de un equipo de la
flota. `--central` prueba la firma HMAC contra el gateway y `--hpp` pide un token
a la nube antes de guardar; los dos avisan si la credencial no funciona y no
guardan nada sin preguntar.

Editar el archivo a mano también vale: el server lo detecta por `mtime` y surte
efecto en la **siguiente llamada**, sin reiniciar el cliente MCP ni el server.
Dar de alta un equipo nuevo es crear un `.env` más — tampoco hay que reiniciar
nada.

**Por qué esto es un comando de terminal y no algo que le pides a la IA**: todo
lo que escribes en el chat viaja al proveedor del modelo y queda en el log de la
sesión. Una contraseña tecleada ahí ya está expuesta. La IA puede decirte *qué*
comando ejecutar; el secreto nunca pasa por ella.

## Lo que va en el `.env` raíz (no es secreto)

| Variable | Para qué |
| --- | --- |
| `HIKDEVICE_HOST` | host por defecto cuando el archivo no lo fija |
| `HIKDEVICE_PROFILES` | lista de aliases, si no usas archivos |
| `HIKDEVICE_READONLY` | `1` desregistra las tools de escritura |
| `HIKDEVICE_TIMEOUT_MS` | timeout por request al equipo |
| `HIKDEVICE_AUTH` | estrategia de auth: `auto` (Digest + fallback a sesión), `digest` o `session` |
| `HIKDEVICE_SECRET_DIR` | dónde buscar los archivos (por defecto `./secrets`) |
| `HIKDEVICE_ENV_FILE` | otro `.env` en vez del de la raíz |
| `HIKDEVICE_PROFILE_<ALIAS>_TYPE` | tipo del equipo para perfiles via env (mismo vocabulario que `HIKDEVICE_TYPE`) |
| `HIKDEVICE_PROFILE_<ALIAS>_AUTH` | estrategia de auth por perfil via env (mismo vocabulario que `HIKDEVICE_AUTH`) |

## Endurecimiento opcional

Los archivos son legibles por cualquiera con acceso al disco del operador. En
Windows heredan el permiso de la carpeta; en Linux, `chmod 600 *.env`.

Ojo con la falsa sensación de seguridad: `HIKDEVICE_READONLY=1` desregistra
`hd_reboot` (lo único destructivo de este server), pero el resto de
credenciales de admin siguen dando muchísimo poder. Trátalas como lo que son:
**acceso total al grabador**.
