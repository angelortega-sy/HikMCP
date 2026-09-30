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
```

También se aceptan los nombres cortos `USER=` / `PASS=` / `HOST=`.

## Cómo se usan

```jsonc
// desde el agente, no desde la config del cliente
hd_storage_checks { "device": "sucursal-norte" }   // explícito
hd_storage_checks { }                              // usa el primero
```

## Rotación y altas

Edita el archivo y el server lo detecta por `mtime`: surte efecto en la
**siguiente llamada**, sin reiniciar el cliente MCP ni el server. Dar de alta un
equipo nuevo es crear un `.env` más — tampoco hay que reiniciar nada.

## Lo que va en el `.env` raíz (no es secreto)

| Variable | Para qué |
| --- | --- |
| `HIKDEVICE_HOST` | host por defecto cuando el archivo no lo fija |
| `HIKDEVICE_PROFILES` | lista de aliases, si no usas archivos |
| `HIKDEVICE_READONLY` | `1` desregistra las tools de escritura |
| `HIKDEVICE_TIMEOUT_MS` | timeout por request al equipo |
| `HIKDEVICE_SECRET_DIR` | dónde buscar los archivos (por defecto `./secrets`) |
| `HIKDEVICE_ENV_FILE` | otro `.env` en vez del de la raíz |

## Endurecimiento opcional

Los archivos son legibles por cualquiera con acceso al disco del operador. En
Windows heredan el permiso de la carpeta; en Linux, `chmod 600 *.env`.

Ojo con la falsa sensación de seguridad: `HIKDEVICE_READONLY=1` desregistra
`hd_reboot` (lo único destructivo de este server), pero el resto de
credenciales de admin siguen dando muchísimo poder. Trátalas como lo que son:
**acceso total al grabador**.
