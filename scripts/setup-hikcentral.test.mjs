// Tests del instalador guiado. No toca la red ni el disco fuera de un tmp.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  STEPS,
  parseAnswer,
  envKeys,
  deviceProfiles,
  hasCorpus,
  dirSizeBytes,
  formatSize,
  isConfigured,
  runWizard,
  maybePrunePdfs,
  summarize,
} from './setup-hikcentral.mjs';

test('parseAnswer: ENTER salta, y solo un si claro cuenta como si', () => {
  assert.equal(parseAnswer(''), 'skip');
  assert.equal(parseAnswer('   '), 'skip');
  assert.equal(parseAnswer(undefined), 'skip');
  assert.equal(parseAnswer(null), 'skip');
  assert.equal(parseAnswer('lo que sea'), 'skip');
  assert.equal(parseAnswer('s'), 'yes');
  assert.equal(parseAnswer('S'), 'yes');
  assert.equal(parseAnswer('si'), 'yes');
  assert.equal(parseAnswer('sí'), 'yes');
  assert.equal(parseAnswer('Si'), 'yes');
  assert.equal(parseAnswer('y'), 'yes');
  assert.equal(parseAnswer('yes'), 'yes');
  assert.equal(parseAnswer('1'), 'yes');
  assert.equal(parseAnswer('n'), 'no');
  assert.equal(parseAnswer('no'), 'no');
  assert.equal(parseAnswer('0'), 'no');
});

test('los pasos son unicos y cada uno lanza algo', () => {
  const ids = STEPS.map((s) => s.id);
  assert.deepEqual(ids, [...new Set(ids)], 'hay ids repetidos');
  assert.equal(ids.length, 6);
  assert.ok(ids.includes('hpp'), 'Hik-Partner Pro tiene que estar en el menu');
  const manuales = STEPS.find((s) => s.id === 'manuales');
  assert.deepEqual(manuales.args, ['scripts/sync-knowledge.mjs']);
  for (const s of STEPS) {
    assert.ok(s.label && s.what, `${s.id} necesita label y what`);
    assert.ok(Array.isArray(s.args) && s.args.length, `${s.id} necesita args`);
    assert.ok(s.args[0].endsWith('.mjs'), `${s.id} deberia lanzar un script del repo`);
  }
});

test('el paso de HPP y el de los clientes son los que dicen', () => {
  const hpp = STEPS.find((s) => s.id === 'hpp');
  assert.deepEqual(hpp.args, ['scripts/add-device.mjs', '--hpp']);
  const clients = STEPS.find((s) => s.id === 'clients');
  assert.deepEqual(clients.args, ['scripts/setup-clients.mjs']);
});

test('envKeys lee los nombres de variable y no los valores', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hikmcp-env-'));
  try {
    const f = join(dir, '.env');
    writeFileSync(f, '# comentario\nHIKCENTRAL_HOST=https://x\n  HIKCENTRAL_APPKEY = abc \n\nNO_VALIDO\n');
    const keys = envKeys(f);
    assert.ok(keys.has('HIKCENTRAL_HOST'));
    assert.ok(keys.has('HIKCENTRAL_APPKEY'));
    assert.ok(!keys.has('NO_VALIDO'));
    assert.equal(keys.size, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('envKeys sobre un archivo que no existe no truena', () => {
  assert.equal(envKeys(join(tmpdir(), 'no-existe-este.env')).size, 0);
});

test('deviceProfiles lista solo los .env', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hikmcp-sec-'));
  try {
    writeFileSync(join(dir, 'lab.env'), 'X=1');
    writeFileSync(join(dir, 'README.example.md'), 'x');
    assert.deepEqual(deviceProfiles(dir), ['lab.env']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isConfigured: un paso esta hecho solo si estan TODAS sus claves', () => {
  const keys = new Set(['HIKCENTRAL_HOST', 'HIKCENTRAL_APPKEY']);
  const central = STEPS.find((s) => s.id === 'central');
  assert.equal(isConfigured(central, { keys, profiles: [] }), false, 'falta la appSecret');
  keys.add('HIKCENTRAL_APPSECRET');
  assert.equal(isConfigured(central, { keys, profiles: [] }), true);
});

test('isConfigured: el paso de equipo mira secrets/, no el .env', () => {
  const device = STEPS.find((s) => s.id === 'device');
  assert.equal(isConfigured(device, { keys: new Set(), profiles: [] }), false);
  assert.equal(isConfigured(device, { keys: new Set(), profiles: ['lab.env'] }), true);
});

test('runWizard: si el usuario salta, no se lanza nada', async () => {
  const launched = [];
  const results = await runWizard({
    ask: async () => 'skip',
    run: async (s) => { launched.push(s.id); return { ok: true, code: 0 }; },
  });
  assert.deepEqual(launched, []);
  assert.ok(results.every((r) => r.status === 'skipped'));
});

test('runWizard: si el usuario dice que si, se lanza cada paso', async () => {
  const launched = [];
  const results = await runWizard({
    ask: async () => 'yes',
    run: async (s) => { launched.push(s.id); return { ok: true, code: 0 }; },
  });
  assert.deepEqual(launched, STEPS.map((s) => s.id));
  assert.ok(results.every((r) => r.status === 'done'));
});

test('runWizard: un paso que falla se marca como fallido y no se pierde', async () => {
  const results = await runWizard({
    ask: async () => 'yes',
    run: async (s) => (s.id === 'hpp' ? { ok: false, code: 1 } : { ok: true, code: 0 }),
  });
  const hpp = results.find((r) => r.id === 'hpp');
  assert.equal(hpp.status, 'failed');
  assert.equal(hpp.code, 1);
  assert.equal(results.filter((r) => r.status === 'done').length, STEPS.length - 1);
});

test('runWizard: un "no" explicito tambien salta el paso', async () => {
  const launched = [];
  const results = await runWizard({
    ask: async (s) => (s.id === 'hpp' ? 'no' : 'yes'),
    run: async (s) => { launched.push(s.id); return { ok: true, code: 0 }; },
  });
  assert.ok(!launched.includes('hpp'));
  assert.equal(results.find((r) => r.id === 'hpp').status, 'skipped');
});

test('summarize dice algo por paso', () => {
  const out = summarize([
    { id: 'central', label: 'HikCentral Professional', status: 'done' },
    { id: 'hpp', label: 'Hik-Partner Pro', status: 'skipped' },
    { id: 'hkc', label: 'Hik-Connect for Teams', status: 'failed' },
  ]);
  assert.match(out, /HikCentral Professional/);
  assert.match(out, /Hik-Partner Pro/);
  assert.match(out, /Hik-Connect for Teams/);
  assert.equal(out.split('\n').length, 3);
});

test('hasCorpus mira .knowledge/manifest.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hikmcp-know-'));
  try {
    const know = join(dir, '.knowledge');
    assert.equal(hasCorpus(know), false);
    mkdirSync(know, { recursive: true });
    writeFileSync(join(know, 'manifest.json'), '{}');
    assert.equal(hasCorpus(know), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isConfigured: manuales hecho solo si hay corpus', () => {
  const manuales = STEPS.find((s) => s.id === 'manuales');
  assert.equal(isConfigured(manuales, { keys: new Set(), profiles: [], corpus: false }), false);
  assert.equal(isConfigured(manuales, { keys: new Set(), profiles: [], corpus: true }), true);
});

test('formatSize en B/KB/MB/GB', () => {
  assert.equal(formatSize(0), '0 B');
  assert.equal(formatSize(512), '512 B');
  assert.equal(formatSize(2_500), '3 KB');
  assert.equal(formatSize(466_000_000), '466 MB');
  assert.equal(formatSize(1_500_000_000), '1.5 GB');
});

test('dirSizeBytes suma recursivo y 0 si no existe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hikmcp-size-'));
  try {
    assert.equal(dirSizeBytes(join(dir, 'no-existe')), 0);
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'a.bin'), Buffer.alloc(100));
    writeFileSync(join(dir, 'sub', 'b.bin'), Buffer.alloc(50));
    assert.equal(dirSizeBytes(dir), 150);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('maybePrunePdfs: sin doc/ no pregunta nada', async () => {
  let asked = 0;
  const r = await maybePrunePdfs({ docDir: join(tmpdir(), 'no-existe-doc'), ask: async () => { asked++; return 'no'; } });
  assert.equal(r, 'skipped');
  assert.equal(asked, 0);
});

test('maybePrunePdfs: solo un "no" borra; ENTER o "s" conserva', async () => {
  const mk = () => {
    const dir = mkdtempSync(join(tmpdir(), 'hikmcp-pdf-'));
    writeFileSync(join(dir, 'x.pdf'), Buffer.alloc(10));
    return dir;
  };
  let dir = mk();
  assert.equal(await maybePrunePdfs({ docDir: dir, ask: async () => '' }), 'kept');
  assert.ok(existsSync(join(dir, 'x.pdf')), 'ENTER conserva');
  assert.equal(await maybePrunePdfs({ docDir: dir, ask: async () => 's' }), 'kept');
  assert.ok(existsSync(join(dir, 'x.pdf')), '"s" conserva');
  assert.equal(await maybePrunePdfs({ docDir: dir, ask: async () => 'no' }), 'deleted');
  assert.ok(!existsSync(dir), '"no" borra doc/ entero');
});
