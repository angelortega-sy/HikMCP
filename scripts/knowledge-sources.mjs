// Pure rules for the two remote knowledge sources. The network and the disk
// live in sync-knowledge.mjs so these can be tested without either.
// Drive is the vendor manuals (same tree as doc/). API-DOCS is the SYSCOM
// guide: markdown, llms text, and small JSON. Demos, WASM, and images stay out.

const GUIDE_EXT = new Set(['.md', '.txt', '.json']);
const DRIVE_EXT = new Set(['.pdf', '.xlsx', '.yaml', '.yml', '.md', '.txt', '.json']);
const SKIP_GUIDE_NAMES = new Set([
  'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.app.json', '.gitignore',
]);
const SKIP_DRIVE_DIR = /sdk|win32|win64|binary/i;
const MAX_GUIDE_BYTES = 2_000_000;

/** Drive and GitHub answer 429 and 5xx under load; those are worth a retry. */
export function retryable(status) {
  return status === 408 || status === 429 || status >= 500;
}

export function decodeHtml(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** One public Drive folder page (embeddedfolderview) -> folders and files. */
export function parseDriveListing(html) {
  const out = [];
  for (const part of String(html).split('class="flip-entry"').slice(1)) {
    const href = part.match(/href="(https:\/\/drive\.google\.com\/[^"]+)"/);
    const title = part.match(/class="flip-entry-title">([^<]+)/);
    if (!href || !title) continue;
    const folder = href[1].match(/\/folders\/([^/?"]+)/);
    const file = href[1].match(/\/file\/d\/([^/?"]+)/);
    const id = folder?.[1] ?? file?.[1];
    const name = decodeHtml(title[1]).trim();
    if (!id || !name || name.includes('..') || name.includes('/') || name.includes('\\')) continue;
    out.push({ id, name, kind: folder ? 'folder' : 'file' });
  }
  return out;
}

export function skipDriveFolder(name) {
  return SKIP_DRIVE_DIR.test(name);
}

export function wantedDriveFile(name) {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  return DRIVE_EXT.has(name.slice(dot).toLowerCase());
}

/** SYSCOM guides only. Demos and the heavy player assets are not knowledge. */
export function wantedGuide(path, size = 0) {
  if (!path.startsWith('HIKVISION/')) return false;
  if (path.includes('/demos/') || path.includes('/node_modules/')) return false;
  const base = path.split('/').pop() ?? '';
  if (SKIP_GUIDE_NAMES.has(base)) return false;
  const dot = base.lastIndexOf('.');
  if (dot < 0 || !GUIDE_EXT.has(base.slice(dot).toLowerCase())) return false;
  return size <= MAX_GUIDE_BYTES;
}

const GUIDE_DOMAIN = {
  'HikConnect-Team': 'HikConnect',
  'HikConnect-Team-Skill': 'HikConnect',
  HikPartnerPro: 'HikPartnerPro',
  HikGateway: 'HikGateway',
};

/** GitHub path -> manifest key. The product is the first segment after ApiDocs/,
 * and the original folder stays in the path so two READMEs cannot overwrite. */
export function guideKey(githubPath) {
  const rest = githubPath.replace(/^HIKVISION\//, '');
  if (rest === 'README.md') return 'ApiDocs/README.md';
  const [top, ...tail] = rest.split('/');
  const domain = GUIDE_DOMAIN[top] ?? 'Other';
  const rel = tail.join('/');
  return rel ? `ApiDocs/${domain}/${top}/${rel}` : `ApiDocs/${domain}/${top}`;
}
