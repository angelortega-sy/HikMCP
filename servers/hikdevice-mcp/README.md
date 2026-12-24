# hikdevice-mcp

Servidor MCP para hablar con el **grabador** por su API nativa (ISAPI), no con
la plataforma de gestión. 56 tools (incluida `hd_isapi_call`, la passthrough ISAPI validada, las cinco `hd_onvif_*` para cámaras de terceros, más `hd_lan_scan` / `hd_onboard_status` para el barrido de red estilo hiktools y `hd_fleet_health` para la ronda multi-sitio): inventario real por cámara, espacio en disco
local, estado de cada canal, búsqueda de video grabado, eventos (push y poll),
control de acceso (capacidades, permisos/horarios, política de máscara y
temperatura, tarjetas, biometria, lectores, puertas, grupos, intercom, voz) y autodiagnóstico.
Verificado en vivo contra un
`DS-7616NXI-K2/16P/VPro` con firmware `V4.90.310`.

## Antes que nada: qué credenciales pide esto

`HIKDEVICE_USER` / `HIKDEVICE_PASS` son **cuenta admin del grabador**, no de
HikCentral. No son equivalentes y no se pueden intercambiar. Quien conecte este
server entrega **control total del equipo**: puede leer el video, ver las
cámaras que tienen, y reiniciar el NVR. `HIKDEVICE_READONLY=1` desregistra las 12
tools de escritura, pero el resto de la cuenta admin sigue dando mucho poder.

No lo pongas en un cliente MCP compartido o accesible desde internet.

## Por qué un server aparte

ISAPI es una **segunda API, distinta del gateway**: vive en
`http://<host>/ISAPI`, **puerto 80, HTTP plano** (no https) y autentica con
**HTTP Digest MD5** —y, si el firmware lo desactiva, el **login de sesión** de
ISAPI (cookie `WebSession`)— en vez de HMAC. Sobre todo: **funciona aunque la plataforma
de gestión esté caída**. Por eso es un server independiente y no un tool más de
hikcentral — la disponibilidad no debería depender de que el
gestor esté vivo.

## Tools

### Lectura (28)

Las 5 lecturas de acceso a control de acceso (`hd_acs_doors`,
`hd_acs_workstatus`, `hd_acs_events`, `hd_acs_capabilities`,
`hd_acs_intercom`) están en la sección ACS de más abajo.

| Tool | Qué responde |
| --- | --- |
| `hd_lan_scan` | **¿qué ves?** Barre una subred privada (/24 max) por TCP en 80/8000/554 y dice qué hosts responden, con guess (`hikvision_candidate` = 80+8000 abiertos, pista no prueba). Sin credenciales. Solo rangos privados |
| `hd_onboard_status` | **¿qué falta por agregar?** Cruza el barrido con tus perfiles: `seen` / `already_added` / `new_candidates` / `configured_not_seen`. La vista estilo hiktools para decidir altas con `pnpm add-device` |
| `hd_sadp_scan` | **descubrimiento SADP.** UDP 37020 a multicast/broadcast; encuentra equipos Hikvision aunque tengan IP equivocada o no estén configurados. Sin credenciales y solo LAN privada. Read-only |
| `hd_sadp_activate` | activa un equipo nuevo por MAC + password. Write: exige `confirmed` y `dry_run`, y nunca devuelve ni audita el password |
| `hd_sadp_set_network` | cambia IP/máscara/gateway/DHCP/puertos por SADP. Write: exige `confirmed` y `dry_run`; puede dejar el equipo inalcanzable |
| `hd_onvif_discover` | **descubrimiento ONVIF.** WS-Discovery UDP 3702 (multicast/broadcast) devuelve XAddr, UUID, scopes y tipo. Sin credenciales y solo LAN privada. Read-only |
| `hd_onvif_info` | fabricante, modelo, firmware, serial, XAddr de device/media/PTZ y perfiles del equipo ONVIF. Usa su usuario/contraseña o los del perfil |
| `hd_onvif_stream` | URL RTSP del perfil (main o sub) vía `GetStreamUri`. Devuelve la URL, no el vídeo |
| `hd_onvif_snapshot` | URL de snapshot vía `GetSnapshotUri`; con `download:true` lo guarda en un archivo temporal y nunca devuelve la imagen inline |
| `hd_onvif_ptz` | estado/movimiento PTZ (`status`/`stop`/`continuous`/`absolute`). Write: exige `confirmed` y `dry_run`; solo aplica si el equipo expone PTZ |
| `hd_fleet_health` | **ronda del NOC.** Corre `hd_site_health` en TODOS tus perfiles y devuelve veredicto por equipo + rollup (`ok`/`warning`/`critical`). Un equipo que no responde sale como `unreachable` (flota en `critical`: sitio ciego) sin tumbar la ronda |

| Tool | Qué responde |
| --- | --- |
| `hd_site_health` | **empieza por aquí.** Veredicto compuesto del grabador: disco, canales, montajes, y alarmas opt-in. Cada finding nombra la tool que lo responde. |
| `hd_device_info` | modelo, serial, firmware |
| `hd_hikconnect_info` | **puente a Hik-Connect for Teams.** Modelo, serie corta (la que pide la plataforma) y estado EZVIZ (`enabled`/`registerStatus`/`bindStatus`/servidor). Si hay código de verificación, devuelve un `verifyCodeRef` de un solo uso (10 min) para `hkc_device_manage add`: el código nunca sale en la respuesta, el chat ni el audit |
| `hd_system_info` | hora y estado del sistema (con fallback: `/System/SystemInfo` da 403 con admin) |
| `hd_storage_checks` | discos: capacidad, libre, % usado, salud. **Los números del firmware vienen en MB.** |
| `hd_storage_mounts` | dónde está montado el video |
| `hd_record_tracks` | pistas de grabación. **No prueba que no haya video**: en el firmware medido los 16 tracks devuelven `Enable="false"`, `Size=1`, `Duration=P0DT0H` y aun así `hd_video_search` sí encuentra segmentos |
| `hd_video_search` | **busca el video grabado** de un canal en una ventana horaria (`POST /ContentMgmt/search`) y devuelve un `playback_uri` RTSP por segmento. Es la vía para investigar un incidente cuando no hay registro del evento, porque ISAPI **no guarda historial de alarmas** (su capítulo `/ISAPI/Event` es solo push y streaming). Tres cosas medidas en vivo que la tool resuelve por ti: el track de un canal es `canal x 100 + 1` (canal 8 = **801**; mandar el id crudo responde `400 Invalid track id`), el firmware **ignora el offset y el `TimeType`** y compara los dígitos contra su **reloj local** (las etiquetas `...Z` de los segmentos son hora local, medido contra el gateway), así que la tool manda la hora local tal cual y convierte a hora del grabador lo que llega con zona; un `0 matches` trae `finding` + `next_steps` porque un 0 por desfase horario es indistinguible de un 0 por falta de grabación. La respuesta incluye `searched_window_device`, `searched_window_utc`, `time_interpreted_as`, `recorder_clock_at_query` y, por segmento, `start_local`/`start_utc`. `playback_uri` es RTSP: lo abren VLC, ffmpeg, VSPlayer o go2rtc/MediaMTX, **ningún navegador** |
| `hd_input_channels` | inventario por cámara: IP, puerto de gestión, modelo, serial, firmware |
| `hd_channel_status` | estado de cada canal ya traducido: `state` (`online`/`offline`/`unknown`), la causa (`detect`) y **qué revisar** (`advice`) |
| `hd_channel_search` | cámaras IP de la LAN que el grabador ve y aún no están en un canal (para adoptarlas con `hd_channel_add`). Lista vacía = respuesta válida, no error. **Tarda 6,4–7,5 s**: es el equipo quien reexplora la LAN, así que con el timeout por defecto (10 s) roza el límite; si caduca, sube `HIKDEVICE_TIMEOUT_MS` |
| `hd_network_interfaces` | interfaces de red del equipo |
| `hd_net_check` | **¿red o equipo?** TCP directo a grabador + cámaras (descubiertas por IP): `host_up` / `ports_closed` / `host_down` con `advice`. Un refused NO es host caído |
| `hd_knowledge_search` | **sin equipo ni credenciales.** Búsqueda offline en el corpus de manuales ISAPI local (`.knowledge/raw`): códigos de error, endpoints, enums. Léxica (BM25) y, si el índice híbrido existe (`pnpm build-embeddings`), también semántica (embeddings ONNX locales). Si no hay corpus, dice cómo generarlo |
| `hd_doctor` | **sin equipo ni credenciales.** Por qué no conecta este server, según la config que el proceso resolvió de verdad (no la del `.env` en disco): perfiles, `HIKDEVICE_PROFILES`, forma del host y si `HIKDEVICE_READONLY=1` está ocultando escrituras. `probe:true` añade un TCP al 80 y un `deviceInfo` autenticado, que separa "config mal" de "red caída" y distingue 403 (faltan permisos) de 401 (credenciales). Cada hallazgo trae su `fix`. Nunca imprime un valor de secreto |
| `hd_event_capabilities` | qué tipos de evento soporta el equipo (el del laboratorio reporta 53) |
| `hd_event_stream` | ventana de eventos en vivo (Arming Mode). Default `budgetMs: 12000` (cubre el heartbeat de ~10 s; con menos suele dar 0 eventos). `truncated: true` es el resultado **normal** |
| `hd_event_http_hosts` | listening servers configurados para eventos push (Listening Mode). Traduce cada slot a `state` (`configured`/`empty`) + `target` + `advice` |
| `hd_event_watch` | **Escucha acotada**: bindea el `portNo` del slot httpHosts en `0.0.0.0` durante `budgetMs` (1–30 s, por defecto 15) y devuelve los eventos que lleguen, deduplicados, con `target_is_this_machine` para detectar el fallo silencioso nº1 (el grabador apuntan a otra IP). No reescribe la config del equipo ni devuelve los bytes de las fotos |
| `hd_event_http_test` | `POST /Event/notification/httpHosts/<ID>/test`: comprueba que el equipo alcanza el listening server ya configurado |

### Control de acceso (ACS) — 11 tools

Las 9 híbridas leen y escriben en el mismo tool: la parte de lectura sigue viva
con `HIKDEVICE_READONLY=1` (READONLY solo desregistra las tools `write:true`), y
la parte de escritura se rechaza sola en modo readonly. Todas están **medidas en
vivo** contra un DS-K1T342MFWX-E1 (`verified_live:true`), no deducidas del
manual: los cuerpos came de la colección Postman del fabricante y de lo que
responde el propio terminal.

| Tool | Qué responde |
| --- | --- |
| `hd_acs_capabilities` | **¿qué soporta este terminal?** Lee `/AccessControl/capabilities` (**raíz plana con 121 flags `isSupport*`**), `CardInfo/capabilities`, `UserRightPlanTemplate/capabilities` y `AcsCfg/capabilities`: qué soporta, cuántas tarjetas por persona, longitud del número, tipos de tarjeta y el rango de plantillas de permiso (1-1024). Una ruta que el terminal rechaza sale en `unavailable`, no tumba la tool. **Empieza aquí** |
| `hd_acs_rights` | **permisos y horarios**: plantilla de permiso (`UserRightPlanTemplate`), plan semanal (`UserRightWeekPlanCfg`, con `WeekPlanCfg` por día y `TimeSegment`), grupo de festivos (`UserRightHolidayGroupCfg`) y **plan de festivos** (`UserRightHolidayPlanCfg`: son dos recursos distintos, no dos nombres del mismo). `scan:true` **clasifica** `configured` / `unconfigured` / `not_readable` en vez de deducir "existe" del 200 (el terminal responde 200 con la plantilla por defecto a cualquier id) y `scanMax` acota el barrido |
| `hd_acs_policy` | **política de acceso**: estrategia de máscara (`maskDetection`) y umbrales térmicos (`AcsCfg`). Al escribir descubre el nombre del campo que usa el propio terminal y devuelve `applied[]` con ruta, estado y cuerpo |
| `hd_acs_cards` | **tarjetas**: cuántas hay (`CardInfo/Count` → `{CardInfoCount:{cardNumber}}`), búsqueda paginada (`CardInfo/Search`) y la que acaba de pasar el lector (`CaptureCardInfo`). Da de alta con `PUT CardInfo/SetUp` (`{CardInfo:{employeeNo,cardNo,cardType,checkCardNo,checkEmployeeNo}}`) y borra con `PUT CardInfo/Delete` (`{CardInfoDelCond:{CardNoList:[{cardNo}]}}`): el `CardInfoDelCond` lo dicta el propio `CardInfo/capabilities` |
| `hd_acs_users` | personas: lista (`UserInfo/Search`), **modifica** (`UserInfo/Modify`) y **borra** (`UserInfo/Delete` → `{UserInfoDelCond:{EmployeeNoList:[{employeeNo}]}}`). El alta sigue en `hd_acs_user_add`. No hay GET por id: para modificar se lee el registro por búsqueda y se reescribe encima (read-modify-write) |
| `hd_acs_biometrics` | **huellas y rostros**: cuántas huellas hay (`FingerPrint/Count`), los límites (`FingerPrintCfg/capabilities`), la captura en el terminal (`CaptureFingerPrint`, `CaptureFaceData`), y las bibliotecas de rostros (`/Intelligent/FDLib/Count`, `/capabilities`): `blackFD` e `infraredFD`, cuántos registros y cuánto caben. Busca en la biblioteca (`FDSearch`) y borra huella o rostro. **El modelo facial (`modelData`) no se devuelve**: es biometría que no sirve fuera del terminal |
| `hd_acs_readers` | **lectores de tarjeta**: `CardReaderCfg` (modo de verificación por defecto, umbrales de coincidencia de rostro y de huella, funciones del lector), `CardReaderPlan`, `CardVerificationRule`, `CardReaderAntiSneakCfg` y `WiegandCfg` (raíz plana) |
| `hd_acs_doors_config` | **puertas**: `Door/param/<n>` (**raíz plana**, con tipo magnético, botón, duración de apertura, cerrojo, tarjeta leader y alarma de puerta abierta) y `DoorStatusPlan`. Las contraseñas de puerta (stress/super) **no salen nunca** |
| `hd_acs_groups` | **grupos y plan de verificación**: `GroupCfg` (con su `ValidPeriodCfg`), `VerifyPlanTemplate` y `VerifyHolidayGroupCfg` |
| `hd_acs_intercom` | **intercomunicador** (solo lectura): `callerInfo`, `callStatus`, `WorkStatus` (cerraduras), las teclas (`keyCfg?type=virtualKey`) y el alta SIP (`deviceCommunication`). La contraseña SIP **no** se devuelve: la lectura no la trae y es una credencial del terminal |
| `hd_acs_voice` | **voz del terminal**: `customPrompt` (los tres avisos: desconocido, acceso permitido, acceso denegado) y `AccessControlCustomAudioMgr/CustomAudioParams` (9 tipos de audio). Ambos cuerpos van **sin nodo raíz**, que es como los acepta el equipo |

### Escritura (10) — doble gate

Exigen `confirmed: true` y soportan `dry_run` (que por defecto **no envía nada**).
`HIKDEVICE_READONLY=1` las desregistra y `runTool` las rechaza igual.

| Tool | Efecto |
| --- | --- |
| `hd_acs_user_add` | da de alta una persona en un terminal ACS (`PUT /AccessControl/UserInfo/SetUp`). La cara/huella se capturan en el equipo (FDLib): aquí solo viaja la ficha |
| `hd_acs_door_open` | abre en remoto la puerta del terminal ACS (`PUT /AccessControl/RemoteControl/door/<doorNo>`). Cuerpo fijo `<RemoteControlDoor><cmd>open</cmd>` verificado en vivo 2026-10-05 (DS-K1T342MFWX-E1: `statusCode:1`, puerta abierta confirmada físicamente). `confirmed` se exige también en `dry_run`: el preview no es un pase libre |
| `hd_event_subscribe` | activa tipos de evento en el equipo |
| `hd_event_http_set` | configura el listening server al que el equipo sube los eventos (Listening Mode) |
| `hd_event_trigger_set` | agrega acciones al linkage de un trigger (`PUT /Event/triggers/<id>`, p. ej. `VMD-8`) sin quitar las que ya tiene: lee el trigger, conserva sus notificaciones y solo suma las pedidas. Sirve para activar `center` (notificar al centro de vigilancia, que es lo que empuja la alarma al host HTTP) manteniendo `record` |
| `hd_channel_add` | edita un canal del grabador (`PUT /channels/<id>` de un solo nodo XML_InputProxyChannel, no `POST` ni lista completa); la contraseña de la cámara nunca se devuelve. PUT por canal verificado en vivo 2026-10-01 con admin (ch15→192.168.1.83: OK, canal online). Con `connMode` se cambia el método: `manual` ata la dirección dada, `plugplay` devuelve el slot a la adopción del grabador (entonces reasigna IP PoE y renombre él solo). Reglas medidas en vivo: **un slot plug&play rechaza (403) cualquier edición de parámetros** — primero se flipea a manual con la forma de la web (`name`, `streamType`, tails; el usuario en claro vale, no hace falta el hash); **dos canales no pueden apuntar a la misma IP** (el segundo PUT da 403 hasta liberar la IP); el revert a plug&play sin dirección da 400 (hay que mandar dirección+credenciales y el NVR las sustituye al adoptar). Mudanza completa verificada 2026-10-01: ch15→plugplay (reasignado a 192.168.254.17) y ch2→192.168.1.83 manual, online. |
| `hd_channel_move` | mueve una cámara de un canal a otro con la danza de 3 PUTs verificada (destino a manual, origen liberado, destino a la IP). Dos canales no comparten IP; la contraseña de la cámara nunca cruza el chat (`useRecorderPassword` reusa la del grabador) |
| `hd_channel_remove` | quita un canal del grabador; sus grabaciones dejan de ser alcanzables. Medido con cuentas **operator y admin**: responde **403** en ambos casos (firmware — DELETE real del canal 16 rechazado el 2026-10-01, el canal quedó intacto) |
| `hd_smart_test` | lanza un SMART test en un disco. **Puede afectar al disco.** |
| `hd_reboot` | reinicia el grabador |

## Eventos: poll o push

Hay dos modos (cap. 12 de la guía ISAPI) y **no son intercambiables**:

- **Arming Mode** (`hd_event_stream`): el MCP pide el stream al equipo. Es un
  *poll*: funciona en LAN y no expone nada.
- **Listening Mode** (`hd_event_http_set`): el equipo sube los eventos solos a un
  HTTP host. Aquí **la dirección se invierte**: el que hace el POST es el
  grabador, así que el receptor tiene que ser alcanzable *desde el NVR* — una IP
  de LAN o VPN, **nunca `127.0.0.1`**.

Para escuchar esos POSTs hay un receptor incluido:

```sh
pnpm listen-events            # 0.0.0.0:8899, imprime las IPs que puedes darle al equipo
pnpm listen-events --save-images
```

Es un **script y no una tool** a propósito: el server MCP no abre puertos de
larga vida. El receptor imprime en JSON lo que llega (XML, JSON o
`multipart/form-data` con imagen adjunta) y responde 200 a cada evento. Luego
configura el equipo con `hd_event_http_set` (`confirmed: true`, primero con
`dry_run`) y comprueba la cadena con `hd_event_http_test`.

### La cadena completa, verificada en vivo

`hd_event_http_test` da **403 en este firmware** (con operator y con admin), así
que la única prueba real es una alarma de verdad. Secuencia verificada el
2026-10-01 sobre un DS-7616NXI-K2/16P/VPro (V4.90.310):

1. `pnpm listen-events` en la máquina que va a recibir (debe escuchar en
   `0.0.0.0`).
2. `hd_event_http_set` con la **IP LAN de esa máquina** (p. ej.
   `192.168.10.11:8899`), nunca `localhost`.
3. `hd_event_trigger_set` sobre el trigger del canal (p. ej. `VMD-8`) con la
   acción `center` apuntando al slot `<ID>` de arriba. Sin `center` el NVR no
   empuja nada al host HTTP aunque el trigger tenga `record`.
4. Al pasar una persona llega el POST: `eventType: VMD`, `eventState: active`,
   `channelID: 8`, `targetType: human`, y `Extensions.eventPush` con
   `VMD&&<serial>,<fecha>,8,1.0`, que confirma el linkage.

El `channelID` del POST es la prueba de que el linkage es el que querías: si sale
otro canal, el trigger apuntaba a otro.

## Configuración

```sh
HIKDEVICE_HOST=192.168.10.164   # sin https:// y sin /ISAPI
HIKDEVICE_USER=...              # admin DEL GRABADOR
HIKDEVICE_PASS=...
HIKDEVICE_READONLY=1            # recomendado
HIKDEVICE_TIMEOUT_MS=10000
HIKDEVICE_AUTH=auto             # auto|digest|session (ver abajo)
HIKDEVICE_SECRET_DIR=./secrets  # un archivo de credenciales por equipo
HIKDEVICE_ENV_FILE=             # otro .env en vez del de la raíz
```

**Auth (`HIKDEVICE_AUTH`, default `auto`).** La mayoría de firmwares hablan
**HTTP Digest**. Algunos lo desactivan y solo aceptan el *login de sesión* de
ISAPI (challenge + salt + iterations → SHA-256 → cookie `WebSession`).
- `auto` — Digest y, **solo si el equipo no ofrece ningún challenge Digest**, cae
  al login de sesión. Un equipo con Digest no paga ninguna petición extra y su
  comportamiento es idéntico al de antes.
- `digest` — solo Digest (como antes); nunca intenta una sesión.
- `session` — solo cookie `WebSession`, aunque el equipo ofrezca Digest (para
  firmware que ha roto el Digest).

El mismo valor se puede fijar por equipo en `secrets/<alias>.env`
(`HIKDEVICE_AUTH=session`) o en la raíz (`HIKDEVICE_PROFILE_<ALIAS>_AUTH=...`).
La cookie se cachea 5 min y se comparte entre llamadas en paralelo; si el equipo
la rechaza se vuelve a autenticar una vez. `hd_doctor` reporta la estrategia
resuelta por equipo en el hallazgo `HD_AUTH_MODE`.

Multi-equipo: un `secrets/<alias>.env` por equipo, selector `device` por
llamada. Ver `secrets/README.example.md`. El hot-reload es por `mtime`: editar
el archivo aplica en la **siguiente llamada**, sin reiniciar nada.

## Las tools hablan en palabras, no en códigos del firmware

Un agente que conecta este MCP **no lee la documentación**. Si `hd_channel_status`
devolviera el XML crudo de ISAPI, vería `online: "false"` — un **string**, y en
JavaScript cualquier string es *truthy* — y concluiría que la cámara está
encendida. Lo mismo con `status: 2` del gateway, que significa **caída**.

Por eso las tools traducen, y **conservan el valor crudo al lado** (el del
dispositivo manda; la traducción se suma):

```json
{"id":1,"ip":"192.168.254.16","managePort":8000,
 "state":"offline","detect":"notExist",
 "advice":"Recorder cannot reach the camera at all: check power,
           cabling/switch port, and that ipAddress still belongs to it."}
```

Un campo ausente o ilegible se marca `unknown`, **nunca `offline`**: es preferible
"no lo sé" a afirmar una caída que nadie midió. `hd_channel_status` y
`hd_site_health` comparten el mismo traductor a propósito, para que el agente no
aprenda dos verdades distintas.

## No uses la cuenta admin: `Operator` basta (medido)

El warning de arriba ("admin DEL GRABADOR") es el peor caso. La guía de ISAPI
§3.2 define tres niveles y **`Operator` es suficiente para diagnosticar el
sitio entero**. Medido el 2026-09-30 contra el lab con una cuenta real creada
en la web del grabador (con *Actualizar/Formatear*, *Apagado/Reinicio* y
*Configuración de parámetros* denegados):

```
[OK] hd_device_info  hd_system_info  hd_storage_checks  hd_input_channels
[OK] hd_channel_status  hd_network_interfaces  hd_storage_mounts
[OK] hd_record_tracks  hd_event_capabilities  hd_site_health
[DENIED] hd_event_stream   -> 403
[DENIED] hd_smart_test     -> 403
Lectura: 10/12 tools accesibles con esta cuenta.
```

`hd_smart_test` está denegada **incluso en lectura**, y es justo la tool cuyo
`action:'start'` gira el disco a tope. O sea: **el daño al disco es imposible
por diseño de la cuenta**, no solo por `HIKDEVICE_READONLY=1`.

Lo único que se pierde es el stream de alarmas. Y `hd_site_health` lo dice en
vez de mentir: con `includeEvents:true` y esa cuenta devuelve
`warning/EVENT_STREAM_UNREPORTED` y el resto del informe completo.

**Lo que NO se puede medir:** la escritura. `hd_reboot` y `hd_event_subscribe`
usan `dry_run`, que devuelve el PUT sin enviarlo, así que nunca prueban
permisos. El rol que ves en la UI del NVR es la respuesta fiable, no un
sondeo. Por eso la postura de dos capas: **cuenta `Operator` + `READONLY=1`**.

### La trampa: los permisos de la UI web NO protegen ISAPI

Medido el mismo día con una segunda cuenta del mismo equipo, rol **Invitado**
(`guest`), que en la web del grabador tiene solo 5 permisos de 23
(le concede búsqueda de registros, vista en directo y reproducción; le
**deniega** PTZ, audio bidireccional, vista en directo remota, grabación
manual, funcionamiento manual, formatear y reiniciar):

```
              Operator        Invitado
permisos UI      12 de 23        5 de 23
lecturas ISAPI   10/12           10/12        <- idéntico
denegadas     stream, smart_test  stream, smart_test
```

**Siete permisos menos en la UI y exactamente el mismo acceso por ISAPI.**
Lo único que limitó a `guest` fue **no ser Administrator**. El checkbox
granular no tuvo ningún efecto sobre la superficie REST.

Consecuencias, y esto importa si vendes el producto:

- **No puedes asegurar ISAPI deschequeando cajas en la web del grabador.**
  Es falsa sensación de seguridad: el cliente ve un panel de permisos
  restrictivo y asume que el acceso a disco y cámaras está cerrado. No lo está.
- Los únicos dos controles reales son el **nivel de la cuenta**
  (`Administrator` o no) y `HIKDEVICE_READONLY=1`.
- Por eso lo que hay que explicar al cliente no es "te he dado una cuenta
  limitada" sino **"te he dado una cuenta que no es Administrator"**, y
  todavía así el alcance real hay que medirlo con la sonda.

Verifica SIEMPRE con `probe-privileges.mjs` antes de entregar. La lista de
permisos de la UI no es evidencia de nada.

### Comprobar una cuenta antes de entregarla

```sh
node scripts/probe-privileges.mjs <alias>
```

Mide qué puede hacer de verdad la cuenta con la que se llama, y no imprime
ningún valor de secreto (se puede pegar en un ticket). Contrasta
`DENIED` (límite de la cuenta) con `ERROR`/`MISSING` (recurso o firmware que no
responde): son cosas distintas y el script no las mezcla.

Si el equipo es un NVR normal, `HIKDEVICE_PROFILES` no hace falta: basta un
archivo por cuenta en `secrets/`.

## Cablear el cliente

`opencode.jsonc` (raíz del repo) ya lo trae listo. Si lo haces a mano:

```jsonc
{ "mcp": { "hikdevice": {
  "type": "local",
  "command": ["node", "ruta/a/HikMCP/servers/hikdevice-mcp/dist/index.js"],
  "cwd": ".",
  "environment": { "HIKDEVICE_TIMEOUT_MS": "10000" }
}}}
```

**No pongas credenciales en `environment`**: el servicio en background no
hereda tu shell. El server las lee del `.env` de la raíz y de `secrets/`.

Antes de cablear nada, verifica la instalación:

```sh
pnpm selfcheck
```

Este server concentra los fallos que más se repiten: `HIKDEVICE_PROFILES` que
lista equipos sin archivo, varios grabadores sin lista (el server elige uno
**arbitrario** en cada llamada), `.env` con `HIKDEVICE_USER` vacío, y
permisos abiertos en `secrets/` en POSIX. La salida no contiene valores de
secreto, así que puedes pegarla en el ticket.

No hay `live-verify.mjs` para este server (los otros dos sí). Para ejercitarlo
en vivo: script temporal contra `runTool` con un `DeviceProfile` y bórralo
después.

## Trampas verificadas en V4.90.310

- **ISAPI devuelve XML aunque pidas `Accept: application/json`.** El header no
  es el interruptor en este firmware. Hay un parser propio (`xmlToObject`) por
  eso.
- **`online` es el string `"true"`/`"false"`, no un booleano.** `if (c.online)`
  marca todas las cámaras como conectadas. Y `online` **no existe** en
  `/ContentMgmt/InputProxy/channels` (solo en `.../channels/status`).
- **El disco local se lee en `/ContentMgmt/Storage/hdd`**, no en
  `/ISAPI/Storage/checks` (da 403 y no está documentado).
- **403 = permisos, no error.** `/ContentMgmt/Storage/quota` y
  `/ISAPI/Storage/capabilities` responden 403 con cuenta admin.
- **`alertStream` nunca cierra** (multipart, heartbeat ~10s). El `budgetMs` es
  la única salida; el default de 5s no alcanza a ver el heartbeat.
- **Eventos: Arming Mode** (este server, poll, funciona en LAN sin IP pública)
  vs **Listening Mode** (el equipo sube a un host HTTP externo). Solo el
  primero está implementado.

## La regla que gobierna `hd_site_health`

Un endpoint que falla **nunca** se reporta como lista vacía. Por eso existe el
par `STORAGE_UNREPORTED` (falló el endpoint) vs `NO_DISKS` (respondió y no hay
discos): un 403 se lee como "no se pudo leer", nunca como "no hay discos". Un
agente no debe diagnosticar un sitio entero a partir de un permiso denegado.

## Handoff con hikcentral

Las dos tools de salud son **complementarias, y eso es la arquitectura**:

```
hc_site_health  ve el sitio entero  ->  devuelve las IPs de los grabadores
        |                            (no puede ver el disco: el gateway no
        v                             expone espacio de disco local)
   hd_site_health  ve el disco, SMART y la causa de cada caída
```

Mismo equipo, dos APIs distintas, respuestas que se corroboran. Cuando una
contradiga a la otra, verifícalo contra el equipo real antes de fiarte de
ninguna.
