import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hikuiInstalled, resolveHikuiPaths } from './hikui-paths.mjs';

const root = 'C:\\repo\\HikMCP';

describe('resolveHikuiPaths', () => {
  it('prefers both env vars over a sibling clone', () => {
    const exists = (p) => String(p).includes('python.exe');
    const got = resolveHikuiPaths(root, {
      HIKROUTER_HIKUI_PYTHON: 'D:\\venv\\python.exe',
      HIKROUTER_HIKUI_SERVER: 'D:\\Hikui-mcp\\servers\\hikui\\server.py',
    }, exists);
    assert.equal(got.py, 'D:\\venv\\python.exe');
    assert.equal(got.srv, 'D:\\Hikui-mcp\\servers\\hikui\\server.py');
  });

  it('uses the Windows venv of a sibling clone', () => {
    const exists = (p) => String(p).endsWith('python.exe');
    const got = resolveHikuiPaths(root, {}, exists);
    assert.equal(got.py, join(root, '..', 'Hikui-mcp', 'backend', 'venv', 'Scripts', 'python.exe'));
    assert.equal(got.srv, join(root, '..', 'Hikui-mcp', 'servers', 'hikui', 'server.py'));
  });

  it('falls through to the POSIX venv when the Windows one is absent', () => {
    const got = resolveHikuiPaths(root, {}, () => false);
    assert.equal(got.py, join(root, '..', 'Hikui-mcp', 'backend', 'venv', 'bin', 'python'));
  });

  it('is installed only when both files exist', () => {
    const paths = { py: 'py', srv: 'srv' };
    assert.equal(hikuiInstalled(paths, (p) => p === 'py'), false);
    assert.equal(hikuiInstalled(paths, () => true), true);
    assert.equal(hikuiInstalled({ py: '', srv: 'srv' }, () => true), false);
  });

  it('does not bake a personal Hikui path into the installer or the client config', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repo = join(here, '..');
    const banned = 'Users\\angel\\Documents\\Hikui-mcp';
    for (const rel of ['scripts/setup-clients.mjs', 'scripts/hikui-paths.mjs', 'opencode.jsonc', 'README.md']) {
      const text = readFileSync(join(repo, rel), 'utf8');
      assert.equal(text.includes(banned), false, rel);
    }
  });
});
