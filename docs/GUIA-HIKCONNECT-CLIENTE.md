# Guía Hik-Connect para el cliente

Cómo diagnosticar y resolver los errores más comunes de **Hik-Connect for Teams** con el agente (MCP) y con el portal. Está escrita para quien instala y mantiene el sitio, no para quien programa la plataforma.

- **Alcance:** cuenta cloud de Hik-Connect for Teams (áreas, equipos, cámaras, alarmas y control de acceso). No cubre HikCentral local: para eso están las tools `hc_*`.
- **Fuente de los códigos:** *Hik-Connect for Teams OpenAPI Guide V2.15.500*, apéndice A.4. Los códigos marcados **medido** se probaron en vivo contra `ius.hikcentralconnect.com` (detalle en `docs/HIKCONNECT-ALTA-DISPOSITIVOS-PRUEBAS.md`).
- **Regla del agente:** ningún código se queda sin traducir. Toda tool devuelve el valor crudo **y** su significado, quién lo resuelve (`agent` / `operator` / `vendor`) y el siguiente paso.

## 1. Tres formas de pedir ayuda

| Quiero… | Prompt | Qué hace |
|---|---|---|
| Diagnosticar un fallo | `diagnostico-hikconnect` | Pide síntoma, código y serial; traduce el código, revisa auth/región y propone el siguiente paso con evidencia. |
| Dar de alta un equipo | `alta-dispositivo` | Guía el alta completa: serial corto, código de verificación, zona horaria, área y verificación posterior. |
| Ver el estado de un equipo | `estado-dispositivo` | Ficha, canales y alarmas de un serial concreto. |
| Resumen de la cuenta | `resumen-plataforma` | Áreas, equipos y cámaras, separando online de desconocido. |

Ejemplos de petición:

```text
Usa el prompt diagnostico-hikconnect.
Síntoma: el alta del NVR falla y no aparece en el área.
Código: EVZ20010
Serial: GR7399999 (si no lo tengo, dímelo y lo leo de la etiqueta)
```

```text
Usa el prompt alta-dispositivo con serialNo GR7399999 y deviceCategory encodingDevice.
Estoy en el sitio: si necesitas el código de verificación, dime cómo pasártelo sin escribirlo en el chat.
```

Si solo tienes el código (te lo dio el portal, la app o un técnico), pásalo a `hkc_knowledge_search`: la respuesta trae `error_lookup` con significado, quién lo resuelve y el siguiente paso, aunque el corpus de manuales no esté descargado.

## 2. Antes de tocar nada: tres lecturas

1. `hkc_whoami` — confirma el `areaDomain` (región de la cuenta) y cuántos días le quedan al token. Un token caducado o un AK/SK de otra región producen fallos que parecen del equipo.
2. `hkc_doctor` — sin credenciales ya dice qué variable falta; con `probe:true` pide un token y detecta una clave revocada o de otra región. Es lo único que toca la red.
3. `hkc_device_list` — busca por serial (`matchKey`) antes de dar de alta: el equipo puede estar ya en la cuenta con otro nombre o en otra área.

Nunca pidas ni pegues en el chat contraseñas, códigos de verificación ni claves. Para el alta existe `verifyCodeRef`: el código se guarda en un almacén local de un solo uso y la tool lo consume sin devolverlo ni auditarlo.

## 3. Alta de un equipo, paso a paso

| Paso | Herramienta | Qué comprobar |
|---|---|---|
| 1. Serial | `hd_hikconnect_info` (o etiqueta) | Serial **corto** de 9 caracteres, no el de la caja. Un serial inventado devuelve `EVZ10001`, no `EVZ20014`. |
| 2. ¿Ya existe? | `hkc_device_list matchKey:<serial>` | Si está en tu cuenta: `EVZ20017`. Si está en otra: `EVZ20013`. |
| 3. Zona horaria | `hkc_device_manage action:timezones` | `timeZoneId` es obligatorio en el alta. En `update` la tool resuelve la zona actual si la omites (`LAP000020`). |
| 4. Red y EZVIZ | `hd_net_check`, ISAPI `/System/Network/EZVIZ` | El equipo debe estar en línea y con Hik-Connect/EZVIZ `enabled=true`. |
| 5. Cifrado | `hkc_device_detail` / ISAPI de cifrado | Si el cifrado de stream está activo, el alta o el vivo pueden exigir el código (`EVZ60019`). |
| 6. Nombre y área | `hkc_device_manage action:add` | Nombre único (máx. 64 en alta, 32 en update). `importToArea` + `areaID` es opcional. |
| 7. Enviar | `confirmed:true` + `dry_run:false` | Siempre revisa `add_device.results`, no el `errorCode` del sobre. |
| 8. Verificar | `hkc_device_detail`, `hkc_camera_list`, `hkc_area_add_resource` | Equipo listado, canales con `online:"1"` y recursos dentro del área. |

### Cómo leer el resultado de un alta

El sobre puede traer `errorCode:"0"` y aun así fallar. La tool añade `add_device`:

```json
{
  "add_device": {
    "total": 1,
    "succeeded": 0,
    "failed": 1,
    "results": [
      {
        "deviceSerial": "GR7399999",
        "errorCode": "EVZ20010",
        "added": false,
        "meaning": "Código de verificación del dispositivo incorrecto",
        "fix_by": "operator",
        "advice": "Léelo de la etiqueta física…"
      }
    ],
    "next": ["EVZ20010: …"]
  }
}
```

Si `added:false`, **el equipo no está dado de alta**, aunque el sobre diga `0`.

> **Medido:** cada alta fallida crea un área con el nombre del equipo. Por eso un reintento con el mismo nombre puede devolver `OPEN000510` (*Area name already exist*) aunque el equipo siga sin estar. Usa un nombre nuevo o `importToArea` con un `areaID` existente.

## 4. Árbol de decisión por síntoma

### «No puedo añadir el equipo»

1. ¿El serial es el corto de la etiqueta? → `EVZ20014`, `OPEN000501`, `VMS021315` = serial mal formado; `EVZ10001` = serial inexistente para la plataforma.
2. ¿La cuenta es de la región del equipo? → `EVZ20002`, `CCF021307`: el equipo no existe **para esa región**. Compara con el `areaDomain` de `hkc_whoami`.
3. ¿Ya está en **otra** cuenta? → `EVZ20013`, `VMS021316`. No se fuerza por API: hay que desvincularlo o transferirlo desde la cuenta dueña.
4. ¿Ya está en **tu** cuenta? → `EVZ20017`, `VMS021302`. No lo re-agregues; búscalo con `hkc_device_list` (puede tener otro nombre o estar en otra área).
5. ¿Está en línea y con EZVIZ activo? → `EVZ20007`, `VMS021314`, `OPEN000550`. Revisa red, alimentación y `/System/Network/EZVIZ`.
6. ¿El código de verificación es el correcto? → `EVZ20010`. Se lee de la etiqueta física; en algunos NVR coincide con la clave de cifrado de stream (medido en el NVR de pruebas).
7. ¿Cifrado de stream activo sin clave? → `EVZ60019`. Pasa `code` o `codeRef` en el vivo o en el alta.
8. ¿Zona horaria nula en `update`? → `LAP000020`. La tool ya la resuelve; si llamas la ruta a mano, manda `timeZone` siempre.
9. ¿Nombre o área duplicados? → `VMS021305`, `VMS021102/103`, `OPEN000510`. Cambia el nombre; recuerda las áreas huérfanas de altas fallidas.
10. ¿Alta en curso o timeout? → `VMS021301`, `VMS021306`, `EVZ20008`, `OPEN000552`. Espera y consulta `hkc_device_list` en vez de reintentar en bucle.
11. ¿Límite de equipos o de áreas? → `VMS021311`, `VMS021104/105`, `OPEN000023/027`. Libera equipos/áreas en el portal y reparte el alta en lotes.

### «El alta dice OK pero el equipo no aparece»

- Mira `add_device.failed` y `add_device.results[].added`, no el sobre. Un `0` de sobre no garantiza nada.
- Revisa si se creó un área nueva con el nombre del equipo: es el rastro típico de un alta fallida.
- Confirma con `hkc_device_list` y `hkc_camera_list` antes de repetir el alta.

### «El equipo está offline»

| Lectura | Significado |
|---|---|
| `hkc_device_list` → `onlineStatus` numérico | Estado del equipo en la plataforma. Ausente o inesperado = **desconocido**, nunca offline. |
| `hkc_camera_list` → `online` string `"1"/"0"` | Estado del canal. Ausente = desconocido. |
| `hkc_camera_capture` | Si responde imagen, el canal está alcanzable aunque la lista diga 0. |

Pasos: `hd_net_check` en el sitio → ISAPI del equipo → si el equipo está bien pero la nube no, mira EZVIZ/región (`EVZ20007`, `VMS021314`, `OPEN000550`). Si el equipo está en una red sin salida a Internet, ninguna tool cloud lo va a ver.

### «No veo video o la URL no abre»

- `hkc_live_address` devuelve una **URL**, no el video. `type:1` vivo, `2` playback local, `3` playback en la nube; `quality:1` principal, `2` subflujo.
- HLS (`protocol:2`) y RTMP (`protocol:3`) no existen en India ni Rusia; el cifrado de stream los desactiva (solo EZOPEN).
- `EVZ60019` = cifrado activo sin clave: pasa `code`/`codeRef`.
- `hkc_camera_capture` con `isEncrypted:1` devuelve una imagen cifrada: no es un JPEG normal.
- `playbackURI` de ISAPI es RTSP y ningún navegador lo abre. El HLS grabado del gateway puede no existir: no prometas ese enlace.
- HEVC/H.265: Edge y Chrome no lo decodifican por MSE. Si el `m3u8` trae `hvc1`/`hev1`, avisa y baja el códec a H.264.

### «No hay grabaciones»

1. `hkc_record_search` con `timeType` 0 (hora del cliente) y 1 (hora local del equipo); `targetType` 0 (local) y 1 (nube). Prueba la otra combinación si no sale nada.
2. Verifica que la ventana exista en la zona horaria correcta y que el canal esté grabando.
3. `OPEN000502` = no hay almacenamiento en nube configurado (se configura en el portal, no por API).

### «No llegan alarmas»

- **Webhook y cola MQ son incompatibles en la misma cuenta.** Solo uno recibe eventos. `hkc_webhook_query` dice cuál está activo.
- `hkc_webhook_save` exige `https`; activarlo corta `hkc_alarm_poll`.
- La cola MQ guarda **3 días** y un lote confirmado no se vuelve a pedir. `duplicate_risk:true` = el ACK falló y el lote puede repetirse.
- `hkc_alarm_log`: `timeRange` máximo **1 día** por llamada (`OPEN000025`); los items están en `alarmLogList` y `moreData:1` indica que hay más.

### «Control de acceso / personas»

- Persona inexistente o duplicada: `CCF038023/024`, `CCF038065`.
- Límites: 2 tarjetas y 2 huellas por persona (`CCF038032/039`, `THD_ISAPI_0x60006007`); personas 100 en cuenta gratuita / 50.000 de pago (`CCF038029`).
- Nivel de acceso inexistente: `VMS040016` → lista los reales con `hkc_acs_access action:levels`.
- Credencial en el equipo: `THD_ISAPI_0x6000600E/0F/6001` (empleado o tarjeta inexistente/duplicada) → crea la persona antes de asignar la credencial.
- Fechas: `clientLocalTime` con offset numérico, nunca `toISOString()`.
- La ruta de pases temporales pagina con `pageNum`, no `pageIndex`; y el campo del fabricante es `aceessLevelList` (con doble «e»). No es una errata tuya.
- `hkc_acs_persons action:qrcode` caduca a los 60 s: úsalo en el momento.

### «Problemas de permisos o de sesión»

| Código | Qué significa | Quién lo resuelve |
|---|---|---|
| `HTTP_401` | Token rechazado; el cliente reintenta una vez. Si persiste, AK/SK o región no son de esta instalación. | agent |
| `HTTP_403` | La cuenta no tiene permiso para esa operación o el recurso es de otra área/rol. | operator |
| `CCF020001` / `CCF021307` | Cuenta o dispositivo no válidos para la región. | operator |
| `LAP000004` | Timeout del servicio: reintenta y mira `hkc_doctor`. | agent |

Si `HIKCONNECT_READONLY=1`, las tools de escritura ni siquiera aparecen: es intencional. Cada escritura exige `confirmed:true` y corre en `dry_run` por defecto.

### «No puedo borrar, renombrar ni mover un área»

- La **OpenAPI no tiene** endpoint para borrar, renombrar ni mover áreas. Solo permite crear y asociar/quitar recursos (`hkc_area_create`, `hkc_area_add_resource`, `hkc_area_remove_resource`).
- `hkc_area_remove_resource` recibe **ids de recurso** (el id de `hkc_camera_list`), **no** el `areaID`. Con el `areaID` devuelve `OPEN000009` + `CCF000003` (medido).
- Borrar el área, renombrarla, moverla o transferir un equipo entre cuentas se hace **en el portal** (ver §5).

### «El refresh del equipo no responde»

Medido: el endpoint de refresh de la plataforma agota el tiempo. No es un fallo del equipo ni de la tool; usa `hkc_device_list`/`hkc_device_detail` para el estado y reintenta el refresh más tarde, sin bucle.

## 5. Lo que solo se hace en el portal

Estas operaciones no están en la OpenAPI de Hik-Connect for Teams (o no se deben forzar por API):

- Borrar, renombrar o mover un **área**; cambiar el árbol de instalaciones.
- **Transferir** un equipo desde otra cuenta (`EVZ20013`, `VMS021316`): lo autoriza la cuenta dueña.
- Configurar **almacenamiento en nube** (`OPEN000502`) y servicios contratados.
- Gestionar **usuarios, roles y permisos** de la cuenta (`HTTP_403`).
- Compartir equipos con otros usuarios y la configuración de la app móvil.
- Revisar la cuenta **EZVIZ/Hik-Connect** a la que está vinculado el equipo y su código de verificación si se perdió.

Portales medidos para esta instalación: `https://ius.hikcentralconnect.com` (área) y `https://ius-team.hikcentralconnect.com` (bootstrap). Las etiquetas de menú cambian según la versión; busca por «Áreas», «Equipos» o «Compartir».

> Automatizar el portal con Playwright es posible, pero **requiere credenciales web** que hoy no están en el repo. El repositorio no trae Playwright para Node instalado, y Hikui es Python y apunta a HikCentral local. Mientras no haya credenciales, esta guía cubre el portal como pasos manuales; el agente sí automatiza todo lo que expone la OpenAPI.

Cuando haya una sesión web disponible, el camino previsto es:

1. Abrir un **perfil persistente** del navegador y dejar que la persona inicie sesión una vez. El agente nunca recibe ni escribe la contraseña.
2. Con la sesión viva, leer el árbol de áreas y la lista de equipos del portal y compararlos con `hkc_area_list` / `hkc_device_list`: así se detectan áreas huérfanas y equipos con otro nombre.
3. Capturar pantalla y DOM de la pantalla concreta como evidencia para el paso solo-portal, sin descargar secretos.

Eso convierte los pasos manuales de arriba en una sesión guiada; no cambia quién tiene la última palabra (el portal es la única vía para borrar/mover áreas y transferir equipos).

### Etiquetas reales del portal (build actual, en español)

Estas cadenas salen de los ficheros de idioma del propio portal (`ius-team.hikcentralconnect.com/HCCPortal/i18n/es/`), así que se pueden buscar tal cual en la pantalla:

| Lo que buscas | Etiqueta en el portal | Dónde aparece |
|---|---|---|
| Código del equipo | «Código de verificación de dispositivo», botón «Cambiar código de verificación» | Alta de equipo y ajustes del equipo |
| Zona horaria | «Zona horaria», «Seleccione una zona horaria», casilla «Si está activado, el sistema aplicará la configuración de zona horaria aquí configurada en los dispositivos» | Alta de equipo (es el `applyToDevice` de la API) |
| Cifrado del stream | «Cifrado de transmisión», botones «Habilitar/Inhabilitar cifrado de la transmisión» y «Editar la clave de cifrado de la transmisión» | Ajustes del equipo |
| Ver la clave en el equipo | «Red > Ajustes avanzados > Acceso a la plataforma» (configuración remota del equipo en el navegador) | Texto del propio portal |
| Área del equipo | «Área», «Agregar a área», «Información del área», «Nombre del área principal» | Inventario de recursos |
| Borrar área | Confirmación «Si elimina este área, también se eliminarán todos los recursos del área.» | Árbol de áreas (solo portal: no hay endpoint) |
| Alta fallida | «Fallo al añadir» | Inventario de recursos |
| Equipo en otra cuenta | «Sin vincular. Puede volver a añadir el dispositivo.» | Tras desvincular en la cuenta dueña |
| Transferencia | «Su instalador ({0}) ha transferido {2} dispositivo(s)… Acepte los dispositivos a tiempo.» | Bandeja de avisos del cliente |
| Límite de servicio | «El servicio de gestión de vídeo que puede usar está limitado. El número de canales superó el límite… elimine algunos canales.» | Aviso al añadir cámara |
| Importar desde Hik-Connect | «Los dispositivos importados desde Hik-Connect a HikCentral Connect no se eliminarán de Hik-Connect tras la importación.» | Asistente de importación |

Verificado además en el bundle del portal: su API de sesión es otra familia (`/resource/resource/list/camera|device|alarmIn|vehicle`, `/resource/v1/logicalresource/area/search`, rutas `/ISAPI/Bumblebee/…`), no la OpenAPI con AK/SK. En los 56 chunks del build no aparece un endpoint de alta/borrado/renombrado de área: el borrado existe como acción de UI (con ese texto de confirmación), no como ruta llamable. Por eso la guía manda al portal y no inventa una ruta.

## 6. Evidencia para soporte

Antes de escalar a Hikvision, reúne:

1. `hkc_whoami` (región y validez del token) y `hkc_doctor probe:true`.
2. Serial corto y nombre del equipo; `hkc_device_detail`.
3. `hkc_camera_list` del equipo (canales y `online`).
4. Código exacto + `meaning` + `fix_by` + hora con zona horaria.
5. Qué se intentó y con qué resultado (`add_device.results` si es un alta).
6. Captura o foto si el fallo es visual.

Nunca incluyas contraseñas, códigos de verificación, tokens ni claves. Un bundle redactado se genera con `pnpm evidence`; las tools ya redactan secretos y códigos de un solo uso.

## 7. Límites y trampas conocidas

- El sobre `errorCode:"0"` no garantiza el resultado: revisa siempre el payload (`failed`, `deviceList`, `alarmLogList`, etc.).
- Campo ausente = **desconocido**, nunca offline.
- La zona horaria es obligatoria en el alta; `update` sin zona usa la actual.
- Token de esta cuenta: ~7 días (medido). Si caduca, `hkc_whoami` lo dice; el cliente lo renueva solo.
- Los catálogos y esta guía se basan en la guía V2.15.500. Un firmware más nuevo puede añadir códigos: búscalos con `hkc_knowledge_search` antes de inventar una explicación.

## 8. Tabla rápida de códigos

| Código | Significado | Quién | Siguiente paso |
|---|---|---|---|
| `EVZ10001` | Serial inexistente para la plataforma | agent | Valida el serial corto con `hd_hikconnect_info`. |
| `EVZ20002` / `CCF021307` | El dispositivo no existe (región/serial) | operator | Confirma serial y región de la cuenta. |
| `EVZ20007` | Dispositivo sin conexión / EZVIZ deshabilitado | operator | Red, alimentación y `/System/Network/EZVIZ`. |
| `EVZ20008` / `OPEN000552` | Timeout de respuesta del equipo | agent | Reintenta; revisa el enlace del sitio. |
| `EVZ20010` | Código de verificación incorrecto | operator | Léelo de la etiqueta; nunca por chat. |
| `EVZ20013` / `VMS021316` | Equipo en otra cuenta | operator | Transferencia desde la cuenta dueña. |
| `EVZ20014` | Serial mal formado | agent | Compara dígito a dígito con la etiqueta. |
| `EVZ20017` / `VMS021302` | Ya está en tu cuenta | operator | Búscalo con `hkc_device_list`. |
| `EVZ60019` | Cifrado activo sin clave | agent | Pasa `code`/`codeRef`. |
| `LAP000004` | Timeout del servicio | agent | Reintenta; `hkc_doctor`. |
| `LAP000020` | `timeZone` nulo en `update` | agent | La tool ya lo resuelve; manda zona siempre. |
| `OPEN000009` + `CCF000003` | Id equivocado al quitar recursos | agent | Usa ids de recurso, no `areaID`. |
| `OPEN000501` / `VMS021315` | Serial inexistente o inválido | agent | Valida con `hd_hikconnect_info`. |
| `OPEN000502` | Sin almacenamiento en nube | operator | Configúralo en el portal. |
| `OPEN000503` | Cámara inexistente | agent | Saca el id de `hkc_camera_list`. |
| `OPEN000510` | Área con ese nombre ya existe | operator | Nombre nuevo o `importToArea` con `areaID`. |
| `OPEN000025` | Rango de tiempo excedido | agent | Máximo 1 día por llamada. |
| `OPEN000550` | Dispositivo sin conexión | operator | Red, alimentación y `hkc_device_list`. |
| `OPEN000556` | Operación no soportada por el firmware | agent | Confirma modelo y versión. |
| `VMS021104` | Límite de áreas | operator | Borra áreas en el portal. |
| `VMS021105` | Nivel máximo de áreas | agent | Crea la instalación más arriba. |
| `VMS021305` | Nombre de equipo duplicado | agent | Cambia el nombre. |
| `VMS021311` | Límite de equipos | operator | Libera equipos en el portal. |
| `VMS021314` | Dispositivo sin conexión | operator | Red y alimentación. |
| `VMS040016` | Nivel de acceso inexistente | agent | `hkc_acs_access action:levels`. |
| `CCF038023/024` | Persona inexistente / duplicada | agent | Verifica `personId`/`personCode`. |
| `CCF038029` | Límite de personas | operator | 100 gratis / 50.000 de pago. |
| `CCF038032/039` | Límite de tarjetas/huellas | operator | Máximo 2 por persona. |
| `CCF038034` | Tarjeta duplicada | agent | Usa otro número. |
| `THD_ISAPI_0x60000017` | JSON mal formado en el proxy | agent | Revisa el body ISAPI. |
| `THD_ISAPI_0x60000019` | Faltan parámetros ISAPI | agent | Añade los campos obligatorios. |
| `THD_ISAPI_0x6000600E/0F` | Empleado inexistente/duplicado en el equipo | agent | Crea la persona antes de la credencial. |
| `HTTP_401` | Token rechazado | agent | AK/SK o región incorrectos. |
| `HTTP_403` | Sin permiso | operator | Rol/área en el portal. |

Para cualquier código que no esté aquí, pide al agente que lo traduzca (`diagnostico-hikconnect`) o usa `hkc_knowledge_search`; el catálogo cubre las 219 filas del apéndice A.4 y las mediciones en vivo. No aceptes «reintenta» como respuesta única: todo código debe terminar en un responsable y un paso concreto.
