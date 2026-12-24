import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { guideKey, parseDriveListing, retryable, skipDriveFolder, wantedDriveFile, wantedGuide } from './knowledge-sources.mjs';

describe('retryable', () => {
  it('retries throttling and server errors, not a missing file', () => {
    assert.equal(retryable(503), true);
    assert.equal(retryable(429), true);
    assert.equal(retryable(500), true);
    assert.equal(retryable(404), false);
    assert.equal(retryable(403), false);
  });
});

const PAGE = `
<div class="flip-entry" id="entry-folder1">
  <a href="https://drive.google.com/drive/folders/folder1"><div class="flip-entry-title">Hikcentral</div></a>
</div>
<div class="flip-entry" id="entry-file1">
  <a href="https://drive.google.com/file/d/file1/view?usp=drive_web"><div class="flip-entry-title">Guide &amp; Manual.pdf</div></a>
</div>
<div class="flip-entry" id="entry-sdk">
  <a href="https://drive.google.com/drive/folders/sdk1"><div class="flip-entry-title">HPNetSDK_win64</div></a>
</div>
<div class="flip-entry">
  <a href="https://drive.google.com/file/d/bad/view"><div class="flip-entry-title">../evil.pdf</div></a>
</div>`;

describe('parseDriveListing', () => {
  it('reads folders and files and drops a path escape', () => {
    const got = parseDriveListing(PAGE);
    assert.deepEqual(got.map((e) => [e.kind, e.name, e.id]), [
      ['folder', 'Hikcentral', 'folder1'],
      ['file', 'Guide & Manual.pdf', 'file1'],
      ['folder', 'HPNetSDK_win64', 'sdk1'],
    ]);
  });

  it('skips native SDK folders and keeps manuals', () => {
    assert.equal(skipDriveFolder('HPNetSDK_win64'), true);
    assert.equal(skipDriveFolder('Hikcentral'), false);
    assert.equal(wantedDriveFile('Guide & Manual.pdf'), true);
    assert.equal(wantedDriveFile('ErrorCode.xlsx'), true);
    assert.equal(wantedDriveFile('notes.docx'), false);
  });
});

describe('API-DOCS allowlist', () => {
  it('keeps guides and drops demos, packages, and binaries', () => {
    assert.equal(wantedGuide('HIKVISION/HikConnect-Team/llms-full.txt', 1000), true);
    assert.equal(wantedGuide('HIKVISION/HikConnect-Team/README.md', 100), true);
    assert.equal(wantedGuide('HIKVISION/HikGateway/openapi.json', 100), true);
    assert.equal(wantedGuide('HIKVISION/HikConnect-Team/demos/video/README.md', 100), false);
    assert.equal(wantedGuide('HIKVISION/HikConnect-Team/package.json', 100), false);
    assert.equal(wantedGuide('HIKVISION/HikConnect-Team/player.wasm', 100), false);
    assert.equal(wantedGuide('HIKVISION/HikConnect-Team/huge.txt', 3_000_000), false);
  });

  it('maps each platform under ApiDocs so it cannot enter hc_knowledge_search', () => {
    assert.equal(guideKey('HIKVISION/README.md'), 'ApiDocs/README.md');
    assert.equal(guideKey('HIKVISION/HikConnect-Team/llms.txt'), 'ApiDocs/HikConnect/HikConnect-Team/llms.txt');
    assert.equal(guideKey('HIKVISION/HikConnect-Team-Skill/README.md'), 'ApiDocs/HikConnect/HikConnect-Team-Skill/README.md');
    assert.equal(guideKey('HIKVISION/HikPartnerPro/README.md'), 'ApiDocs/HikPartnerPro/HikPartnerPro/README.md');
    assert.equal(guideKey('HIKVISION/HikGateway/README.md'), 'ApiDocs/HikGateway/HikGateway/README.md');
  });
});
