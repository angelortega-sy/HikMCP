import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildInventory, normalizeProbe, probeInventory, renderInventory, renderRotation } from './inventory.mjs';

let dir = '';
const make = (files) => {
  dir = mkdtempSync(join(tmpdir(), 'hikmcp-inv-'));
  const devices = join(dir, 'secrets', 'devices');
  mkdirSync(devices, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(devices, name), body);
  return { root: dir, dir: devices };
};

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

describe('inventory', () => {
  it('agrupa por sitio y no devuelve contrasenas', () => {
    const paths = make({
      'acs1.env': [
        'HIKDEVICE_HOST=192.168.10.166',
        'HIKDEVICE_USER=admin',
        'HIKDEVICE_PASS=Clave-123',
        'HIKDEVICE_TYPE=acs',
        'HIKDEVICE_SITE=Matriz',
        'HIKDEVICE_LABEL=Puerta principal',
        'HIKDEVICE_TAGS=entrada,acceso',
        'HIKDEVICE_MODEL=DS-K1T341',
      ].join('\n'),
      'cam1.env': 'HOST=192.168.10.50\nUSER=operador\nPASS=Otra-Clave\nTYPE=camera\n',
      'broken.env': 'HIKDEVICE_HOST=192.168.10.70\nHIKDEVICE_USER=admin\nHIKDEVICE_SITE=Matriz\n',
    });
    const inv = buildInventory({ ...paths, now: new Date('2026-01-02T03:04:05Z') });
    assert.equal(inv.totals.devices, 3);
    assert.equal(inv.totals.sites, 2);
    assert.equal(inv.totals.with_site, 2);
    assert.equal(inv.totals.without_site, 1);
    assert.equal(inv.totals.without_pass, 1);
    assert.equal(inv.sites[0].label, 'Matriz');
    assert.equal(inv.sites[0].count, 2);
    assert.equal(inv.sites[1].label, '(sin sitio)');
    assert.equal(inv.devices_dir, 'secrets/devices');

    const acs = inv.sites[0].devices.find((d) => d.alias === 'acs1');
    assert.equal(acs.label, 'Puerta principal');
    assert.equal(acs.kind, 'acs');
    assert.equal(acs.has_pass, true);
    assert.deepEqual(acs.tags, ['entrada', 'acceso']);
    assert.equal(acs.file, 'secrets/devices/acs1.env');

    const json = JSON.stringify(inv);
    assert.ok(!json.includes('Clave-123'));
    assert.ok(!json.includes('Otra-Clave'));
    assert.ok(json.includes('"has_pass":true'));
    assert.ok(inv.warnings.some((w) => w.code === 'SITE_MISSING' && w.aliases.includes('cam1')));
    assert.ok(inv.warnings.some((w) => w.code === 'PASS_MISSING' && w.aliases.includes('broken')));
  });

  it('detecta el mismo host y usuario en dos alias', () => {
    const paths = make({
      'a.env': 'HIKDEVICE_HOST=10.0.0.5\nHIKDEVICE_USER=admin\nHIKDEVICE_PASS=x\n',
      'b.env': 'HIKDEVICE_HOST=10.0.0.5\nHIKDEVICE_USER=admin\nHIKDEVICE_PASS=y\n',
    });
    const inv = buildInventory(paths);
    const dup = inv.warnings.find((w) => w.code === 'DUPLICATE_ENDPOINT');
    assert.ok(dup);
    assert.deepEqual(dup.aliases, ['a', 'b']);
  });

  it('renderiza sin secretos y marca los equipos incompletos', () => {
    const paths = make({
      'a.env': 'HIKDEVICE_HOST=10.0.0.5\nHIKDEVICE_USER=admin\nHIKDEVICE_PASS=secreto\nHIKDEVICE_SITE=Matriz\n',
      'b.env': 'HIKDEVICE_HOST=10.0.0.6\nHIKDEVICE_USER=admin\n',
    });
    const text = renderInventory(buildInventory(paths));
    assert.ok(text.includes('Inventario HikMCP'));
    assert.ok(text.includes('Matriz (1)'));
    assert.ok(text.includes('SIN PASS'));
    assert.ok(text.includes('2 equipo(s) en 2 sitio(s)'));
    assert.ok(!text.includes('secreto'));
  });

  it('no falla si todavia no hay directorio de equipos', () => {
    const root = mkdtempSync(join(tmpdir(), 'hikmcp-inv-empty-'));
    dir = root;
    const inv = buildInventory({ root, dir: join(root, 'secrets', 'devices') });
    assert.equal(inv.totals.devices, 0);
    assert.ok(inv.warnings.some((w) => w.code === 'DEVICES_DIR_MISSING'));
    assert.ok(renderInventory(inv).includes('No hay equipos'));
  });
});

describe('inventory --probe', () => {
  const info = { ok: true, data: { deviceName: 'NVR principal', model: 'DS-7616NI', serialNumber: 'SN-1', firmwareVersion: 'V4.90', macAddress: 'aa:bb' } };
  const channels = {
    ok: true,
    data: {
      InputProxyChannel: [
        { id: 1, sourceInputPortDescriptor: { ipAddress: '10.0.0.9', managePortNo: 8000, password: 'CameraSecret' }, deviceModel: 'DS-2CD', serialNumber: 'CAM-1' },
      ],
    },
  };
  const status = { ok: true, data: { total: 1, online: 1, offline: 0, unknown: 0, channels: [{ id: 1, state: 'online', detect: 'ok' }] } };

  it('normaliza equipo y canales sin secretos', () => {
    const p = normalizeProbe({ info, channels, status });
    assert.equal(p.ok, true);
    assert.equal(p.device.model, 'DS-7616NI');
    assert.equal(p.device.serial, 'SN-1');
    assert.equal(p.counts.online, 1);
    assert.equal(p.channels[0].ip, '10.0.0.9');
    assert.equal(p.channels[0].model, 'DS-2CD');
    assert.equal(p.channels[0].state, 'online');
    assert.ok(!JSON.stringify(p).includes('CameraSecret'));
  });

  it('marca probe fallido y parcial sin tumbar el inventario', async () => {
    const paths = make({
      'a.env': 'HIKDEVICE_HOST=10.0.0.5\nHIKDEVICE_USER=admin\nHIKDEVICE_PASS=x\nHIKDEVICE_SITE=Matriz\n',
      'b.env': 'HIKDEVICE_HOST=10.0.0.6\nHIKDEVICE_USER=admin\nHIKDEVICE_PASS=y\nHIKDEVICE_SITE=Matriz\n',
    });
    const inv = buildInventory(paths);
    const fake = async ({ calls }) => ({
      ok: true,
      results: calls.map((c) => {
        if (c.alias === 'a') {
          if (c.name === 'hd_device_info') return info;
          if (c.name === 'hd_input_channels') return channels;
          return status;
        }
        return { ok: false, error: '400 not supported' };
      }),
    });
    await probeInventory(inv, { call: fake });
    const a = inv.sites[0].devices.find((d) => d.alias === 'a');
    const b = inv.sites[0].devices.find((d) => d.alias === 'b');
    assert.equal(a.probe.ok, true);
    assert.equal(b.probe.ok, false);
    assert.ok(inv.warnings.some((w) => w.code === 'PROBE_FAILED' && w.aliases.includes('b')));
    assert.ok(!JSON.stringify(inv).includes('CameraSecret'));
    const text = renderInventory(inv);
    assert.ok(text.includes('DS-7616NI'));
    assert.ok(text.includes('1/1 canales'));
    assert.ok(text.includes('canal 1: online'));
    assert.ok(text.includes('probe: deviceInfo: 400 not supported'));
  });

  it('un ACS sin canales de grabador no genera un aviso de probe parcial', async () => {
    const paths = make({
      'acs.env': 'HIKDEVICE_HOST=10.0.0.7\nHIKDEVICE_USER=admin\nHIKDEVICE_PASS=x\nHIKDEVICE_TYPE=acs\nHIKDEVICE_SITE=Matriz\n',
    });
    const inv = buildInventory(paths);
    const fake = async ({ calls }) => ({
      ok: true,
      results: calls.map((c) => (c.name === 'hd_device_info' ? info : { ok: false, error: '404 Invalid Operation' })),
    });
    await probeInventory(inv, { call: fake });
    const acs = inv.sites[0].devices[0];
    assert.equal(acs.probe.ok, true);
    assert.match(acs.probe.error, /404 Invalid Operation/);
    assert.match(acs.probe.note, /no aplicables/);
    assert.ok(!inv.warnings.some((w) => w.code === 'PROBE_PARTIAL' || w.code === 'PROBE_FAILED'));
  });

  it('marca credenciales vencidas sin leer ni imprimir la contrasena', () => {
    const paths = make({
      'nvr1.env': 'HIKDEVICE_HOST=10.0.0.5\nHIKDEVICE_USER=admin\nHIKDEVICE_PASS=Clave-Vieja\nHIKDEVICE_SITE=Matriz\n',
    });
    const file = join(paths.dir, 'nvr1.env');
    const old = new Date('2024-12-01T00:00:00Z');
    utimesSync(file, old, old);
    const stateFile = join(dir, 'state.json');
    writeFileSync(stateFile, JSON.stringify({ version: 1, devices: { nvr1: { last_verified_at: '2025-01-02T00:00:00Z' } } }));

    const inv = buildInventory({ ...paths, now: new Date('2026-06-01T00:00:00Z'), stateFile });
    const dev = inv.sites[0].devices[0];
    assert.equal(dev.rotation.state, 'overdue');
    assert.equal(dev.rotation.stale, true);
    assert.equal(dev.rotation.age_days, 547);
    assert.equal(inv.totals.stale_credentials, 1);
    const warning = inv.warnings.find((w) => w.code === 'CREDENTIAL_STALE');
    assert.ok(warning);
    assert.match(warning.message, /pnpm inventory --rotate nvr1/);
    const text = renderInventory(inv);
    assert.match(text, /ROTAR/);
    assert.ok(!JSON.stringify(inv).includes('Clave-Vieja'));
    assert.ok(!text.includes('Clave-Vieja'));

    const rotationText = renderRotation({
      max_age_days: 180,
      rows: [{ alias: 'nvr1', kind: 'device', age_days: 547, last_verified_at: '2025-01-02T00:00:00.000Z', state: 'overdue' }],
    });
    assert.match(rotationText, /VENCIDA/);
    assert.match(rotationText, /pnpm inventory --rotate/);
  });
});
