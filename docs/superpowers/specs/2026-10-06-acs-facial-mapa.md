# Mapa facial acs1 — spec MCP completo

Fecha: 2026-10-06. Equipo: `DS-K1T342MFWX-E1` (Prueba TYA, FW V4.48.0, `192.168.10.166`, alias `acs1`).
Serial: `DS-K1T342MFWX-E120260128V044800ENFW4685808`. MAC `A4:D5:C2:3F:F6:B6`.
Clase: `accessControlTerminal`, `electroLockNum: 1`. Reloj: `manual 2026-10-06T10:21:42-06:00 CST+6` OK.

## Alcance

Central: alta Bumblebee ya hecha por usuario (ID 40, DeviceType 2002, alias acs1).
`hc_api_call` NO puede replicarla: solo catálogo Artemis (234 rutas, firma HMAC `/artemis`);
Bumblebee es web privada (cookie + password cifrado). No reintentar por MCP.

ISAPI directo (`hd_*`, perfil `acs1`, cuenta admin) es la vía para el facial.

## Lo verificado vivo (lecturas que sí funcionan)

- `hd_doctor probe:true` OK: 5 perfiles, TCP 80 ~3ms, auth admin, model `DS-K1T342MFWX-E1`.
  Kind mal tipado como `nvr` → fix: `HIKDEVICE_TYPE=acs` en `secrets/acs1.env`.
- `UserInfo/Search`: 4 fichas. Raw trae `numOfCard/numOfFP/numOfFace`:
  `1/Tony 1/1/1 valid:true`, `2/Luis 0/0/1 valid:true`,
  `3/Angel 0/0/1 valid:false`, `100/Prueba MCP 0/0/0 valid:false`.
  `hd_acs_users` curada los recorta → propuesta: exponerlos.
- `CardInfo/Search`: 1 tarjeta `1:Prueba12234`.
- `AcsEvent`: `total 8110`. Filtrado: `major:5 minor:38 x9 + 75` (door 1, `Luis Baca`
  vs `Tony` mismatch por nombre), `major:5 minor:75,75,7` Oct 2–5.
  Patrón: POSTs concurrentes al .166 dan `401 AUTH` transitorio; en serie pasan.
- `AcsCfg` OK. `AcsWorkStatus` OK: `doorLock:0 doorStatus:4 magnetic:0 readerOnline:1
  cardNum:1 doorOnline:1`, net connect, ezviz connect, sip unregistered, wifi disconnect.
- `maskDetection enable:true noTipsAndOpenDoor`.
- `FDLib?format=json`: `FDID 1 blackFD, 2 infraredFD`, `FDMax:2 recordMax:1500`.
- Capabilities: `System isSupportAccessControlCap:true`; AccessControl
  `isSupportUserInfo/CardInfo/FDLib/FingerPrint/AcsEvent/DoorCfg/AcsCfg/RemoteCheck/
  CaptureFace+CaptureIR:true`; FDLib cap `post/delete/get/put/setUp + FDSearch:true`.
- `RemoteControl/door/1 PUT <cmd>open</cmd>` en `dry_run` OK (nada enviado).
- `event_stream 12s`: 20 partes `major:3 sub:121/122/112/113` pero backlog `2026-08-05`
  (hosts `192.168.0.233/157` admin) — no vivo. Filtrar por `dateTime`.

## Lo que NO existe / 404 `Invalid Operation` (no re-probar)

`Door/1`, `CardReader/1`, `FingerPrint/capabilities`, `AcsEvent/totalNum`,
`FDLib` sin `?format=json`, `FaceDataRecord GET` (es `PUT`, write-gated),
`SystemInfo` (usar fallback `deviceInfo + time`).

`hd_acs_doors → doors:[]` es normal en este modelo; leer `acs_cfg` / `workStatus`.
`minor 38/75/7` sin tabla en BM25: no inventar significado.

## Central (verificado vivo 2026-10-06, gateway V3.1.0.0)

TLS: `UNABLE_TO_VERIFY_LEAF_SIGNATURE` con cert self-signed → modo lab
`NODE_TLS_REJECT_UNAUTHORIZED=0` en `.env` + `opencode service restart`
(el doctor marca `HC_TLS_DISABLED`, esperado). Endurecer con
`HIKCENTRAL_CA_FILE` + `NODE_EXTRA_CA_CERTS` al mismo PEM y quitar el bypass.

- `acsDevice/advance/acsDeviceList`: 1 equipo → `acs1`, `indexCode 42`,
  `192.168.10.166:8000`, `hiksdk_net`, serie = la de ISAPI, `status:1`.
- `acsDoor/acsDoorList`: 1 puerta → `acs1_Door_1`, `doorIndexCode 239`,
  `doorNo:3` (ISAPI usa puerta 1 — discrepancia anotada, sin interpretar),
  `doorState:1 doorOutState:-1` (raw, semántica sin tabla).
- `acsDoor/advance/acsDoorList` exige `regionIndexCode` (sin él: error 2).

## Propuesta MCP

1. Nueva `hd_acs_workstatus` (exponer `AcsWorkStatus`).
2. `hd_acs_users` + `numOfCard/numOfFP/numOfFace`.
3. Fix `KIND=nvr→acs` en `secrets/acs1.env`.
4. Writes ya existen (`door_open`, `user_add`) con `confirmed + dry_run:true` default.

## Nota operativa

Tras cada `build`: `opencode service restart` desde la raíz (el `dist/` nuevo
mata conexiones MCP vivas; cerrar el TUI no basta). Sin esto el cliente
sigue viendo las tools viejas.
