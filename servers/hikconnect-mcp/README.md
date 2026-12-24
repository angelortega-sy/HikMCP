# hikconnect-mcp — Hik-Connect for Teams (OpenAPI de la nube)

Server MCP para la plataforma **Hik-Connect for Teams** (la nube de Hikvision para
gestión multi-sitio). Es el cuarto server del monorepo y vive junto a
`hikcentral-mcp` (gateway on-prem), `hikpartnerpro-mcp` (nube Partner Pro) y
`hikdevice-mcp` (ISAPI del equipo). No comparte autenticación ni blast-radius
con ninguno: es otra plataforma, otro token y otro contrato.

## Qué habla

- **API**: `https://{areaDomain}/api/hccgw/{servicio}/v1/...` (la guía V2.15.500
  cambió el host fijo por un `areaDomain` por región).
- **Auth**: par **AK/SK** (`appKey` / `secretKey`) → `POST /api/hccgw/platform/v1/token/get`
  devuelve `accessToken` + `expireTime` (**epoch SEGUNDOS**, 7 días) + `areaDomain`.
  Todas las demás llamadas llevan la cabecera **`Token:`** (no `Authorization`).
- **Envelope**: `{ "errorCode": "0", "data": { ... } }`. Éxito = `errorCode` `"0"`.
- **Límite**: 5 peticiones/segundo (el cliente las espacia solo).

Hosts por región (guía, cap. 2): `isgp-team` (Singapur), `ieu-team` (Europa),
`ius-team` (N. América), `isa-team` (S. América), `iind-team` (India) y
`team.hikcentralconnectru.com` (Rusia), todos `*.hikcentralconnect.com`.

> El `areaDomain` que devuelve el token es el que hay que usar después
> ("do not hardcode the domain"). El host configurado solo sirve para pedir el
> token; `hkc_whoami` muestra los dos.

## Configuración

```sh
pnpm add-device --hkc        # pide AK/SK y el host regional, y valida contra la nube
```

Equivalente manual en `.env` (valores ocultos, 600, git-ignored):

```
HIKCONNECT_APP_KEY=
HIKCONNECT_SECRET_KEY=
HIKCONNECT_AREA_DOMAIN=https://isgp-team.hikcentralconnect.com
```

| variable | para |
|---|---|
| `HIKCONNECT_APP_KEY` / `HIKCONNECT_SECRET_KEY` | credenciales de la app |
| `HIKCONNECT_AREA_DOMAIN` | host regional (bootstrap del token) |
| `HIKCONNECT_READONLY=1` | desregistra las tools de escritura |
| `HIKCONNECT_ENV_FILE` | `.env` alternativo (como los otros servers) |

Sin credenciales el server **arranca igual** y sirve el catálogo completo; la
llamada falla nombrando la variable que falta, nunca su valor.

## Tools (26)

| tool | qué hace |
|---|---|
| `hkc_whoami` | areaDomain, validez del token y días restantes |
| `hkc_system_info` | systemGUID + servicepackage (qué servicios tiene la cuenta) |
| `hkc_area_list` / `hkc_area_detail` | áreas y su `areaPath` (con `failed[]` por área) |
| `hkc_area_create` | **WRITE**: crea un área hija (`parentAreaID "-1"` = raíz) |
| `hkc_area_add_resource` | **WRITE**: asocia recursos (cámaras, alarmInput/alarmOutput, vehicle, door) a un área |
| `hkc_area_remove_resource` | **WRITE**: quita recursos de su área por `resourceIds`; el área **no** se borra (la OpenAPI no permite borrar/renombrar/mover áreas) |
| `hkc_device_list` / `hkc_device_detail` | equipos por página y ficha por serial |
| `hkc_device_manage` | **HÍBRIDA**: zonas horarias (lectura), alta con serial + verifyCode, edición, borrado y refresh |
| `hkc_camera_list` | cámaras por área / deviceSerialNo / cameraID |
| `hkc_camera_capture` | foto fija de un canal (`deviceSerial` + `channelNo`); URL firmada 15 min e `isEncrypted` (1 = cifrada, no abre como JPEG) |
| `hkc_live_address` | URL de video (vivo o playback). Devuelve la URL, no el video |
| `hkc_record_search` | segmentos de grabación en una ventana |
| `hkc_alarm_log` | histórico de alarmas (la guía limita `timeRange` a 1 día) |
| `hkc_alarm_poll` | drena la cola MQ: subscribe → messages → complete (ACK) |
| `hkc_webhook_query` | configuración del push webhook |
| `hkc_webhook_save` | **WRITE**: guarda el webhook (una config por cuenta) |
| `hkc_isapi_passthrough` | ISAPI crudo a un equipo detrás de la nube |
| `hkc_api_call` | cualquier ruta documentada que no tenga tool propia |
| `hkc_knowledge_search` | búsqueda **offline** en el corpus local |
| `hkc_doctor` | diagnóstico sin credenciales, cada check con su `fix` |

### Control de acceso (ACS) — 4 tools híbridas

| tool | qué hace |
|---|---|
| `hkc_acs_access` | niveles de acceso (alta/edición/borrado, recursos asociados, personas con acceso) y plantillas de horario |
| `hkc_acs_persons` | personas de la nube: listar, ficha, QR dinámico, alta rápida, foto, borrado; y grupos/departamentos |
| `hkc_acs_events` | fichajes por ventana, puertas por área, pases temporales y mando remoto de puerta |
| `hkc_acs_vehicles` | vehículos por área (alta/edición) y conductores (alta/edición/borrado, grupos) |

Las 4 leen siempre y escriben con `confirmed:true` + `dry_run` (default `true`).
Con `HIKCONNECT_READONLY=1` **siguen visibles** (son híbridas) pero cada rama de
escritura se niega sola. `hkc_device_manage` funciona igual: `timezones` es
lectura y `add`/`update`/`delete`/`refresh` se niegan solas.

Los bodies son los **literales** de la guía OpenAPI V2.15.500, no inventados. Lo
que más sorprende y hay que saber:

- **La paginación no es uniforme**: `pageIndex`/`pageSize` casi siempre, pero
  `vims/v1/tempauth/list` usa **`pageNum`/`pageSize`** y su respuesta no trae total.
- **El filtro va anidado**: `{filter:{...}}` en `persons/list` y
  `{searchCriteria:{...}}` en los fichajes.
- La página de **niveles de acceso** va dentro del body
  (`{accessLevelSearchRequest:{pageIndex,pageSize,searchCriteria:{...}}}`) y la
  lista vuelve envuelta en `accessLevelResponse.accessLevelList`; en cambio
  `persons/list` devuelve la lista en la **raíz**.
- `persons/quick/add` llama a los niveles **`aceessLevelList`** (con doble "e"):
  es el nombre del fabricante, no un typo.
- `clientLocalTime` (QR, pases temporales) lleva offset numérico
  (`2026-10-21T18:05:00-06:00`), nunca `Z`.
- **`/vims/v1/tempauth/add` no existe** en la plataforma: solo `list`, `get`,
  `update` y `delete`.

## Contratos verificados (no re-derivar)

- **Paginación**: `pageIndex`/`pageSize` (1..500) y `totalCount`. **No** existen
  `pageNo` ni `total` (eso es de HPP).
- **`online` de una cámara es un STRING** (`"1"`/`"0"`); `onlineStatus` de un
  equipo es un número. Ausente = **unknown**, nunca offline.
- **`deviceSerialNo`** es el nombre del campo en `devicedetail/get` (no `deviceSerial`).
- **`filter`** es un objeto anidado en `devices/get` y `areas/cameras/get`
  (`{ filter: { matchKey } }`), no un parámetro suelto.
- **La cola MQ**: los mensajes viven 3 días, un lote confirmado (`messages/complete`)
  **no se vuelve a pedir nunca**, y la suscripción se cancela sola si no se
  drena en 2 días. `hkc_alarm_poll` abre y cierra la suscripción alrededor de
  un único drenado, así que el ACK está garantizado por construcción.
- **Webhook vs. cola**: al configurar un webhook, la plataforma deja de
  entregar por cola. Son modos alternativos, no complementarios.
- **HLS/RTMP** solo existen en Singapur/N. América/S. América/Europa: en India y
  Rusia no hay playback sin plugin. El cifrado de stream los desactiva (solo
  EZOPEN).
- **`isapi/proxypass`**: cuerpo `{ method, url, id, contentType, body? }`; `url`
  es el uri ISAPI (`/ISAPI/...`) y `id` es el **device id** (el serial es la
  alternativa).
- Los 4 endpoints `GET` de la plataforma son `systemproperties`,
  `servicepackage`, `streamtoken/get` y `acs/v1/encryptinfo/get`.

## Seguridad

- Escritura = `confirmed:true` + `dry_run` (default `true`).
- `HIKCONNECT_READONLY=1` desregistra `hkc_area_create`,
  `hkc_area_add_resource`, `hkc_area_remove_resource` y `hkc_webhook_save`, y deja
  `hkc_isapi_passthrough` y `hkc_api_call` solo en lectura (GET / rutas de
  lectura del catálogo).
- `hkc_api_call` solo acepta rutas del **catálogo versionado**
  (`packages/shared/src/catalog/hkcEndpoints.ts`, 117 rutas generadas de la
  guía): una ruta inventada no sale.
- Los secretos nunca viajan por argumentos de tool ni por el chat.

## Catálogo de endpoints

```sh
node scripts/build-endpoint-catalog.mjs   # regenera packages/shared/src/catalog/hkcEndpoints.ts
```

El parser lee la guía extraída en `.knowledge/raw/Hik-Connect for Teams OpenAPI*.txt`
(el verbo, el cuerpo y la descripción de cada API) y emite un fichero versionado
para que un clon sin `doc/` siga sabiendo qué rutas existen.
