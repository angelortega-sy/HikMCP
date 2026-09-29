# Credenciales de dispositivos Hikvision (ISAPI) — un archivo por equipo

Este directorio está **git-ignored**: sólo se versiona `README.example.md`.
El patrón es deliberado. Un `.env` con todas las credenciales significa que
**una sola fuga compromete toda la flota**. Con un archivo por equipo, la fuga
cae un solo equipo y el resto sigue en pie.

`secrets/<alias>.env` — `<alias>` es el nombre con el que lo invocas:

```
secrets/
  sucursal-norte.env   -> device: "sucursal-norte"
  sucursal-sur.env     -> device: "sucursal-sur"
  matriz.env           -> device: "matriz"
```

## Formato de cada archivo

```
# Credenciales ADMIN del equipo. Distintas de las de HikCentral (AppKey/AppSecret).
HIKDEVICE_USER=admin
HIKDEVICE_PASS=cambiala-en-el-equipo

# Opcional: si lo omites, el host sale del HIKDEVICE_HOST del .env raíz.
HIKDEVICE_HOST=192.168.10.164
```

También se aceptan los nombres cortos `USER=` / `PASS=` / `HOST=`.

## Cómo se usan

```jsonc
// opencode.jsonc
"hd_storage_checks": { "device": "sucursal-norte" }   // explícito
"hd_storage_checks": { }                              // usa el primero
```

## Rotación

Edita el archivo. El server lo detecta por `mtime` y lo aplica en la **siguiente
llamada** — no hace falta reiniciar el cliente MCP ni el server. Añadir un equipo
nuevo es crear un `.env` más: tampoco hay que reiniciar.

## Lo que va en el `.env` raíz (no secreto)

`HIKDEVICE_PROFILES`, `HIKDEVICE_HOST` (host por defecto), `HIKDEVICE_READONLY`,
`HIKDEVICE_TIMEOUT_MS`, `HIKDEVICE_SECRET_DIR` (por defecto `./secrets`).

## Endurecimiento opcional

Los archivos son legibles por cualquiera con acceso al disco del operador. En
Windows, hereda el permiso de la carpeta; en Linux conviene `chmod 600 *.env`.
Ojo: `HIKDEVICE_READONLY=1` desregistra `hd_reboot` (lo único destructivo de este
server), pero el resto de credenciales de admin siguen dando mucho poder —
trátalas como lo que son.
