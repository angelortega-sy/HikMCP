#!/usr/bin/env node
// Builds the versioned endpoint catalogues the generic passthrough tools
// (hc_api_call, hpp_api_call) validate against, and that *_knowledge_search
// returns as kind:"endpoint". doc/ is git-ignored, so a clean clone has no
// vendor docs: the catalogue has to live in the repo, generated, not read at
// runtime from doc/.
//
// Sources (either doc/ or doc/doc/ layout):
//   HikCentral: <doc>/Hikcentral/openapi-api.yaml (vendor format, not OAS)
//   HPP:        .knowledge/raw/Hik-Partner Pro OpenAPI*.txt (run extract-manuals.py first)
//   HKC:        .knowledge/raw/Hik-Connect for Teams OpenAPI*.txt (same corpus)
//
// Usage: node scripts/build-endpoint-catalog.mjs
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'packages', 'shared', 'src', 'catalog');

// A path is a read only when its last segment says so; anything ambiguous is a
// write, because a false "read" skips confirmed/dry_run on a real site.
const WRITE_SEG = /(add|delete|del|update|modify|edit|set|control|controlling|trigger|triggeralarm|subscri|unsubscri|apply|bind|unbind|create|remove|cancel|cancle|enable|disable|upgrade|reboot|clear|issue|open|close|import|upload|handover|share|assign|active|heartbeat|cut|save|send|reset|arm|disarm|start|stop|download|docontrol|messages|offset|reapplication|sign|checkin|checkout|publish|lock|unlock|restore|move|copy|config|complete)$/i;
const READ_SEG = /(list|search|searches|info|get|query|status|version|page|count|capture|previewurls|playbackurls|downloadurl|capabilities|capability|detail|progress|state|sitemanagers|records|cameras|regions|tree|statistics|picture|pictureurl|data|details|ability|alarmlog|log)$/i;
const READ_NAME = /^(get|search|query|obtain|list|check|retrieve|calculate|count|fetch|batch get)\b/i;
// A name that says it changes something wins over a read-looking segment:
// /visitorapprovalflow/status is "Approve or reject", not a status read.
const WRITE_NAME = /^(add|delete|remove|edit|update|modify|approve|reject|control|set|apply|cancel|confirm|reserve|import|upload|subscribe|unsubscribe|trigger|wake|activate|enable|disable|share|create|save|arm|disarm|batch (add|delete|edit|update))\b/i;

/**
 * A path is a read only when its last segment says so; anything ambiguous is a
 * write, because a false "read" skips confirmed/dry_run on a real site.
 *
 * `method` is optional and only known for Hik-Connect (its guide states the
 * verb in the heading). A GET is a read by definition, and that is the only
 * thing the method adds: a POST that only reads still needs the write gate
 * unless the docs say otherwise.
 */
export function classify(path, name = '', method = '') {
  const seg = path.split('?')[0].split('/').filter(Boolean).pop() ?? '';
  if (/^get$/i.test(method)) return true;
  if (WRITE_NAME.test(name.trim())) return false;
  if (WRITE_SEG.test(seg)) return false;
  if (READ_SEG.test(seg)) return true;
  return READ_NAME.test(name.trim());
}

function docRoot() {
  for (const d of [join(ROOT, 'doc', 'doc'), join(ROOT, 'doc')]) {
    if (existsSync(join(d, 'Hikcentral', 'openapi-api.yaml'))) return d;
  }
  return null;
}

const unq = (s) => {
  const t = s.trim();
  if (t.startsWith('"')) {
    try { return JSON.parse(t); } catch { return t.slice(1, -1); }
  }
  return t;
};

function parseHcYaml(text) {
  const lines = text.split(/\r?\n/);
  const groups = new Map();
  let i = 0;
  for (; i < lines.length && lines[i] !== 'api:'; i++) {
    const m = /^  - groupId: (\d+)/.exec(lines[i]);
    if (m) {
      const g = { id: m[1], name: '', parent: '' };
      for (let j = i + 1; j < lines.length && !lines[j].startsWith('  - '); j++) {
        const n = /^    groupName: (.*)$/.exec(lines[j]);
        if (n) g.name = unq(n[1]);
        const p = /^    parentId: (\d+)/.exec(lines[j]);
        if (p) g.parent = p[1];
      }
      groups.set(g.id, g);
    }
  }
  const groupLabel = (id) => {
    const g = groups.get(id);
    if (!g) return '';
    const parent = groups.get(g.parent);
    return parent && parent.name !== 'Root' ? `${parent.name} / ${g.name}` : g.name;
  };
  const out = [];
  let cur = null;
  let inBody = false;
  const push = () => { if (cur?.path) out.push(cur); };
  for (; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if ((m = /^  - apiName: (.*)$/.exec(line))) { push(); cur = { name: unq(m[1]), description: '', path: '', minVersion: '', group: '', bodyDemo: '' }; inBody = false; continue; }
    if (!cur) continue;
    if ((m = /^    description: (.*)$/.exec(line))) cur.description = unq(m[1]);
    else if ((m = /^    path: (.*)$/.exec(line))) cur.path = unq(m[1]);
    else if ((m = /^    minVersion: (.*)$/.exec(line))) cur.minVersion = unq(m[1]);
    else if ((m = /^      groupId: (\d+)/.exec(line))) cur.group = groupLabel(m[1]);
    else if (/^      - paramName: "body"/.test(line)) inBody = true;
    else if (/^      - paramName: /.test(line)) inBody = false;
    else if (inBody && (m = /^        demo: (.*)$/.exec(line)) && !cur.bodyDemo) {
      const demo = String(unq(m[1]));
      // Compact JSON when it parses, so the model sees one tight line.
      try { cur.bodyDemo = JSON.stringify(JSON.parse(demo)); } catch { cur.bodyDemo = demo.replace(/\s+/g, ' '); }
      if (cur.bodyDemo.length > 1500) cur.bodyDemo = cur.bodyDemo.slice(0, 1500) + '…';
    }
  }
  push();
  const seen = new Set();
  return out.filter((e) => (seen.has(e.path) ? false : (seen.add(e.path), true)))
    .map((e) => ({ ...e, read: classify(e.path, e.name) }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

function parseHppGuide(text) {
  const lines = text.split(/\r?\n/);
  const out = new Map();
  for (let i = 0; i < lines.length; i++) {
    const m = /\{areaDomain\}(\/api\/hpcgw\/[^\s,?]+)/.exec(lines[i]);
    if (!m) continue;
    const full = m[1];
    // The transparent family has its own tool (hpp_isapi_passthrough) and the
    // token endpoint is handled by the client: neither belongs in the generic call.
    if (/\/device\/transparent\//.test(full) || /\/token\/get$/.test(full)) continue;
    const path = full.replace(/^\/api\/hpcgw/, '');
    if (out.has(path)) continue;
    // Description: the first prose line after the heading above, which is
    // either "N.N.N POST /api/hpcgw/..." or a bare "POST /api/hpcgw/...".
    let description = '';
    for (let j = i - 1; j >= Math.max(0, i - 40); j--) {
      if (/^\d+(\.\d+)+\s+\S/.test(lines[j]) || /^(GET|PUT|POST|DELETE)\s+\/api\/hpcgw\//.test(lines[j].trim())) {
        for (let k = j + 1; k < i; k++) {
          const t = lines[k].trim();
          if (t && !/^(note|request url)$/i.test(t) && !/^\S*\s*POST\s/.test(t) && !t.includes('/api/hpcgw')) { description = t; break; }
        }
        if (!description) description = lines[j].replace(/^\d+(\.\d+)+\s+/, '').trim();
        break;
      }
    }
    const seg = path.split('/').filter(Boolean);
    out.set(path, { path, name: description.slice(0, 160), description: description.slice(0, 300), group: seg.slice(0, seg[0] === 'v1' || seg[0] === 'v2' ? 2 : 3).join('/'), read: classify(path, description) });
  }
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Hik-Connect for Teams (guide V2.15.500). The guide's API reference states
 * the verb in its own line, right before the prose and the "Request URL"
 * block:
 *   5.1.1 Get Token
 *   POST /api/hccgw/platform/v1/token/get
 *   <prose>
 *   Request URL
 *   {areaDomain}/api/hccgw/platform/v1/token/get
 * The numbered heading ("5.1.1 Get Token") is optional and sometimes the
 * heading IS the verb line, so the verb line is the anchor and the numbered
 * heading is only used for the title when it carries one.
 */
function parseHkcGuide(text) {
  const lines = text.split(/\r?\n/);
  // The verb line, with or without the numbered heading in front of it:
  //   POST /api/hccgw/video/v1/record/element/search      (layout A)
  //   5.14.2 POST /api/hccgw/webhook/v1/config/save       (layout B)
  const VERB_LINE = /^(?:(\d+(?:\.\d+)+)\s+)?(GET|POST|PUT|DELETE)\s+(\/api\/hccgw\/[^\s,?]+)\s*$/;
  const HEADING = /^(\d+(?:\.\d+)+)\s+(.*)$/;
  const out = new Map();
  for (let i = 0; i < lines.length; i++) {
    const m = VERB_LINE.exec(lines[i].trim());
    if (!m) continue;
    const method = m[2];
    const path = m[3];
    if (!/^\/api\/hccgw\/[^/]+\/v\d+\//.test(path)) continue;

    // "Request URL" + the {areaDomain} line: only an API section has them.
    let reqIdx = -1;
    for (let j = i + 1; j < Math.min(lines.length, i + 40); j++) {
      if (/^request url$/i.test(lines[j].trim())) { reqIdx = j + 1; break; }
    }
    if (reqIdx < 0 || !/\{areaDomain\}/.test(lines[reqIdx] ?? '')) continue;

    // Prose between the verb line and "Request URL": the description. Notes,
    // bullets and table rows are not description.
    const prose = [];
    for (let j = i + 1; j < reqIdx - 1; j++) {
      const t = lines[j].trim();
      if (!t) continue;
      if (/^(note|notes|request parameters|response parameters|table \d)/i.test(t)) break;
      if (t.includes('/api/hccgw')) continue;
      if (!/^[A-Za-z]/.test(t)) continue;
      if (/^(parameter|req\.?|opt\.?|string|integer|boolean|object|header|body)$/i.test(t)) continue;
      prose.push(t);
      if (prose.join(' ').length > 220) break;
    }
    const description = prose.join(' ').replace(/\s+/g, ' ').trim();

    // Title: the numbered heading above the verb line, when it has one. When
    // the heading IS the verb line (layout B) the title is the prose.
    let title = '';
    if (!m[1]) {
      for (let j = i - 1; j >= Math.max(0, i - 6); j--) {
        const h = HEADING.exec(lines[j].trim());
        if (h) {
          if (!h[2].includes('/api/hccgw')) title = h[2].trim();
          break;
        }
      }
    }
    if (!title) title = description;
    if (!title) continue;
    if (out.has(path)) {
      // Same route documented twice: keep the entry with the richer text.
      const prev = out.get(path);
      if (prev.description.length >= description.length) continue;
    }
    const seg = path.split('/').filter(Boolean);
    out.set(path, {
      path,
      method,
      name: title.slice(0, 160),
      description: (description || title).slice(0, 300),
      group: seg.slice(2, 4).join('/'),
      read: classify(path, title, method),
    });
  }
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function emit(file, constName, typeName, rows, source) {
  const body = `// GENERATED by scripts/build-endpoint-catalog.mjs from ${source}. Do not edit by hand:
// re-run the script after updating the vendor docs.
import type { ${typeName} } from './types.js';

export const ${constName}: readonly ${typeName}[] = ${JSON.stringify(rows, null, 1)};
`;
  writeFileSync(join(OUT_DIR, file), body, 'utf8');
  console.log(`${file}: ${rows.length} endpoints (${rows.filter((r) => r.read).length} read, ${rows.filter((r) => !r.read).length} write)`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  mkdirSync(OUT_DIR, { recursive: true });
  const root = docRoot();
  if (!root) {
    console.error('openapi-api.yaml not found under doc/Hikcentral or doc/doc/Hikcentral: catalogue left as is.');
  } else {
    emit('hcEndpoints.ts', 'HC_ENDPOINTS', 'HcEndpoint', parseHcYaml(readFileSync(join(root, 'Hikcentral', 'openapi-api.yaml'), 'utf8')), 'doc/Hikcentral/openapi-api.yaml');
  }
  const raw = join(ROOT, '.knowledge', 'raw');
  const guide = existsSync(raw) ? readdirSync(raw).find((f) => /^Hik-Partner Pro OpenAPI/i.test(f)) : undefined;
  if (!guide) {
    console.error('HPP OpenAPI guide text not found in .knowledge/raw: run python scripts/extract-manuals.py first. HPP catalogue left as is.');
  } else {
    emit('hppEndpoints.ts', 'HPP_ENDPOINTS', 'HppEndpoint', parseHppGuide(readFileSync(join(raw, guide), 'utf8')), 'the Hik-Partner Pro OpenAPI Developer Guide');
  }
  const hkcGuide = existsSync(raw) ? readdirSync(raw).find((f) => /^Hik-Connect for Teams OpenAPI/i.test(f)) : undefined;
  if (!hkcGuide) {
    console.error('Hik-Connect for Teams OpenAPI guide text not found in .knowledge/raw: run python scripts/extract-manuals.py first. HKC catalogue left as is.');
  } else {
    emit('hkcEndpoints.ts', 'HKC_ENDPOINTS', 'HkcEndpoint', parseHkcGuide(readFileSync(join(raw, hkcGuide), 'utf8')), 'the Hik-Connect for Teams OpenAPI Developer Guide V2.15.500');
  }
}
