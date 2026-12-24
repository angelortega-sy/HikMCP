// Which product a corpus document belongs to, and whether it is a vendor
// manual or a complementary SYSCOM guide. The specialized searches stay
// prefix-scoped; the umbrella uses this to label a search across all of them.
// Hik-Connect is a different product from HikCentral: it has its own server
// (hkc_*), so a hit points at hkc_api_call and never at hc_api_call.
import { searchManualsHybrid, type EndpointHit, type ManualHit, type ManualSearchResult } from './search.js';

export type KnowledgeProduct = 'hikcentral' | 'hikpartnerpro' | 'isapi' | 'hikconnect' | 'other';
export type KnowledgeAuthority = 'official' | 'guide';
export type SpecializedKnowledgeTool = 'hc_knowledge_search' | 'hpp_knowledge_search' | 'hd_knowledge_search' | 'hkc_knowledge_search';

export interface KnowledgeClass {
  product: KnowledgeProduct;
  authority: KnowledgeAuthority;
  specialized_tool: SpecializedKnowledgeTool | null;
}

export interface LabeledManualHit extends ManualHit, KnowledgeClass {}

export interface LabeledEndpointHit extends EndpointHit {
  product: 'isapi' | 'unknown';
}

export interface LabeledSearchResult extends Omit<ManualSearchResult, 'hits' | 'endpoints'> {
  hits: LabeledManualHit[];
  endpoints: LabeledEndpointHit[];
  /** Present when a hit is Hik-Connect, which has its own server. */
  note?: string;
}

/** Guides stay visible, but a vendor manual wins when the text matches equally. */
export const GUIDE_SCORE_FACTOR = 0.85;

const HIKCONNECT_NOTE =
  'Hik-Connect for Teams is a different platform with its own server: its routes belong to hkc_api_call (hkc_knowledge_search lists them), never to hc_api_call, hpp_api_call or hd_isapi_call.';

const TOOL: Record<KnowledgeProduct, SpecializedKnowledgeTool | null> = {
  hikcentral: 'hc_knowledge_search',
  hikpartnerpro: 'hpp_knowledge_search',
  isapi: 'hd_knowledge_search',
  hikconnect: 'hkc_knowledge_search',
  other: null,
};

function productOf(head: string): KnowledgeProduct {
  if (head === 'hikcentral') return 'hikcentral';
  if (head === 'hikpartnerpro') return 'hikpartnerpro';
  if (head === 'isapi' || head === 'hikgateway') return 'isapi';
  if (head === 'hikconnect') return 'hikconnect';
  return 'other';
}

/** Manifest key -> product. `ApiDocs/` is a SYSCOM guide; everything else is a vendor manual. */
export function classifyKnowledgeDoc(doc: string): KnowledgeClass {
  const key = doc.replace(/\\/g, '/').replace(/^(doc\/)+/i, '');
  const guide = key.toLowerCase().startsWith('apidocs/');
  const rest = guide ? key.slice(key.indexOf('/') + 1) : key;
  const head = (rest.split('/')[0] ?? '').toLowerCase();
  const product = productOf(head);
  return { product, authority: guide ? 'guide' : 'official', specialized_tool: TOOL[product] };
}

export function labelKnowledgeHits(hits: readonly ManualHit[], topK: number): LabeledManualHit[] {
  const labeled = hits.map((hit) => {
    const meta = classifyKnowledgeDoc(hit.doc);
    const weighted = hit.score * (meta.authority === 'guide' ? GUIDE_SCORE_FACTOR : 1);
    return { ...hit, ...meta, score: Math.round(weighted * 100) / 100 };
  });
  labeled.sort((a, b) => b.score - a.score || (a.authority === b.authority ? 0 : a.authority === 'official' ? -1 : 1));
  return labeled.slice(0, topK);
}

// The manuals are English and the SYSCOM guides Spanish, so a Spanish question
// that names HikCentral can rank a Hik-Connect guide first. Naming the product
// is the strongest signal the user gives: its documents go first.
const MENTIONS: [KnowledgeProduct, RegExp][] = [
  ['hikcentral', /hik\s*central|\bhcp\b|artemis/],
  ['hikpartnerpro', /partner\s*pro|\bhpp\b/],
  ['hikconnect', /hik[\s-]*connect|\bhct\b/],
  ['isapi', /\bisapi\b|device\s*gateway|hik\s*gateway/],
];

/** Deep enough to reach a named product's chunks, all scored on one corpus. */
const NAMED_DEPTH = 200;

export function mentionedProducts(query: string): KnowledgeProduct[] {
  const q = query.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return MENTIONS.filter(([, re]) => re.test(q)).map(([product]) => product);
}

const hitKey = (hit: ManualHit): string => `${hit.doc}\u0000${hit.section}\u0000${hit.excerpt.slice(0, 80)}`;

/** Whole corpus, labeled. Specialized searches keep their own prefix and do not call this. */
export async function searchAllKnowledge(
  query: string,
  opts: { topK?: number; knowledgeDir?: string } = {},
): Promise<LabeledSearchResult> {
  const topK = opts.topK ?? 5;
  const wide = await searchManualsHybrid(query, {
    knowledgeDir: opts.knowledgeDir,
    topK: Math.min(20, Math.max(topK, topK * 4)),
    isapiRoutes: true,
  });
  const named = mentionedProducts(query);
  if (!named.length) return labelKnowledgeResult(wide, topK);

  const deep = await searchManualsHybrid(query, { knowledgeDir: opts.knowledgeDir, topK: NAMED_DEPTH });
  const scoped = deep.hits.filter((hit) => named.includes(classifyKnowledgeDoc(hit.doc).product));
  const first = labelKnowledgeHits(scoped, topK);
  const seen = new Set(first.map(hitKey));
  const rest = labelKnowledgeHits(wide.hits.filter((hit) => !seen.has(hitKey(hit))), topK);
  const hits = [...first, ...rest].slice(0, topK);
  const { note: _unused, ...base } = labelKnowledgeResult({ ...wide, hits: [] }, topK);
  const note = hits.some((hit) => hit.product === 'hikconnect') ? HIKCONNECT_NOTE : undefined;
  return { ...base, hits, ...(note ? { note } : {}) };
}

export function labelKnowledgeResult(result: ManualSearchResult, topK: number): LabeledSearchResult {
  const hits = labelKnowledgeHits(result.hits, topK);
  const endpoints = result.endpoints.map((endpoint) => ({
    ...endpoint,
    product: endpoint.path.startsWith('/ISAPI/') ? 'isapi' as const : 'unknown' as const,
  }));
  const note = hits.some((hit) => hit.product === 'hikconnect') ? HIKCONNECT_NOTE : undefined;
  return { ...result, hits, endpoints, ...(note ? { note } : {}) };
}
