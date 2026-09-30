import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { searchManuals } from '../src/know/search.js';

function makeCorpus(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'know-search-'));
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

const OTHER_Q = `The quick start guide explains how to add a site with the
web client. No error codes here, just operator steps.`;

describe('searchManuals', () => {
  it('ranks the doc holding the exact code first', () => {
    const dir = makeCorpus({ 'ISAPI\\isapi.pdf': ISAPI_Q, 'Hikcentral\\quick.pdf': OTHER_Q });
    const r = searchManuals('LAP300001', { knowledgeDir: dir });
    expect(r.indexed_docs).toBe(2);
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.hits[0].doc).toContain('ISAPI');
    expect(r.hits[0].excerpt).toContain('LAP300001');
  });

  it('keeps technical tokens whole (model names, firmware)', () => {
    const dir = makeCorpus({ 'ISAPI\\isapi.pdf': ISAPI_Q });
    const r = searchManuals('ds-7616nxi-k2', { knowledgeDir: dir });
    expect(r.hits.length).toBeGreaterThan(0);
  });

  it('dedupes identical content shipped twice', () => {
    const dir = makeCorpus({ 'a.pdf': ISAPI_Q, 'b.pdf': ISAPI_Q });
    const r = searchManuals('LAP300001', { knowledgeDir: dir });
    expect(r.indexed_docs).toBe(1);
  });

  it('docPrefix scopes the search to one domain', () => {
    const dir = makeCorpus({ 'ISAPI\\isapi.pdf': ISAPI_Q, 'Hikcentral\\quick.pdf': OTHER_Q });
    const r = searchManuals('site', { knowledgeDir: dir, docPrefix: 'ISAPI' });
    expect(r.indexed_docs).toBe(1);
    expect(r.hits.every((h) => h.doc.toLowerCase().startsWith('isapi'))).toBe(true);
  });

  it('missing corpus returns a hint, not an error', () => {
    const r = searchManuals('LAP300001', { knowledgeDir: join(tmpdir(), 'know-search-nope') });
    expect(r.hits).toEqual([]);
    expect(r.indexed_docs).toBe(0);
    expect(r.corpus_hint).toContain('extract-manuals.py');
  });
});
