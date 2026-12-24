# Almacén vectorial: qué hay, cuándo cambiarlo y por qué

Decisión vigente (**2026-10-20**): la búsqueda de manuales usa un **índice
`.bin` propio + fuerza bruta**, no una base de datos vectorial, y el modo
semántico es **opt-in** porque el eval set no le encuentra ventaja sobre BM25
(ver *¿Merece la pena el híbrido?*). Este documento existe para que la próxima
persona no vuelva a abrir la discusión desde cero, y para saber **qué señal**
obliga a cambiar de rumbo.

## Lo que hay hoy

```
.knowledge/
  raw/*.txt              corpus extraído de los PDF (git-ignored)
  manifest.json          39 docs
  embeddings/
    index-<model>.bin    5971..7951 chunks x 384 dim, float32 row-major
    index-<model>.json   {model, dtype, dim, count, fingerprint, createdAt}
    models/              pesos ONNX (se cargan offline)
```

- `packages/shared/src/know/embeddings.ts` — codifica, fusiona rankings (RRF) y
  lee el `.bin`. El `fingerprint` es el sha1 del corpus ordenado: si no coincide,
  el índice se ignora (nunca se sirve una matriz desalineada).
- `packages/shared/src/know/search.ts` — BM25 léxico siempre; si hay índice
  fresco **y** encoder, fusiona con la búsqueda semántica (`mode:'hybrid'`).
  `loadHybridIndex()` cachea matriz + `rowOf` por `dir::model` y se invalida por
  fingerprint o por mtime del `.bin`/`.json` (un rebuild se ve sin reiniciar).
- `pnpm build-embeddings` reconstruye (es **opt-in**: `bootstrap` ya no lo
  llama). `--if-stale` solo embebe cuando el fingerprint cambió, y **no rompe la
  instalación** si no hay corpus, ni encoder, ni red.
- `pnpm eval-knowledge` mide la **calidad** de los dos modos con preguntas de
  operador (ver abajo). Sin él, "el híbrido funciona" era una opinión.
- `selfcheck` reporta `HYBRID_INDEX` / `HYBRID_STALE` / `HYBRID_NONE` /
  `HYBRID_OFF`, para que el modo real que corre no sea invisible.

Orden de magnitud con el corpus real (medido 2026-10-20, 8 consultas de operador,
topK 5): BM25 en caliente **~15 ms**; híbrido **p50 35 ms / p95 51 ms**. El coste
no está en la matriz (7951×384×4 = 11,6 MB, producto punto de ~1–2 ms) sino en
**codificar la consulta** con ONNX. Memoria del proceso: 55 MB base → 272 MB con
corpus → 278 MB con la matriz → **655 MB con el encoder cargado (+377 MB)**.

> Ese +377 MB es **por proceso**: los 4 servers Node (hc/hd/hpp/hkc) y el umbrella
> cargan su propio encoder si alguien busca. Es el argumento más fuerte para
> centralizar cuando el uso crezca, y la razón para poner `HIKMCP_EMBED=0` en los
> servers que no necesitan semántica (o mover el embedder a un proceso único).
> La medición vieja de +135 MB (ROADMAP, corpus de 23 docs) no se reproduce con
> 39 docs; usar la de arriba.

La caché de `loadHybridIndex()` baja la consulta al coste del encoder: antes cada
llamada pagaba además el sha1 de 7951 chunks y la lectura del `.bin`.

## ¿Merece la pena el híbrido? (medido, 2026-10-20)

`pnpm eval-knowledge` puntúa los dos modos sobre **29 preguntas de operador**
(literal / paráfrasis / avería) con la verdad de referencia validada contra el
corpus: si el hecho ya no está en el doc citado, la pregunta sale como
`BAD_EXPECTATION` y no cuenta como fallo de búsqueda.

```
bm25    hit@1 14/29 (48%) · recall@5 21/29 (72%) · docs@5 22/29 (76%) · MRR@10 0.57 · p50 11 ms
hybrid  hit@1 13/29 (45%) · recall@5 22/29 (76%) · docs@5 22/29 (76%) · MRR@10 0.55 · p50 41 ms
        (HIKMCP_RRF_SEMANTIC=0.33; con el 1:1 original era 34% hit@1 y 72% recall)
```

**Conclusión: el híbrido no paga.** Empata en top-1, gana un solo documento en
recall@5, y cuesta 4× latencia y +377 MB por proceso. Por eso:

- `bootstrap` **no** construye el índice. Sin `.knowledge/embeddings/` el server
  usa BM25 puro: mismo contrato, 12 MB menos de disco y 377 MB menos de RAM.
- El índice sigue disponible y es **aditivo**: `pnpm build-embeddings` y la
  búsqueda pasa a `mode:'hybrid'` sola. `HIKMCP_EMBED=0` lo apaga sin borrar nada.
- El peso del ranking semántico es `HIKMCP_RRF_SEMANTIC` (default **0.33**): el
  1:1 dejaba que un candidato semántico flojo desbancara un código exacto.

El límite no es la fusión sino el **modelo**: `paraphrase-multilingual-MiniLM-L12`
es un modelo de *paráfrasis*, no de *retrieval*. Antes de subir de modelo (bge-m3
o multilingual-e5, con prefijos `query:`/`passage:` y otro rebuild), el eval set
tiene que decir que hay margen: hoy la paráfrasis ES→EN gana casos sueltos
("matrículas de coches" pasa de #8 a #2) pero pierde el top-1 en otros cinco.

Segundo hallazgo del eval, independiente del híbrido: **los manuales PDF grandes
ganan a las guías propias** para preguntas genéricas (un PDF de 456 KB se come el
top-1 de "no veo la grabación de la cámara 8" frente a `../GUIA-VISIONADO.md`). Solo
`ApiDocs/` está penalizado (×0.85). Un boost a `source:'text'` es la palanca
obvia, pero es una decisión de producto: cambia lo que ve el agente hoy.

## Por qué no ChromaDB

1. **Es un daemon.** El cliente TypeScript de Chroma habla HTTP
   (`new ChromaClient({host, port})` contra `chroma run`). El repo tiene una
   regla explícita: *el server MCP no abre puertos de larga vida*. Meterlo
   obliga a un proceso Python/Docker por máquina de cliente.
2. **No aporta a esta escala.** ANN paga a partir de ~10^5–10^6 vectores; aquí
   son 8k. El cuello real era otro (índice stale y hashing por consulta), y eso
   ya está resuelto.
3. **No usamos lo que sí aportaría**: CRUD, multi-tenant, filtros por metadata
   (product/authority ya se filtran en código), colecciones dinámicas.
4. **Distribución.** El repo es privado y se instala en máquinas de cliente. Un
   `.bin` de 12 MB con sha1 es reproducible y auditable; un directorio de DB con
   estado, no.
5. **Tercer runtime.** HikMCP es Node; Hikui-mcp es Python y no comparte proceso.
   Chroma añadiría un tercer runtime y su blast-radius.

> Que otro proyecto del taller (Syscom-Support) use Chroma no es un argumento:
> allí ya hay un servicio Python con Ollama y el corpus es web, no manuales PDF.

## Señales de que hay que migrar

No decidir por número de chunks "a ojo". Migrar cuando **cualquiera** de estas
se cumpla:

| señal | umbral | por qué |
| --- | --- | --- |
| Tiempo de rebuild | > 15 min | hoy 52 ms/chunk (7951 chunks ≈ 7 min) |
| Matriz en RAM | > 300 MB | ~200k chunks; se paga en cada proceso hijo |
| Encoder en RAM | > 400 MB por proceso | ya pesa ~377 MB; 4 hijos = ~1,5 GB |
| Latencia híbrida | > 150 ms p95 | hoy 51 ms; el ANN solo ayuda cuando el barrido deja de ser gratis |
| Filtros | por sitio/tenant/idioma en el motor | hoy se filtra en código, no escala a permisos |
| Corpus compartido | varios productos o clientes | una DB con realms, no un `.bin` por corpus |

Estimación (no medida, con 384 dim float32): 8k ≈ 12 MB / ~2 ms · 50k ≈ 77 MB /
~8 ms · 200k ≈ 300 MB / ~35 ms · 1M ≈ 1.5 GB / ~200 ms.

**El primer límite que se va a tocar es el tiempo de rebuild, no la latencia.**
Por eso la migración debe traer indexación **incremental**, no solo ANN.

## sqlite-vec o LanceDB

| criterio | **sqlite-vec** | **LanceDB** |
| --- | --- | --- |
| Proceso | ninguno, extensión SQLite | ninguno, librería embebida |
| Instalación Node | `sqlite-vec` + `better-sqlite3`/`node:sqlite` | `@lancedb/lancedb` (binario prebuilt) |
| Búsqueda | KNN por fuerza bruta (ANN experimental) | IVF-PQ / HNSW reales |
| Filtros | SQL (`WHERE site = ?`) — su punto fuerte | filtros por expresión + `prefilter` |
| Incremental | INSERT por filas | `add()` sin reconstruir |
| Un archivo | sí (`.db`), transaccional | sí (directorio Lance), versionado |
| Coste en el repo | nuevo SQL nativo; duplica la matriz en disco | binario por plataforma (~50–100 MB con deps) |
| Techo práctico | ~10^5 (sigue siendo lineal) | 10^7+ |

**Recomendación: LanceDB**, y no antes de que se cumpla una señal de arriba.

- Resuelve exactamente lo que va a doler: rebuild incremental y ANN de verdad,
  sin daemon ni servidor, encaja con "el MCP no abre puertos".
- Su API es asíncrona y con estado por conexión; hay que envolverla en un módulo
  (`know/store/lancedb.ts`) que exponga la misma firma que hoy tiene
  `loadHybridIndex()` + `rowDot`, para que `search.ts` no sepa qué hay debajo.

**Cuándo elegiría sqlite-vec en su lugar:** si además se adopta SQLite para el
**log de incidencias** (ver abajo), tener vectores y eventos en el mismo `.db`
transaccional simplifica backups y consultas cruzadas ("qué se arregló en el
sitio X con code 140"). En ese escenario el ANN se sacrifica a cambio de una
sola dependencia; aceptable hasta ~100k chunks.

**Descartados:** Chroma (daemon), pgvector (servidor Postgres), FAISS (sin
filtros ni estado, bindings frágiles), Milvus/Qdrant (servidor).

## Plan de migración (cuando toque)

1. `know/store/` con interfaz `{ search(vector, k, filter), add(chunks, vectors),
   stats() }`; dos implementaciones: `bin.ts` (actual, por defecto) y
   `lancedb.ts`. Selección por `HIKMCP_VECTOR_STORE=bin|lancedb`.
2. Escribir la DB junto al `.bin` y **comparar rankings** con `pnpm eval-knowledge`
   antes de cambiar el default (el `.bin` sigue siendo el fallback un release).
3. `build-embeddings` gana `--incremental`: detecta chunks nuevos por `chunkKey`
   (ya existe doc+section+text) y solo embebe esos.
4. `selfcheck` reporta el store activo y su frescura; un store roto cae a BM25,
   nunca a "0 resultados".
5. Test de contrato compartido entre las dos implementaciones (mismo corpus,
   mismo top-k esperado).

## Lo que NO debe ser vectorial

La **memoria de incidencias** (qué falló, en qué sitio, qué se hizo) no es un
problema de similitud semántica: es un log consultable. Guardarlo como
`{fecha, site, camera, code, causa, fix, tool_calls[]}` en JSONL o SQLite, y
buscar por campos. Un embedding ahí solo añade imprecisión y coste de rebuild.

## Hikui-mcp

No necesita RAG. Su conocimiento es un **mapa determinista de la UI** por id
(`s_menu_...`, `nav_box_...`) y ruta; `docs/ui-map.json` es la fuente de verdad.
A lo sumo, un grep léxico sobre `docs/*.md` si algún día crece. Añadir vectores
ahí sería el patrón de "usar IA donde ya hay un índice exacto".
