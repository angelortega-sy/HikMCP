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
//   HIKMCP_EMBED_MODEL=Xenova/all-MiniLM-L6-v2 pnpm build-embeddings
//   HIKMCP_EMBED_ENDPOINT=https://hf-mirror.com pnpm build-embeddings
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
    console.error('no corpus indexed: run `python scripts/extract-manuals.py` and/or `pnpm ingest-docs` first.');
    return 2;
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
  const { data, dim, count } = await embedTexts(texts, {
    model,
    dtype,
    knowledgeDir: corpus.dir,
    allowRemote: true,
    onProgress,
    onBatch: (done, total) => {
      if (done % 512 === 0 || done === total) console.log(`  embedded ${done}/${total}`);
    },
  });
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
