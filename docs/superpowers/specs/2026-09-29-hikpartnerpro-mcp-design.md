# HikPartner Pro MCP — Design Spec

**Date:** 2026-09-29
**Status:** aprobado por el usuario (secciones 1–4)
**Repo:** https://github.com/4ngel0rtega/HikMCP
**Hermano:** `servers/hikcentral-mcp/` (ya en producción, commit 22dca49)

## Objetivo

Un servidor MCP que exponga HikPartner Pro (HPP) a agentes de IA en modo **solo lectura**, para que un instalador pueda preguntar por su flota (sitios, equipos, canales, firmware) y drenar su cola de eventos de alarma sin exponer al LLM ninguna operación de escritura sobre su videovigilancia real.

Cero writes en v1. Arm/disarm, audio IP Speaker, ISAPI, CRUD de sitios y handover quedan para v2, cuando exista hardware real y la decisión sea deliberada y humana.

## No-objetivos

- **Video.** HPP OpenAPI V2.15.500 no tiene live view, playback, descarga ni intercom en REST. No lo inventamos. El video de HPP requiere HPNetSDK o VSaaS, fuera de alcance (y fuera de v1 por ser DLL nativa Windows con `HWND`).
- **Un solo servidor para Central + HPP.** Auth, red y blast-radius son distintos. Ver AGENTS.md.
- **Webhook push.** El webhook HTTPS es incompatible con el poll MQ en la misma AppKey. Elegimos MQ; el webhook es v2 si acaso.

## Contrato verificado en vivo (fuente de verdad)

La documentación de terceros (SYSCOM-Labs/API-DOCS) describe la plataforma pero **contradice al gateway real en 7 puntos**. Estos se verificaron contra la API con credenciales reales del usuario y mandan sobre cualquier doc. Tabla de correcciones, a conservar en el repo:

| Aspecto | Doc de terceros | Real verificado |
| --- | --- | --- |
| Header de auth | `Token: {accessToken}` | `Authorization: Bearer {accessToken}` |
| Lista paginada | `data.list` | `data.rows` + `total` (+ `page`, `pageSize`, `totalPage`) |
| `device/camera/list` | `data.rows` paginado | `data` es **array plano**, sin rows/total |
| `mq/subscribe` | requiere `subMode` | requiere **`subType` + `subMode`** ambos |
| `site/add` | requiere `siteName` + `timeZone` | **`{ name }`** pelado |
| Serial de device | `serialNo` | **`deviceSerial`** |
| `device/camera/list` body | `serialNo` | **`deviceSerial`** |

Presiones confirmadas en vivo: HPP `V2.15.500`; gateway `/api/hpcgw/`; token inicial en `https://api.hik-partner.com`; `areaDomain` resuelta a región propia (ej. `https://apiius.hik-partner.com`); token válido 7 días; respuesta `{ errorCode, message, data }` con éxito = `"0"`; `errorCode` es un **string** tipo `LAP500002`; fotos de alarma cifradas en dispositivos `isEncrypt: 1`; ciclo MQ `subscribe → messages → offset → unsubscribe` con ACK obligatorio por `batchId` (sin ACK, el lote se reenvía).

## Arquitectura

`servers/hikpartnerpro-mcp/`, servidor MCP **stdio**, hermano independiente de `hikcentral-mcp`. No se fusionan: auth distinta (token portador vs firma HMAC), red distinta (cloud publico vs on-prem), y el blast-radius de un token cloud robado no debe contaminar al gateway on-prem.

```
servers/hikpartnerpro-mcp/
├── src/hppClient.ts    # auth token + fetch + paginación + HppError
├── src/tools.ts        # runTool(name, args, client) — una función, tabla de tools
├── src/index.ts        # McpServer stdio, formas zod, wrap()
├── README.md           # configs OpenCode / Claude Desktop + checklist live
└── test/
    ├── hppClient.test.ts
    ├── tools.test.ts
    ├── events.test.ts
    └── token.test.ts
```

**Reutiliza** `packages/shared` tal cual: `redact` (enmascara por subcadena `appkey`/`secret`/`password`/`passwd`, cap de profundidad) y `auditLog` (JSON a stderr con ts/tool/ok/ms/args redactadas/error). Es el mismo audit trail que Central ya emite.

**No reutiliza** `hcClient.ts`. Son incompatibles en tres ejes: sin firma HMAC, forma de respuesta distinta (`{errorCode,message,data}` vs `{code,msg,data}`), y paginación `rows` vs `list`. Un `hppClient.ts` nuevo de ~100 líneas, con su propia enumeración de errores.

## Auth

1. Al arrancar (o en la primera llamada), `POST https://api.hik-partner.com/api/hpcgw/v1/token/get` con body `{ appKey, secretKey }`.
2. La respuesta trae `accessToken`, `expireTime`, `areaDomain`. **El dominio de todo lo demás viene de `areaDomain` en la respuesta** — no se hardcodea, porque cambia por región.
3. Cada request: `Authorization: Bearer {accessToken}` + `Content-Type: application/json;charset=UTF-8`.
4. Se cachea el token. Cuando falten **menos de 24h** para `expireTime`, se refresca en el siguiente request (margen para deriva de reloj y requests en vuelo).
5. **Single-flight:** si N llamadas concurrentes descubren que el token caducó, todas esperan la misma promesa de refresco y hacen **un solo** POST a `token/get`. Sin esto, una ráfaga de tools en paralelo con token expirado quema cuota de API del usuario y puede disparar rate-limit.
6. Secretos por env: `HPP_APP_KEY`, `HPP_APP_SECRET`. El token **nunca** va a logs ni a la salida de las tools. `redact` lo cubre por clave, pero además el cliente no lo pone en ninguna estructura de retorno.

En error de arranque, el mensaje lista los **nombres** de las variables que faltan, nunca sus valores — mismo comportamiento que `readConfig` de Central.

## Tools (8, todas solo lectura)

### Lectura

| Tool | Endpoint HPP | Body | Notas |
| --- | --- | --- | --- |
| `hpp_whoami` | — (info de token) | — | `areaDomain`, expiración, cuenta. Verifica credenciales al arrancar sin tocar datos |
| `hpp_site_list` | `site/search` | `{pageNo,pageSize}` | `data.rows` |
| `hpp_device_list` | `device/list` | `{pageNo,pageSize,siteID?,onlineOnly?}` | Filtro por sitio y por online |
| `hpp_camera_list` | `device/camera/list` | `{deviceSerial,pageNo,pageSize}` | Respuesta **array plano** → normalizada |
| `hpp_device_info` | `device/list` + `device/info` | `{deviceSerial}` | Firmware, categoría, tipo, fecha de alta |
| `hpp_upgrade_state` | estado de upgrade | `{deviceSerial}` | Progreso/estado de actualización de firmware |

### Eventos (MQ)

| Tool | Qué hace |
| --- | --- |
| `hpp_events_poll` | Drena la cola MQ en una llamada y hace el ACK interno. Devuelve `{ batch_id, count, events, acked: true }` |
| `hpp_alarm_picture` | URL de foto de evidencia de una alarma. Advierte explícitamente que llega cifrada (`isEncrypt: 1`) — no promete preview ni imagen inline |

**Decisión: `subscribe` y `offset` crudos NO se exponen al LLM.** Un agente no debe poder dejar la cola sin ACK (el lote se reenvía y duplica) ni desuscribirse y perder eventos. La suscripción vive detrás de un contador de referencias: la primera llamada abre (`subType:1`), la última cierra (`subType:0`). Un solo tool, la semántica de ACK garantizada, y una tool menos que el modelo puede usar mal.

## Datos y formas de retorno

- **Paginación.** `pageSize` default 50, max 500. Toda respuesta con lista trae `{ total, returned, has_more }`. **No hay bucles automáticos**: si `has_more`, el agente vuelve a llamar. Un `total` inflado por el gateway quemaría la cuota de API del usuario; el límite lo pone quien llama, no un `for(;;)`.
- **Respuesta rara normalizada.** `hpp_camera_list` devuelve `{ total_channels, subscribed, cameras: [...] }` — el LLM no necesita saber que ese endpoint no pagina.
- **Tope de eventos.** `hpp_events_poll` devuelve como máximo **100 eventos por llamada**. Un agente en bucle no puede vaciar 10k eventos de un golpe ni reventar su contexto.
- **Seriales visibles.** `deviceSerial` e `ipcSerial` se devuelven tal cual: son hardware del usuario, no secretos, y sin ellos las tools son inútiles. `redact` los deja pasar (no coinciden con las subcadenas sensibles).
- **Token y claves fuera de todo.** Nunca en retorno, nunca en log, nunca en mensaje de error.

## Errores

`HppError` en `packages/shared/src/hppClient.ts`, clonando la forma del `HcError` ya probada en Central pero con el vocabulario de HPP:

| Kind | Se lanza cuando |
| --- | --- |
| `AUTH` | Faltan `HPP_APP_KEY`/`HPP_APP_SECRET`, o el gateway rechaza las credenciales |
| `TOKEN` | Token ausente, blanco o caducado (incluye `LAP500002`) |
| `HTTP_x` | Status no-2xx |
| `NETWORK` | Fallo de conexión / TLS |
| `BAD_JSON` | Respuesta no parseable |
| `API` | `errorCode !== "0"` — incluye el `errorCode` y el `message` del gateway |
| `TIMEOUT` | `AbortSignal` de 10s (mismo margen que Central) |

`errorCode` se compara como **string** (`"0"`, `"LAP500002"`), nunca como número. El `message` del gateway viaja al usuario sin redactar: es la única pista de por qué falló una llamada, y enmascararla escondería justo el hint de firma o de reloj que hace falta para diagnosticar (mismo ruling que M7 en Central). Lo que sí se garantiza por test es que el token nunca aparece en el `HppError`.

## Seguridad

- Solo lectura. Ninguna tool escribe, arma, desarma, ni manda audio.
- Token fuera de logs, retornos y errores.
- Tope de 100 eventos por poll, tope de 50 páginas en cualquier paginación.
- Audit-log vía `shared` en cada tool.
- HTTPS con verificación de cert (fetch por defecto). Demos con cert autofirmado pueden requerir `NODE_TLS_REJECT_UNAUTHORIZED=0`, documentado en README, nunca hardcodeado.
- `.env` con credenciales demo nunca commiteado; `.env.example` solo nombres.

## Tests

Mismo esquema que Central, con `fetch` inyectado. **Ningún test toca la nube real.**

- **Contrato.** Los shapes verificados en vivo (token, site rows, device rows, camera array plano, subscribe/messages/offset/unsubscribe) fijados como fixtures. Un test por endpoint que falla si alguien "limpia" un campo del que depende otra tool — los 7 puntos donde la doc de terceros mintió son exactamente la clase de bug que estos tests atrapan.
- **Ciclo de token.** Se pide una vez y se cachea; refresco cuando faltan <24h; **single-flight**: dos llamadas concurrentes con token caducado producen un solo POST a `token/get`.
- **Errores.** Tabla `errorCode` → kind, incluyendo `LAP500002` → `TOKEN`; y un test de que ningún `HppError` contiene la string del token.
- **MQ.** Un test que asserta el orden exacto `subscribe -> messages -> offset -> unsubscribe` con una fixture de `list` **no vacia** (el hardware real no dio eventos, asi que la fixture la construimos nosotros).
- **Live.** `pnpm live` separado, corre credenciales reales, manual, fuera de la suite.

## Puertas de calidad

Cada task TDD (RED → GREEN), y `pnpm lint && pnpm typecheck && pnpm test` en verde antes de commit. Revisión de branch completa al final (code-reviewer), con la doc de terceros como referencia y los 7 puntos de la tabla de correcciones como criterio de aceptación explícito.

## Fuera de alcance, pendiente de higiene

- Rotar las credenciales demo hardcodeadas en `C:\Users\angel\Documents\hikmind\v1\src\diagnostic.py` (fuera de este repo, responsabilidad del usuario).
