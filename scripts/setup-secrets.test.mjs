import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cooldownFor, deleteDeviceFile, normalizeKind, parseEnvText, rotationInfo, rotationReport, saveDeviceFile, stripMovedKeys, syncDeviceProfiles, updateEnvFile, writeSecure, readBody, tokenFromRequest, assertTestAllowed, recordTest, testMeta, productMeta, recordProductTest, bumpPanelAttempt, resetPanelAttempts } from './setup-secrets.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'hikmcp-secrets-'));

describe('setup-secrets: escritura de archivos', () => {
  it('updateEnvFile reemplaza solo las claves indicadas y conserva el resto', async () => {
    const cwd = dir();
    const file = join(cwd, 'hikcentral.env');
    writeFileSync(file, '# previo\nHIKCENTRAL_HOST=viejohost\nOTRA=1\n');
    await updateEnvFile(file, { HIKCENTRAL_HOST: 'nuevohost', HIKCENTRAL_APPKEY: 'k' }, 't');
    const text = readFileSync(file, 'utf-8');
    assert.match(text, /HIKCENTRAL_HOST=nuevohost/);
    assert.match(text, /OTRA=1/);
    assert.match(text, /HIKCENTRAL_APPKEY=k/);
    assert.doesNotMatch(text, /viejohost/);
  });

  it('stripMovedKeys borra las claves movidas y no toca nada mas', async () => {
    const cwd = dir();
    const root = join(cwd, '.env');
    writeFileSync(root, 'HIKCENTRAL_HOST=h\nHIKDEVICE_HOST=d\n');
    assert.equal(await stripMovedKeys(root, join(cwd, 'otro.env'), ['HIKCENTRAL_HOST']), true);
    assert.equal(readFileSync(root, 'utf-8'), 'HIKDEVICE_HOST=d\n');
    assert.equal(await stripMovedKeys(root, join(cwd, 'otro.env'), ['HIKCENTRAL_HOST']), false);
    assert.equal(await stripMovedKeys(root, root, ['HIKDEVICE_HOST']), false);
  });

  it('parseEnvText y normalizeKind toleran el formato de terminal', () => {
    assert.deepEqual(parseEnvText('A=1\nexport B=2 # x\n# c\n\nD=v=v'), { A: '1', B: '2', D: 'v=v' });
    assert.equal(normalizeKind('ACS'), 'acs');
    assert.equal(normalizeKind('raro'), 'nvr');
  });

  it('saveDeviceFile guarda y borra el sitio sin perder claves extra', async () => {
    const cwd = dir();
    const file = join(cwd, 'nvr1.env');
    writeFileSync(file, 'HIKDEVICE_AUTH=session\nHIKDEVICE_SITE=Viejo\n');
    await saveDeviceFile(cwd, 'nvr1', { host: 'h', user: 'admin', pass: 'p', kind: 'nvr', site: 'Matriz' });
    let env = parseEnvText(readFileSync(file, 'utf-8'));
    assert.equal(env.HIKDEVICE_SITE, 'Matriz');
    assert.equal(env.HIKDEVICE_AUTH, 'session');
    assert.equal(env.HIKDEVICE_HOST, 'h');

    await saveDeviceFile(cwd, 'nvr1', { host: 'h', user: 'admin', pass: 'p', kind: 'nvr', site: '' });
    env = parseEnvText(readFileSync(file, 'utf-8'));
    assert.equal(env.HIKDEVICE_SITE, undefined);
    assert.equal(env.HIKDEVICE_AUTH, 'session');
  });

  it('deleteDeviceFile borra el archivo y valida el alias', async () => {
    const cwd = dir();
    await saveDeviceFile(cwd, 'nvr1', { host: 'h', user: 'admin', pass: 'p', kind: 'nvr' });
    assert.equal(existsSync(join(cwd, 'nvr1.env')), true);
    assert.equal(deleteDeviceFile(cwd, 'nvr1'), true);
    assert.equal(existsSync(join(cwd, 'nvr1.env')), false);
    assert.equal(deleteDeviceFile(cwd, 'nvr1'), false);
    assert.throws(() => deleteDeviceFile(cwd, '../otro'), /Alias invalido/);
  });

  it('syncDeviceProfiles mantiene la lista del .env alineada con los archivos', async () => {
    const cwd = dir();
    const devices = join(cwd, 'devices');
    const root = join(cwd, '.env');
    mkdirSync(devices);
    writeFileSync(root, 'OTRA=1\nHIKDEVICE_PROFILES=viejo,borrado\n');
    const save = (alias) => saveDeviceFile(devices, alias, { host: 'h', user: 'admin', pass: 'p', kind: 'nvr' });

    await save('zeta');
    await save('alfa');
    assert.deepEqual(await syncDeviceProfiles(devices, root), ['alfa', 'zeta']);
    let text = readFileSync(root, 'utf-8');
    assert.match(text, /HIKDEVICE_PROFILES=alfa,zeta/);
    assert.match(text, /OTRA=1/);
    assert.doesNotMatch(text, /viejo|borrado/);

    deleteDeviceFile(devices, 'alfa');
    deleteDeviceFile(devices, 'zeta');
    assert.deepEqual(await syncDeviceProfiles(devices, root), []);
    text = readFileSync(root, 'utf-8');
    assert.doesNotMatch(text, /HIKDEVICE_PROFILES/);
    assert.match(text, /OTRA=1/);
  });

  it('cooldownFor crece tras fallos repetidos y no bloquea los dos primeros', () => {
    assert.equal(cooldownFor(0), 0);
    assert.equal(cooldownFor(1), 0);
    assert.equal(cooldownFor(2), 0);
    assert.equal(cooldownFor(3), 60_000);
    assert.equal(cooldownFor(4), 5 * 60_000);
    assert.equal(cooldownFor(5), 15 * 60_000);
    assert.equal(cooldownFor(99), 15 * 60_000);
  });

  it('writeSecure avisa y sigue si securePath no esta disponible (sin build)', async () => {
    const cwd = dir();
    const file = join(cwd, 'prueba.env');
    const errors = [];
    const orig = console.error;
    console.error = (...a) => { errors.push(a.join(' ')); };
    try {
      const r = await writeSecure(file, 'A=1\n', { securePath: async () => { throw new Error('sin dist'); } });
      assert.equal(r, file);
      assert.ok(existsSync(file));
      assert.equal(errors.length, 1);
    } finally {
      console.error = orig;
    }
    assert.ok(true);
  });
});

describe('setup-secrets: rotacion', () => {
  const day = 86_400_000;
  const now = Date.parse('2026-06-01T00:00:00Z');
  const verified = (days) => ({ last_verified_at: new Date(now - days * day).toISOString() });

  it('rotationInfo separa ok, pronto, vencida, sin verificar y error', () => {
    assert.equal(rotationInfo({ mtimeMs: now - 10 * day, meta: verified(5), now, maxAgeDays: 180 }).state, 'ok');
    assert.equal(rotationInfo({ mtimeMs: now - 150 * day, meta: verified(5), now, maxAgeDays: 180 }).state, 'due');
    const old = rotationInfo({ mtimeMs: now - 200 * day, meta: verified(4), now, maxAgeDays: 180 });
    assert.equal(old.state, 'overdue');
    assert.equal(old.stale, true);
    assert.equal(old.attention, true);
    assert.equal(rotationInfo({ mtimeMs: now - 5 * day, meta: null, now, maxAgeDays: 180 }).state, 'unverified');
    assert.equal(rotationInfo({ mtimeMs: now - 5 * day, meta: { last_error: 'x' }, now, maxAgeDays: 180 }).state, 'error');
    assert.equal(rotationInfo({ mtimeMs: null, meta: null, now, maxAgeDays: 180 }).state, 'unknown');
  });

  it('rotationReport lee mtime y estado sin tocar la contrasena', () => {
    const cwd = dir();
    const devices = join(cwd, 'devices');
    mkdirSync(devices);
    const file = join(devices, 'nvr1.env');
    writeFileSync(file, 'HIKDEVICE_PASS=super-secreta\nHIKDEVICE_HOST=10.0.0.5\n');
    const old = new Date('2024-12-01T00:00:00Z');
    utimesSync(file, old, old);
    const stateFile = join(cwd, 'state.json');
    writeFileSync(stateFile, JSON.stringify({ version: 1, devices: { nvr1: { last_verified_at: '2025-01-02T00:00:00Z' } } }));
    writeFileSync(join(cwd, 'secrets.env'), 'HIKDEVICE_PASS=otra\n');

    const report = rotationReport({
      dir: devices, root: cwd, now, stateFile, maxAgeDays: 180, includeProducts: false,
    });
    assert.equal(report.rows.length, 1);
    assert.equal(report.rows[0].alias, 'nvr1');
    assert.equal(report.rows[0].kind, 'device');
    assert.equal(report.rows[0].stale, true);
    assert.equal(report.rows[0].last_verified_at, '2025-01-02T00:00:00Z');
    assert.doesNotMatch(JSON.stringify(report), /super-secreta|otra/);
  });
});

describe('setup-secrets: espera, cuerpo, token y tope global (Tarea 8)', () => {
  it('la espera aplica tambien a alias nuevos sin fichero', async () => {
    const alias = 't8-nuevo-sin-fichero';
    await recordTest(alias, true, '');
    await recordTest(alias, false, 'x');
    await recordTest(alias, false, 'x');
    await recordTest(alias, false, 'x');
    try {
      assertTestAllowed(alias, testMeta(alias));
      assert.fail('deberia lanzar por cooldown');
    } catch (error) {
      assert.ok(Number.isFinite(error.cooldown_ms), 'el error trae cooldown_ms');
    } finally {
      await recordTest(alias, true, '');
    }
  });

  it('la espera aplica a productos', async () => {
    await recordProductTest('hpp', true, '');
    await recordProductTest('hpp', false, 'x');
    await recordProductTest('hpp', false, 'x');
    await recordProductTest('hpp', false, 'x');
    try {
      assertTestAllowed('hpp', productMeta('hpp'));
      assert.fail('deberia lanzar por cooldown');
    } catch (error) {
      assert.ok(Number.isFinite(error.cooldown_ms), 'el error trae cooldown_ms');
    } finally {
      await recordProductTest('hpp', true, '');
    }
  });

  it('readBody rechaza mas de 64 KB y destruye el socket', async () => {
    const { EventEmitter } = await import('node:events');
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = function () { this.destroyed = true; };
    req.headers = {};
    req.method = 'POST';
    const pending = readBody(req);
    req.emit('data', Buffer.alloc(65 * 1024, 'a'));
    const out = await pending;
    assert.equal(out, null);
    assert.equal(req.destroyed, true);
  });

  it('tokenFromRequest prefiere la cabecera y solo acepta ?t= en GET /', () => {
    const conQuery = new URL('http://127.0.0.1/api/test?t=QUERY');
    assert.equal(
      tokenFromRequest({ headers: { 'x-hikmcp-token': 'HEAD' }, method: 'POST' }, conQuery),
      'HEAD',
    );
    assert.equal(
      tokenFromRequest({ headers: {}, method: 'POST' }, conQuery),
      null,
    );
    assert.equal(
      tokenFromRequest({ headers: {}, method: 'GET' }, new URL('http://127.0.0.1/?t=ABC')),
      'ABC',
    );
    assert.equal(
      tokenFromRequest({ headers: {}, method: 'GET' }, new URL('http://127.0.0.1/index.html?t=ABC')),
      'ABC',
    );
    assert.equal(
      tokenFromRequest({ headers: {}, method: 'GET' }, conQuery),
      null,
    );
  });

  it('el tope global del panel es 30 intentos', () => {
    resetPanelAttempts();
    for (let i = 0; i < 30; i++) assert.equal(bumpPanelAttempt(), true);
    assert.equal(bumpPanelAttempt(), false);
    resetPanelAttempts();
  });

  it('baseHeaders mantiene referrer-policy y cache-control', () => {
    const src = readFileSync(join(import.meta.dirname, 'setup-secrets.mjs'), 'utf-8');
    assert.match(src, /referrer-policy.*no-referrer/);
    assert.match(src, /cache-control.*no-store/);
  });
});
