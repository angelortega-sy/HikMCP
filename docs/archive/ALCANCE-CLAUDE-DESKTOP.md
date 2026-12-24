# Qué puede y qué no puede hacer Claude Desktop con los HikMCP

Resumen honesto para presentar el proyecto. Todo verificado contra el cableado
real de `docs/CONEXION-CLIENTES.md`; lo que no está verificado se dice como tal.

## Sí puede

- **Los 100 tools de los 3 servers.** 35 `hc_*` + 47 `hd_*` + 18 `hpp_*`, en la
  cuenta gratuita. No hace falta plan de pago: son MCP locales por stdio.
- **Consultar todo el parque en una llamada.** `hc_site_health` (gateway: versión,
  grabadores, cámaras en línea/caídas) + `hd_site_health` (ISAPI: disco real,
  SMART, causa por cámara). Se complementan: el gateway no ve el disco, ISAPI no
  sabe la IP del equipo.
- **Mover hardware**, con doble puerta: `confirmed:true` + `dry_run:true` por
  defecto. PTZ, puertas, reinicio del grabador, SMART test.
- **Buscar en los manuales del fabricante sin conexión.** `hc_knowledge_search`,
  `hd_knowledge_search`, `hpp_knowledge_search` sobre `.knowledge/` (tus PDFs).
  No piden credenciales y funcionan aunque no haya nada configurado.
- **Consultar un grabador remoto por la nube.** `hpp_isapi_passthrough` con
  `GET` alcanza un equipo que no está en tu red local. Verificado en vivo contra
  el NVR del laboratorio: devolvió el `deviceInfo` real por la nube.
- **Diagnosticarse a sí mismo.** Los tres servers tienen su doctor:
  `hd_doctor`, `hc_doctor` y `hpp_doctor` responden "por qué no me conecta"
  dentro de la conversación, con la configuración que el proceso resolvió de
  verdad y un arreglo por hallazgo. Es la pieza que convierte un ticket en
  una respuesta. No necesitan credenciales para responder eso, y con
  `probe:true` contactan la red para separar "config mal" de "red caída".
- **Ver una cámara en el navegador.** `hc_view_camera` sirve un player en
  `127.0.0.1` con token de un solo uso.
- **Escuchar alarmas push sin abrir una terminal.** `hd_event_watch` bindea el
  puerto que el grabador tiene configurado durante 15 s y devuelve lo que
  llegue. Sustituye a `pnpm listen-events` para la pregunta "¿llegó la alarma?",
  aunque para un histórico largo el script sigue siendo lo correcto.
- **Investigar qué pasó a una hora dada, aunque no exista registro del evento.**
  `hd_video_search` busca en el video grabado por ventana temporal. Es la
  respuesta a "¿qué pasó a las 14:48?", porque ISAPI no guarda historial de
  eventos: si no hay push configurado, el video es la única evidencia que
  queda.

## No puede

- **Correr los scripts del repo.** `pnpm add-device` (alta de credenciales) y
  `pnpm listen-events --save-images` (guardar los JPEG de las alarmas) siguen
  siendo scripts: piden contraseñas o escriben archivos, y hay que lanzarlos
  desde una terminal.
- **Guardar las fotos de las alarmas.** `hd_event_watch` cuenta los bytes de las
  instantáneas pero no las devuelve al modelo, y el script receptor sigue siendo
  quien las guarda en disco. Es deliberado: un JPEG son ~100 KB que no le
  sirven a un modelo.
- **Darse de alta a sí mismo un equipo.** `hpp_device_add` necesita el
  `validateCode` impreso en la etiqueta del equipo, y la contraseña va por
  terminal (`pnpm add-device`), nunca por el chat.
- **Conectar a ChatGPT.** Los 3 servers son stdio; un Custom Connector exige
  HTTPS remoto con OAuth 2.1. Es otra categoría de producto.
- **Confiar en que una respuesta de 403 es un bug.** Varias cosas dan 403 en
  este firmware *con cuenta administradora*: `hd_event_http_test`, DELETE de
  canal, lectura de capabilities. Las tools lo dicen explícito en vez de
  inventar. Presentarlo así es una ventaja, no un defecto.

## El detalle que se confunde siempre

"Claude no puede hacer X" casi nunca es del cliente: es que el server sirve
`dist/`, no `src/`. Si recompilaste y la tool no aparece, es falta de
reinicio. En Claude Desktop significa **Quit desde la bandeja** (cerrar la
ventana no basta). El orden de diagnóstico está en
`docs/CONEXION-CLIENTES.md` §5.

## Lo más fácil de Trinity: leer, no escribir

Si el cliente es alguien que no eres tú, la recomendación es activar los tres
flags y en `.env`:

```sh
HIKCENTRAL_READONLY=1
HIKDEVICE_READONLY=1
HPP_READONLY=1
```

Quedan **80 tools** de solo lectura de los 3 servers. Desaparecen las **20 de
escritura** (7 de `hc_*` + 10 de `hd_*` + 3 de `hpp_*`), y
`hpp_isapi_passthrough` queda con `GET` únicamente. Las tools ACS híbridas
(`hc_acs_*`, `hd_acs_*`) **siguen visibles**: su parte de lectura no escribe, y
cada rama de escritura comprueba el `READONLY` por su cuenta. El gate es
enforcement en `runTool`, no una anotación: aunque el cliente intente llamar
una tool desregistrada por nombre, se rechaza sin tocar la red.
