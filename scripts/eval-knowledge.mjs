#!/usr/bin/env node
// Quality eval for the offline knowledge search (`*_knowledge_search`).
//
// Latency alone does not tell whether the hybrid is worth its RAM: this script
// pins, per operator question, the document(s) that actually answer it and
// scores both retrieval modes on the same corpus.
//
//   bm25    lexical only (`searchManuals`)
//   hybrid  BM25 + local ONNX embeddings, fused with RRF (`searchManualsHybrid`)
//
// Ground truth is *validated against the corpus before scoring*: if a pinned doc
// no longer contains the fact (`must`), the question is reported as
// BAD_EXPECTATION instead of silently counting as a retrieval miss. A stale eval
// set cannot fake a regression.
//
// Metrics (doc-level on purpose: the excerpt is a window around the matched
// terms, so judging on it would measure the snippet builder, not retrieval):
//
//   hit@1        the very first hit comes from an answering doc
//   recall@K     an answering doc is somewhere in the top K hits
//   docs@K       ...among the first K *distinct* docs (hits are chunks, so one
//                500-page PDF can eat all K slots; this is the number that says
//                whether the agent gets K documents or K slices of one)
//   MRR@10       mean reciprocal rank of the first answering hit
//
// Usage:
//   pnpm eval-knowledge
//   node scripts/eval-knowledge.mjs --topK 5 --verbose
//   node scripts/eval-knowledge.mjs --json
//
// Needs `pnpm build` (reads packages/shared/dist) and a local corpus. Exit code
// is 0 even when one mode loses: this is a measurement, not a gate. It exits 2
// only when the eval set itself is broken (bad expectation / no corpus).
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const DIST = join(ROOT, 'packages', 'shared', 'dist', 'index.js');
const posix = (p) => p.split('\\').join('/');
const argv = process.argv.slice(2);
const VERBOSE = argv.includes('--verbose');
const JSON_OUT = argv.includes('--json');
const topKArg = argv.indexOf('--topK');
const TOPK = topKArg >= 0 ? Number(argv[topKArg + 1]) : 5;

// `kind`: literal = a token the manual spells the same way (code, field, path);
// paraphrase = operator Spanish that shares no token with the answer;
// troubleshoot = a symptom whose answer is a gotcha, not a procedure.
//
// `docs` lists every doc that legitimately answers (the guides and the vendor
// manual often overlap). `must` is the fact that makes the doc an answer; it is
// checked against the corpus so this file cannot rot silently.
const QUESTIONS = [
  // -- literal
  { q: 'LAP300001', kind: 'literal', docs: ['ApiDocs/HikPartnerPro/HikPartnerPro/APENDICE-A.md', 'HikPartnerPro/Hik-Partner Pro OpenAPI Developer Guide_V2.15.500_20260904.pdf'], must: 'LAP300001' },
  { q: 'pageIndex pageSize totalCount', kind: 'literal', docs: ['HikConnect/Hik-Connect for Teams OpenAPI Developer Guide_V2.15.500_20260904.pdf', 'ApiDocs/HikConnect/HikConnect-Team/llms-full.txt'], must: 'totalCount' },
  { q: 'deviceSerialNo', kind: 'literal', docs: ['HikConnect/Hik-Connect for Teams OpenAPI Developer Guide_V2.15.500_20260904.pdf'], must: 'deviceSerialNo' },
  { q: 'isapi/proxypass', kind: 'literal', docs: ['ApiDocs/HikConnect/HikConnect-Team/README.md', 'HikConnect/Hik-Connect for Teams OpenAPI Developer Guide_V2.15.500_20260904.pdf'], must: 'isapi/proxypass' },
  { q: 'validateCode', kind: 'literal', docs: ['HikPartnerPro/Hik-Partner Pro OpenAPI Developer Guide_V2.15.500_20260904.pdf'], must: 'validateCode' },
  { q: '/api/resource/v1/cameras', kind: 'literal', docs: ['Hikcentral/openapi-api.yaml'], must: '/api/resource/v1/cameras' },
  { q: 's_menu', kind: 'literal', docs: ['Hikcentral/ui-map.md', 'Hikcentral/ui-modules.md', 'Hikcentral/ui-tables.md'], must: 's_menu' },
  { q: 'ContentMgmt/Storage/hdd', kind: 'literal', docs: ['ISAPI/isapi.pdf', 'ISAPI/Intelligent Security API (General).pdf', 'Hikcentral/LIMITACIONES-HIKVISION.md'], must: 'ContentMgmt/Storage/hdd' },
  { q: 'ContentMgmt/search', kind: 'literal', docs: ['ISAPI/isapi.pdf', 'ISAPI/Intelligent Security API (General).pdf'], must: 'ContentMgmt/search' },
  { q: 'messages/complete', kind: 'literal', docs: ['HikConnect/Hik-Connect for Teams OpenAPI Developer Guide_V2.15.500_20260904.pdf', 'ApiDocs/HikConnect/HikConnect-Team/llms-full.txt'], must: 'messages/complete' },
  { q: 'ANPR', kind: 'literal', docs: ['ISAPI/Intelligent Security API (ANPR) Part 1.pdf', 'ISAPI/Intelligent Security API (ANPR) Part 2.pdf'], must: 'ANPR' },

  // -- paraphrase
  { q: 'no veo la grabación de la cámara 8', kind: 'paraphrase', docs: ['Hikcentral/GUIA-VISIONADO.md'], must: 'm3u8' },
  { q: 'el navegador se queda en negro con el video en vivo', kind: 'paraphrase', docs: ['Hikcentral/GUIA-VISIONADO.md', 'Hikcentral/LIMITACIONES-HIKVISION.md'], must: 'HLS' },
  { q: 'se llena el disco y empieza a borrar lo más viejo', kind: 'paraphrase', docs: ['ISAPI/isapi.pdf', 'ISAPI/Intelligent Security API (General).pdf'], must: 'overwrite' },
  { q: 'reiniciar el grabador sin ir al sitio', kind: 'paraphrase', docs: ['ISAPI/isapi.pdf', 'ISAPI/Intelligent Security API (General).pdf'], must: 'reboot' },
  { q: 'borrar todo el contenido del disco del NVR', kind: 'paraphrase', docs: ['ISAPI/isapi.pdf', 'ISAPI/Intelligent Security API (General).pdf'], must: 'format' },
  { q: 'cuánto espacio le queda al disco', kind: 'paraphrase', docs: ['ISAPI/isapi.pdf', 'ISAPI/Intelligent Security API (General).pdf', 'Hikcentral/LIMITACIONES-HIKVISION.md'], must: 'ContentMgmt/Storage/hdd' },
  { q: 'buscar video grabado entre dos horas', kind: 'paraphrase', docs: ['ISAPI/isapi.pdf', 'ISAPI/Intelligent Security API (General).pdf'], must: 'ContentMgmt/search' },
  { q: 'poner y quitar la alarma del panel', kind: 'paraphrase', docs: ['HikPartnerPro/Hik-Partner Pro OpenAPI Developer Guide_V2.15.500_20260904.pdf'], must: 'defence' },
  { q: 'dar de alta una cámara que ya aparece en la red', kind: 'paraphrase', docs: ['Hikcentral/ui-tables.md', 'Hikcentral/ui-modules.md'], must: 'Online Device' },
  { q: 'cómo se llaman los items del menú lateral', kind: 'paraphrase', docs: ['Hikcentral/ui-map.md', 'Hikcentral/ui-modules.md', 'Hikcentral/ui-tables.md'], must: 's_menu' },
  { q: 'columnas de las tablas de la interfaz', kind: 'paraphrase', docs: ['Hikcentral/ui-tables.md', 'Hikcentral/ui-modules.md'], must: 'columna' },
  { q: 'mapa de configuración web del equipo', kind: 'paraphrase', docs: ['ISAPI/device-web-map.md', 'ISAPI/isapi-map.md'], must: 'Configuration' },
  { q: 'cómo conectar el agente de Claude', kind: 'paraphrase', docs: ['Hikcentral/ALCANCE-CLAUDE-DESKTOP.md', 'Hikcentral/CONEXION-CLIENTES.md'], must: 'Claude' },
  { q: 'configurar el almacenamiento de video en red', kind: 'paraphrase', docs: ['Hikcentral/iDataCloud Storage-pStor V2.1.1 User Manual_20260808.pdf', 'Hikcentral/iDataCloud Storage-pStor V2.1.1 Deployment Guide_20260808.pdf'], must: 'pStor' },
  { q: 'matrículas de coches', kind: 'paraphrase', docs: ['ISAPI/Intelligent Security API (ANPR) Part 1.pdf', 'ISAPI/Intelligent Security API (ANPR) Part 2.pdf'], must: 'plate' },
  { q: 'skill para agentes de Hik-Connect', kind: 'paraphrase', docs: ['ApiDocs/HikConnect/HikConnect-Team-Skill/README.md'], must: 'skill' },

  // -- troubleshoot
  { q: 'por qué falla la grabación con code 140', kind: 'troubleshoot', docs: ['Hikcentral/LIMITACIONES-HIKVISION.md'], must: '140' },
  { q: 'la tool no aparece aunque ya compilé', kind: 'troubleshoot', docs: ['Hikcentral/CONEXION-CLIENTES.md'], must: 'tool' },
];

const norm = (d) => posix(d).replace(/^(doc\/)+/i, '').toLowerCase();
const short = (d) => {
  const n = posix(d);
  const parts = n.split('/');
  return parts.length > 1 ? `${parts[0]}/${parts.slice(1).join('/')}` : n;
};

async function main() {
  let shared;
  try {
    shared = await import(pathToFileURL(DIST).href);
  } catch (e) {
    console.error(`cannot load ${posix(relative(ROOT, DIST))}: run \`pnpm -r --if-present build\` first.\n${e.message}`);
    return 2;
  }
  const { searchManuals, searchManualsHybrid, resolveKnowledgeDir, embeddingIndexStatus } = shared;

  const dir = resolveKnowledgeDir();
  const status = embeddingIndexStatus(dir);

  // Validate the ground truth against the actual text of the pinned docs.
  let manifest = {};
  try {
    manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8'));
  } catch {
    console.error(`no corpus at ${posix(dir)} (missing manifest.json): run \`pnpm sync-knowledge\` first.`);
    return 2;
  }
  const docs = new Map();
  for (const [key, meta] of Object.entries(manifest)) {
    const doc = posix(key);
    if (docs.has(doc)) continue;
    docs.set(doc, readFileSync(join(dir, 'raw', meta.extracted), 'utf-8'));
  }

  const bad = [];
  const set = QUESTIONS.filter((item) => {
    for (const want of item.docs) {
      const text = docs.get(want);
      if (!text) {
        bad.push({ q: item.q, why: `missing doc ${want}` });
        return false;
      }
      if (!text.toLowerCase().includes(item.must.toLowerCase())) {
        bad.push({ q: item.q, why: `"${item.must}" is no longer in ${want}` });
        return false;
      }
    }
    return true;
  });

  const acceptedOf = (item) => new Set(item.docs.map(norm));
  /** 1-based rank of the first hit whose doc answers (0 = not in the list). */
  const rankOf = (hits, accepted) => {
    const want = new Set([...accepted].map(norm));
    for (let i = 0; i < hits.length; i++) if (want.has(norm(hits[i].doc))) return i + 1;
    return 0;
  };
  /** 1-based rank of the answering doc among distinct docs (0 = not present). */
  const docRankOf = (hits, accepted) => {
    const want = new Set([...accepted].map(norm));
    const seen = new Set();
    for (const h of hits) {
      const d = norm(h.doc);
      if (seen.has(d)) continue;
      seen.add(d);
      if (want.has(d)) return seen.size;
    }
    return 0;
  };

  // Warm both paths once: the hybrid lazily loads the ONNX encoder on first use,
  // and that belongs to startup, not to a query.
  searchManuals(set[0].q, { topK: TOPK });
  await searchManualsHybrid(set[0].q, { topK: TOPK });

  const rows = [];
  for (const item of set) {
    const accepted = acceptedOf(item);
    const t0 = performance.now();
    const lexical = searchManuals(item.q, { topK: Math.max(TOPK, 10) });
    const t1 = performance.now();
    const hybrid = await searchManualsHybrid(item.q, { topK: Math.max(TOPK, 10) });
    const t2 = performance.now();
    rows.push({
      q: item.q,
      kind: item.kind,
      docs: item.docs,
      mode: hybrid.mode ?? 'bm25',
      bm25: { rank: rankOf(lexical.hits, accepted), docRank: docRankOf(lexical.hits, accepted), ms: t1 - t0 },
      hybrid: { rank: rankOf(hybrid.hits, accepted), docRank: docRankOf(hybrid.hits, accepted), ms: t2 - t1 },
      bm25Top: lexical.hits.slice(0, 3).map((h) => h.doc),
      hybridTop: hybrid.hits.slice(0, 3).map((h) => h.doc),
    });
  }

  const score = (key) => {
    const n = rows.length;
    const hit1 = rows.filter((r) => r[key].rank === 1).length;
    const recall = rows.filter((r) => r[key].rank > 0 && r[key].rank <= TOPK).length;
    const docRecall = rows.filter((r) => r[key].docRank > 0 && r[key].docRank <= TOPK).length;
    const mrr = rows.reduce((s, r) => s + (r[key].rank > 0 && r[key].rank <= 10 ? 1 / r[key].rank : 0), 0) / n;
    const times = rows.map((r) => r[key].ms).sort((a, b) => a - b);
    return { hit1, recall, docRecall, mrr, p50: times[Math.floor(n / 2)], n };
  };
  const bm25 = score('bm25');
  const hybrid = score('hybrid');
  const wins = { hybrid: [], bm25: [], tie: [], miss: [] };
  for (const r of rows) {
    if (r.bm25.rank === 1 && r.hybrid.rank !== 1) wins.bm25.push(r.q);
    else if (r.hybrid.rank === 1 && r.bm25.rank !== 1) wins.hybrid.push(r.q);
    else if (r.bm25.rank === 1 && r.hybrid.rank === 1) wins.tie.push(r.q);
    else wins.miss.push(r.q);
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({ status, topK: TOPK, bm25, hybrid, wins, rows, badExpectations: bad }, null, 2));
    return bad.length ? 2 : 0;
  }

  const pct = (a, b) => `${Math.round((100 * a) / b)}%`;
  console.log(`${status.docs} docs · ${status.count ?? 0} chunks · ${status.model}`);
  console.log(`index ${status.built ? (status.fresh ? 'fresh' : 'STALE') : 'missing'} · eval ${set.length} questions · topK ${TOPK}`);
  if (bad.length) {
    console.log(`\nBAD EXPECTATION (${bad.length}) — fix the eval set, not the search:`);
    for (const b of bad) console.log(`  · ${b.q} :: ${b.why}`);
  }
  console.log('');
  for (const r of rows) {
    const mark = (x) => (x === 1 ? '  1st' : x > 0 ? `  #${x}` : '    -');
    console.log(`${r.kind.slice(0, 6).padEnd(7)}${mark(r.bm25.rank)}${mark(r.hybrid.rank)}  ${r.q}`);
    if (VERBOSE) {
      console.log(`         bm25  : ${r.bm25Top.map(short).join(' | ')}`);
      console.log(`         hybrid: ${r.hybridTop.map(short).join(' | ')}`);
    }
  }
  console.log('');
  const line = (name, s) =>
    `${name.padEnd(7)} hit@1 ${String(s.hit1).padStart(2)}/${s.n} (${pct(s.hit1, s.n)}) · ` +
    `recall@${TOPK} ${String(s.recall).padStart(2)}/${s.n} (${pct(s.recall, s.n)}) · ` +
    `docs@${TOPK} ${String(s.docRecall).padStart(2)}/${s.n} (${pct(s.docRecall, s.n)}) · ` +
    `MRR@10 ${s.mrr.toFixed(2)} · p50 ${s.p50.toFixed(1)} ms`;
  console.log(line('bm25', bm25));
  console.log(line('hybrid', hybrid));
  console.log(`\nhybrid wins ${wins.hybrid.length} · bm25 wins ${wins.bm25.length} · both 1st ${wins.tie.length} · both miss ${wins.miss.length}`);
  if (wins.bm25.length) console.log(`regressions to read: ${wins.bm25.join(' | ')}`);
  if (wins.hybrid.length) console.log(`gains to read:       ${wins.hybrid.join(' | ')}`);
  if (rows.some((r) => r.mode === 'bm25')) console.log('\nnote: some rows ran in bm25 mode (index missing or stale).');
  return bad.length ? 2 : 0;
}

main().then((code) => process.exit(code));
