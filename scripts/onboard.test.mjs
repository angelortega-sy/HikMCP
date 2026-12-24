import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  MIN_NODE, auditSummary, missingBuilds, nodeOk, parseNodeVersion,
  parseSelfcheck, readConfigSummary, renderOnboard,
} from './onboard.mjs';

function tempRoot(files) {
  const root = mkdtempSync(join(tmpdir(), 'hikmcp-onboard-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

test('onboard: version de Node', () => {
  assert.deepEqual(parseNodeVersion('v22.12.0'), [22, 12, 0]);
  assert.deepEqual(parseNodeVersion('24.1.2'), [24, 1, 2]);
  assert.equal(parseNodeVersion('nope'), null);
  assert.equal(nodeOk('v22.12.0'), true);
  assert.equal(nodeOk('22.11.9'), false);
  assert.equal(nodeOk('20.19.0'), false);
  assert.equal(nodeOk('v23.0.0'), true);
  assert.equal(MIN_NODE.join('.'), '22.12');
});

test('onboard: configuracion por nombres y conteos, sin secretos', () => {
  const root = tempRoot({
    '.env': 'HIKDEVICE_PROFILES=nvr,acs1\n',
    'secrets/hikcentral.env': 'HIKCENTRAL_HOST=10.0.0.5\nHIKCENTRAL_APPSECRET=super-secreta\n',
    'secrets/devices/nvr.env': 'HIKDEVICE_HOST=10.0.0.10\nHIKDEVICE_SITE=Chihuahua\nHIKDEVICE_PASS=clave-nvr\n',
    'secrets/devices/acs1.env': 'HIKDEVICE_HOST=10.0.0.11\nHIKDEVICE_PASS=clave-acs\n',
  });
  try {
    const c = readConfigSummary({ root });
    assert.equal(c.hasEnv, true);
    assert.equal(c.productFiles, 1);
    assert.deepEqual(c.productNames, ['hikcentral']);
    assert.equal(c.devices, 2);
    assert.equal(c.withSite, 1);
    assert.deepEqual(c.profiles, ['nvr', 'acs1']);
    assert.equal(c.configured, true);
    assert.equal(JSON.stringify(c).includes('super-secreta'), false);
    assert.equal(JSON.stringify(c).includes('clave-nvr'), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('onboard: audit-clients se resume sin rutas', () => {
  const s = auditSummary({
    clients: [
      { id: 'claude', status: 'OK', shadows: [] },
      { id: 'cursor', status: 'OK', shadows: [{ path: 'C:/x' }] },
      { id: 'codex', status: 'LEGACY', shadows: [] },
      { id: 'hermes', status: 'SIN ARCHIVO', shadows: [] },
    ],
    env: { shadowed: [{ key: 'HIKDEVICE_HOST' }], onlyInRegistry: ['HPP_APP_KEY'] },
  });
  assert.deepEqual(s, {
    total: 4, configured: 2, empty: 0, absent: 1, legacy: 1, shadows: 1,
    shadowedEnv: 1, onlyRegistry: 1,
  });
});

test('onboard: selfcheck, build y render legible sin secretos', () => {
  assert.deepEqual(
    parseSelfcheck('40 checks - 1 error(s) - 3 warning(s)\n'),
    { checks: 40, errors: 1, warnings: 3 },
  );
  assert.deepEqual(parseSelfcheck('sin resumen'), { checks: null, errors: null, warnings: null });

  const missing = missingBuilds('C:/nonexistent', () => false);
  assert.ok(missing.includes('servers/hik-router-mcp/dist/index.js'));

  const result = {
    node: { ok: true, version: '24.1.0', required: '22.12' },
    pnpm: { ok: true, version: '10.34.6' },
    deps: { ok: true },
    build: { ok: false, missing: ['packages/shared/dist/index.js'] },
    config: {
      hasEnv: true, productFiles: 1, productNames: ['hikcentral'], devices: 1,
      withSite: 1, profiles: ['nvr'], configured: true,
    },
    clients: { total: 2, configured: 1, empty: 0, absent: 1, legacy: 0, shadows: 0, shadowedEnv: 0, onlyRegistry: 0 },
    selfcheck: { checks: 40, errors: 0, warnings: 2 },
    health: { ran: true, ok: true },
    errors: 1,
    warnings: 1,
  };
  const text = renderOnboard(result);
  assert.match(text, /HikMCP onboard/);
  assert.match(text, /Build presente|Faltan 1 build/);
  assert.match(text, /Selfcheck: 40 checks, 0 errores/);
  assert.match(text, /pnpm onboard/);
  assert.doesNotMatch(text, /super-secreta|clave-nvr/);
});
