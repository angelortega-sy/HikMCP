# Contrato común — HikMCP (Node) + Hikui-mcp (Python)

**Fase 1** · **Estado:** borrador para revisión · **Fecha:** 2026-10-16
Objetivo: una sola verdad de **nombres, args, respuestas, errores y enrutado** entre los dos runtimes, para que el router (Fase 2) pueda tratarlos como un producto.

---

## 1. Prefijos y namespaces (ya existentes, no se renombran)

| Prefijo | Runtime | Vía | Blast-radius |
|---|---|---|---|
| `hc_*` | Node | Artemis/HMAC (HikCentral on-prem) | puertas/PTZ/alarmas de un sitio |
| `hd_*` | Node | ISAPI nativa (Digest + sesión `WebSession`; `HIKDEVICE_AUTH=auto\|digest\|session`) | disco/firmware del equipo |
| `hpp_*` | Node | HPP cloud (Bearer) | cuenta partner cloud |
| `hik_*` | Python | UI web (Playwright) | la UI del portal (fallback) |
| `hik_*` (raíz) | Python | diagnóstico/vault (`hik_diagnose`, `hik_vault_*`, `hik_repair*`) | — |

Regla: el prefijo codifica **runtime + vía**. El router no los renombra; decide cuál usar.

---

## 2. Envelope de respuesta MCP

Ambos devuelven `content: [{ type: 'text', text: <JSON> }]`. El contrato fija la **forma del JSON**:

- **Éxito:** el dato útil directamente (o `{ ok: true, data }` en el modelo nuevo). HikMCP ya **desenvuelve** `data`; Hikui **NO** (devuelve `{code, msg, data}` crudo).
  - **DECIDIDO:** Node (que desenvuelve `data`) es la referencia. **El router** (Fase 2) normaliza la salida de Hikui a esta forma; NO se reescribe el backend Python.
- **Error:** `{ error: "<code>", message: "<texto sin secretos>" }`.
  - HikMCP hoy **lanza** `HcError`/`HppError` (code + message).
  - Hikui hoy **devuelve** `{error, message}` (nunca lanza).
  - **DECIDIDO:** el envelope visible al cliente es SIEMPRE `{ error, message }`; internamente cada runtime puede lanzar. El router unifica.

---

## 3. Códigos de error comunes

| Código | Significado | Quién |
|---|---|---|
| `CONFIG` | faltan variables de entorno (nombra las vars, nunca valores) | ambos |
| `NETWORK` | host inalcanzable / TLS | ambos |
| `HTTP_<n>` | status HTTP != 200 | ambos |
| `BAD_JSON` | respuesta no-JSON | Node |
| `READONLY` | escritura bloqueada por `*_READONLY=1` | ambos |
| `CONFIRMATION_REQUIRED` | falta aprobación (gate) | Hikui (token) |
| `<code>` Artemis (`SYS[...]`, etc.) | error de negocio del Gateway | ambos (+ tabla `describeError` solo Node) |

Acción: **`describeError`/tabla de códigos** (hoy solo en Node) debe existir también del lado Python o consultarse vía el RAG.

---

## 4. Gate de confirmación (escrituras)

Hoy **dos modelos distintos**:

| | HikMCP (Node) | Hikui (Python) |
|---|---|---|
| Mecanismo | `confirmed:true` + `dry_run` (default **true**) | token de 2 fases + `hik_ui_confirm` |
| Bloqueo | `*_READONLY=1` desregistra writes | `HIKUI_READONLY=1` desregistra writes |
| Respuesta | error/tool normal | `{status:"confirmation_required", token, prompt}` |

**DECIDIDO:** el router expone **`confirmed:true` + `dry_run`** (default true) para todo; por dentro usa el token de 2 fases de Hikui cuando la acción sea de UI. Un solo modelo de confirmación para el cliente.

---

## 5. Política de enrutado API-first → UI-fallback

Regla de decisión del router:

1. Si la operación es de **lectura/listado/consulta** → API (`hc_*`/`hd_*`/`hpp_*`). Rápido, determinista.
2. Si la API **no cubre** la operación (o falla por límite del firmware/gateway) → UI (`hik_*`).
3. Si es **escritura**: API si existe ruta; si no, UI con gate.

Mapa de capacidades (quién puede qué):

| Capacidad | API | UI (fallback) |
|---|---|---|
| Listar cámaras/dispositivos/áreas | ✅ `hc_*`/`hik_api_*` | ✅ |
| Estado / site-health | ✅ `hc_site_health`, `hd_site_health` | ⚠️ parcial |
| Ver video (live/playback) | ✅ URLs (HLS gateway) | ✅ web player |
| Añadir dispositivo | ❌ (solo UI) | ✅ `hik_ui_add_device` |
| Configurar grabación | ❌ | ✅ `hik_ui_recording` |
| Mover canal NVR | ✅ `hd_channel_move` | ❌ |
| Abrir puerta | ✅ `hc_*`/`hik_api_control_door` | ⚠️ |
| Diagnóstico | ✅ `hik_diagnose*`, `*_doctor` | ✅ |

Causa real de fallo típico (ya verificada): `recordLocation=1` sin Recording Server central → code 140 / DESCRIBE 500; **se arregla por UI**, no por API.

---

## 6. Comparación de los dos clientes Artemis (decisión de fuente de verdad)

Archivos: `packages/shared/src/{signer,hcClient}.ts` (Node) vs `backend/src/hikcentral/client.py` (Python).

**Idéntico (verificado línea a línea):**
- Cadena canónica HMAC-SHA256: `METHOD\nAccept\nContent-Type\nx-ca-key:..\nx-ca-nonce:..\nx-ca-timestamp:..\npath`, unida por `\n`, firmada con base64. Orden de headers = alfabético (`x-ca-key,x-ca-nonce,x-ca-timestamp`) en ambos. ✅
- Timestamp en **milisegundos**, nonce = UUID. ✅
- Headers: `Accept: application/json`, `Content-Type: application/json;charset=UTF-8`, `x-ca-signature-headers`. ✅
- Prefijo `/artemis`. ✅

**Divergencias:**
1. **Envelope:** Node desenvuelve `json.data`; Python devuelve `{code,msg,data}` completo.
2. **Errores:** Node lanza `HcError(code,msg)` tipado; Python devuelve dict `{error,code}`, nunca lanza.
3. **TLS:** Node verifica por defecto (+ `HIKCENTRAL_CA_FILE`/`NODE_EXTRA_CA_CERTS`); Python `verify_ssl=False` por defecto (inseguro).
4. **Paginación:** Node tiene `hcPostPaged` (agrega hasta 50 páginas); Python no agrega.
5. **Conocimiento de errores:** Node tiene `describeError('hc', code)`; Python no.
6. **Timeout:** Node 10 s; Python 30 s.

**DECIDIDO: el cliente Node (`HikMCP`) es la fuente de verdad del protocolo Artemis.**
Razones: está **tipado**, con **redacción de secretos**, **tabla de códigos**, **CA/TLS**, **paginación** y **audit**. El de Python es funcional pero mínimo (y `verify_ssl=False`).

**Acciones de alineación (Fase 1/2):**
- [ ] Alinear `client.py` (Python) al envelope de Node: desenvolver `data` y unificar errores a `{error, message}` — o hacer que `hik_api_*` **delegue** en el server Node.
- [ ] Corregir `verify_ssl=False` por defecto en Python (usar el CA como Node).
- [ ] Compartir `describeError` (o exponerlo como recurso/RAG).
- [ ] Nada de esto toca el HMAC ya verificado (funciona en ambos).

---

## 7. Versionado del contrato

- El contrato se numerará (v1) y vivirá en `docs/CONTRATO-TOOLS.md` (esta página).
- Un cambio incompatible → bump de versión del contrato + nota de migración.
- El router (Fase 2) declarará qué versión del contrato implementa cada runtime.
