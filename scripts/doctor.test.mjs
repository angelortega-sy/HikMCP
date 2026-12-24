import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';

const SOLO_LECTURA = 'HD_READONLY';
const ESCRITURA = 'HD_READWRITE';

test('el doctor respeta HIKDEVICE_READONLY=on', () => {
  const r = spawnSync(process.execPath, ['scripts/doctor.mjs'], {
    encoding: 'utf8',
    env: { ...process.env, HIKDEVICE_HOST: '192.0.2.10', HIKDEVICE_USER: 'u', HIKDEVICE_PASS: 'zzz-no-secret-zzz', HIKDEVICE_READONLY: 'on' },
  });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  assert.ok(out.includes(SOLO_LECTURA), `el doctor no imprime ${SOLO_LECTURA}; salida: ${out.slice(0, 2000)}`);
  assert.ok(!out.includes(ESCRITURA), `el doctor imprime ${ESCRITURA} con HIKDEVICE_READONLY=on`);
});
