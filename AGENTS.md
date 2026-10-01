# AGENTS.md — HikMCP

Monorepo pnpm: 3 servidores MCP independientes + `packages/shared/`.

| server | prefijo | speaks | blast-radius |
|---|---|---|---|
| `servers/hikcentral-mcp/` | `hc_*` | gateway Artemis OpenAPI (HMAC) | puertas/PTZ/alarmas de un sitio |
| `servers/hikpartnerpro-mcp/` | `hpp_*` | HPP OpenAPI cloud (Bearer) | cuenta partner cloud |
| `servers/hikdevice-mcp/` | `hd_*` | ISAPI nativa del equipo (Digest, puerto 80) | disco/firmware: puede formatear |

No unificar: auth, red y blast-radius distintos (on-prem vs cloud vs device). Cada server se instala solo si el cliente tiene esa tecnología.

## Comandos

Requiere Node >=22.12, pnpm 10.34.6. Orden de gates: `lint -> typecheck -> test`.

```sh
pnpm install
pnpm bootstrap                  # build + selfcheck (unico comando de instalacion)
pnpm lint                       # solo check-no-secrets (bloquea .env/.pem/.key)
pnpm typecheck
pnpm test                       # 441 tests total (shared 194 + hpp 31 + hc 105 + hd 111)
pnpm check-versions             # VERSION en packages/shared/src/version.ts == 5 manifests
pnpm verify-registration        # spawn real + tools/list vs TOOL_DEFS (sin creds)
pnpm selfcheck                  # 17 checks, sin valores secretos, exit 1 si hay errores
pnpm add-device                 # alta credenciales ISAPI -> secrets/<alias>.env (600)
pnpm add-device --central       # gateway -> .env  |  --hpp -> .env
pnpm add-device --web           # formulario 127.0.0.1 efimero + token 1 uso
pnpm listen-events              # receptor push ISAPI (Listening Mode) en 0.0.0.0:8899
```

Foco por paquete:
```sh
pnpm --filter @hikmcp/shared exec vitest run test/<file>.test.ts
pnpm --filter @hikmcp/hikcentral-mcp build   # emite dist/index.js (el bin)
```

## Gotchas que rompen builds o diagnósticos

- **Build primero, siempre.** Servers resuelven `@hikmcp/shared` desde `dist/`. En clon limpio y tras cada cambio en `packages/shared`: `pnpm -r --if-present build` antes de `typecheck`/`test`. `dist/` viejo = tool "no aparece" sin error visible. `pnpm selfcheck` detecta `BUILD_STALE_*`.
- **Rebuild tumba los servers.** `dist/` nuevo mata conexiones MCP vivas; OpenCode/Claude no reconectan solos. Fix: `opencode service restart` desde la raíz (no basta cerrar TUI). Ver `docs/CONEXION-CLIENTES.md`.
- **Nombres de scripts colisionan con pnpm.** `pnpm doctor` y `pnpm setup` son builtins que tapan tus scripts. Por eso existen `pnpm selfcheck` y `pnpm bootstrap`.
- **Config perezosa.** Los 3 servers arrancan sin credenciales (sirven catálogo completo; la llamada falla con `isError` nombrando vars). Lazy resolve por llamada, hot-reload de `secrets/*.env` por mtime. `pnpm verify-registration` no necesita env y corre en CI.
- **Env loading.** `packages/shared/src/envFile.ts` busca `.env` en `cwd`, `..`, `../..`; `HIK*_ENV_FILE` override; env real siempre gana sobre archivo. `secrets/` se resuelve igual via `secretDirCandidates()` — sin `HIKDEVICE_SECRET_DIR` sube hasta encontrarlo.
- **`HIKDEVICE_PROFILES` obligatorio con >1 equipo.** Sin él el server elige uno arbitrario cuando la tool omite `device`. `pnpm selfcheck` avisa `HD_NO_PROFILE_LIST`.
- **`search()` no indica conexión.** Devuelve 0 tools aun sano. Para saber si un server vive, llama una tool; `Unknown tool` = desconectado.
- **`tsconfig.build.json` separado es obligatorio** — sin él `outDir` se resuelve mal y rompe el bin.
- **`opencode.jsonc` ya trae los 3 servers** con `cwd:"."` y `timeout.startup:60000` para gateway lento. No pongas credenciales ahí (`{env:VAR}` no hereda al servicio background); cada server lee `.env`/`secrets/`.

## Añadir una tool (5 pasos, en orden)

`TOOL_DEFS` (o `TOOL_NAMES` en hpp) -> `switch` en `runTool` -> linea de registro en `src/index.ts` (`if (visible.has('x')) wrap(...)`) -> test de lista -> test del gate `registers every tool` (spawna server real por stdio). Si el gate falla te falta `index.ts`.

CI: `build -> lint -> check-versions -> verify-registration -> typecheck -> test` (ver `.github/workflows/ci.yml`).

## Seguridad (no negociable)

- Solo lectura por defecto. Escritura = `confirmed:true` + `dry_run` (default true). `HIKCENTRAL_READONLY=1` / `HIKDEVICE_READONLY=1` desregistra writes (enforce en `runTool`, no solo en catálogo).
- Secretos solo por env / `secrets/*.env` (git-ignored, 600). Errores listan nombres de vars, nunca valores. `authorization` nunca llega al audit (`SECRET_KEYS` en `hcClient.ts`). `pnpm add-device` nunca via chat — el secreto quedaría en el log del modelo.
- Video = solo URLs (RTSP/WebSocket/HLS/RTMP). `isapiStream` es la única lectura larga: requiere `AbortController` + `budgetMs`/`maxParts` o cuelga el cliente. `hc_view_camera` sirve player en `127.0.0.1` con token 1 uso (file:// no reproduce HLS en Chrome/Firefox).
- TLS: `HIKCENTRAL_CA_FILE` + `NODE_EXTRA_CA_CERTS` al mismo PEM (Node lo lee solo al arrancar). `NODE_TLS_REJECT_UNAUTHORIZED=0` solo lab — `pnpm selfcheck` lo marca `TLS_DISABLED`.
- Audit: `auditLog()` a stderr + `HIKCENTRAL_AUDIT_FILE` con `redact()` (tapa cualquier clave con `token`/`secret` como substring).

## Contratos verificados en vivo (resumen)

Detalles completos en `servers/hikcentral-mcp/LIMITACIONES.md` y `docs/LIMITACIONES-HIKVISION.md`. Reglas que el agente debe aplicar sin leer docs:

- ISAPI devuelve **XML aunque pidas JSON** — parser propio en `packages/shared/src/isapi.ts` (`xmlToObject`, `parseIsapiBody`). String `<...` se envía como `application/xml`.
- `online` en ISAPI es **string** `"true"/"false"` (truthy); `status:2` en gateway = **offline** (verificado contra NVR). Usa `gatewayState()` / `channelState()` / `describeChannel()`, no comparaciones ad-hoc.
- Fechas gateway: `yyyy-MM-ddTHH:mm:ss±HH:MM` sin ms, sin `Z`. Usa `normalizeGatewayTime()` + `isOrderedWindow()`. Download window max 60s (`DOWNLOAD_MAX_WINDOW_MS`).
- Disco local solo en `/ContentMgmt/Storage/hdd` (MB); gateway no lo expone (`NO_DISK_TELEMETRY` en `hc_site_health` con IPs para handoff a `hd_*`). `/ISAPI/Storage/checks` da 403.
- `unknown` si falta campo, nunca `offline`. Fallo parcial = `*_UNREPORTED` + `degraded[]`, nunca lista vacía.
- `redact()` tapa cualquier clave con `token`/`secret` como substring — un número no-secreto se nombra sin esas palabras (`validity_ms`).
- `HPP_TIMEOUT_MS` etc. son **constantes**, no env vars (`pnpm selfcheck` avisa `HPP_CONSTANTS`). `hpp_whoami` requiere `ensureAuth()`.
- `hd_channel_add` es `PUT` de `<InputProxyChannelList>` (namespace `hikvision.com/ver20`), no `POST`; `hd_channel_remove` es `DELETE`. `isapiStream` nunca cierra solo — `truncated:true` es lo normal.

## Fuentes de verdad

- `doc/Hikcentral/openapi-api.yaml` (234 endpoints, no OAS estándar, todo POST).
- `VERSION` en `packages/shared/src/version.ts` + `pnpm check-versions` (5 manifests deben coincidir). Semver: 1.1.0 feature compatible, 1.0.1 fix/docs, 2.0.0 breaking.
- Specs/planes: `docs/superpowers/`.
- Know corpus: `scripts/extract-manuals.py` -> `.knowledge/` (git-ignored); `resolveKnowledgeDir()` sube desde `cwd` y desde `import.meta.url`; override `HIKMCP_KNOWLEDGE_DIR`.

## Diagnóstico rápido

| síntoma | comando |
|---|---|
| tool no aparece | `pnpm verify-registration` (bug registro vs sesión vieja) |
| config dudosa | `pnpm selfcheck` (pegable en ticket, sin secretos) |
| permisos ISAPI | `node servers/hikdevice-mcp/scripts/probe-privileges.mjs <alias>` |
| live verify | `node servers/hikcentral-mcp/scripts/live-verify.mjs` / `hikpartnerpro-mcp/scripts/live-verify.mjs` (con creds reales, nunca en CI) |
| versiones desalineadas | `pnpm check-versions` |
