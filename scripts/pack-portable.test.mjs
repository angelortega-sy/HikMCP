import test from 'node:test';
import assert from 'node:assert/strict';
import { filterBundleFiles, isExcluded } from './pack-portable.mjs';

test('pack-portable: excluye secretos, cache, corpus y builds', () => {
  for (const path of [
    '.env', '.env.local', 'secrets/hikcentral.env', 'secrets/devices/nvr.env',
    'config.local.json', 'cert.pem', 'private.key', 'node_modules/x/index.js',
    'packages/shared/dist/index.js', 'dist/index.js', '.cache/health/a.json',
    'doc/manual.pdf', '.knowledge/raw/a.json', '.superpowers/x', '.jarvis/log',
    '.cursor/mcp.json', '.vscode/settings.json', 'API-DOCS/x.pdf',
  ]) {
    assert.equal(isExcluded(path), true, `${path} deberia quedar fuera`);
  }
});

test('pack-portable: conserva codigo, docs y la plantilla', () => {
  for (const path of [
    'README.md', 'package.json', 'pnpm-lock.yaml', '.env.example',
    'scripts/onboard.mjs', 'docs/INSTALACION.md', 'install.ps1', 'uninstall.ps1',
    'secrets/README.example.md', 'servers/hik-router-mcp/src/index.ts',
  ]) {
    assert.equal(isExcluded(path), false, `${path} deberia viajar`);
  }
});

test('pack-portable: normaliza separadores y ordena', () => {
  const files = filterBundleFiles([
    'scripts\\onboard.mjs', 'README.md', 'secrets\\devices\\nvr.env', '.env',
    'packages\\shared\\dist\\index.js', 'install.ps1',
  ]);
  assert.deepEqual(files, ['README.md', 'install.ps1', 'scripts/onboard.mjs']);
});
