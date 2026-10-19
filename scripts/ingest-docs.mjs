#!/usr/bin/env node
// Ingest plain-text docs (.md/.txt/.json/.yaml) into the local knowledge corpus
// (.knowledge/raw + manifest.json) alongside the PDF extractor
// (scripts/extract-manuals.py). Zero deps, offline, no keys.
//
// Why: the offline BM25 search (*_knowledge_search) only saw vendor PDFs, so
// the UI maps and .md guides of Hikui-mcp were invisible to it. This copies
// them into the same corpus so one search reaches manuals AND UI knowledge.
//
// Usage:
//   node scripts/ingest-docs.mjs --prefix <Domain> --src <path> [--src <path>...]
//                                [--include a.md,b.md] [--force]
//
// Example (UI knowledge -> the HikCentral domain so hc_knowledge_search finds it):
//   node scripts/ingest-docs.mjs --prefix Hikcentral \
//     --src ../Hikui-mcp/docs --include ui-map.md,ui-modules.md,ui-tables.md
//
// The key recorded in the manifest is `<prefix>/<relpath>` (posix), which is
// what the servers' docPrefix filter matches. Repeatable: a file is skipped
// when its mtime+size are unchanged. Mirrors the manifest schema the PDF
// extractor writes, so both share one corpus and one hot-reload.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const OUT = join(ROOT, '.knowledge', 'raw');
const MANIFEST = join(ROOT, '.knowledge', 'manifest.json');
const TEXT_EXT = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml']);

function parseArgs(argv) {
  const a = { prefix: '', src: [], include: [], force: argv.includes('--force') };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--prefix') a.prefix = argv[++i] ?? '';
    else if (v === '--src') a.src.push(argv[++i] ?? '');
    else if (v === '--include') a.include.push(...(argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  }
  return a;
}

/** Every text file under a source (a dir is walked, a file is taken as-is). */
function collect(src) {
  const abs = resolve(src);
  if (!existsSync(abs)) return [];
  if (statSync(abs).isFile()) return [abs];
  const out = [];
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const p = join(abs, entry.name);
    if (entry.isDirectory()) out.push(...collect(p));
    else if (TEXT_EXT.has(extname(entry.name).toLowerCase())) out.push(p);
  }
  return out;
}

const posix = (p) => p.split('\\').join('/').replace(/^(\.\/|\/)+/, '');
const docId = (key) => `${basename(key).replace(/[^\w.-]+/g, '_')}_${createHash('sha1').update(key).digest('hex').slice(0, 12)}.txt`;

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.prefix || !args.src.length) {
    console.error('usage: node scripts/ingest-docs.mjs --prefix <Domain> --src <path> [--src ...] [--include a.md,b.md] [--force]');
    return 2;
  }
  mkdirSync(OUT, { recursive: true });
  const manifest = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf-8')) : {};
  const include = new Set(args.include);
  let ok = 0;
  let skipped = 0;

  for (const src of args.src) {
    const base = resolve(src);
    const isDir = existsSync(base) && statSync(base).isDirectory();
    for (const file of collect(src)) {
      const rel = isDir ? posix(relative(base, file)) : basename(file);
      if (include.size && !include.has(rel) && !include.has(basename(file))) continue;
      const key = posix(join(args.prefix, rel));
      const st = statSync(file);
      const prev = manifest[key];
      if (!args.force && prev && prev.mtime === st.st_mtime && prev.size === st.st_size) {
        skipped++;
        continue;
      }
      const text = readFileSync(file, 'utf-8');
      const out = join(OUT, docId(key));
      writeFileSync(out, text, 'utf-8');
      manifest[key] = { mtime: st.st_mtime, size: st.st_size, chars: text.length, extracted: basename(out), source: 'text' };
      ok++;
      console.log(`ok   ${String(text.length).padStart(8)}ch  ${key}`);
    }
  }

  writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2), 'utf-8');
  console.log(`done: ${ok} ingested, ${skipped} skipped (unchanged) -> ${posix(relative(ROOT, MANIFEST))}`);
  return 0;
}

process.exit(main());
