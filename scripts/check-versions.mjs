// Asserts every package.json in the monorepo matches the single source of
// truth: VERSION in packages/shared/src/version.ts (which the three MCP
// servers report to clients). package.json files cannot import, so this
// checker is the enforcement. Run: `pnpm check-versions`. CI runs it.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const src = readFileSync(join(root, 'packages/shared/src/version.ts'), 'utf8');
const m = src.match(/export const VERSION = '([^']+)'/);
if (!m) {
  console.error('check-versions: VERSION not found in packages/shared/src/version.ts');
  process.exit(1);
}
const expected = m[1];

const manifests = [
  'package.json',
  'packages/shared/package.json',
  'servers/hikcentral-mcp/package.json',
  'servers/hikcentral-admin-mcp/package.json',
  'servers/hikdevice-mcp/package.json',
  'servers/hikpartnerpro-mcp/package.json',
  'servers/hikconnect-mcp/package.json',
  'servers/hik-router-mcp/package.json',
];

let bad = 0;
for (const rel of manifests) {
  const { version } = JSON.parse(readFileSync(join(root, rel), 'utf8'));
  const ok = version === expected;
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${rel}: ${version} (expected ${expected})`);
}
if (bad > 0) {
  console.error(`check-versions: ${bad} manifest(s) out of sync. Bump them to ${expected}.`);
  process.exit(1);
}
console.log('check-versions OK');
