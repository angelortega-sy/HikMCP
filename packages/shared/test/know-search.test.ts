import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findKnowledgeDir, listKnowledgeDocs, resolveKnowledgeDir, searchManuals } from '../src/know/search.js';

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

describe('listKnowledgeDocs', () => {
  it('lists the whole corpus with prefix and size', () => {
    const dir = makeCorpus({ 'Hikcentral\\a.md': 'x'.repeat(80), 'ISAPI\\b.txt': 'y'.repeat(80) });
    const cat = listKnowledgeDocs({ knowledgeDir: dir });
    expect(cat.present).toBe(true);
    expect(cat.docs.map((d) => d.doc)).toEqual(['Hikcentral/a.md', 'ISAPI/b.txt']);
    expect(cat.docs[0].prefix).toBe('Hikcentral');
  });

  it('filters by docPrefix', () => {
    const dir = makeCorpus({ 'Hikcentral\\a.md': 'x'.repeat(80), 'ISAPI\\b.txt': 'y'.repeat(80) });
    expect(listKnowledgeDocs({ knowledgeDir: dir, docPrefix: 'ISAPI' }).docs.map((d) => d.doc)).toEqual(['ISAPI/b.txt']);
  });

  it('reports absence when there is no manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'know-empty-'));
    expect(listKnowledgeDocs({ knowledgeDir: dir }).present).toBe(false);
  });
});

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

  it('derives the section from Markdown ATX headings', () => {
    const md = '# Recording\n\nOpen the recording schedule and set it to continuous 24/7 recording for this camera.\n\n## Storage\n\nPick a storage location for the recorded video and confirm the retention period here.';
    const dir = makeCorpus({ 'Hikcentral\\ui-map.md': md });
    const r = searchManuals('schedule', { knowledgeDir: dir, docPrefix: 'Hikcentral' });
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.hits.some((h) => h.section === 'Recording' || h.section === 'Storage')).toBe(true);
    expect(r.hits.every((h) => h.section !== '(start)')).toBe(true);
  });

  it('maps Spanish UI terms through the synonym table', () => {
    const dir = makeCorpus({ 'Hikcentral\\ui.md': '# Tabs\n\nSwitch between the browser tabs to work with more than one window at the same time.' });
    const r = searchManuals('pestana', { knowledgeDir: dir, docPrefix: 'Hikcentral' });
    expect(r.hits.length).toBeGreaterThan(0);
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

  it('hint says where it looked and how to point it elsewhere', () => {
    const r = searchManuals('LAP300001', { knowledgeDir: join(tmpdir(), 'know-search-nope') });
    expect(r.corpus_hint).toContain('know-search-nope');
    expect(r.corpus_hint).toMatch(/HIKMCP_KNOWLEDGE_DIR/);
  });

  it('finds the corpus by climbing up from a nested directory', () => {
    // Claude Desktop spawns the servers with an unrelated cwd, which used to
    // yield indexed_docs: 0 while the corpus sat two levels up.
    const base = mkdtempSync(join(tmpdir(), 'know-up-'));
    const dir = join(base, '.knowledge');
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'doc0.txt'), ISAPI_Q, 'utf-8');
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ 'ISAPI\\isapi.pdf': { extracted: 'doc0.txt' } }), 'utf-8');
    const nested = join(base, 'a', 'b', 'c');
    mkdirSync(nested, { recursive: true });
    expect(findKnowledgeDir(nested)).toBe(dir);
    expect(findKnowledgeDir(tmpdir())).toBeUndefined();
  });

  it('a Spanish question reaches the English manual through domain synonyms', () => {
    const dir = makeCorpus({
      'ISAPI/anpr.pdf': `9.1 License Plate Recognition\nThe vehicle detection module reports the license plate of each passing vehicle in the plate list.`,
      'ISAPI/door.pdf': `10.1 Door Control\nRemote door open and close for access control terminals, with the door status reported back.`,
    });
    const r = searchManuals('matriculas de vehiculos', { knowledgeDir: dir });
    expect(r.hits[0].doc).toBe('ISAPI/anpr.pdf');
    const d = searchManuals('abrir la puerta', { knowledgeDir: dir });
    expect(d.hits[0].doc).toBe('ISAPI/door.pdf');
  });

  it('folds accents and stems plurals', () => {
    const dir = makeCorpus({ 'Hikcentral/a.pdf': 'Las grabaciones del canal se guardan en el servidor de almacenamiento central.' });
    expect(searchManuals('grabación', { knowledgeDir: dir }).hits.length).toBe(1);
  });

  it('rare exact tokens outrank common words (idf)', () => {
    const common = 'The device sends an event to the platform. '.repeat(4);
    const dir = makeCorpus({
      'ISAPI/a.pdf': `${common} event event event device device`,
      'ISAPI/b.pdf': `${common} statusCode 6 Invalid track id 801`,
      'ISAPI/c.pdf': common,
    });
    const r = searchManuals('event Invalid track id', { knowledgeDir: dir });
    expect(r.hits[0].doc).toBe('ISAPI/b.pdf');
  });

  it('docPrefix matches the normalised key, not a raw substring', () => {
    const dir = makeCorpus({ 'doc/ISAPI/x.pdf': ISAPI_Q, 'Hikcentral/ISAPI-notes.pdf': OTHER_Q });
    const r = searchManuals('LAP300001', { knowledgeDir: dir, docPrefix: 'ISAPI' });
    expect(r.indexed_docs).toBe(1);
  });

  it('searches a passed endpoint catalogue even with no manual corpus', () => {
    const endpoints = [
      { path: '/api/vehicle/v1/vehiclelist', name: 'Get Vehicle List', description: 'license plate of vehicles', read: true },
      { path: '/api/acs/v1/door/doControl', name: 'Control Door', description: 'open or close a door', read: false },
    ];
    const r = searchManuals('abrir puerta', { knowledgeDir: join(tmpdir(), 'know-search-nope'), endpoints });
    expect(r.hits).toEqual([]);
    expect(r.corpus_hint).toBeDefined();
    expect(r.endpoints[0]).toMatchObject({ kind: 'endpoint', path: '/api/acs/v1/door/doControl', read: false });
    expect(searchManuals('vehicleList', { knowledgeDir: join(tmpdir(), 'know-search-nope'), endpoints }).endpoints[0].path).toBe('/api/vehicle/v1/vehiclelist');
  });

  it('isapiRoutes extracts /ISAPI/ paths with the methods seen next to them', () => {
    const dir = makeCorpus({ 'ISAPI/g.pdf': '12.3 Get Device Time\nGET /ISAPI/System/time returns the local time. PUT /ISAPI/System/time sets it.' });
    const r = searchManuals('device time', { knowledgeDir: dir, isapiRoutes: true });
    expect(r.endpoints[0]).toMatchObject({ path: '/ISAPI/System/time', methods: ['GET', 'PUT'] });
  });

  it('HIKMCP_KNOWLEDGE_DIR overrides discovery', () => {
    const dir = makeCorpus({ 'ISAPI\\isapi.pdf': ISAPI_Q });
    const prev = process.env.HIKMCP_KNOWLEDGE_DIR;
    process.env.HIKMCP_KNOWLEDGE_DIR = dir;
    try {
      expect(resolveKnowledgeDir()).toBe(dir);
      expect(searchManuals('LAP300001').hits.length).toBeGreaterThan(0);
    } finally {
      if (prev === undefined) delete process.env.HIKMCP_KNOWLEDGE_DIR;
      else process.env.HIKMCP_KNOWLEDGE_DIR = prev;
    }
  });
});
