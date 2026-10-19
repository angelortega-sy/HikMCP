# Roadmap — Unificar HikMCP (API) + Hikui-mcp (UI)

**Estado:** Fases 0–3 hechas · Fase 4 (Jarvis) MVP implementado, bucle push pendiente · **Fecha:** 2026-10-16
**Decisión del usuario:** mantener **2 repos + contrato compartido + router/umbrella MCP** (API-first → UI-fallback). Jarvis = cliente MCP del umbrella (script, no server).

## Problema que resuelve
- Dos repos, dos runtimes (Node vs Python) que **no se comunican entre sí**: solo los une el cliente MCP, y el *modelo* decide cuál usar. No hay orquestación.
- Si el usuario instala solo `HikMCP` no tiene la vía UI; si instala solo `Hikui-mcp` no tiene la vía API rápida ni HPP/ISAPI nativa.
- **Dos implementaciones del cliente Artemis** (Node en HikMCP, Python en Hikui) = dos fuentes de verdad (HMAC, rutas, errores `SYS[...]`).
- Los README de ambos repos **se contradicen**: HikMCP dice "API primero", Hikui dice "la UI es la pieza principal". Esa contradicción es la raíz de la sensación de "desunión".

## Pilares (visión)
1. **Contrato común** — una sola definición de tools, errores y semántica compartida por ambos runtimes.
2. **Router/umbrella MCP** — un solo punto que expone TODO y decide la ruta (API-first → UI-fallback) de forma automática.
3. **RAG unificado** — todo el conocimiento (PDFs + docs de la UI + mapas) en un índice consultable offline.
4. **Jarvis** (fase futura) — un monitor/agente que vigila el estado en vivo.

---

## Fase 0 — Limpieza y alineación de docs · EN CURSO

### HikMCP (hecho y verificado)
- [x] `annFor()` unificado en `packages/shared/src/mcpSurface.ts` (`toolAnnotations`) — HPP ya no usa lista hardcodeada.
- [x] `doctorNote(subject)` unificado (hc/hpp) y exportado desde `shared`.
- [x] Doc drift corregido: `hd_*` = **37** tools (26 read + 10 write + `hd_isapi_call`); tests = **723** (shared 277 + hpp 68 + hc 155 + hd 223).
- [x] Verificado: `build` + `typecheck` + `test` (723/723) + `lint` + `check-versions` + `verify-registration` (hc 29 / hd 37 / hpp 18 tools) — todo verde.
- [x] `opencode.jsonc`: la entrada versionada es solo el umbrella. Hikui no lleva ruta de máquina; entra por env o por un clon hermano `../Hikui-mcp`.
- [x] Verificado 2026-10-19: build + lint + check-versions + verify-registration (29/37/18) + typecheck + test (788: shared 320 + hpp 68 + hc 162 + hd 223 + router 10 + scripts 5) + selfcheck (17 checks, 0 errores).

### Hikui-mcp (hecho)
- [x] Borrado código muerto `servers/hikui/tooldefs.py` (nadie lo importaba).
- [x] `backend/src/api/` confirmado inexistente (leftover ya eliminado).
- [x] `servers/hikui/.env.example`: ruta absoluta personal → `HIKUI_BACKEND=../../backend`.
- [x] `AGENTS.md`: corregidas 3 afirmaciones falsas (venv leftovers, `backend/src/api/`, "no CI/lint/pytest", "no fixed sleeps" → 26 `wait_for_timeout` reales).
- [x] `README.md`: aclarado el `openapi-api.yaml` duplicado (raíz = volcado completo de referencia; `docs/` = el que sirve el MCP).
- [x] Confirmado: `hik_session.json` ya está git-ignored (sin fuga).

### Pendiente menor de Fase 0
- [ ] (Opcional) Purgar de `backend/venv` las deps muertas (`fastapi`, `uvicorn`, `ollama`, `starlette`, `sse_starlette`) — no romper la venv.
- [ ] (Opcional) Purgar de `doc/` (HikMCP) los árboles C#/`.dll` del SDK vendor (peso local).

---

## Fase 1 — Contrato común · HECHO
Objetivo: una sola verdad entre los dos runtimes.
- [x] Documento de contrato: `docs/CONTRATO-TOOLS.md` (prefijos, envelope, códigos de error, gate, enrutado, versionado).
- [x] **DECIDIDO: Node (HikMCP) es la fuente de verdad del protocolo Artemis.** El HMAC ya coincide en ambos (verificado).
- [x] **DECIDIDO:** envelope visible `{ error, message }` en error y dato con `data` desenvuelto en éxito; **el router normaliza** la salida de Hikui (no se reescribe el backend Python).
- [x] **DECIDIDO:** modelo de confirmación unificado = **`confirmed:true` + `dry_run`** (default true); por dentro usa el token de 2 fases de Hikui en acciones de UI.
- [x] Política de enrutado API-first → UI-fallback documentada (con tabla de capacidades).

## Fase 2 — Router / umbrella MCP · HECHO (núcleo)
Objetivo: un producto, no dos piezas.
- [x] **Multiplexer puro** `servers/hik-router-mcp/` (Node/TS): arranca los 3 servers Node (y opcionalmente `hikui` Python), fusiona `tools/list` y enruta `tools/call` por nombre (orden API-first → UI).
- [x] **Normalización** del envelope de `hikui` (`{code,msg,data}` → contrato unificado) sin tocar el backend Python.
- [x] Tests: unit de normalización + integración que arranca el umbrella y verifica el merge (84 tools) y el enrutado. `pnpm test` = **732** (antes 723).
- [x] `opencode.jsonc`: las 4 entradas sueltas → **una sola entrada** `hikvision` (el umbrella); reinicio del cliente para cargarla.
- [x] Cableado `HIKROUTER_HIKUI_PYTHON`/`HIKROUTER_HIKUI_SERVER` → la vía UI entra por el umbrella.
- [x] Verificación end-to-end: el umbrella levanta **4/4 hijos y expone 143 tools** (84 API + 59 UI).
- [x] Nomenclatura corregida: el prefijo real de las tools de Hikui es **`hik_*`** (no `hikui_*`).

## Fase 3 — RAG unificado (base de "Jarvis") · EN CURSO
Objetivo: mucha información, consultable offline.
- [x] **Corpus unificado**: nuevo `scripts/ingest-docs.mjs` (Node, cero deps) que mete docs de texto (`.md/.markdown/.txt/.json/.yaml/.yml`) al MISMO `.knowledge/` (mismo manifest y hot-reload que los PDF de `extract-manuals.py`). Ya ingestados los docs de la UI de Hikui bajo `Hikcentral/` (`ui-map.md`, `ui-modules.md`, `ui-tables.md`) e `ISAPI/` (`isapi-map.md`, `device-web-map.md`) → `hc_knowledge_search`/`hd_knowledge_search` los devuelven. Script npm: `pnpm ingest-docs`.
- [x] **Chunking** reconoce ahora headings Markdown ATX (`#`/`##`), así los `.md` dejan de dar sección `(start)`.
- [x] **Sinónimos** ampliados con ~28 términos de UI ES→EN (menu, tabla, formulario, pestana, boton, guardar…).
- [x] **Búsqueda híbrida**: BM25 + embeddings locales ONNX offline + fusión **RRF**. Nuevo `packages/shared/src/know/embeddings.ts` (encoder `@huggingface/transformers` como **optionalDependency**: `@hikmcp/shared` sigue con **cero deps obligatorias**) + `scripts/build-embeddings.mjs` (`pnpm build-embeddings`) → `.knowledge/embeddings/index-<modelo>.bin` + `.json` + `models/`. Modelo por defecto **multilingüe** (`Xenova/paraphrase-multilingual-MiniLM-L12-v2`: las preguntas van en ES y los manuales en EN). Es **auto y aditivo**: `searchManualsHybrid` fusiona solo si el índice existe, su `fingerprint` coincide con el corpus y el encoder está instalado; si no, devuelve BM25 puro (`mode:'bm25'`). El modelo se carga **offline** (`allowRemoteModels=false`) desde `.knowledge/embeddings/models` → un laboratorio sin internet responde. `HIKMCP_EMBED=0` lo apaga; `HIKMCP_EMBED_MODEL`/`_DTYPE`/`_ENDPOINT` lo ajustan. Medición (esta CPU, 8c/12t, 15.5 GB): corpus real 23 docs → **5971 chunks**; construir el índice **~5 min** en un proceso aparte (pico **~1,2 GB**, matriz **8,7 MB**); en runtime el server suma **~135 MB** RSS, carga **~0,2 s** una vez y **~1,3 ms/consulta**, sin fugas. Ajuste 2026-10-16: `embeddingIndexStatus()` + findings del doctor (`HYBRID_INDEX`/`STALE`/`NONE`/`OFF`) para que un índice ausente o desfasado se vea en `pnpm selfcheck` en vez de degradar en silencio; mini-eval ES (6 consultas, corpus real): la híbrida gana en paráfrasis («no veo la grabación» → Ch.5 Playback; «horario de grabación» → ui-modules Video) y empata o cede una sección en términos literales (ANPR, Access Control) — se mantiene el RRF 1:1 sin sobreajustar.
- [x] **Catálogo ISAPI (aumento, no allowlist)** — generado por `scripts/build-isapi-catalog.mjs` desde los PDFs ISAPI → `packages/shared/src/catalog/isapiEndpoints.ts` (**1358 rutas, 475 read-only**). `hd_isapi_call` lo usa para **clasificar leer/escribir** (un POST a una ruta que los manuales solo muestran como GET sigue siendo lectura) y **sugerir rutas cercanas** (`known`/`suggest`); **la denylist sigue siendo la puerta** (una allowlist estricta rompería el passthrough: ISAPI tiene miles de rutas y el `openapi.json` de referencia solo cubría ~34).
- [x] Expuesto como **recurso MCP** `hikmcp://knowledge` (vive en el router): devuelve el índice del corpus (`listKnowledgeDocs`), con `docPrefix` filtrable desde la librería.
- [x] (Rescatable del repo de referencia) login de **sesión ISAPI** (challenge+salt+iterations) como 2ª estrategia de auth para `hd_*`, además de Digest MD5. `IsapiAuthMode` (`HIKDEVICE_AUTH=auto|digest|session`, default `auto`): `auto` = Digest y, **solo si el device no ofrece challenge Digest**, cae al login de sesión (SHA-256 `user+salt+pass` → `+challenge` → `iterations-2` rondas); `digest` = como antes; `session` = solo cookie `WebSession`. Cookie cacheada 5 min y compartida entre llamadas paralelas; re-login una vez al expirar. Sin deps nuevas.

## Fase 4 — Jarvis (MVP implementado, bucle push pendiente)
Objetivo: asistente que vigila el estado.
- [x] Documento de visión: **`docs/JARVIS.md`** — qué es, principio de diseño (compone tools que ya existen, read-only por defecto), el bucle observar → correlacionar → decidir → proponer → avisar, y las piezas reutilizables ya hechas.
- [x] Monitor MVP: **`scripts/jarvis.mjs`** (`pnpm jarvis`) — cliente MCP del umbrella por stdio (`initialize` + `tools/list` + `tools/call`, sin SDK ni deps nuevas); ronda `hd_fleet_health` + `hc_site_health` + `hpp_site_health` (+ `hik_diagnose_all` con `--deep` si hay hijo hikui); estado en `.jarvis/state.json` (git-ignored); antirruido por flap (`--flap`, default 2) + `RESOLVED` + línea `watching`; alertas a stdout + `.jarvis/alerts.log` + webhook; plan de `hik_repair_run` adjunto como propuesta gated, **nunca ejecutado**.
- [ ] Suscripción a **eventos push** (`pnpm listen-events`, receptor ISAPI en `0.0.0.0:8899`; ya existe el receptor, falta el bucle que lo consume).
- [ ] Destinos de alerta más allá de log + webhook, y rollup de flota más rico.

---

## Referencia: hallazgos complejos (post-Fase 0)
- `servers/hikdevice-mcp/src/tools.ts` = monolito de 2.509 LOC (dividir por dominio).
- `classify()` heurístico del catálogo (`scripts/build-endpoint-catalog.mjs`) — frágil ante endpoints nuevos; considerar tabla de overrides.
- `hd_isapi_call` = denylist, no allowlist.
- Hikui: selectores de Element-UI/Vue + coordenadas de píxeles hardcodeados en `uiapi.py` → frágiles ante updates de HikCentral.
- Hikui: `_jsonable` pierde estructura; `apapi._client_singleton` sin lock; `_DESTRUCTIVE` heurístico.
- Repo de referencia `openlab-red/hikvision-isapi-cli`: NO es base (generado, sin tests); solo rescatables el login de sesión ISAPI y el `openapi.json` parcial.
