// Lexical search over the local manual corpus (`.knowledge/raw/*.txt`,
// built by `scripts/extract-manuals.py`). Zero dependencies, offline, no
// keys: the corpus is proprietary vendor docs that never leave the lab, so
// retrieval must work without calling out. This covers queries with literal
// tokens (error codes, model names, endpoints, enums) — paraphrased
// questions are a future embedding layer, not this file.
//
// Indexing is lazy and cached by manifest mtime: adding an updated PDF and
// re-running the extractor is picked up on the next call, no restart.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ManualHit {
  doc: string;
  section: string;
  excerpt: string;
  score: number;
}

export interface ManualSearchResult {
  hits: ManualHit[];
  indexed_docs: number;
  /** Present when there is nothing to search (fresh clone, no PDFs yet). */
  corpus_hint?: string;
}

export interface ManualSearchOpts {
  /** Absolute path, or omit to auto-discover (see `resolveKnowledgeDir`). */
  knowledgeDir?: string;
  /** Case-insensitive prefix on the manifest key, e.g. `ISAPI` scopes the
   *  search to the ISAPI guide. One tool per server, each with its domain. */
  docPrefix?: string;
  topK?: number;
}

interface Chunk {
  doc: string;
  section: string;
  text: string;
}

interface CachedIndex {
  manifestMtime: number;
  chunks: Chunk[];
  docs: number;
}

const cache = new Map<string, CachedIndex>();

/** Levels to climb looking for `.knowledge` (cwd, then the module). */
const MAX_UP = 6;

// This file's directory: `src/know/` in dev, `dist/know/` once compiled. Both
// sit two levels under the package, so climbing from here reaches the repo root
// even when the client spawns the server with an unrelated working directory.
// That is not hypothetical: Claude Desktop passes absolute paths and no `cwd`
// (the OpenCode config sets `cwd: "."`), which left `indexed_docs: 0` and made
// the tool look broken. Same discovery rule as `secrets/` and `.env`.
const moduleDir = dirname(fileURLToPath(import.meta.url));

/**
 * Absolute path of the manual corpus. Precedence: explicit option, then
 * `HIKMCP_KNOWLEDGE_DIR`, then climb up from the process cwd, then from this
 * module. Only directories that actually hold a `manifest.json` win, so an
 * empty `.knowledge` left around cannot mask the real corpus.
 */
export function resolveKnowledgeDir(explicit?: string): string {
  if (explicit) return resolve(explicit);
  const env = process.env.HIKMCP_KNOWLEDGE_DIR;
  if (env) return resolve(env);
  return findKnowledgeDir(process.cwd()) ?? findKnowledgeDir(moduleDir) ?? resolve(process.cwd(), '.knowledge');
}

/** Climb from `startDir` looking for a `.knowledge` that holds a manifest. */
export function findKnowledgeDir(startDir: string): string | undefined {
  let dir = resolve(startDir);
  for (let i = 0; i <= MAX_UP; i++) {
    const candidate = join(dir, '.knowledge');
    if (existsSync(join(candidate, 'manifest.json'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

const STOP = new Set(
  'the a an and or of to in on for with is are was were be by as at from that this it its into than then so such no not can will shall may have has had do does did but if else when where which who whom whose what how why all any each few more most other some over under again once here there their them they you your we our he she him her his los las del una uno unas unos este esta estos estas para con por como más muy sin sobre entre hasta desde donde cuando cual cuales porque son fue eran estoy está están tenemos tiene tienen hay hacer hace hacen puede pueden debe deben cada todo todos todas mismo misma pero sino aunque pues ello'.split(
    ' ',
  ),
);

function tokenize(s: string): string[] {
  // Keeps dotted/dashed technical tokens whole: LAP300001, v4.90.310,
  // DS-7616NXI-K2, 192.168.10.164.
  const out: string[] = [];
  for (const m of s.toLowerCase().matchAll(/[a-z0-9]+(?:[._-][a-z0-9]+)*/g)) {
    const t = m[0];
    if (t.length >= 2 || /^\d+$/.test(t)) {
      if (!STOP.has(t)) out.push(t);
    }
  }
  return out;
}

function isHeading(line: string): boolean {
  const t = line.trim();
  if (!t || t.length > 90) return false;
  if (/^(chapter|section|appendix|annex)\b/i.test(t)) return true;
  if (/^(\d+(\.\d+)+|a\.\d+(\.\d+)*)\b/i.test(t)) return true;
  const letters = t.replace(/[^a-zA-Z]/g, '');
  return letters.length > 4 && letters === letters.toUpperCase();
}

function chunkText(doc: string, text: string): Chunk[] {
  const chunks: Chunk[] = [];
  let section = '(start)';
  let buf = '';
  const flush = () => {
    if (buf.trim().length > 60) chunks.push({ doc, section, text: buf.trim() });
    buf = '';
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) {
      if (buf.length > 1200) flush();
      else buf += '\n';
      continue;
    }
    if (isHeading(line)) {
      flush();
      section = line;
      continue;
    }
    buf += (buf ? ' ' : '') + line;
    if (buf.length > 2400) flush();
  }
  flush();
  return chunks;
}

function loadIndex(dir: string, docPrefix?: string): CachedIndex {
  const manifestPath = join(dir, 'manifest.json');
  const mtime = existsSync(manifestPath) ? statSync(manifestPath).mtimeMs : 0;
  const cacheKey = `${dir}::${docPrefix ?? ''}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.manifestMtime === mtime) return hit;

  const chunks: Chunk[] = [];
  let docs = 0;
  const seenContent = new Set<string>();
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, { extracted: string }>;
    for (const [key, meta] of Object.entries(manifest)) {
      if (docPrefix && !key.toLowerCase().startsWith(docPrefix.toLowerCase())) continue;
      const file = join(dir, 'raw', meta.extracted);
      if (!existsSync(file)) continue;
      const text = readFileSync(file, 'utf-8');
      const hash = createHash('sha1').update(text).digest('hex');
      if (seenContent.has(hash)) continue; // e.g. the NetSDK guide shipped twice
      seenContent.add(hash);
      chunks.push(...chunkText(key, text));
      docs++;
    }
  }
  const idx = { manifestMtime: mtime, chunks, docs };
  cache.set(cacheKey, idx);
  return idx;
}

export function searchManuals(query: string, opts: ManualSearchOpts = {}): ManualSearchResult {
  const dir = resolveKnowledgeDir(opts.knowledgeDir);
  const topK = opts.topK ?? 5;
  const idx = loadIndex(dir, opts.docPrefix);
  if (idx.docs === 0) {
    return {
      hits: [],
      indexed_docs: 0,
      corpus_hint:
        `No local manual corpus indexed. Looked for manifest.json under: ${dir}. ` +
        'Put vendor PDFs under doc/ and run: python scripts/extract-manuals.py ' +
        '(or point HIKMCP_KNOWLEDGE_DIR at the folder holding manifest.json).',
    };
  }
  const qtokens = tokenize(query);
  if (qtokens.length === 0) return { hits: [], indexed_docs: idx.docs };
  const scored: ManualHit[] = [];
  for (const c of idx.chunks) {
    const body = c.text.toLowerCase();
    const head = c.section.toLowerCase();
    let score = 0;
    for (const t of qtokens) {
      const inHead = head.includes(t) ? 1 : 0;
      let inBody = 0;
      let pos = -1;
      while (inBody < 3 && (pos = body.indexOf(t, pos + 1)) !== -1) inBody++;
      score += inHead * 3 + inBody;
    }
    if (score > 0) {
      scored.push({
        doc: c.doc,
        section: c.section,
        excerpt: c.text.slice(0, 600),
        score: Math.round((score / Math.log10(c.text.length + 10)) * 100) / 100,
      });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return { hits: scored.slice(0, topK), indexed_docs: idx.docs };
}
