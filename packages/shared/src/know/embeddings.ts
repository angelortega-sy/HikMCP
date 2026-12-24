// Local ONNX embeddings for the hybrid search (Fase 3).
//
// The corpus is proprietary vendor docs that never leave the lab, so the
// sentence encoder runs locally: `@huggingface/transformers` (transformers.js)
// over onnxruntime-node. No API keys and no outbound call at query time.
//
// It is an OPTIONAL dependency of this package, so nothing here runs by
// default: the module is pulled in with a dynamic `import()` only when a
// pre-built index exists and the operator has not turned the hybrid path off.
// Absent any of those, the search stays exactly BM25 with zero dependencies.
//
// Weights and index live under `.knowledge/embeddings/` (git-ignored, like the
// rest of the corpus), so a clean clone regenerates them with
// `pnpm build-embeddings`. The model is loaded from that local folder
// (`env.localModelPath` + `allowRemoteModels = false`), never from the Hub, so
// a lab without internet still answers.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Multilingual by default: operators ask in Spanish, the manuals are written in
 * English. `Xenova/all-MiniLM-L6-v2` is smaller but English-only, so it misses
 * exactly the cross-lingual case this feature is meant to fix.
 */
export const DEFAULT_EMBED_MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
export const DEFAULT_EMBED_DTYPE = 'q8';

export function resolveEmbedModel(env: NodeJS.ProcessEnv = process.env): string {
  return (env.HIKMCP_EMBED_MODEL ?? '').trim() || DEFAULT_EMBED_MODEL;
}

export function resolveEmbedDtype(env: NodeJS.ProcessEnv = process.env): string {
  return (env.HIKMCP_EMBED_DTYPE ?? '').trim().toLowerCase() || DEFAULT_EMBED_DTYPE;
}

/** Hybrid is on by default; `HIKMCP_EMBED=0` (or off/false/no) forces pure BM25. */
export function embeddingsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.HIKMCP_EMBED ?? '').trim().toLowerCase();
  return !(v === '0' || v === 'off' || v === 'false' || v === 'no');
}

/** Filesystem-safe folder/name for a model id (`Xenova/a-b` -> `Xenova__a-b`). */
export function modelSlug(model: string): string {
  return model.replace(/[^\w.-]+/g, '__');
}

export function embeddingsDir(knowledgeDir: string): string {
  return join(knowledgeDir, 'embeddings');
}

/**
 * Folder that holds the encoder weights. transformers.js writes downloads to
 * `cacheDir` and reads local models from `localModelPath` in the SAME layout
 * (`<dir>/<model-id>/...`), so one folder serves both roles: the build fetches
 * into it, the server loads from it offline.
 */
export function modelDir(knowledgeDir: string): string {
  return join(embeddingsDir(knowledgeDir), 'models');
}

export function embeddingIndexPaths(knowledgeDir: string, model: string): { bin: string; meta: string } {
  const base = join(embeddingsDir(knowledgeDir), `index-${modelSlug(model)}`);
  return { bin: `${base}.bin`, meta: `${base}.json` };
}

/** One row of the corpus, in the same order `loadIndex` produces them. */
export interface EmbedChunk {
  doc: string;
  section: string;
  text: string;
}

/** Identity of a chunk: what the matrix rows line up against. */
export function chunkKey(c: EmbedChunk): string {
  return `${c.doc}\u0000${c.section}\u0000${c.text}`;
}

/** sha1 over the ordered chunks: text, headings and order all count. */
export function corpusFingerprint(chunks: readonly EmbedChunk[]): string {
  const h = createHash('sha1');
  for (const c of chunks) h.update(`${chunkKey(c)}\u0001`, 'utf8');
  return h.digest('hex');
}

export interface EmbeddingIndexMeta {
  model: string;
  dtype: string;
  dim: number;
  count: number;
  /** sha1 of the ordered global chunk list; any drift invalidates the index. */
  fingerprint: string;
  createdAt: string;
}

export interface LoadedEmbeddingIndex {
  meta: EmbeddingIndexMeta;
  /** Row-major, `count * dim` float32, rows aligned with the global chunk list. */
  matrix: Float32Array;
}

/** Read the pre-built index, or null when it is missing, stale or corrupt. */
export function loadEmbeddingIndex(knowledgeDir: string, model: string, fingerprint: string): LoadedEmbeddingIndex | null {
  const { bin, meta } = embeddingIndexPaths(knowledgeDir, model);
  if (!existsSync(bin) || !existsSync(meta)) return null;
  let m: EmbeddingIndexMeta;
  try {
    m = JSON.parse(readFileSync(meta, 'utf-8')) as EmbeddingIndexMeta;
  } catch {
    return null;
  }
  if (!m || typeof m.dim !== 'number' || typeof m.count !== 'number' || m.fingerprint !== fingerprint) return null;
  if (!Number.isInteger(m.dim) || !Number.isInteger(m.count) || m.dim <= 0 || m.count <= 0) return null;
  const buf = readFileSync(bin);
  if (buf.byteLength !== m.count * m.dim * 4) return null;
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  return { meta: m, matrix: new Float32Array(ab) };
}

/** Reciprocal-rank fusion: `1 / (k + rank)` summed over every ranking. */
/**
 * Reciprocal-rank fusion. `weights` scales each list (default 1); the score of a
 * row is `sum(w_l / (k + rank_l))` over the lists that contain it.
 */
export function rrfRank(
  lists: readonly (readonly number[])[],
  k = 60,
  weights?: readonly number[],
): Map<number, number> {
  const out = new Map<number, number>();
  lists.forEach((list, li) => {
    const w = weights?.[li] ?? 1;
    if (w === 0) return;
    list.forEach((i, rank) => out.set(i, (out.get(i) ?? 0) + w / (k + rank)));
  });
  return out;
}

/** Dot product of `query` with row `row` of the row-major matrix. */
export function rowDot(matrix: Float32Array, dim: number, row: number, query: Float32Array): number {
  const off = row * dim;
  let s = 0;
  for (let k = 0; k < dim; k++) s += query[k] * matrix[off + k];
  return s;
}

// ---------------------------------------------------------------------------
// The transformers.js slice we use. Kept loosely typed on purpose: the package
// is optional, so TypeScript must not resolve it at build time.
// ---------------------------------------------------------------------------

interface FeatureTensor {
  data: Float32Array;
  dims: number[];
}

type FeaturePipeline = (text: string | string[], opts: { pooling: 'mean'; normalize: boolean }) => Promise<FeatureTensor>;

const pipelines = new Map<string, Promise<FeaturePipeline>>();

export interface EmbedOpts {
  /** Absolute `.knowledge` dir whose `embeddings/models` holds the weights. */
  knowledgeDir: string;
  model?: string;
  dtype?: string;
  /** Build time: fetch weights from the Hub when missing. Runtime: false (offline). */
  allowRemote?: boolean;
  /** Chunks per forward pass. Bigger is faster up to a point, then memory-bound. */
  batchSize?: number;
  /** Progress logger, for the first (network) download. */
  onProgress?: (p: { status?: string; file?: string; progress?: number }) => void;
  /** Called after each batch, for a long build. */
  onBatch?: (done: number, total: number) => void;
}

async function getPipeline(opts: EmbedOpts): Promise<FeaturePipeline> {
  const model = opts.model ?? resolveEmbedModel();
  const dtype = opts.dtype ?? resolveEmbedDtype();
  const local = modelDir(opts.knowledgeDir);
  const allowRemote = opts.allowRemote === true;
  const key = `${model}|${dtype}|${local}|${allowRemote}`;
  let entry = pipelines.get(key);
  if (!entry) {
    entry = (async () => {
      // Variable specifier so `tsc` never tries to resolve the optional dep.
      const spec = '@huggingface/transformers';
      const mod = (await import(spec)) as {
        env: Record<string, unknown>;
        pipeline: (task: string, model: string, o?: Record<string, unknown>) => Promise<FeaturePipeline>;
      };
      mod.env.cacheDir = local;
      mod.env.localModelPath = local;
      mod.env.allowLocalModels = true;
      mod.env.allowRemoteModels = allowRemote;
      const remoteHost = (process.env.HIKMCP_EMBED_ENDPOINT ?? process.env.HF_ENDPOINT ?? '').trim();
      if (allowRemote && remoteHost) mod.env.remoteHost = remoteHost;
      return mod.pipeline('feature-extraction', model, {
        dtype,
        ...(opts.onProgress ? { progress_callback: opts.onProgress } : {}),
      });
    })();
    pipelines.set(key, entry);
  }
  return entry;
}

export interface EmbedMatrix {
  /** Row-major, `count * dim` float32. Rows are L2-normalised. */
  data: Float32Array;
  dim: number;
  count: number;
}

/**
 * Embed a batch of texts, mean-pooled and L2-normalised, so cosine similarity
 * is a plain dot product. Internally loops in `batchSize` slices: feeding the
 * whole corpus at once is what turns a ~2 GB index build into a 10 GB one.
 */
export async function embedTexts(texts: string[], opts: EmbedOpts): Promise<EmbedMatrix> {
  const pipe = await getPipeline(opts);
  const batch = Math.max(1, Math.min(256, opts.batchSize ?? 8));
  const parts: Float32Array[] = [];
  let dim = 0;
  for (let i = 0; i < texts.length; i += batch) {
    const res = await pipe(texts.slice(i, i + batch), { pooling: 'mean', normalize: true });
    const size = res.dims.reduce((a, b) => a * b, 1);
    const d = res.dims[res.dims.length - 1] ?? 0;
    if (!dim) dim = d;
    parts.push(new Float32Array(res.data.subarray(0, size)));
    opts.onBatch?.(Math.min(i + batch, texts.length), texts.length);
  }
  const total = parts.reduce((a, b) => a + b.length, 0);
  const data = new Float32Array(total);
  let off = 0;
  for (const p of parts) {
    data.set(p, off);
    off += p.length;
  }
  return { data, dim, count: texts.length };
}
