import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { embeddingIndexPaths, resolveEmbedModel } from '../src/know/embeddings.js';
import { loadEmbeddingCorpus, loadHybridIndex, searchManualsHybrid } from '../src/know/search.js';

function makeCorpus(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'know-hybrid-'));
  mkdirSync(join(dir, 'raw'));
  const manifest: Record<string, { extracted: string }> = {};
  let i = 0;
  for (const [key, text] of Object.entries(files)) {
    const name = `doc${i++}.txt`;
    writeFileSync(join(dir, 'raw', name), text, 'utf-8');
    manifest[key] = { extracted: name };
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf-8');
  return dir;
}

let lastBumpMs = 0;

/** Pushes the mtime forward so a same-millisecond rewrite cannot look unchanged. */
function bump(path: string): void {
  // Strictly monotonic even when two calls land in the same millisecond (CI).
  lastBumpMs = Math.max(lastBumpMs + 1000, Date.now() + 2000);
  const t = new Date(lastBumpMs);
  utimesSync(path, t, t);
}

function writeIndex(dir: string, chunkCount: number, fingerprint: string, seed = 1): { bin: string; meta: string } {
  const model = resolveEmbedModel();
  const paths = embeddingIndexPaths(dir, model);
  mkdirSync(join(dir, 'embeddings'), { recursive: true });
  const matrix = new Float32Array(chunkCount * 2).fill(seed);
  writeFileSync(paths.bin, Buffer.from(matrix.buffer));
  writeFileSync(paths.meta, JSON.stringify({ model, dtype: 'q8', dim: 2, count: chunkCount, fingerprint, createdAt: '' }));
  bump(paths.bin);
  bump(paths.meta);
  return paths;
}

describe('loadHybridIndex', () => {
  it('builds the row map once and reuses the matrix across queries', () => {
    const dir = makeCorpus({ 'Hikcentral\\quick.pdf': 'The quick start guide explains how to add a site. '.repeat(4) });
    const corpus = loadEmbeddingCorpus(dir);
    writeIndex(dir, corpus.chunks.length, corpus.fingerprint);

    const first = loadHybridIndex(dir);
    expect(first).not.toBeNull();
    expect(first!.fingerprint).toBe(corpus.fingerprint);
    expect(first!.rowOf.size).toBe(corpus.chunks.length);

    // Identity, not deep equality: a cache hit must not re-read the matrix.
    expect(loadHybridIndex(dir)).toBe(first);
  });

  it('reloads when the index files change, so a rebuild needs no restart', () => {
    const dir = makeCorpus({ 'Hikcentral\\quick.pdf': 'Web client steps to add a site. '.repeat(6) });
    const corpus = loadEmbeddingCorpus(dir);
    writeIndex(dir, corpus.chunks.length, corpus.fingerprint, 1);

    const first = loadHybridIndex(dir);
    expect(first!.index.matrix[0]).toBe(1);

    writeIndex(dir, corpus.chunks.length, corpus.fingerprint, 7);
    const second = loadHybridIndex(dir);
    expect(second).not.toBe(first);
    expect(second!.index.matrix[0]).toBe(7);
  });

  it('never serves a matrix whose fingerprint no longer matches the corpus', () => {
    const dir = makeCorpus({ 'Hikcentral\\quick.pdf': 'Storage overview and recording settings. '.repeat(4) });
    const corpus = loadEmbeddingCorpus(dir);
    writeIndex(dir, corpus.chunks.length, corpus.fingerprint);
    expect(loadHybridIndex(dir)).not.toBeNull();

    // Edit the corpus exactly like the extractor would: new text + new manifest mtime.
    writeFileSync(join(dir, 'raw', 'doc0.txt'), 'A completely different chapter about alarms. '.repeat(4), 'utf-8');
    bump(join(dir, 'manifest.json'));

    expect(loadHybridIndex(dir)).toBeNull();
    // ...and the stale entry is gone, not just bypassed.
    expect(loadEmbeddingCorpus(dir).fingerprint).not.toBe(corpus.fingerprint);
    expect(loadHybridIndex(dir)).toBeNull();
  });
});

describe('searchManualsHybrid freshness', () => {
  it('sees corpus edits on the next call (fingerprint memo is per generation)', async () => {
    const dir = makeCorpus({ 'Hikcentral\\quick.pdf': 'Recording schedule and storage configuration. '.repeat(4) });
    expect((await searchManualsHybrid('xylophone', { knowledgeDir: dir })).hits).toHaveLength(0);

    const manifestPath = join(dir, 'manifest.json');
    const manifest = { 'Hikcentral\\quick.pdf': { extracted: 'doc0.txt' }, 'Hikcentral\\extra.pdf': { extracted: 'doc1.txt' } };
    writeFileSync(join(dir, 'raw', 'doc1.txt'), 'The xylophone procedure resets the encoder and clears its storage. '.repeat(2), 'utf-8');
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf-8');
    bump(manifestPath);

    const after = await searchManualsHybrid('xylophone', { knowledgeDir: dir });
    expect(after.hits.length).toBeGreaterThan(0);
    expect(after.indexed_docs).toBe(2);
  });
});
