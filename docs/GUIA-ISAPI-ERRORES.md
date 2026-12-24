# Guia ISAPI para resolver errores (hd_guide)

`hd_guide` convierte un sintoma o un error crudo en un plan que el instalador
puede seguir sin salir del MCP: que significa, que comprobar en solo lectura,
en que pantalla del equipo esta y que escritura gateada lo arregla.

No necesita credenciales ni toca la red. Es la primera parada cuando una tool
`hd_*` devuelve un error o el cliente dice "no funciona".

## Como se usa

```text
hd_guide({ action: "symptom", symptom: "la camara del canal 3 esta offline" })
hd_guide({ action: "error", http_status: 400, status_code: 5,
           sub_status_code: "badXmlFormat" })
hd_guide({ action: "error", http_status: 403 })
hd_guide({ guide: "no-recording" })
hd_guide({ action: "list" })
```

- `symptom`: texto libre en espanol o ingles. Devuelve hasta `limit` guias
  ordenadas por puntuacion (por defecto 3).
- `error`: acepta `http_status`, `status_code`, `sub_status_code` (nombre o
  hexadecimal `0x...`) y `status_string`. Devuelve la explicacion y las guias
  relacionadas con ese codigo.
- `guide`: plan completo de una guia por id.
- `list`: ids y titulos disponibles.

Toda respuesta incluye `gate`: las escrituras exigen `confirmed:true` y
`dry_run:false`; con `HIKDEVICE_READONLY=1` no se registran.

## Que cubre

1. **Codigos del manual** (`catalog/isapiErrors.ts`): 2264 filas de
   `statusCode/subStatusCode` con su codigo hexadecimal y descripcion. El
   `statusCode` siempre sale traducido (1 OK, 2 Device Busy, 3 Device Error,
   4 Invalid Operation, 5 Invalid Format, 6 Invalid Content, 7 Reboot Required,
   8 Batch Operation), nunca como numero suelto.
2. **Errores HTTP de transporte** (400/401/403/404/405/409/429/500/502/503):
   que significan y que NO significan. En especial, un 403 no es una
   contrasena mala: es permiso, ruta inexistente o funcion deshabilitada.
3. **Guias medidas en hardware real** (24): canal offline, sin grabacion,
   disco ausente/lleno, hora desfasada, H.265 sin decodificar, eventos push,
   403 de ruta, XML invalido, contenido invalido, 503 no implementado,
   bloqueo de login, red inalcanzable, Hik-Connect offline, PoE, playback
   provisional, email, self-test 403, upgrade, TLS, ACS tarjeta/usuario,
   limite de capacidad, 404/ruta inexistente, contrasena de camara y HLS
   grabado 404.

Cada guia trae `ui_path` (el nombre real del menu del NVR), `isapi`
(las rutas para leer el XML), `checks` (tools de solo lectura) y `fix`
(la escritura, si existe).

## Flujo recomendado

1. El cliente describe el sintoma **o** pega el error que devolvio una tool.
2. `hd_guide` devuelve causa probable + comprobaciones.
3. El agente ejecuta solo las comprobaciones de lectura y pega el resultado.
4. Si hace falta escribir, `hd_guide` indica la tool, la ruta UI y el gate.
   Nunca se escribe sin aprobacion explicita (`confirmed:true` +
   `dry_run:false`).
5. Para el ticket: `hd_site_health`, `hd_doctor` o `pnpm evidence`.

## Limites que la guia dice en voz alta

- **403** no distingue permiso de ruta inexistente en este firmware.
- **404** casi no aparece; lo normal es 403. Un 404 suele ser equipo/ruta
  equivocados (p. ej. una ruta ACS contra un NVR).
- **503** es "no implementado" o id invalido, no un fallo temporal.
- **HLS grabado** puede dar 404 en esta instalacion; el vivo si funciona.
  No prometer que el m3u8 de playback existe.
- **Formatear disco, factory reset, firmware, reboot y usuarios** siguen
  fuera del passthrough: la guia manda a la UI y pide confirmacion fisica.

## Como se comprobo (DevTools, 2026-12-11)

La web del NVR (`http://<equipo>/doc/index.html#/...`) es una SPA Vue/Element
que **llama a ISAPI directamente**: el login es `POST /ISAPI/Security/sessionLogin`
y cada pantalla pide `/ISAPI/...` con la cookie de sesion. No hay una API
privada paralela.

Captura en vivo (solo lectura, sin guardar formularios):

- 4.521 llamadas ISAPI en 172 rutas de la UI.
- 352 endpoints unicos; solo 12 no fueron GET (busquedas, heartbeat, login).
- Familias mas pedidas: `System`, `ContentMgmt`, `Event`, `Security`,
  `Streaming`, `Image`, `Intelligent`.
- Muchas capabilities contestan 403/503 porque el modelo no las tiene: eso
  alimenta la guia de 403/503.

Implicacion: **todo lo que la UI lee o guarda es XML ISAPI sobre la misma
ruta**. Para editar un ajuste se hace GET del recurso, se cambia solo el nodo
necesario y se reenvia con PUT/POST (read-modify-write). `hd_isapi_call` ya
valida metodo y ruta contra el catalogo y aplica el gate de escritura. Las
capturas crudas y el crawler viven en `.cache/isapi-capture/` (git-ignored);
no se ejecutaron escrituras durante la captura para no alterar el equipo.

## Lado Hikui

`hik_repair_run` (repo Hikui) ahora tambien tiene playbooks del lado equipo:
`nvr_disk`, `nvr_time`, `nvr_403` y `nvr_event_push`. Sus pasos apuntan a las
tools `hd_*` del umbrella y a las pantallas del web nativo del NVR descritas
en `docs/isapi-map.md` de Hikui. Siguen siendo un asesor: no ejecutan nada.
