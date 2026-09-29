# Plan: HikCentral MCP seguro y estable (SYSCOM)

## Decisiones cerradas (2026-09-29)
- Despliegue **híbrido**: stdio local ahora, HTTP centralizado después.
- Alcance **control total**: lectura + PTZ, puertas, alarmas, descargas, subscripciones — toda escritura con confirmación explícita + `dry_run`.
- **Multi-gateway**: un MCP con perfiles nombrados y selector `gateway` por llamada.

## Estado actual (verificado en vivo)
- `packages/shared`: firma HMAC-SHA256, paginación, audit-log, redacción PII, timeout configurable.
- `hikcentral-mcp`: 6 tools (`hc_version`, `hc_camera_list`, `hc_preview_urls`, `hc_preset_list`, `hc_snapshot`, `hc_ptz_control`). Solo `ptz` escribe. Verificado contra HikCentral Professional V3.1.0.0 local (16 cámaras).
- `hikpartnerpro-mcp`: 8 tools, estable, verificado contra cloud. Fuera de este plan.
- Gates: `pnpm lint` → `typecheck` → `test` (75 tests). Sin CI.

## Fase A — Seguridad local (primero, bloquea todo lo demás)
1. `HIKCENTRAL_READONLY=1`: desregistra tools de escritura a nivel servidor (enforcement, no convención).
2. Confirmación server-side: toda tool write exige `confirmed:true` + soporta `dry_run`; el server rechaza sin confirmar (ya lo hace `ptz`, extender el patrón).
3. TLS propio: `HIKCENTRAL_CA_FILE` para gateways con cert privado. `NODE_TLS_REJECT_UNAUTHORIZED=0` queda prohibido fuera de laboratorio.
4. Audit-log a archivo (append-only) con redacción PII; cada acción write deja rastro firmable.
5. Catálogo de errores estilo `APENDICE-A` (convención SYSCOM) + `HISTORIAL-ACTUALIZACIONES.md` por server.
6. CI mínimo (GitHub Actions: lint → typecheck → test) + README raíz.
- Aceptación: gates en CI verde; `READONLY=1` expone 0 tools write (test lo afirma); audit file con 100% de writes registradas.

## Fase B — Multi-gateway + control total (EN CURSO 2026-09-29: B1+B2+B3-parcial hechos, commit pendiente)
1. [x] Perfiles nombrados: `HIKCENTRAL_PROFILES="alias,..."` + `HIKCENTRAL_PROFILE_<ALIAS>_HOST/_APPKEY/_APPSECRET` (`shared/src/profiles.ts`: `readProfiles`/`resolveProfile`; implementado con sufijos nombrados, no `<N>`, porque el alias en el nombre de la var es más legible para operadores). Parámetro `gateway` (alias) en cada llamada; default = perfil `default`.
2. [x] Aislamiento: un perfil no ve credenciales ni recursos de otro; errores listan alias, nunca hosts/keys (test lo afirma).
3. Nuevas tools (todas write-gated): [x] `hc_door_list` (read) + `hc_door_control`, [x] `hc_alarm_trigger` (minVersion V2.0.0; gateway local V3.1.0.0 OK), [ ] `hc_download` (devuelve URL, no binario), [ ] `hc_event_subscribe/unsubscribe`, [ ] `hc_person_search`, [ ] `hc_vehicle_search` (según YAML `doc/Hikcentral/openapi-api.yaml`).
4. [x-parcial] Live-verify extendido: puertas (gateway local sin ACS: lista vacía, code 0 — endpoint verificado, dry_run de control pendiente de gateway con puertas), alarm dry_run OK. Falta: 2 perfiles simultáneos en live sin cruzar credenciales (requiere 2.º gateway o credenciales; test unitario lo cubre).
- Aceptación: 2 perfiles simultáneos en live sin cruzar credenciales; cada write nueva con test + dry_run verificado.

## Fase C — Remoto centralizado (Syscom hospeda)
1. Transporte Streamable HTTP con sesiones; stdio sigue disponible.
2. Auth por API key por tenant (integrador), rate limiting, aislamiento total de perfiles por tenant.
3. Docker image + `/health` + métricas (latencia, tasa de error por gateway).
4. Reintentos con backoff para fallos transitorios (los gateways reales tardan 12–16s; diseñar para lentitud).
5. Publicación npm `@hikmcp/*` para instalación one-liner.
- Aceptación: imagen Docker corre health + 6 tools contra gateway de laboratorio; corte de red simulado → reintento, no caída.

## Fase D — Ecosistema SYSCOM
1. `llms.txt` por server (convención de API-DOCS) + skill ClawHub.
2. Demos estilo OpenAPI-Lab (torre de control) contra gateway de laboratorio.
3. Contribuir a SYSCOM-Labs/API-DOCS: sección HikCentral (hoy inexistente) con hallazgos verificados en vivo.

## No-objetivos v1
- Bridge HPNetSDK (DLL/`HWND`): proceso separado futuro, nunca en el MCP.
- Streaming binario: el MCP solo devuelve URLs.
