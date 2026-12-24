// Lexical search over the local manual corpus (`.knowledge/raw/*.txt`,
// built by `scripts/extract-manuals.py`). Zero dependencies, offline, no
// keys: the corpus is proprietary vendor docs that never leave the lab, so
// retrieval must work without calling out.
//
// Ranking is BM25 over an inverted index, with three cheap layers that make
// operator questions work without embeddings:
//   - accents folded and a light ES/EN stemmer, so "grabaciones" meets "grabacion";
//   - a domain synonym map, so a Spanish question reaches the English manuals
//     ("matricula" -> plate/anpr, "puerta" -> door/acs);
//   - technical tokens (error codes, models, paths, camelCase) kept whole AND
//     split, so "eventRecords" matches both itself and "event records".
// Endpoints are a second, small index: the versioned gateway/cloud catalogues
// (passed in by the tool) or the /ISAPI/... routes found in the manuals. That
// is what lets an agent go from a question to the route for *_api_call.
//
// Indexing is lazy and cached by manifest mtime: adding an updated PDF and
// re-running the extractor is picked up on the next call, no restart.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chunkKey,
  corpusFingerprint,
  embeddingIndexPaths,
  embeddingsEnabled,
  embedTexts,
  loadEmbeddingIndex,
  resolveEmbedModel,
  rowDot,
  rrfRank,
  type LoadedEmbeddingIndex,
} from './embeddings.js';

export interface ManualHit {
  doc: string;
  section: string;
  excerpt: string;
  score: number;
}

export interface EndpointHit {
  kind: 'endpoint';
  path: string;
  name: string;
  /** false = the passthrough will demand confirmed + dry_run. Absent for ISAPI routes (method decides). */
  read?: boolean;
  group?: string;
  bodyDemo?: string;
  /** For ISAPI routes found in the manuals: the methods seen next to the path. */
  methods?: string[];
  score: number;
}

export interface ManualSearchResult {
  hits: ManualHit[];
  /** Routes to call with the server's generic *_api_call tool. */
  endpoints: EndpointHit[];
  indexed_docs: number;
  /** Present when there is nothing to search (fresh clone, no PDFs yet). */
  corpus_hint?: string;
  /** Set by `searchManualsHybrid`: 'hybrid' when embeddings answered, 'bm25' when they were not available. */
  mode?: 'hybrid' | 'bm25';
}

export interface EndpointRecord {
  path: string;
  name: string;
  description?: string;
  group?: string;
  read?: boolean;
  bodyDemo?: string;
}

export interface ManualSearchOpts {
  /** Absolute path, or omit to auto-discover (see `resolveKnowledgeDir`). */
  knowledgeDir?: string;
  /** Case-insensitive prefix on the manifest key, e.g. `ISAPI` scopes the
   *  search to the ISAPI guide. One tool per server, each with its domain. */
  docPrefix?: string;
  topK?: number;
  /** Versioned endpoint catalogue to search alongside the manuals. */
  endpoints?: readonly EndpointRecord[];
  /** Also index the `/ISAPI/...` routes that appear in the manuals. */
  isapiRoutes?: boolean;
}

export interface Chunk {
  doc: string;
  section: string;
  text: string;
}

interface Bm25 {
  postings: Map<string, Map<number, number>>;
  lengths: number[];
  avgLen: number;
}

interface CachedIndex {
  manifestMtime: number;
  chunks: Chunk[];
  docs: number;
  bm25: Bm25;
  routes: EndpointRecord[];
}

const cache = new Map<string, CachedIndex>();
const endpointCache = new WeakMap<readonly EndpointRecord[], Bm25>();

/** Levels to climb looking for `.knowledge` (cwd, then the module). */
const MAX_UP = 6;

// This file's directory: `src/know/` in dev, `dist/know/` once compiled. Both
// sit two levels under the package, so climbing from here reaches the repo root
// even when the client spawns the server with an unrelated working directory.
// That is not hypothetical: Claude Desktop passes absolute paths and no `cwd`
// (the OpenCode config sets `cwd: "."`), which left `indexed_docs: 0` and made
// the tool look broken. Same discovery rule as `secrets/` and `.env`.
const moduleDir = dirname(fileURLToPath(import.meta.url));

/**
 * Absolute path of the manual corpus. Precedence: explicit option, then
 * `HIKMCP_KNOWLEDGE_DIR`, then climb up from the process cwd, then from this
 * module. Only directories that actually hold a `manifest.json` win, so an
 * empty `.knowledge` left around cannot mask the real corpus.
 */
export function resolveKnowledgeDir(explicit?: string): string {
  if (explicit) return resolve(explicit);
  const env = process.env.HIKMCP_KNOWLEDGE_DIR;
  if (env) return resolve(env);
  return findKnowledgeDir(process.cwd()) ?? findKnowledgeDir(moduleDir) ?? resolve(process.cwd(), '.knowledge');
}

/** Climb from `startDir` looking for a `.knowledge` that holds a manifest. */
export function findKnowledgeDir(startDir: string): string | undefined {
  let dir = resolve(startDir);
  for (let i = 0; i <= MAX_UP; i++) {
    const candidate = join(dir, '.knowledge');
    if (existsSync(join(candidate, 'manifest.json'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

const STOP = new Set(
  'the a an and or of to in on for with is are was were be by as at from that this it its into than then so such no not can will shall may have has had do does did but if else when where which who whom whose what how why all any each few more most other some over under again once here there their them they you your we our he she him her his el la lo los las del de un una uno unas unos este esta estos estas ese esa para con por como mas muy sin sobre entre hasta desde donde cuando cual cuales porque son fue eran estoy esta estan tenemos tiene tienen hay hacer hace hacen puede pueden debe deben cada todo todos todas mismo misma pero sino aunque pues ello que se su sus al me mi yo tu le les nos ya o y e ni si'.split(
    ' ',
  ),
);

// Spanish operator words -> the English the manuals are written in. Keys and
// values go through the same fold+stem as everything else at load time.
const SYNONYMS: Record<string, string[]> = {
  grabacion: ['record', 'recording', 'playback', 'video'],
  grabar: ['record'],
  grabador: ['nvr', 'recorder', 'dvr'],
  video: ['video', 'record', 'playback'],
  reproducir: ['playback'],
  vivo: ['live', 'preview'],
  camara: ['camera', 'channel'],
  canal: ['channel'],
  puerta: ['door', 'acs'],
  abrir: ['open'],
  cerrar: ['close'],
  acceso: ['access', 'acs'],
  nivel: ['level', 'privilege'],
  permiso: ['permission', 'privilege', 'authority'],
  matricula: ['plate', 'license', 'anpr'],
  placa: ['plate', 'license', 'anpr'],
  vehiculo: ['vehicle'],
  estacionamiento: ['parking', 'parkinglot'],
  parqueo: ['parking'],
  persona: ['person'],
  visitante: ['visitor'],
  visita: ['visitor', 'appointment'],
  alarma: ['alarm', 'event'],
  evento: ['event'],
  movimiento: ['motion', 'vmd'],
  deteccion: ['detection'],
  disco: ['hdd', 'disk', 'storage'],
  almacenamiento: ['storage', 'hdd'],
  usuario: ['user'],
  contrasena: ['password'],
  red: ['network'],
  hora: ['time'],
  fecha: ['date', 'time'],
  descarga: ['download'],
  descargar: ['download'],
  reiniciar: ['reboot', 'restart'],
  rostro: ['face'],
  cara: ['face'],
  huella: ['fingerprint'],
  tarjeta: ['card'],
  sitio: ['site'],
  equipo: ['device'],
  dispositivo: ['device'],
  organizacion: ['organization', 'org'],
  departamento: ['organization', 'department'],
  area: ['region', 'area'],
  region: ['region', 'area'],
  suscribir: ['subscribe', 'subscription'],
  suscripcion: ['subscription', 'subscribe'],
  foto: ['picture', 'capture', 'snapshot'],
  imagen: ['picture', 'image'],
  captura: ['capture', 'picture'],
  error: ['error', 'code'],
  codigo: ['code'],
  asistencia: ['attendance'],
  firmware: ['firmware', 'upgrade'],
  actualizar: ['update', 'upgrade'],
  borrar: ['delete'],
  eliminar: ['delete'],
  agregar: ['add'],
  anadir: ['add'],
  crear: ['add', 'create'],
  editar: ['edit', 'update'],
  listar: ['list', 'search'],
  lista: ['list', 'search'],
  buscar: ['search'],
  estado: ['status', 'state'],
  armar: ['arm', 'defence'],
  desarmar: ['disarm', 'defence'],
  audio: ['audio', 'talk'],
  ptz: ['ptz', 'preset'],
  // UI / web portal vocabulary (the ingested ui-*.md docs describe the portal).
  menu: ['menu', 'navigation', 'sidebar'],
  modulo: ['module', 'menu'],
  navegacion: ['navigation', 'navigate'],
  tabla: ['table', 'grid', 'list'],
  formulario: ['form', 'field'],
  campo: ['field', 'form'],
  panel: ['panel', 'pane'],
  pestana: ['tab', 'tabs', 'pane'],
  ventana: ['window', 'dialog'],
  dialogo: ['dialog', 'popup'],
  boton: ['button'],
  guardar: ['save', 'apply'],
  aplicar: ['apply', 'save'],
  navegar: ['navigate', 'open', 'route'],
  ruta: ['route', 'path'],
  configurar: ['configure', 'setting', 'config'],
  ajuste: ['setting', 'configuration'],
  plantilla: ['template'],
  programacion: ['schedule'],
  horario: ['schedule', 'time'],
  mapa: ['map'],
  vista: ['view', 'preview'],
  pantalla: ['screen', 'view'],
  inicio: ['home', 'dashboard'],
  informe: ['report'],
  registro: ['log', 'record', 'registration'],
};

const fold = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const SUFFIXES = ['amiento', 'imiento', 'acion', 'icion', 'ation', 'mente', 'ment', 'cion', 'sion', 'ing', 'ed'];
/**
 * Light stemmer: plural first, then a final -e, then one derivational suffix,
 * so "grabaciones" and "grabacion" land on the same stem. Same rules on both sides: consistency matters more than linguistics.
 */
export function stem(t: string): string {
  if (!/^[a-z]+$/.test(t) || t.length <= 4) return t;
  let s = t;
  if (s.endsWith('ies')) s = `${s.slice(0, -3)}y`;
  else if (s.endsWith('s') && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  if (s.endsWith('e') && s.length > 4) s = s.slice(0, -1);
  for (const suf of SUFFIXES) {
    if (s.endsWith(suf) && s.length - suf.length >= 4) return s.slice(0, -suf.length);
  }
  return s;
}

/**
 * Tokens for indexing and querying. Keeps dotted/dashed technical tokens whole
 * (LAP300001, v4.90.310, DS-7616NXI-K2, 192.168.10.164) and also emits the
 * camelCase / path parts, so `eventRecords` is findable as "event records".
 */
export function tokenize(s: string): string[] {
  const out: string[] = [];
  const text = fold(s);
  for (const m of text.matchAll(/[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*/g)) {
    const raw = m[0];
    const whole = raw.toLowerCase();
    const add = (t: string) => {
      if ((t.length >= 2 || /^\d+$/.test(t)) && !STOP.has(t)) out.push(stem(t));
    };
    add(whole);
    // camelCase and dashed parts, only when they add something.
    const parts = raw.split(/[._-]|(?<=[a-z])(?=[A-Z])/).map((p) => p.toLowerCase()).filter(Boolean);
    if (parts.length > 1) for (const p of parts) if (p !== whole && !/^\d+$/.test(p)) add(p);
  }
  return out;
}

const synonymIndex: Map<string, string[]> = new Map(
  Object.entries(SYNONYMS).map(([k, v]) => [stem(fold(k)), [...new Set(v.flatMap((w) => tokenize(w)))]]),
);

function isHeading(line: string): boolean {
  const t = line.trim();
  if (!t || t.length > 90) return false;
  if (/^#{1,6}\s+\S/.test(t)) return true; // Markdown ATX heading (#, ##, ...)
  if (/^(chapter|section|appendix|annex)\b/i.test(t)) return true;
  if (/^(\d+(\.\d+)+|a\.\d+(\.\d+)*)\b/i.test(t)) return true;
  const letters = t.replace(/[^a-zA-Z]/g, '');
  return letters.length > 4 && letters === letters.toUpperCase();
}

// A single line can be enormous: the Postman collection of the access-control
// guide carries a base64 fingerprint blob on ONE line (21 859 chars measured).
// Without this split that line becomes a single 21 KB chunk, which then
// dominates any ranking that touches it. Split the line before it reaches the
// buffer and the chunker keeps working on line boundaries.
const MAX_LINE_CHARS = 1200;

function splitLongLine(line: string): string[] {
  if (line.length <= MAX_LINE_CHARS) return [line];
  const out: string[] = [];
  for (let i = 0; i < line.length; i += MAX_LINE_CHARS) out.push(line.slice(i, i + MAX_LINE_CHARS));
  return out;
}

function chunkText(doc: string, text: string): Chunk[] {
  const chunks: Chunk[] = [];
  let section = '(start)';
  let buf = '';
  const flush = () => {
    if (buf.trim().length > 60) chunks.push({ doc, section, text: buf.trim() });
    buf = '';
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) {
      if (buf.length > 1200) flush();
      else buf += '\n';
      continue;
    }
    if (isHeading(line)) {
      flush();
      section = line.replace(/^#{1,6}\s+/, '').trim() || section;
      continue;
    }
    for (const piece of splitLongLine(line)) {
      buf += (buf ? ' ' : '') + piece;
      if (buf.length > 2400) flush();
    }
  }
  flush();
  return chunks;
}

const HEADING_WEIGHT = 3;

function buildBm25(docs: { head: string; body: string }[]): Bm25 {
  const postings = new Map<string, Map<number, number>>();
  const lengths: number[] = [];
  docs.forEach((d, i) => {
    const counts = new Map<string, number>();
    const bodyTokens = tokenize(d.body);
    for (const t of bodyTokens) counts.set(t, (counts.get(t) ?? 0) + 1);
    for (const t of tokenize(d.head)) counts.set(t, (counts.get(t) ?? 0) + HEADING_WEIGHT);
    lengths.push(bodyTokens.length || 1);
    for (const [t, tf] of counts) {
      let p = postings.get(t);
      if (!p) postings.set(t, (p = new Map()));
      p.set(i, tf);
    }
  });
  const avgLen = lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : 1;
  return { postings, lengths, avgLen };
}

/** Query terms with their weight: the user's own terms count 1, synonyms 0.4. */
function queryTerms(query: string): Map<string, number> {
  const terms = new Map<string, number>();
  for (const t of tokenize(query)) {
    terms.set(t, 1);
    for (const s of synonymIndex.get(t) ?? []) if (!terms.has(s)) terms.set(s, 0.4);
  }
  return terms;
}

function scoreBm25(idx: Bm25, terms: Map<string, number>): Map<number, number> {
  const k1 = 1.2;
  const b = 0.75;
  const n = idx.lengths.length;
  const scores = new Map<number, number>();
  for (const [t, w] of terms) {
    const p = idx.postings.get(t);
    if (!p) continue;
    const idf = Math.log(1 + (n - p.size + 0.5) / (p.size + 0.5));
    for (const [doc, tf] of p) {
      const norm = tf * (k1 + 1) / (tf + k1 * (1 - b + b * (idx.lengths[doc] / idx.avgLen)));
      scores.set(doc, (scores.get(doc) ?? 0) + w * idf * norm);
    }
  }
  return scores;
}

// /ISAPI/... routes as they appear in the manuals. Placeholders in the docs
// look like <ID>, {ID} or <channelID>; they are kept as written.
const ISAPI_ROUTE = /(?:\b(GET|PUT|POST|DELETE)\s+)?(\/ISAPI\/[A-Za-z0-9_/<>{}.-]+)/g;

function extractIsapiRoutes(chunks: Chunk[]): EndpointRecord[] {
  const byPath = new Map<string, { rec: EndpointRecord; methods: Set<string> }>();
  for (const c of chunks) {
    for (const m of c.text.matchAll(ISAPI_ROUTE)) {
      const path = m[2].replace(/[.,/]+$/, '');
      if (path.length < 10) continue;
      let e = byPath.get(path);
      if (!e) {
        // The chunk heading names the route only when it is that route's own
        // section; otherwise it is noise ("THE POSSIBILITY OF SUCH DAMAGES").
        const name = c.section.includes(path) ? c.section.slice(0, 160) : '';
        e = { rec: { path, name, description: c.text.slice(Math.max(0, (m.index ?? 0) - 120), (m.index ?? 0) + 200) }, methods: new Set() };
        byPath.set(path, e);
      } else if (!e.rec.name && c.section.includes(path)) {
        e.rec.name = c.section.slice(0, 160);
        e.rec.description = c.text.slice(0, 320);
      }
      if (m[1]) e.methods.add(m[1]);
    }
  }
  return [...byPath.values()].map((e) => ({ ...e.rec, group: [...e.methods].join(',') }));
}

const normKey = (key: string): string => key.replace(/\\/g, '/').replace(/^(doc\/)+/i, '');

function loadIndex(dir: string, docPrefix: string | undefined, withRoutes: boolean): CachedIndex {
  const manifestPath = join(dir, 'manifest.json');
  const mtime = existsSync(manifestPath) ? statSync(manifestPath).mtimeMs : 0;
  const cacheKey = `${dir}::${docPrefix ?? ''}::${withRoutes}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.manifestMtime === mtime) return hit;

  const chunks: Chunk[] = [];
  let docs = 0;
  const seenContent = new Set<string>();
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, { extracted: string }>;
    for (const [key, meta] of Object.entries(manifest)) {
      if (docPrefix && !normKey(key).toLowerCase().startsWith(docPrefix.toLowerCase())) continue;
      const file = join(dir, 'raw', meta.extracted);
      if (!existsSync(file)) continue;
      const text = readFileSync(file, 'utf-8');
      const hash = createHash('sha1').update(text).digest('hex');
      if (seenContent.has(hash)) continue; // e.g. the NetSDK guide shipped twice
      seenContent.add(hash);
      chunks.push(...chunkText(key, text));
      docs++;
    }
  }
  const bm25 = buildBm25(chunks.map((c) => ({ head: c.section, body: c.text })));
  const idx = { manifestMtime: mtime, chunks, docs, bm25, routes: withRoutes ? extractIsapiRoutes(chunks) : [] };
  cache.set(cacheKey, idx);
  return idx;
}

// ---------------------------------------------------------------------------
// Hybrid cache: the pre-built matrix and the chunk->row map are built from the
// corpus, never from the query, and rebuilding them per call was the dominant
// cost of `*_knowledge_search` (~34 ms measured on the real corpus vs ~18 ms of
// pure BM25). Two memo layers, both invalidated by what actually changed:
//   - fingerprint, keyed by the CachedIndex object, which `loadIndex` replaces
//     as soon as the manifest mtime moves;
//   - matrix + rowOf, keyed by dir+model, dropped when the corpus fingerprint
//     OR either index file's mtime changes (so `pnpm build-embeddings` is
//     picked up by a running server, no restart).
// ---------------------------------------------------------------------------

export interface HybridIndex {
  /** sha1 of the ordered corpus the matrix lines up with. */
  fingerprint: string;
  index: LoadedEmbeddingIndex;
  /** chunkKey -> row of the global matrix, so a scoped view keeps its rows. */
  rowOf: Map<string, number>;
}

interface HybridCacheEntry extends HybridIndex {
  binMtime: number;
  metaMtime: number;
}

const hybridCache = new Map<string, HybridCacheEntry>();
/** Cap: one matrix per corpus dir in practice; a test suite creates many. */
const HYBRID_CACHE_MAX = 8;

const fingerprints = new WeakMap<CachedIndex, string>();

/** sha1 of the corpus, computed once per `loadIndex` generation. */
function fingerprintOf(idx: CachedIndex): string {
  let fp = fingerprints.get(idx);
  if (fp === undefined) {
    fp = corpusFingerprint(idx.chunks);
    fingerprints.set(idx, fp);
  }
  return fp;
}

/**
 * The matrix and row map ready for a query, or null when no usable index exists
 * for the CURRENT corpus (missing, stale or corrupt). Cheap to call repeatedly:
 * the second call hits the cache instead of reading 8.7 MB and hashing 8k chunks.
 */
export function loadHybridIndex(knowledgeDir?: string, model = resolveEmbedModel()): HybridIndex | null {
  const dir = resolveKnowledgeDir(knowledgeDir);
  const global = loadIndex(dir, undefined, false);
  if (global.docs === 0) return null;

  const fingerprint = fingerprintOf(global);
  const { bin, meta } = embeddingIndexPaths(dir, model);
  if (!existsSync(bin) || !existsSync(meta)) {
    hybridCache.delete(`${dir}::${model}`);
    return null;
  }
  const binMtime = statSync(bin).mtimeMs;
  const metaMtime = statSync(meta).mtimeMs;

  const key = `${dir}::${model}`;
  const hit = hybridCache.get(key);
  if (hit && hit.fingerprint === fingerprint && hit.binMtime === binMtime && hit.metaMtime === metaMtime) return hit;

  const index = loadEmbeddingIndex(dir, model, fingerprint);
  if (!index) {
    // Stale fingerprint or a corrupt pair: never serve the old matrix, and do
    // not keep 8.7 MB of rows that no query can use.
    hybridCache.delete(key);
    return null;
  }
  const rowOf = new Map<string, number>();
  global.chunks.forEach((c, i) => rowOf.set(chunkKey(c), i));
  const entry: HybridCacheEntry = { fingerprint, index, rowOf, binMtime, metaMtime };
  if (hybridCache.size >= HYBRID_CACHE_MAX) {
    const oldest = hybridCache.keys().next();
    if (!oldest.done) hybridCache.delete(oldest.value);
  }
  hybridCache.set(key, entry);
  return entry;
}

function endpointIndex(records: readonly EndpointRecord[]): Bm25 {
  let idx = endpointCache.get(records);
  if (!idx) {
    // The path is the strongest signal (it is what the caller copies), then the name.
    idx = buildBm25(records.map((r) => ({ head: `${r.path} ${r.name}`, body: `${r.description ?? ''} ${r.group ?? ''}` })));
    endpointCache.set(records, idx);
  }
  return idx;
}

function searchEndpoints(records: readonly EndpointRecord[], terms: Map<string, number>, topK: number, isapi: boolean): EndpointHit[] {
  if (!records.length || !terms.size) return [];
  const scores = scoreBm25(endpointIndex(records), terms);
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, topK)
    .map(([i, s]) => {
      const r = records[i];
      return {
        kind: 'endpoint' as const,
        path: r.path,
        name: r.name,
        ...(isapi ? { methods: r.group ? r.group.split(',').filter(Boolean) : [] } : { read: r.read, group: r.group }),
        ...(r.bodyDemo ? { bodyDemo: r.bodyDemo } : {}),
        score: Math.round(s * 100) / 100,
      };
    });
}

export function searchManuals(query: string, opts: ManualSearchOpts = {}): ManualSearchResult {
  const dir = resolveKnowledgeDir(opts.knowledgeDir);
  const topK = opts.topK ?? 5;
  const idx = loadIndex(dir, opts.docPrefix, opts.isapiRoutes === true);
  const terms = queryTerms(query);
  const endpoints = [
    ...searchEndpoints(opts.endpoints ?? [], terms, topK, false),
    ...searchEndpoints(idx.routes, terms, topK, true),
  ].sort((a, b) => b.score - a.score).slice(0, topK);
  if (idx.docs === 0) {
    return {
      hits: [],
      endpoints,
      indexed_docs: 0,
      corpus_hint:
        `No local manual corpus indexed. Looked for manifest.json under: ${dir}. ` +
        'Put vendor PDFs under doc/ and run: python scripts/extract-manuals.py ' +
        '(or pnpm sync-knowledge, which fetches the pinned Drive manuals and SYSCOM guides). ' +
        'Or point HIKMCP_KNOWLEDGE_DIR at the folder holding manifest.json.' +
        (endpoints.length ? ' The endpoint catalogue is versioned, so endpoints[] still answers.' : ''),
    };
  }
  if (terms.size === 0) return { hits: [], endpoints, indexed_docs: idx.docs };
  const scores = scoreBm25(idx.bm25, terms);
  // A literal phrase match is the strongest signal a lexical engine has.
  const phrase = fold(query).toLowerCase().trim();
  const hasPhrase = tokenize(query).length >= 2 && phrase.length >= 6;
  const ranked = [...scores.entries()].map(([i, s]) => {
    const c = idx.chunks[i];
    const boosted = hasPhrase && fold(c.text).toLowerCase().includes(phrase) ? s * 1.5 : s;
    return { c, s: boosted };
  });
  ranked.sort((a, b) => b.s - a.s);
  const hits = ranked.slice(0, topK).map(({ c, s }) => ({
    doc: c.doc,
    section: c.section,
    excerpt: excerptAround(c.text, terms),
    score: Math.round(s * 100) / 100,
  }));
  return { hits, endpoints, indexed_docs: idx.docs };
}

/** The whole corpus (every doc, no prefix filter) plus the fingerprint of its chunks. */
export interface EmbeddingCorpus {
  dir: string;
  docs: number;
  chunks: Chunk[];
  /** sha1 over `chunks`; the embedding index is only used when it matches. */
  fingerprint: string;
}

/**
 * Corpus exactly as the index builder must embed it. One global list, no
 * `docPrefix`: a scoped search is a filtered view of these rows, so a single
 * index serves every tool.
 */
export function loadEmbeddingCorpus(knowledgeDir?: string): EmbeddingCorpus {
  const dir = resolveKnowledgeDir(knowledgeDir);
  const idx = loadIndex(dir, undefined, false);
  return { dir, docs: idx.docs, chunks: idx.chunks, fingerprint: fingerprintOf(idx) };
}

export interface EmbeddingIndexStatus {
  dir: string;
  docs: number;
  chunks: number;
  fingerprint: string;
  model: string;
  /** An index file pair exists for the configured model. */
  built: boolean;
  /** It exists AND its fingerprint matches the current corpus. */
  fresh: boolean;
  count?: number;
  dim?: number;
}

/**
 * Is the hybrid usable right now, and if not, why. The doctor (`pnpm
 * selfcheck`, which runs inside `pnpm bootstrap`) reports this, so a stale
 * or missing index shows up as a finding instead of a silent BM25 fallback.
 */
export function embeddingIndexStatus(knowledgeDir?: string): EmbeddingIndexStatus {
  const dir = resolveKnowledgeDir(knowledgeDir);
  const corpus = loadEmbeddingCorpus(dir);
  const model = resolveEmbedModel();
  const base = { dir, docs: corpus.docs, chunks: corpus.chunks.length, fingerprint: corpus.fingerprint, model };
  if (corpus.docs === 0) return { ...base, built: false, fresh: false };
  const { bin, meta } = embeddingIndexPaths(dir, model);
  if (!existsSync(bin) || !existsSync(meta)) return { ...base, built: false, fresh: false };
  let m: { dim?: unknown; count?: unknown; fingerprint?: unknown };
  try {
    m = JSON.parse(readFileSync(meta, 'utf-8')) as typeof m;
  } catch {
    return { ...base, built: true, fresh: false };
  }
  const count = typeof m?.count === 'number' ? m.count : NaN;
  const dim = typeof m?.dim === 'number' ? m.dim : NaN;
  if (!Number.isInteger(count) || !Number.isInteger(dim) || count <= 0 || dim <= 0) {
    return { ...base, built: true, fresh: false };
  }
  if (m.fingerprint !== corpus.fingerprint) return { ...base, built: true, fresh: false, count, dim };
  return { ...base, built: true, fresh: true, count, dim };
}

/** How deep each ranking feeds the fusion. Beyond this the ranks are noise. */
const HYBRID_DEPTH = 100;

/**
 * Weight of the semantic ranking in the fusion (lexical stays at 1).
 *
 * Measured with `scripts/eval-knowledge.mjs`: at 1:1 the semantic list outvoted
 * exact-token hits and hit@1 fell from 50% to 36%. `HIKMCP_RRF_SEMANTIC`
 * overrides it (0 = lexical only, `mode` still reports 'hybrid').
 */
function semanticWeight(): number {
  const raw = Number(process.env.HIKMCP_RRF_SEMANTIC);
  return Number.isFinite(raw) && raw >= 0 ? raw : 0.33;
}

/**
 * BM25 + local ONNX embeddings, fused with reciprocal-rank fusion.
 *
 * Auto: when a pre-built index exists for the current corpus (its fingerprint
 * matches) and the optional encoder is installed, the lexical ranking is fused
 * with a semantic one, so a Spanish paraphrase reaches the English manual.
 * Otherwise it returns `searchManuals` verbatim (`mode: 'bm25'`), so an install
 * with no index — or `HIKMCP_EMBED=0` — behaves exactly as before.
 */
export async function searchManualsHybrid(query: string, opts: ManualSearchOpts = {}): Promise<ManualSearchResult> {
  const plain = (): ManualSearchResult => ({ ...searchManuals(query, opts), mode: 'bm25' });
  if (!embeddingsEnabled()) return plain();

  const dir = resolveKnowledgeDir(opts.knowledgeDir);
  const topK = opts.topK ?? 5;
  const scoped = loadIndex(dir, opts.docPrefix, opts.isapiRoutes === true);
  if (scoped.docs === 0) return plain();

  const model = resolveEmbedModel();
  const hybrid = loadHybridIndex(dir, model);
  if (!hybrid) return plain();
  const index = hybrid.index;

  const terms = queryTerms(query);
  const endpoints = [
    ...searchEndpoints(opts.endpoints ?? [], terms, topK, false),
    ...searchEndpoints(scoped.routes, terms, topK, true),
  ].sort((a, b) => b.score - a.score).slice(0, topK);
  if (terms.size === 0) return { hits: [], endpoints, indexed_docs: scoped.docs, mode: 'bm25' };

  // Lexical ranking: same weights as searchManuals, including the phrase boost.
  const scores = scoreBm25(scoped.bm25, terms);
  const phrase = fold(query).toLowerCase().trim();
  const hasPhrase = tokenize(query).length >= 2 && phrase.length >= 6;
  const lexical = [...scores.entries()]
    .map(([i, s]) => ({ i, s: hasPhrase && fold(scoped.chunks[i].text).toLowerCase().includes(phrase) ? s * 1.5 : s }))
    .sort((a, b) => b.s - a.s)
    .slice(0, HYBRID_DEPTH)
    .map((e) => e.i);

  // Semantic ranking. Any failure (missing encoder, model not fetched) keeps
  // the lexical answer; the hybrid is an upgrade, never a single point of failure.
  let queryVec: Float32Array;
  try {
    const emb = await embedTexts([query], { model, dtype: index.meta.dtype, knowledgeDir: dir, allowRemote: false });
    queryVec = emb.data.slice(0, emb.dim);
  } catch {
    return plain();
  }

  const rowOf = hybrid.rowOf;
  const want = opts.docPrefix?.toLowerCase();
  const semantic: { i: number; s: number }[] = [];
  for (let j = 0; j < scoped.chunks.length; j++) {
    const c = scoped.chunks[j];
    if (want && !normKey(c.doc).toLowerCase().startsWith(want)) continue;
    const row = rowOf.get(chunkKey(c));
    if (row === undefined) continue;
    semantic.push({ i: j, s: rowDot(index.matrix, index.meta.dim, row, queryVec) });
  }
  semantic.sort((a, b) => b.s - a.s);
  const semanticOrder = semantic.slice(0, HYBRID_DEPTH).map((e) => e.i);

  const fused = [...rrfRank([lexical, semanticOrder], 60, [1, semanticWeight()]).entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, topK);
  const hits = fused.map(([i, s]) => {
    const c = scoped.chunks[i];
    return { doc: c.doc, section: c.section, excerpt: excerptAround(c.text, terms), score: Math.round(s * 1e4) / 1e4 };
  });
  return { hits, endpoints, indexed_docs: scoped.docs, mode: 'hybrid' };
}

/** 600 chars centred on the first query term, instead of always the chunk head. */
function excerptAround(text: string, terms: Map<string, number>): string {
  if (text.length <= 600) return text;
  const low = fold(text).toLowerCase();
  let pos = -1;
  for (const [t, w] of terms) {
    if (w < 1) continue;
    const p = low.indexOf(t);
    if (p !== -1 && (pos === -1 || p < pos)) pos = p;
  }
  const start = Math.max(0, Math.min(text.length - 600, pos - 200));
  return (start > 0 ? '…' : '') + text.slice(start, start + 600) + (start + 600 < text.length ? '…' : '');
}

/** One row of the knowledge catalog: a document indexed in `.knowledge/`. */
export interface KnowledgeDoc {
  /** Manifest key with POSIX separators, e.g. `Hikcentral/ui-map.md`. */
  doc: string;
  /** First path segment of `doc` (the domain: Hikcentral / ISAPI / HikPartnerPro / …). */
  prefix: string;
  /** Text origin: a PDF extraction, or an ingested text doc. */
  source: 'pdf' | 'text';
  /** Characters of extracted text (absent on entries written before `chars`). */
  chars?: number;
  /** File name under `.knowledge/raw/`. */
  extracted: string;
}

export interface KnowledgeCatalog {
  /** Resolved `.knowledge` directory (or the default when none exists). */
  dir: string;
  /** True when a manifest was found and read. */
  present: boolean;
  docs: KnowledgeDoc[];
}

// searchManuals ranks the corpus but nothing lists it. An MCP resource that
// lets a client *browse* what the knowledge base knows needs the catalog
// itself, so read the manifest directly (no PDF/text parsing) and return one
// row per document. Cheap and cache-free: the manifest is small.
export function listKnowledgeDocs(opts: { docPrefix?: string; knowledgeDir?: string } = {}): KnowledgeCatalog {
  const dir = resolveKnowledgeDir(opts.knowledgeDir);
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) return { dir, present: false, docs: [] };
  let manifest: Record<string, { extracted?: string; chars?: number; source?: string }>;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as typeof manifest;
  } catch {
    return { dir, present: false, docs: [] };
  }
  const want = opts.docPrefix?.toLowerCase();
  const docs: KnowledgeDoc[] = [];
  for (const [key, meta] of Object.entries(manifest)) {
    const doc = normKey(key);
    if (want && !doc.toLowerCase().startsWith(want)) continue;
    docs.push({ doc, prefix: doc.split('/')[0] ?? '', source: meta.source === 'text' ? 'text' : 'pdf', chars: meta.chars, extracted: meta.extracted ?? '' });
  }
  docs.sort((a, b) => a.doc.localeCompare(b.doc));
  return { dir, present: true, docs };
}
