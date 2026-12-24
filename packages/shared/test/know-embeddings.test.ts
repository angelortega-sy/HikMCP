import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  chunkKey,
  corpusFingerprint,
  embeddingIndexPaths,
  embeddingsEnabled,
  loadEmbeddingIndex,
  modelSlug,
  resolveEmbedDtype,
  resolveEmbedModel,
  rrfRank,
} from '../src/know/embeddings.js';
import { loadEmbeddingCorpus, searchManuals, searchManualsHybrid, embeddingIndexStatus } from '../src/know/search.js';

function makeCorpus(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'know-embed-'));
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

const ISAPI_Q = `16.2.253 ResponseStatus
statusCode 4 means Invalid Operation. The device LAP300001 rejects the
request when the channel DS-7616NXI-K2 does not exist.`;

describe('embedding configuration', () => {
  it('is enabled by default and off on an explicit opt-out', () => {
    expect(embeddingsEnabled({})).toBe(true);
    expect(embeddingsEnabled({ HIKMCP_EMBED: '1' })).toBe(true);
    for (const v of ['0', 'off', 'false', 'no', 'FALSE']) expect(embeddingsEnabled({ HIKMCP_EMBED: v })).toBe(false);
  });

  it('defaults to a multilingual model and a quantised dtype', () => {
    expect(resolveEmbedModel({})).toBe('Xenova/paraphrase-multilingual-MiniLM-L12-v2');
    expect(resolveEmbedModel({ HIKMCP_EMBED_MODEL: '  Xenova/all-MiniLM-L6-v2  ' })).toBe('Xenova/all-MiniLM-L6-v2');
    expect(resolveEmbedDtype({})).toBe('q8');
    expect(resolveEmbedDtype({ HIKMCP_EMBED_DTYPE: 'FP32' })).toBe('fp32');
  });

  it('slugifies a model id into a filesystem-safe name', () => {
    expect(modelSlug('Xenova/all-MiniLM-L6-v2')).toBe('Xenova__all-MiniLM-L6-v2');
    expect(embeddingsEnabled({ HIKMCP_EMBED: '' })).toBe(true);
  });
});

describe('corpusFingerprint', () => {
  const a = [{ doc: 'a', section: 's', text: 'one' }];
  it('is stable and order-sensitive', () => {
    expect(corpusFingerprint(a)).toBe(corpusFingerprint([...a]));
    const b = [{ doc: 'a', section: 's', text: 'two' }];
    expect(corpusFingerprint(a)).not.toBe(corpusFingerprint(b));
    expect(corpusFingerprint([...a, { doc: 'b', section: 's', text: 'one' }])).not.toBe(corpusFingerprint(a));
  });

  it('keys a chunk by doc + section + text', () => {
    expect(chunkKey(a[0])).toContain('a');
    expect(chunkKey(a[0])).not.toBe(chunkKey({ doc: 'a', section: 'other', text: 'one' }));
  });
});

describe('rrfRank', () => {
  it('rewards agreement between rankings and is deterministic without it', () => {
    const fused = rrfRank([
      [0, 1],
      [0, 1],
    ]);
    expect(fused.get(0)!).toBeGreaterThan(fused.get(1)!);
    const solo = rrfRank([[5]]);
    expect(solo.size).toBe(1);
    expect(solo.get(5)).toBeCloseTo(1 / 60, 10);
  });

  it('weights each list, so a down-weighted list cannot outvote an exact match', () => {
    // Row 9 is 1st lexically, row 3 is 1st semantically.
    const [lexical, semantic] = [[9, 4], [3, 4]];
    const equal = rrfRank([lexical, semantic]);
    // 1:1 puts the top of each list on the same footing, so they tie exactly.
    expect(equal.get(3)).toBeCloseTo(equal.get(9)!, 10);
    const lexicalFirst = rrfRank([lexical, semantic], 60, [1, 0.33]);
    expect(lexicalFirst.get(9)).toBeGreaterThan(lexicalFirst.get(3)!);
    // Row 4 is in both lists and still wins on agreement at any weight.
    expect(lexicalFirst.get(4)).toBeGreaterThan(lexicalFirst.get(9)!);
    // A zero weight drops the list entirely.
    expect(rrfRank([lexical, semantic], 60, [1, 0]).has(3)).toBe(false);
  });
});

describe('loadEmbeddingIndex', () => {
  const model = 'Xenova/test-model';

  function writeIndex(dir: string, meta: unknown, bytes: Buffer): void {
    mkdirSync(join(dir, 'embeddings'), { recursive: true });
    const paths = embeddingIndexPaths(dir, model);
    writeFileSync(paths.bin, bytes);
    writeFileSync(paths.meta, JSON.stringify(meta));
  }

  it('returns null when nothing was built', () => {
    const dir = mkdtempSync(join(tmpdir(), 'know-idx-'));
    expect(loadEmbeddingIndex(dir, model, 'fp')).toBeNull();
  });

  it('reads a matching matrix and rejects a stale fingerprint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'know-idx-'));
    const matrix = new Float32Array([1, 0, 0, 1]);
    writeIndex(dir, { model, dtype: 'q8', dim: 2, count: 2, fingerprint: 'fp', createdAt: '' }, Buffer.from(matrix.buffer));
    const ok = loadEmbeddingIndex(dir, model, 'fp');
    expect(ok).not.toBeNull();
    expect([...ok!.matrix]).toEqual([1, 0, 0, 1]);
    expect(loadEmbeddingIndex(dir, model, 'other')).toBeNull();
  });

  it('rejects a matrix whose length does not match the metadata', () => {
    const dir = mkdtempSync(join(tmpdir(), 'know-idx-'));
    writeIndex(dir, { model, dtype: 'q8', dim: 2, count: 2, fingerprint: 'fp', createdAt: '' }, Buffer.from(new Float32Array([1, 0]).buffer));
    expect(loadEmbeddingIndex(dir, model, 'fp')).toBeNull();
  });
});

describe('loadEmbeddingCorpus', () => {
  it('returns the ordered chunks and the fingerprint that covers them', () => {
    const dir = makeCorpus({ 'ISAPI\\isapi.pdf': ISAPI_Q, 'Hikcentral\\quick.pdf': 'The quick start guide explains how to add a site. '.repeat(4) });
    const corpus = loadEmbeddingCorpus(dir);
    expect(corpus.docs).toBe(2);
    expect(corpus.chunks.length).toBeGreaterThan(0);
    expect(corpus.fingerprint).toBe(corpusFingerprint(corpus.chunks));
  });
});

describe('searchManualsHybrid', () => {
  it('falls back to plain BM25 when no index was built', async () => {
    const dir = makeCorpus({ 'ISAPI\\isapi.pdf': ISAPI_Q, 'Hikcentral\\quick.pdf': 'Web client steps to add a site. '.repeat(6) });
    const hybrid = await searchManualsHybrid('LAP300001', { knowledgeDir: dir });
    const bm25 = searchManuals('LAP300001', { knowledgeDir: dir });
    expect(hybrid.mode).toBe('bm25');
    expect(hybrid.hits.map((h) => h.doc)).toEqual(bm25.hits.map((h) => h.doc));
    expect(hybrid.indexed_docs).toBe(bm25.indexed_docs);
  });

  it('stays BM25 when the hybrid path is turned off', async () => {
    const dir = makeCorpus({ 'ISAPI\\isapi.pdf': ISAPI_Q });
    const prev = process.env.HIKMCP_EMBED;
    process.env.HIKMCP_EMBED = '0';
    try {
      const r = await searchManualsHybrid('LAP300001', { knowledgeDir: dir });
      expect(r.mode).toBe('bm25');
    } finally {
      if (prev === undefined) delete process.env.HIKMCP_EMBED;
      else process.env.HIKMCP_EMBED = prev;
    }
  });

  it('degrades to BM25 when the index exists but the encoder weights are missing', async () => {
    const dir = makeCorpus({ 'ISAPI\\isapi.pdf': ISAPI_Q });
    const corpus = loadEmbeddingCorpus(dir);
    const model = resolveEmbedModel();
    const paths = embeddingIndexPaths(dir, model);
    mkdirSync(join(dir, 'embeddings'), { recursive: true });
    writeFileSync(paths.bin, Buffer.from(new Float32Array(corpus.chunks.length * 2).buffer));
    writeFileSync(paths.meta, JSON.stringify({ model, dtype: 'q8', dim: 2, count: corpus.chunks.length, fingerprint: corpus.fingerprint, createdAt: '' }));
    // The weights were never fetched into `.knowledge/embeddings/models`, and the
    // runtime loads offline (`allowRemoteModels=false`), so the encoder throws and
    // the search must answer lexically instead of failing.
    const r = await searchManualsHybrid('LAP300001', { knowledgeDir: dir });
    expect(r.mode).toBe('bm25');
    expect(r.hits.length).toBeGreaterThan(0);
  });
});

describe('embeddingIndexStatus', () => {
  function writeStatusIndex(dir: string, meta: unknown, bytes: Buffer): void {
    mkdirSync(join(dir, 'embeddings'), { recursive: true });
    const paths = embeddingIndexPaths(dir, resolveEmbedModel());
    writeFileSync(paths.bin, bytes);
    writeFileSync(paths.meta, typeof meta === 'string' ? meta : JSON.stringify(meta));
  }

  it('reports missing when nothing was built', () => {
    const dir = makeCorpus({ 'ISAPI\\isapi.pdf': ISAPI_Q });
    const st = embeddingIndexStatus(dir);
    expect(st.built).toBe(false);
    expect(st.fresh).toBe(false);
    expect(st.docs).toBe(1);
    expect(st.model).toBe(resolveEmbedModel());
  });

  it('reports missing on an empty corpus', () => {
    const dir = mkdtempSync(join(tmpdir(), 'know-empty-'));
    writeFileSync(join(dir, 'manifest.json'), '{}', 'utf-8');
    const st = embeddingIndexStatus(dir);
    expect(st.built).toBe(false);
    expect(st.fresh).toBe(false);
  });

  it('reports fresh when the fingerprint matches', () => {
    const dir = makeCorpus({ 'ISAPI\\isapi.pdf': ISAPI_Q });
    const corpus = loadEmbeddingCorpus(dir);
    const model = resolveEmbedModel();
    writeStatusIndex(
      dir,
      { model, dtype: 'q8', dim: 2, count: corpus.chunks.length, fingerprint: corpus.fingerprint, createdAt: '' },
      Buffer.from(new Float32Array(corpus.chunks.length * 2).buffer),
    );
    const st = embeddingIndexStatus(dir);
    expect(st.built).toBe(true);
    expect(st.fresh).toBe(true);
    expect(st.count).toBe(corpus.chunks.length);
    expect(st.dim).toBe(2);
  });

  it('reports stale when the corpus drifted and corrupt when the meta is unreadable', () => {
    const dir = makeCorpus({ 'ISAPI\\isapi.pdf': ISAPI_Q });
    const corpus = loadEmbeddingCorpus(dir);
    const model = resolveEmbedModel();
    writeStatusIndex(
      dir,
      { model, dtype: 'q8', dim: 2, count: corpus.chunks.length, fingerprint: 'drifted', createdAt: '' },
      Buffer.from(new Float32Array(corpus.chunks.length * 2).buffer),
    );
    const stale = embeddingIndexStatus(dir);
    expect(stale.built).toBe(true);
    expect(stale.fresh).toBe(false);
    writeStatusIndex(dir, 'not json{{{', Buffer.from(new Float32Array(corpus.chunks.length * 2).buffer));
    const corrupt = embeddingIndexStatus(dir);
    expect(corrupt.built).toBe(true);
    expect(corrupt.fresh).toBe(false);
  });
});
