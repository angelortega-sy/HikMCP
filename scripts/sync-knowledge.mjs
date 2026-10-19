#!/usr/bin/env node
// Fill the local corpus from the two remote sources, then stop using the network.
//
//   pnpm sync-knowledge              download what knowledge.lock.json pins, verify SHA-256
//   pnpm sync-knowledge --write-lock refresh the pin from Drive + API-DOCS main
//
// Vendor PDFs land in doc/ (git-ignored) and are extracted with extract-manuals.py.
// SYSCOM guides land straight in .knowledge under the ApiDocs/ prefix, so
// hc_knowledge_search cannot see them. A native SDK folder on Drive is skipped.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { guideKey, parseDriveListing, skipDriveFolder, wantedDriveFile, wantedGuide } from './knowledge-sources.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const LOCK = join(ROOT, 'knowledge.lock.json');
const DOC = join(ROOT, 'doc');
const RAW = join(ROOT, '.knowledge', 'raw');
const MANIFEST = join(ROOT, '.knowledge', 'manifest.json');
const DRIVE_ROOT = '1imi5dkug6INTqcthwmaPP8rJLlbQYSiB';
const GITHUB_REPO = 'SYSCOM-Labs/API-DOCS';
const writeLock = process.argv.includes('--write-lock');

const docId = (key) => {
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 12);
  const base = key.split('/').pop().replace(/[^\w.-]+/g, '_');
  return `${base}_${hash}.txt`;
};

async function text(url) {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(60_000), headers: { 'user-agent': 'hikmcp-sync' } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
}

async function walkDrive(folderId, prefix, out) {
  const html = await text(`https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}`);
  for (const entry of parseDriveListing(html)) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.kind === 'folder') {
      if (skipDriveFolder(entry.name)) {
        console.log(`skip  ${path} (native SDK, not a manual)`);
        continue;
      }
      await walkDrive(entry.id, path, out);
    } else if (wantedDriveFile(entry.name)) {
      out.push({ id: entry.id, path });
    }
  }
}

async function downloadDrive(id, dest) {
  const url = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
  let res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(180_000), headers: { 'user-agent': 'hikmcp-sync' } });
  if (!res.ok) throw new Error(`Drive ${res.status} for ${id}`);
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('text/html')) {
    const html = await res.text();
    const confirm = html.match(/confirm=([0-9A-Za-z_-]+)/);
    if (!confirm) throw new Error(`Drive returned a page instead of a file for ${id}`);
    const uuid = html.match(/name="uuid" value="([^"]+)"/);
    const next = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=${confirm[1]}${uuid ? `&uuid=${uuid[1]}` : ''}`;
    res = await fetch(next, { redirect: 'follow', signal: AbortSignal.timeout(180_000), headers: { 'user-agent': 'hikmcp-sync' } });
    if (!res.ok || (res.headers.get('content-type') ?? '').includes('text/html')) {
      throw new Error(`Drive confirm failed for ${id}`);
    }
  }
  mkdirSync(dirname(dest), { recursive: true });
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

async function githubCommit(ref) {
  const body = await text(`https://api.github.com/repos/${GITHUB_REPO}/commits/${ref}`);
  const sha = JSON.parse(body).sha;
  if (!sha) throw new Error(`API-DOCS commit for ${ref} has no sha`);
  return sha;
}

async function githubGuides(commit) {
  const body = await text(`https://api.github.com/repos/${GITHUB_REPO}/git/trees/${commit}?recursive=1`);
  const tree = JSON.parse(body).tree ?? [];
  return tree.filter((entry) => entry.type === 'blob' && wantedGuide(entry.path, entry.size ?? 0));
}

function loadManifest() {
  return existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')) : {};
}

function upsertText(manifest, key, textBody, authority) {
  const extracted = docId(key);
  writeFileSync(join(RAW, extracted), textBody, 'utf8');
  manifest[key] = {
    mtime: Date.now(),
    size: Buffer.byteLength(textBody),
    chars: textBody.length,
    extracted,
    source: 'text',
    ...(authority ? { authority } : {}),
  };
}

function extractPdfs() {
  const run = spawnSync('python', ['scripts/extract-manuals.py'], { cwd: ROOT, stdio: 'inherit' });
  if (run.status !== 0) {
    console.error('sync-knowledge: PDF extraction failed. Install pymupdf (pip install pymupdf) and re-run.');
    return false;
  }
  return true;
}

async function main() {
  const previous = existsSync(LOCK) ? JSON.parse(readFileSync(LOCK, 'utf8')) : null;
  if (!previous && !writeLock) {
    console.error('sync-knowledge: knowledge.lock.json is missing. Run once with --write-lock where Drive is reachable.');
    return 2;
  }

  console.log('sync-knowledge: listing Drive manuals');
  const driveFound = [];
  await walkDrive(DRIVE_ROOT, '', driveFound);
  const driveByPath = new Map(driveFound.map((file) => [file.path, file]));
  const drivePlan = writeLock ? driveFound : previous.drive.map((pinned) => {
    const live = driveByPath.get(pinned.path);
    if (!live || live.id !== pinned.id) throw new Error(`Drive pin missing or moved: ${pinned.path}`);
    return { ...pinned, id: live.id };
  });

  mkdirSync(DOC, { recursive: true });
  mkdirSync(RAW, { recursive: true });
  const manifest = loadManifest();
  const driveLock = [];
  for (const file of drivePlan) {
    const dest = join(DOC, file.path);
    const pinned = previous?.drive?.find((row) => row.path === file.path);
    if (pinned && existsSync(dest) && sha256(dest) === pinned.sha256) {
      console.log(`keep  ${file.path}`);
      driveLock.push(pinned);
      if (!file.path.toLowerCase().endsWith('.pdf')) upsertText(manifest, file.path, readFileSync(dest, 'utf8'));
      continue;
    }
    console.log(`get   ${file.path}`);
    await downloadDrive(file.id, dest);
    const digest = sha256(dest);
    if (pinned && digest !== pinned.sha256 && !writeLock) {
      throw new Error(`SHA-256 mismatch for ${file.path}: Drive changed and the lock was not updated`);
    }
    const bytes = readFileSync(dest).length;
    driveLock.push({ path: file.path, id: file.id, sha256: digest, bytes });
    if (!file.path.toLowerCase().endsWith('.pdf')) {
      upsertText(manifest, file.path, readFileSync(dest, 'utf8'));
    }
  }

  const commit = writeLock ? await githubCommit('main') : previous.github.commit;
  console.log(`sync-knowledge: API-DOCS ${commit.slice(0, 12)}`);
  const guides = await githubGuides(commit);
  const guideByPath = new Map(guides.map((file) => [file.path, file]));
  const guidePlan = writeLock ? guides : previous.github.files.map((pinned) => {
    if (!guideByPath.has(pinned.path)) throw new Error(`API-DOCS pin missing at ${commit}: ${pinned.path}`);
    return pinned;
  });

  for (const key of Object.keys(manifest)) {
    if (!key.startsWith('ApiDocs/')) continue;
    const old = manifest[key]?.extracted;
    if (old) rmSync(join(RAW, old), { force: true });
    delete manifest[key];
  }
  const guideLock = [];
  for (const file of guidePlan) {
    const url = `https://raw.githubusercontent.com/${GITHUB_REPO}/${commit}/${file.path.split('/').map(encodeURIComponent).join('/')}`;
    const body = await text(url);
    const digest = createHash('sha256').update(body).digest('hex');
    if (!writeLock && digest !== file.sha256) {
      throw new Error(`SHA-256 mismatch for ${file.path}: API-DOCS changed at the pinned commit`);
    }
    const key = file.key ?? guideKey(file.path);
    upsertText(manifest, key, body, 'guide');
    guideLock.push({ path: file.path, key, sha256: digest, bytes: Buffer.byteLength(body) });
    console.log(`guide ${key}`);
  }
  writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2));

  const pdfsOk = extractPdfs();
  const next = {
    version: 1,
    driveFolderId: DRIVE_ROOT,
    drive: driveLock.sort((a, b) => a.path.localeCompare(b.path)),
    github: { repo: GITHUB_REPO, commit, files: guideLock.sort((a, b) => a.path.localeCompare(b.path)) },
  };
  if (writeLock) writeFileSync(LOCK, `${JSON.stringify(next, null, 2)}\n`);
  if (!pdfsOk) return 1;
  console.log(`sync-knowledge: ${driveLock.length} manuals, ${guideLock.length} guides`);
  return 0;
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error(`sync-knowledge: ${err.message}`);
  process.exit(1);
});
