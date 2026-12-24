import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyKnowledgeDoc, labelKnowledgeHits, mentionedProducts, searchAllKnowledge } from '../src/know/product.js';
import { searchManuals } from '../src/know/search.js';

const SENTENCE = 'The Artemis gateway recording schedule is documented for the operator in this section of the manual. ';

function corpus(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'know-product-'));
  mkdirSync(join(dir, 'raw'));
  const manifest: Record<string, { extracted: string }> = {};
  let i = 0;
  for (const [key, text] of Object.entries(files)) {
    const name = `doc${i++}.txt`;
    writeFileSync(join(dir, 'raw', name), text, 'utf-8');
    manifest[key] = { extracted: name };
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}

describe('classifyKnowledgeDoc', () => {
  it('keeps the three vendor products on their specialized tools', () => {
    expect(classifyKnowledgeDoc('Hikcentral/openapi.pdf').specialized_tool).toBe('hc_knowledge_search');
    expect(classifyKnowledgeDoc('HikPartnerPro/guide.pdf').specialized_tool).toBe('hpp_knowledge_search');
    expect(classifyKnowledgeDoc('ISAPI/general.pdf').specialized_tool).toBe('hd_knowledge_search');
  });

  it('labels Hik-Connect and points it at its own server', () => {
    const official = classifyKnowledgeDoc('HikConnect/teams.pdf');
    const guide = classifyKnowledgeDoc('ApiDocs/HikConnect/llms.txt');
    // Hik-Connect for Teams has its own server (hkc_*), so its hits go to
    // hkc_knowledge_search and never to hc_api_call.
    expect(official).toMatchObject({ product: 'hikconnect', authority: 'official', specialized_tool: 'hkc_knowledge_search' });
    expect(guide).toMatchObject({ product: 'hikconnect', authority: 'guide', specialized_tool: 'hkc_knowledge_search' });
  });

  it('treats the SYSCOM gateway guide as ISAPI, not as HikCentral', () => {
    expect(classifyKnowledgeDoc('ApiDocs/HikGateway/readme.md')).toMatchObject({
      product: 'isapi', authority: 'guide', specialized_tool: 'hd_knowledge_search',
    });
  });
});

describe('searchAllKnowledge', () => {
  it('reads the products named in the question', () => {
    expect(mentionedProducts('abrir puerta en HikCentral')).toEqual(['hikcentral']);
    expect(mentionedProducts('token de Hik-Partner Pro')).toEqual(['hikpartnerpro']);
    expect(mentionedProducts('areaDomain de Hik-Connect')).toEqual(['hikconnect']);
    expect(mentionedProducts('ruta ISAPI del NVR')).toEqual(['isapi']);
    expect(mentionedProducts('abrir puerta')).toEqual([]);
  });

  it('puts the named product first even when a guide matches the Spanish words better', async () => {
    const dir = corpus({
      'ApiDocs/HikConnect/HikConnect-Team/README.md': 'abrir puerta control de acceso remoto. '.repeat(40),
      'Hikcentral/manual.pdf': `${SENTENCE.repeat(3)} door control open the door access control remotely.`,
    });
    const r = await searchAllKnowledge('abrir puerta control de acceso HikCentral', { knowledgeDir: dir, topK: 3 });
    expect(r.hits[0].product).toBe('hikcentral');
    expect(r.hits.some((hit) => hit.product === 'hikconnect')).toBe(true);
    expect(r.note).toMatch(/Hik-Connect/);
  });

  it('keeps the plain ranking when no product is named', async () => {
    const dir = corpus({
      'ApiDocs/HikConnect/HikConnect-Team/README.md': 'abrir puerta control de acceso remoto. '.repeat(40),
      'Hikcentral/manual.pdf': `${SENTENCE.repeat(3)} door control.`,
    });
    const r = await searchAllKnowledge('abrir puerta control de acceso', { knowledgeDir: dir, topK: 3 });
    expect(r.hits[0].product).toBe('hikconnect');
  });
});

describe('labelKnowledgeHits', () => {
  it('ranks the vendor manual ahead of a SYSCOM guide with the same text', () => {
    const shared = SENTENCE.repeat(8);
    const dir = corpus({
      'ApiDocs/HikConnect/llms.txt': `${shared} syscom guide delta epsilon zeta`,
      'Hikcentral/professional.pdf': `${shared} vendor manual alpha beta gamma`,
    });
    const found = searchManuals('Artemis gateway recording schedule', { knowledgeDir: dir, topK: 5 });
    const labeled = labelKnowledgeHits(found.hits, 5);
    expect(labeled[0].authority).toBe('official');
    expect(labeled[0].product).toBe('hikcentral');
    expect(labeled[0].score).toBeGreaterThan(labeled.find((hit) => hit.authority === 'guide')!.score);
  });

  it('does not let a HikCentral prefix search see Hik-Connect or the SYSCOM guides', () => {
    const dir = corpus({
      'Hikcentral/professional.pdf': `${SENTENCE.repeat(4)} camera preview url`,
      'HikConnect/teams.pdf': `${SENTENCE.repeat(4)} areaDomain token`,
      'ApiDocs/HikPartnerPro/readme.md': `${SENTENCE.repeat(4)} partner site add`,
    });
    const found = searchManuals('camera preview url areaDomain partner', { knowledgeDir: dir, docPrefix: 'Hikcentral', topK: 5 });
    expect(found.hits.map((hit) => hit.doc)).toEqual(['Hikcentral/professional.pdf']);
  });
});
