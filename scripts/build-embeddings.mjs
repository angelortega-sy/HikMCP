#!/usr/bin/env node
// Build the local embedding index for the hybrid search (Fase 3).
//
// It reads the SAME corpus the tools search — `loadEmbeddingCorpus()` returns
// the exact chunk list `loadIndex` produces, so every matrix row lines up with
// a searchable chunk — then embeds each chunk with the local ONNX encoder and
// writes, under `.knowledge/embeddings/`:
//
//   index-<model>.bin    raw float32 matrix, row-major (count * dim)
//   index-<model>.json   { model, dtype, dim, count, fingerprint, createdAt }
//   models/<model>/...   the encoder weights (downloaded once, reused offline)
//
// The server loads those weights offline (`allowRemoteModels = false`) and uses
// the matrix only while its `fingerprint` still matches the corpus, so editing a
// doc or re-running the extractor simply disables the hybrid until you rebuild.
//
// Usage:
//   pnpm build-embeddings
//   node scripts/build-embeddings.mjs --if-stale   # skip when the index is fresh (used by `pnpm bootstrap`)
//   HIKMCP_EMBED_MODEL=Xenova/all-MiniLM-L6-v2 pnpm build-embeddings
//   HIKMCP_EMBED_ENDPOINT=https://hf-mirror.com pnpm build-embeddings
//
// `--if-stale` is what keeps `pnpm bootstrap` honest: it rebuilds only when the
// corpus fingerprint moved, and it does NOT fail the install when the corpus is
// absent or the encoder cannot be fetched offline — `selfcheck` right after
// reports HYBRID_STALE/HYBRID_NONE, so the degradation is visible, not silent.
//
// Needs `pnpm build` first (reads packages/shared/dist) and the optional
// encoder installed (`pnpm install` pulls optionalDependencies).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const DIST = join(ROOT, 'packages', 'shared', 'dist', 'index.js');
const posix = (p) => p.split('\\').join('/');
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
const AUTO = process.argv.includes('--if-stale');

async function main() {
  let shared;
  try {
    shared = await import(pathToFileURL(DIST).href);
  } catch (e) {
    console.error(`cannot load ${posix(relative(ROOT, DIST))}: run \`pnpm -r --if-present build\` first.\n${e.message}`);
    return 2;
  }
  const { loadEmbeddingCorpus, resolveEmbedModel, resolveEmbedDtype, embedTexts, modelDir, embeddingsDir, embeddingIndexPaths } = shared;

  const model = resolveEmbedModel();
  const dtype = resolveEmbedDtype();
  const corpus = loadEmbeddingCorpus();
  if (corpus.docs === 0) {
    if (AUTO) {
      console.log('no corpus indexed: skipping the embedding index (run sync-knowledge first).');
      return 0;
    }
    console.error('no corpus indexed: run `python scripts/extract-manuals.py` and/or `pnpm ingest-docs` first.');
    return 2;
  }

  if (AUTO) {
    const st = shared.embeddingIndexStatus(corpus.dir);
    if (st.fresh) {
      console.log(`embedding index is fresh (${st.count} chunks x ${st.dim}d, ${st.model}): skipping.`);
      return 0;
    }
    console.log(st.built ? 'embedding index is stale: rebuilding.' : 'no embedding index yet: building.');
  }

  // Same text the tools embed, minus the '(start)' placeholder heading.
  const texts = corpus.chunks.map((c) => (c.section === '(start)' ? c.text : `${c.section}\n${c.text}`));
  console.log(`corpus: ${corpus.docs} docs · ${corpus.chunks.length} chunks · fingerprint ${corpus.fingerprint.slice(0, 12)}`);
  console.log(`model:  ${model} (dtype ${dtype})`);
  mkdirSync(modelDir(corpus.dir), { recursive: true });

  let nextMark = 5;
  const onProgress = (p) => {
    if (!p || p.status !== 'progress' || !p.file) return;
    const pct = Math.floor(p.progress || 0);
    if (pct >= nextMark) {
      nextMark = pct + 5 - (pct % 5);
      process.stderr.write(`  fetch ${p.file} ${pct}%\n`);
    }
  };

  const t0 = Date.now();
  let built;
  try {
    built = await embedTexts(texts, {
      model,
      dtype,
      knowledgeDir: corpus.dir,
      allowRemote: true,
      onProgress,
      onBatch: (done, total) => {
        if (done % 512 === 0 || done === total) console.log(`  embedded ${done}/${total}`);
      },
    });
  } catch (e) {
    if (!AUTO) throw e;
    // Offline lab, no optional encoder, HF unreachable: the install must still
    // finish. `pnpm selfcheck` reports the degraded mode immediately after.
    console.error(`cannot build the embedding index now: ${e.message}`);
    console.error('knowledge search stays on BM25; retry with `pnpm build-embeddings` when the encoder is available.');
    return 0;
  }
  const { data, dim, count } = built;
  const ms = Date.now() - t0;

  const paths = embeddingIndexPaths(corpus.dir, model);
  mkdirSync(embeddingsDir(corpus.dir), { recursive: true });
  writeFileSync(paths.bin, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  const meta = { model, dtype, dim, count, fingerprint: corpus.fingerprint, createdAt: new Date().toISOString() };
  writeFileSync(paths.meta, `${JSON.stringify(meta, null, 2)}\n`);

  console.log(`done: ${count} × ${dim} in ${(ms / 1000).toFixed(1)} s (${(ms / count).toFixed(1)} ms/chunk) · peak RSS ${mb(process.memoryUsage().rss)}`);
  console.log(`index: ${posix(relative(ROOT, paths.bin))} (${mb(data.byteLength)}), meta alongside`);
  return 0;
}

process.exit(await main());
