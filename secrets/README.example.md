# Credenciales de dispositivos Hikvision (ISAPI) — un archivo por equipo

Este directorio está **git-ignored**: lo único versionado es este README.

El patrón es deliberado. Un `.env` con todas las credenciales significa que
**una sola fuga compromete toda la flota**. Con un archivo por equipo, la fuga
cae sobre un solo equipo y el resto sigue en pie.

```
secrets/
  sucursal-norte.env   ->  device: "sucursal-norte"
  sucursal-sur.env     ->  device: "sucursal-sur"
  matriz.env           ->  device: "matriz"
```

El alias es el nombre del archivo sin la extensión.

> **Estas credenciales son admin del grabador.** No son un `appKey` de
> plataforma: dan permisos para ejecutar SMART test y reiniciar el equipo.
> Trátalas con el cuidado que eso merece.

## Formato de cada archivo

```
# Credenciales ADMIN del equipo. Distintas de las de HikCentral.
HIKDEVICE_USER=admin
HIKDEVICE_PASS=cambiala-en-el-equipo

# Opcional. Si lo omites, el host se resuelve en este orden:
#   1. HIKDEVICE_PROFILE_<ALIAS>_HOST en el .env raíz
#   2. HIKDEVICE_HOST en el .env raíz
HIKDEVICE_HOST=192.168.10.164
```

También se aceptan los nombres cortos `USER=` / `PASS=` / `HOST=`.

Un archivo sin `USER` o `PASS` es un error de configuración, y el mensaje nombra
solo el archivo — **jamás los valores**.

## Cómo se usan

```jsonc
"hd_storage_checks": { "device": "sucursal-norte" }   // equipo explícito
"hd_storage_checks": { }                              // usa el primero
```

## Rotación

Edita el archivo y listo. El server lo detecta por `mtime` y lo aplica en la
**siguiente llamada**: no hay que reiniciar el cliente MCP ni el proceso del
server. Añadir un equipo nuevo es crear un `.env` más, y tampoco requiere
reiniciar.

## Lo que va en el `.env` raíz (no secreto)

| Variable | Default | Para qué |
| --- | --- | --- |
| `HIKDEVICE_HOST` | — | Host por defecto cuando el archivo no trae el suyo |
| `HIKDEVICE_SECRET_DIR` | `./secrets` | Dónde buscar los archivos por equipo |
| `HIKDEVICE_READONLY` | — | `1` desregistra las 3 tools de escritura |
| `HIKDEVICE_TIMEOUT_MS` | `10000` | Timeout por petición ISAPI |
| `HIKDEVICE_PROFILES` | — | Lista de alias separada por comas, alternativa al directorio |

## Endurecimiento

Los archivos son legibles por cualquiera con acceso al disco del operador. En
Windows heredan el permiso de la carpeta. En Linux, `chmod 600 *.env`.

Ojo con lo que `HIKDEVICE_READONLY=1` hace y lo que **no** hace: desregistra
`hd_reboot`, `hd_smart_test` y `hd_event_subscribe`, lo cual elimina todo
riesgo de escritura. Pero el resto de la cuenta sigue siendo admin del
grabador —puede leer inventario, configuración y video— así que el archivo
sigue siendo un secreto. Read-only no es lo mismo que inofensivo.
