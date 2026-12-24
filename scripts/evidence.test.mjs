import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectSecrets, createEvidence, findBrowser, loadBrand, redactText, renderEvidenceHtml, tailAudit } from './evidence.mjs';

let dir = '';
const temp = () => {
  dir = mkdtempSync(join(tmpdir(), 'hikmcp-evidence-'));
  return dir;
};

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

describe('evidence: redaccion', () => {
  it('sustituye el valor exacto y su forma escapada en JSON', () => {
    const secret = 'Clave "rara" 123';
    const input = JSON.stringify({ a: secret, b: 'prefijo ' + secret });
    const out = redactText(input, [secret]);
    assert.ok(!out.text.includes('Clave'));
    assert.ok(out.text.includes('[REDACTED]'));
    assert.ok(out.count >= 2);
  });

  it('lee solo valores de claves sensibles de .env y devices', () => {
    const root = temp();
    writeFileSync(join(root, '.env'), 'HIKDEVICE_PROFILES=acs1\nHIKCENTRAL_APPSECRET=AppSecret-999\nHIKCENTRAL_HOST=10.0.0.5\n');
    mkdirSync(join(root, 'secrets', 'devices'), { recursive: true });
    writeFileSync(join(root, 'secrets', 'devices', 'acs1.env'), 'HIKDEVICE_USER=admin\nHIKDEVICE_PASS=Pass-123\nHIKDEVICE_HOST=10.0.0.6\n');
    const values = collectSecrets(root, {});
    assert.ok(values.includes('AppSecret-999'));
    assert.ok(values.includes('Pass-123'));
    assert.ok(!values.includes('admin'));
    assert.ok(!values.includes('10.0.0.6'));
  });
});

describe('evidence: audit', () => {
  it('conserva solo campos seguros y descarta args', () => {
    const root = temp();
    const file = join(root, 'audit.jsonl');
    writeFileSync(file, [
      JSON.stringify({
        ts: 't1', tool: 'hc_door_control', ok: true, ms: 12,
        args: { password: 'NO' }, decision: 'allow',
        operator: 'ana', session: 'ses-1', approval_by: 'beto', approval_reason: 'mantenimiento',
      }),
      JSON.stringify({ ts: 't2', tool: 'hd_isapi_call', ok: false, error: 'boom', args: { pass: 'NO' } }),
      'not json',
    ].join('\n'));
    const out = tailAudit(file, 10);
    assert.equal(out.lines.length, 2);
    assert.equal(out.dropped, 1);
    assert.ok(!JSON.stringify(out).includes('NO'));
    assert.equal(out.lines[0].decision, 'allow');
    assert.equal(out.lines[0].operator, 'ana');
    assert.equal(out.lines[0].session, 'ses-1');
    assert.equal(out.lines[0].approval_by, 'beto');
    assert.equal(out.lines[0].approval_reason, 'mantenimiento');
    assert.equal(out.lines[1].error, 'boom');
  });
});

describe('evidence: bundle', () => {
  it('escribe inventario, audit y README sin secretos', async () => {
    const root = temp();
    const devices = join(root, 'secrets', 'devices');
    mkdirSync(devices, { recursive: true });
    writeFileSync(join(devices, 'acs1.env'), 'HIKDEVICE_HOST=10.0.0.6\nHIKDEVICE_USER=admin\nHIKDEVICE_PASS=SuperSecreta-123\nHIKDEVICE_SITE=Matriz\n');
    const audit = join(root, 'audit.jsonl');
    writeFileSync(audit, `${JSON.stringify({ ts: 't', tool: 'hc_doctor', ok: true, args: { pass: 'SuperSecreta-123' } })}\n`);
    const result = await createEvidence({
      root,
      outBase: join(root, 'out'),
      env: {},
      doctor: false,
      auditFile: audit,
      devicesDir: devices,
      zip: false,
      now: new Date('2026-01-02T03:04:05Z'),
    });
    assert.ok(result.dir.startsWith(join(root, 'out')));
    const readme = readFileSync(join(result.dir, 'README.md'), 'utf8');
    const inventory = readFileSync(join(result.dir, 'inventory.json'), 'utf8');
    const tail = readFileSync(join(result.dir, 'audit', 'tail.jsonl'), 'utf8');
    assert.ok(!readme.includes('SuperSecreta-123'));
    assert.ok(!inventory.includes('SuperSecreta-123'));
    assert.ok(!tail.includes('SuperSecreta-123'));
    assert.ok(!tail.includes('args'));
    assert.ok(readme.includes('Evidencia HikMCP'));
    assert.ok(readme.includes('No disponible'));
    assert.ok(result.manifest.files.some((f) => f.path === 'inventory.json'));
  });
});

describe('evidence: marca e informe', () => {
  it('carga marca, incrusta el logo y escapa el HTML', () => {
    const root = temp();
    writeFileSync(join(root, 'logo.png'), 'PNG-minimo');
    const file = join(root, 'marca.json');
    writeFileSync(file, JSON.stringify({
      company: 'Integradora <script>',
      tagline: 'Soporte Hikvision',
      logo: 'logo.png',
      color: '#123ABC',
      footer: 'Confidencial',
    }));
    const loaded = loadBrand(file);
    assert.equal(loaded.brand.company, 'Integradora <script>');
    assert.equal(loaded.brand.color, '#123ABC');
    assert.ok(loaded.brand.logo.startsWith('data:image/png;base64,'));
    assert.deepEqual(loaded.warnings, []);

    const html = renderEvidenceHtml({
      info: { generated_at: '2026-01-02T03:04:05Z', hostname: 'pc', commit: 'abc', node: 'v22' },
      brand: loaded.brand,
      inventory: {
        totals: { sites: 1, devices: 1, with_site: 1, without_site: 0, without_pass: 0, stale_credentials: 0 },
        sites: [{ label: 'Matriz', count: 1, devices: [{ alias: 'acs1', label: 'Puerta', kind: 'acs', host: '10.0.0.6', model: null, has_pass: true, rotation: null }] }],
        warnings: [],
      },
    });
    assert.ok(html.includes('Integradora &lt;script&gt;'));
    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('data:image/png;base64,'));
    assert.ok(html.includes('--brand:#123ABC'));
    assert.ok(html.includes('Confidencial'));
    assert.ok(html.includes('Matriz'));
  });

  it('rechaza el logo SVG y pide PNG, JPEG o WebP', () => {
    const root = temp();
    writeFileSync(join(root, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const file = join(root, 'marca.json');
    writeFileSync(file, JSON.stringify({ company: 'X', logo: 'logo.svg' }));
    const loaded = loadBrand(file);
    assert.equal(loaded.brand.logo, null);
    assert.equal(loaded.warnings.length, 1);
    assert.match(loaded.warnings[0], /PNG.*JPEG.*WebP/);
  });

  it('avisa de color y logo invalidos sin romper la marca', () => {
    const root = temp();
    const file = join(root, 'marca.json');
    writeFileSync(file, JSON.stringify({ company: 'X', color: 'azul', logo: 'nope.png' }));
    const loaded = loadBrand(file);
    assert.equal(loaded.brand.color, '#0b5cad');
    assert.equal(loaded.brand.logo, null);
    assert.equal(loaded.warnings.length, 2);
    assert.throws(() => loadBrand(join(root, 'no-existe.json')), /No existe/);
  });

  it('genera informe.html en el bundle sin secretos y lo lista en el manifest', async () => {
    const root = temp();
    const devices = join(root, 'secrets', 'devices');
    mkdirSync(devices, { recursive: true });
    writeFileSync(join(devices, 'acs1.env'), 'HIKDEVICE_HOST=10.0.0.6\nHIKDEVICE_USER=admin\nHIKDEVICE_PASS=SuperSecreta-123\nHIKDEVICE_SITE=Matriz\n');
    const brandFile = join(root, 'marca.json');
    writeFileSync(brandFile, JSON.stringify({ company: 'Mi Integradora', color: '#0b5cad', footer: 'Confidencial' }));
    const result = await createEvidence({
      root,
      outBase: join(root, 'out'),
      env: {},
      doctor: false,
      auditFile: null,
      devicesDir: devices,
      brandFile,
      zip: false,
      now: new Date('2026-01-02T03:04:05Z'),
    });
    const html = readFileSync(join(result.dir, 'informe.html'), 'utf8');
    assert.ok(html.includes('Mi Integradora'));
    assert.ok(html.includes('Matriz'));
    assert.ok(html.includes('Confidencial'));
    assert.ok(!html.includes('SuperSecreta-123'));
    assert.ok(result.manifest.files.some((f) => f.path === 'informe.html'));
    assert.ok(readFileSync(join(result.dir, 'README.md'), 'utf8').includes('Mi Integradora'));
  });

  it('busca el navegador por entorno y no inventa uno ausente', () => {
    assert.equal(findBrowser({ env: { HIKMCP_BROWSER: 'C:\\edge.exe' } }), 'C:\\edge.exe');
    assert.equal(findBrowser({ env: {}, platformName: 'win32', exists: () => false }), null);
  });
});
