# Hik-Connect for Teams: pruebas de alta de dispositivos

Fecha: 2026-10-30  
Entorno: cuenta HKC `ius.hikcentralconnect.com` (0 dispositivos al inicio), NVR `NVR Nave` (`GR7399999`), ACS `prueba` (`DS-K1T342MFWX-E1`).

## 1. Alta correcta del NVR

Flujo usado:

1. `hd_hikconnect_info({ device: 'nvr' })` obtuvo el serial corto, el estado de Hik-Connect y un `verifyCodeRef` de un solo uso. El código de verificación nunca se devolvió ni se registró.
2. `hkc_device_manage` con `action: 'add'`, `confirmed: true` y `dry_run: true` mostró el body con `ezvizVerifyCode: '***'`. No se envió nada.
3. Alta real con `dry_run: false`, usando un `verifyCodeRef` nuevo.

Resultado:

```json
{
  "addDeviceResponse": {
    "failed": 0,
    "succeeded": 1,
    "total": 1,
    "deviceList": [
      { "alias": "NVR Nave", "deviceSerial": "GR7399999" }
    ]
  }
}
```

Verificación posterior: `hkc_device_list` mostró el NVR en línea (`onlineStatus: 1`), zona horaria `25`, área `HikMCP Demo`.

## 2. Error EVZ20013: equipo ya agregado a otra cuenta

Equipo de prueba: ACS `DS-K1T342MFWX-E1`, serial corto inferido `FW4685808`.

La solicitud se envió correctamente y el envelope de la API respondió `errorCode: "0"`, pero el resultado real fue:

```json
{
  "addDeviceResponse": {
    "failed": 1,
    "succeeded": 0,
    "total": 1,
    "deviceList": [
      {
        "alias": "",
        "deviceId": "",
        "deviceSerial": "FW4685808",
        "errorCode": "EVZ20013"
      }
    ]
  }
}
```

Interpretación: **el equipo ya está agregado a otra cuenta de Hik-Connect**. No es un error de serial ni de código de verificación. Hay que liberarlo desde la cuenta actual (o con el instalador/propietario) antes de reintentar.

## 3. Error EVZ20007: equipo fuera de línea

Para simularlo se deshabilitó Hik-Connect en el NVR por ISAPI:

```http
PUT /ISAPI/System/Network/EZVIZ
```

```xml
<EZVIZ version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <enabled>false</enabled>
</EZVIZ>
```

Tras la deshabilitación, `hd_hikconnect_info` mostró `enabled: false`, `registerStatus: false`. El alta en HKC devolvió:

```json
{
  "addDeviceResponse": {
    "failed": 1,
    "succeeded": 0,
    "total": 1,
    "deviceList": [
      {
        "alias": "",
        "deviceId": "",
        "deviceSerial": "GR7399999",
        "errorCode": "EVZ20007"
      }
    ]
  }
}
```

Interpretación: **el equipo no está disponible para la plataforma porque Hik-Connect está deshabilitado o el equipo no tiene conexión**. En campo, revisar alimentación, red, puerta de enlace, DNS y que Hik-Connect esté habilitado.

El NVR se restauró con `enabled: true`; `registerStatus` volvió a `true` y el equipo se volvió a agregar correctamente como `NVR Nave`.

## 4. Hallazgo adicional: EVZ60019 en video en vivo

`hkc_live_address` para el canal en línea devolvió:

```text
EVZ60019: Encryption is enabled and parameter code is empty
```

El NVR tiene `streamEncrypteEnabled: true`; para obtener la URL en vivo desde HKC hay que enviar el `code` de cifrado del stream. No se envió ningún código en las pruebas. Alternativas: obtenerlo por el flujo autorizado de la plataforma o usar HikCentral/ISAPI para el video.

## 4.1 Actualización: live view resuelto con `codeRef`

`hkc_live_address` ahora acepta `code` o `codeRef` (un `vcr_...` de `hd_hikconnect_info`), pero no ambos. El `codeRef` se lee del vault temporal sin consumirse y el código nunca se imprime.

Prueba real: se usó el **mismo código de verificación del alta** como `code` y HKC devolvió la URL EZOPEN del canal 2 (`GR7399999/2.live`). Conclusión: en este NVR, el código de verificación de Hik-Connect y la clave de cifrado del stream son el mismo valor; **HKC no genera ninguno de los dos**. Si otro equipo tiene una clave distinta, hay que tomarla de `System > Security > Stream Encryption` (no de la contraseña de administrador, salvo que el instalador las haya igualado).

`EVZ60019` significa exactamente eso: el equipo tiene cifrado de stream y la petición no llevó `code`. Para RTMP/HLS, `expireTime` debe ser de al menos 30 segundos.

## 5. Estados y recomendaciones

- El alta puede devolver `errorCode: "0"` a nivel envelope y aun así fallar. **Siempre revisar `data.addDeviceResponse.failed`.**
- `EVZ20013`: ya está en otra cuenta.
- `EVZ20007`: fuera de línea / Hik-Connect deshabilitado.
- `EVZ20010`: código de verificación incorrecto.
- `EVZ20014`: serial incorrecto.
- `EVZ20017`: ya está en tu propia cuenta.
- `EVZ20002` / `CCF021307`: el equipo no existe o no corresponde a la región de la cuenta.
- Cámaras en el NVR: las que aparecen offline suelen ser canales PoE sin cámara física o con IP mal configurada. Para canales manuales, revisar IP, usuario, contraseña y conectividad; no asumir que el problema es Hik-Connect.

## 6. Pruebas de mantenimiento y errores adicionales

### 6.1 `update`: nombre y zona horaria

`update` funciona con `deviceId`, `name` y `timeZoneId`. Se probó cambiar `NVR Nave` a `NVR Nave QA` y regresarlo, sin cambiar la zona (25).

Hallazgo: la guía marca `timeZone` como opcional, pero la plataforma lanza un NPE si no se envía:

```text
LAP000020: Cannot invoke ... UpdateDevicesVo$TimeZone.getId() ... because getTimeZone() is null
```

Por eso el handler ahora resuelve la zona actual con `devices/get` cuando no se pasa `timeZoneId`, y siempre envía `timeZone` en el body. Probado después del fix: `update` sin `timeZoneId` tomó `25` automáticamente y funcionó.

### 6.2 `refresh`: timeout de la plataforma

`refresh` sobre el NVR en línea devolvió:

```text
Hik-Connect unreachable at https://ius.hikcentralconnect.com:
The operation was aborted due to timeout
```

Se repitió y volvió a fallar. El equipo siguió en línea (`onlineStatus: 1`); se registra como limitación del endpoint, no como equipo caído.

### 6.3 `EVZ20017`: equipo ya agregado a tu propia cuenta

Al reintentar el alta del mismo NVR (ya agregado) con un `verifyCodeRef` válido:

```json
{
  "addDeviceResponse": {
    "failed": 1,
    "succeeded": 0,
    "total": 1,
    "deviceList": [
      { "deviceSerial": "GR7399999", "errorCode": "EVZ20017" }
    ]
  }
}
```

Interpretación: el equipo ya está en la cuenta. La plataforma valida esta condición antes que el código de verificación. Para reproducir `EVZ20010` hay que eliminar el equipo y volver a intentar el alta; ver 6.5.

### 6.4 Serial inválido

Con `serialNo: "ZZZZ9999"` y un código cualquiera, HKC devolvió `EVZ10001` en `addDeviceResponse`, no `EVZ20014`. En campo, un serial inexistente puede caer en `EVZ10001`; conviene validar el serial corto leído del equipo (`hd_hikconnect_info`) antes de interpretar el código.

### 6.5 `EVZ20010`: código de verificación incorrecto

Para forzar la validación del código se eliminó el NVR y se intentó agregar de nuevo con `verifyCode: "0000000000"` (código deliberadamente incorrecto) importándolo a un área existente. El envelope vino en `"0"`, pero el resultado real fue:

```json
{
  "addDeviceResponse": {
    "failed": 1,
    "succeeded": 0,
    "total": 1,
    "deviceList": [
      { "deviceSerial": "GR7399999", "errorCode": "EVZ20010" }
    ]
  }
}
```

`EVZ20010` es el código correcto para “código de verificación incorrecto”. Después se volvió a agregar el NVR con un `verifyCodeRef` fresco y `succeeded: 1`; el nuevo `deviceId` fue `8cb024d356e24d60866de91097cbf94d`.

Hallazgo adicional: HKC crea un área con el nombre del dispositivo incluso en intentos de alta fallidos (por ejemplo `NVR Duplicado`, `NVR Codigo Malo`, `NVR Serial Invalido`). Si se repite el mismo nombre, el alta falla antes con `OPEN000510: Area name already exist`. Para probar códigos, usar un nombre nuevo o importar a un área existente con `importToArea: true` y `areaID`.

## 7. Seguridad

- El código de verificación se guarda solo en el vault temporal local (`HIKMCP_ONBOARD_DIR`, TTL corto) y se consume al hacer el alta real.
- El código nunca se imprime en la conversación, la auditoría ni los cuerpos de respuesta.
- `verificationCode` y `ezvizVerifyCode` se enmascaran en las herramientas.

## 8. Alarmas y lecturas adicionales

`hkc_alarm_log` recibe `timeRange` como objeto, no como texto:

```json
{
  "pageIndex": 1,
  "pageSize": 3,
  "timeRange": { "beginTime": "2026-10-30 00:00:00", "endTime": "2026-10-30 23:59:59" },
  "areaID": "849ba04f192b4a799e8d0f98f411bb69"
}
```

La API devuelve la lista en `alarmLogList` (no en `alarmInfo` ni `element`). El handler ya normaliza `total`, `elements` y `moreData`; `moreData: 1` significa que hay más páginas.

Prueba real: devolvió 3 alarmas de intrusión (`eventType: 10103`) del canal `iDS-2CD7146G2-IZS  1`, con `moreData: 1`. Los eventos traen `guid`, `timeInfo.startTime`, `eventSource.sourceName`, `alarmRule.name` y URL de imagen en `apiius.ezvizlife.com` (cifrada).

Otras lecturas:

- `hkc_alarm_poll` devolvió `batch_id: "0"`, `count: 0`, `remaining: 0`; la cola MQ estaba vacía.
- `hkc_webhook_query` devolvió todo nulo: no hay webhook configurado. Webhook push y MQ poll son incompatibles; hay que elegir uno.
- `hkc_acs_persons` devolvió una persona en la nube (`personCode: 1108975124`), aunque `total` vino nulo porque la API usa `personList`.

## 9. Ciclo de vida de recursos en áreas

La OpenAPI de Hik-Connect for Teams solo expone alta de área, consulta, alta de recursos y **baja de recursos**. No hay endpoint para borrar, renombrar ni mover áreas; tampoco hay una operación atómica para mover un recurso entre áreas (se hace quitando y volviendo a asociar).

`POST /api/hccgw/resource/v1/areas/resources/delete` recibe `{ "ids": [...] }`, pero esos `ids` son **IDs de recurso** (el `id` que devuelve `hkc_camera_list`), no el `areaID`. Probar con un `areaID` devuelve `OPEN000009: delete resource failed resource not found{CCF000003}` y el área sigue existiendo.

Prueba real con `hkc_area_remove_resource` sobre `IPCamera 16` (canal 16 del NVR, fuera de línea):

1. Dry-run con `confirmed:true`: devolvió el body `{"ids":["0d6788fadb094650acd1374e4a9fa9cf"]}` y no envió nada.
2. Baja real (`dry_run:false`): `removed:true`; `hkc_camera_list` pasó de 16 a 15 recursos.
3. Re-alta con `hkc_area_add_resource` usando `channelID` del canal 16 (`137080fa37684927914808578510457e`): `applied:true`, `errorCode:"0"`.
4. Verificación: `hkc_camera_list` volvió a 16 recursos; `IPCamera 16` reapareció con un **nuevo** `id` de recurso (`92afea46b83a490a9d4539c198a33017`) y `online:"0"`.

Conclusión: la baja de recursos funciona y es reversible; el área permanece. Para mover un recurso: quitarlo de un área y volver a asociarlo en la otra. Las áreas de prueba creadas por altas fallidas (`ACS Prueba`, `NVR Offline Test`, `NVR Duplicado`, `NVR Codigo Malo`, `NVR Serial Invalido`) no se pueden eliminar con esta API.

## 10. Snapshot y PTZ

### 10.1 Snapshot por OpenAPI

`hkc_camera_capture` usa `POST /api/hccgw/resource/v1/device/capturePic` con `deviceSerial` y `channelNo`. Devuelve `captureUrl` (firmada, válida 15 minutos) e `isEncrypted`.

Prueba real sobre el NVR `GR7399999`, canal 2: la captura se generó correctamente, pero devolvió `isEncrypted: 1`. Esto significa que la imagen está cifrada por **stream encryption** y no se puede abrir como JPEG normal sin el proceso de desencriptado del fabricante. La tool lo reporta como `viewable: false`; no intenta descargarla ni presentarla como foto válida.

En cuentas o equipos sin stream encryption, `isEncrypted` será `0` y la URL abre la foto directamente.

### 10.2 PTZ

La OpenAPI de Hik-Connect no tiene una ruta PTZ propia. El control se hace por `hkc_isapi_passthrough` contra `/ISAPI/PTZCtrl/...` del equipo.

En el NVR de prueba, `GET /ISAPI/PTZCtrl/channels/2/capabilities` respondió `enabled: false`: el canal 2 (`iDS-2CD7146G2-IZS`) no es una cámara PTZ, así que no se pudo probar movimiento. En un equipo PTZ real, `hkc_isapi_passthrough` ya permite enviar los comandos ISAPI (`continuous`, `presets`, etc.) con `confirmed:true` y `dry_run` por defecto.

