#!/usr/bin/env node
// Fill the local corpus from the two remote sources, then stop using the network.
//
//   pnpm sync-knowledge              download what knowledge.lock.json pins, verify SHA-256
//   pnpm sync-knowledge --soft       same, but exit 0 when a source is down (bootstrap uses this)
//   pnpm sync-knowledge --write-lock refresh the pin from Drive + API-DOCS main
//
// Vendor PDFs land in doc/ (git-ignored) and are extracted with extract-manuals.py.
// SYSCOM guides land straight in .knowledge under the ApiDocs/ prefix, so
// hc_knowledge_search cannot see them. A native SDK folder on Drive is skipped.
// Drive answers 429/503 under load, so every request retries with backoff, a
// failed file does not stop the others, and a partial run never writes the lock.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { guideKey, parseDriveListing, retryable, skipDriveFolder, wantedDriveFile, wantedGuide } from './knowledge-sources.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const LOCK = join(ROOT, 'knowledge.lock.json');
const DOC = join(ROOT, 'doc');
const RAW = join(ROOT, '.knowledge', 'raw');
const MANIFEST = join(ROOT, '.knowledge', 'manifest.json');
const DRIVE_ROOT = '1imi5dkug6INTqcthwmaPP8rJLlbQYSiB';
const GITHUB_REPO = 'SYSCOM-Labs/API-DOCS';
const HEADERS = { 'user-agent': 'hikmcp-sync' };
const ATTEMPTS = 5;
const writeLock = process.argv.includes('--write-lock');
const soft = process.argv.includes('--soft');

const docId = (key) => {
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 12);
  const base = key.split('/').pop().replace(/[^\w.-]+/g, '_');
  return `${base}_${hash}.txt`;
};

/** fetch with retries on 429/5xx and network errors; any other status fails at once. */
async function fetchRetry(url, timeoutMs) {
  let last;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: HEADERS });
      if (res.ok) return res;
      last = new Error(`HTTP ${res.status}`);
      if (!retryable(res.status)) throw last;
    } catch (err) {
      last = err;
      if (err?.message?.startsWith('HTTP ') && !retryable(Number(err.message.slice(5)))) throw err;
    }
    if (attempt < ATTEMPTS) await sleep(1000 * 2 ** (attempt - 1));
  }
  throw last;
}

async function text(url) {
  return (await fetchRetry(url, 60_000)).text();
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

/** Large files get an HTML confirm page instead of the bytes. */
async function openDrive(id) {
  const base = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
  const res = await fetchRetry(base, 180_000);
  if (!(res.headers.get('content-type') ?? '').includes('text/html')) return res;
  const html = await res.text();
  const confirm = html.match(/confirm=([0-9A-Za-z_-]+)/);
  if (!confirm) throw new Error('Drive returned a page instead of the file');
  const uuid = html.match(/name="uuid" value="([^"]+)"/);
  const next = await fetchRetry(`${base.replace('confirm=t', `confirm=${confirm[1]}`)}${uuid ? `&uuid=${uuid[1]}` : ''}`, 180_000);
  if ((next.headers.get('content-type') ?? '').includes('text/html')) throw new Error('Drive confirm page did not lead to the file');
  return next;
}

/** Download to .part, check the hash, then rename. A cut download never looks complete. */
async function downloadDrive(id, dest, expected) {
  const part = `${dest}.part`;
  mkdirSync(dirname(dest), { recursive: true });
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await openDrive(id);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(part));
      const digest = sha256(part);
      if (expected && digest !== expected) throw new Error('SHA-256 does not match knowledge.lock.json');
      renameSync(part, dest);
      return digest;
    } catch (err) {
      last = err;
      rmSync(part, { force: true });
      if (err.message.startsWith('SHA-256') && attempt === 3) break;
      if (attempt < 3) await sleep(2000 * attempt);
    }
  }
  throw last;
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

async function githubCommit(ref) {
  const sha = JSON.parse(await text(`https://api.github.com/repos/${GITHUB_REPO}/commits/${ref}`)).sha;
  if (!sha) throw new Error(`API-DOCS commit for ${ref} has no sha`);
  return sha;
}

async function githubGuides(commit) {
  const tree = JSON.parse(await text(`https://api.github.com/repos/${GITHUB_REPO}/git/trees/${commit}?recursive=1`)).tree ?? [];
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

async function syncDrive(previous, manifest, failures) {
  console.log('sync-knowledge: listing Drive manuals');
  const found = [];
  await walkDrive(DRIVE_ROOT, '', found);
  const live = new Map(found.map((file) => [file.path, file]));
  const plan = writeLock ? found : previous.drive;
  const lock = [];
  for (const file of plan) {
    const dest = join(DOC, file.path);
    const pinned = previous?.drive?.find((row) => row.path === file.path);
    const id = live.get(file.path)?.id;
    if (!id) {
      failures.push(`${file.path}: no longer in the Drive folder`);
      continue;
    }
    try {
      if (pinned && existsSync(dest) && sha256(dest) === pinned.sha256) {
        console.log(`keep  ${file.path}`);
      } else {
        console.log(`get   ${file.path}`);
        await downloadDrive(id, dest, writeLock ? undefined : pinned.sha256);
      }
      const bytes = readFileSync(dest).length;
      lock.push({ path: file.path, id, sha256: sha256(dest), bytes });
      if (!file.path.toLowerCase().endsWith('.pdf')) upsertText(manifest, file.path, readFileSync(dest, 'utf8'));
    } catch (err) {
      failures.push(`${file.path}: ${err.message}`);
    }
  }
  return lock;
}

async function syncGuides(previous, manifest, failures) {
  const commit = writeLock ? await githubCommit('main') : previous.github.commit;
  console.log(`sync-knowledge: API-DOCS ${commit.slice(0, 12)}`);
  const available = new Map((await githubGuides(commit)).map((file) => [file.path, file]));
  const plan = writeLock ? [...available.values()] : previous.github.files;
  for (const key of Object.keys(manifest)) {
    if (!key.startsWith('ApiDocs/')) continue;
    const old = manifest[key]?.extracted;
    if (old) rmSync(join(RAW, old), { force: true });
    delete manifest[key];
  }
  const lock = [];
  for (const file of plan) {
    if (!available.has(file.path)) {
      failures.push(`${file.path}: missing at API-DOCS ${commit.slice(0, 12)}`);
      continue;
    }
    try {
      const url = `https://raw.githubusercontent.com/${GITHUB_REPO}/${commit}/${file.path.split('/').map(encodeURIComponent).join('/')}`;
      const body = await text(url);
      const digest = createHash('sha256').update(body).digest('hex');
      if (!writeLock && digest !== file.sha256) throw new Error('SHA-256 does not match knowledge.lock.json');
      const key = file.key ?? guideKey(file.path);
      upsertText(manifest, key, body, 'guide');
      lock.push({ path: file.path, key, sha256: digest, bytes: Buffer.byteLength(body) });
      console.log(`guide ${key}`);
    } catch (err) {
      failures.push(`${file.path}: ${err.message}`);
    }
  }
  return { commit, files: lock };
}

async function main() {
  const previous = existsSync(LOCK) ? JSON.parse(readFileSync(LOCK, 'utf8')) : null;
  if (!previous && !writeLock) {
    console.error('sync-knowledge: knowledge.lock.json is missing. Run once with --write-lock where Drive is reachable.');
    return 2;
  }
  mkdirSync(DOC, { recursive: true });
  mkdirSync(RAW, { recursive: true });
  const manifest = loadManifest();
  const failures = [];

  let drive = [];
  try {
    drive = await syncDrive(previous, manifest, failures);
  } catch (err) {
    failures.push(`Drive listing: ${err.message}`);
  }
  let github = { commit: previous?.github?.commit ?? '', files: [] };
  try {
    github = await syncGuides(previous, manifest, failures);
  } catch (err) {
    failures.push(`API-DOCS listing: ${err.message}`);
  }
  writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2));
  const pdfsOk = extractPdfs();

  if (writeLock && !failures.length && pdfsOk) {
    const next = {
      version: 1,
      driveFolderId: DRIVE_ROOT,
      drive: drive.sort((a, b) => a.path.localeCompare(b.path)),
      github: { repo: GITHUB_REPO, commit: github.commit, files: github.files.sort((a, b) => a.path.localeCompare(b.path)) },
    };
    writeFileSync(LOCK, `${JSON.stringify(next, null, 2)}\n`);
  }

  console.log(`sync-knowledge: ${drive.length} manuals, ${github.files.length} guides`);
  if (!failures.length && pdfsOk) return 0;
  for (const line of failures) console.error(`sync-knowledge: FAILED ${line}`);
  if (writeLock) console.error('sync-knowledge: the lock was not written, because the run was incomplete.');
  console.error('sync-knowledge: re-run pnpm sync-knowledge. Files already verified are kept.');
  if (soft) {
    console.error('sync-knowledge: --soft, continuing. The servers work; the knowledge search answers from what was synced.');
    return 0;
  }
  return 1;
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error(`sync-knowledge: ${err.message}`);
  process.exit(soft ? 0 : 1);
});
