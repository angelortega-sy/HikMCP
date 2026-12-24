import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALERT_SCHEMA_VERSION,
  alertFingerprint,
  alertPayload,
  applyBaseline,
  buildAlerts,
  clearBaseline,
  deliverWebhook,
  diffSnapshots,
  emptyBaseline,
  filterAlerts,
  flushWebhookOutbox,
  formatWebhookBody,
  groupSites,
  loadLatest,
  loadPrevious,
  markBaseline,
  NO_SITE,
  parseChannelList,
  queueWebhook,
  readAlertState,
  readBaseline,
  readDeviceSites,
  readOutbox,
  renderAlertWrapper,
  renderDiff,
  renderHealth,
  renderReportCsv,
  renderReportHtml,
  reportRows,
  saveDiff,
  saveSnapshot,
  scheduleCommand,
  scheduleInstall,
  siteStatus,
  stripSecrets,
  summarizeSnapshot,
  webhookFormat,
  writeAlertEnv,
  writeAlertState,
  writeBaseline,
} from './health.mjs';

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

const base = (over = {}) => ({
  schema: 1,
  generated_at: '2026-01-01T00:00:00.000Z',
  host: 'test',
  commit: 'abc1234',
  site: {
    ok: true,
    data: {
      status: 'ok',
      cameras: { total: 2, online: 2, offline: 0, offline_cameras: [] },
      recorders: { total: 1, online: 1, offline: 0 },
      findings: [],
    },
  },
  fleet: {
    ok: true,
    data: { fleet: 'ok', devices_total: 1, ok: 1, warning: 0, critical: 0, unreachable: 0, devices: [{ alias: 'nvr', status: 'ok' }] },
  },
  ...over,
});

describe('stripSecrets', () => {
  it('elimina claves sensibles en cualquier nivel', () => {
    const clean = stripSecrets({ host: '10.0.0.5', pass: 'x', nested: { token: 'y', user: 'admin' } });
    assert.deepEqual(clean, { host: '10.0.0.5', nested: { user: 'admin' } });
    assert.ok(!JSON.stringify(clean).includes('x'));
  });
  it('tapa cookies, sesiones y credenciales de la nube en el bundle de salud', () => {
    const clean2 = stripSecrets({ authentication: 'a', validatecode: 'v', verifycoderef: 'r', session: 's', sid: 'x', APP_KEY: 'k', host: 'h' });
    assert.deepEqual(clean2, { host: 'h' });
  });
});

describe('summarizeSnapshot', () => {
  it('resume site y flota sin tocar los datos crudos', () => {
    const s = summarizeSnapshot(base());
    assert.equal(s.site.status, 'ok');
    assert.equal(s.site.cameras.online, 2);
    assert.equal(s.fleet.status, 'ok');
    assert.equal(s.fleet.devices_total, 1);
  });

  it('reporta el error de una seccion caida', () => {
    const s = summarizeSnapshot({ site: { ok: false, error: 'sin credenciales' }, fleet: { ok: false, error: 'sin perfiles' } });
    assert.equal(s.site.error, 'sin credenciales');
    assert.equal(s.fleet.error, 'sin perfiles');
  });
});

describe('diffSnapshots', () => {
  it('detecta camaras nuevas offline, cambios de flota y hallazgos', () => {
    const prev = base();
    const next = base({
      generated_at: '2026-01-02T00:00:00.000Z',
      site: {
        ok: true,
        data: {
          status: 'warning',
          cameras: { total: 2, online: 1, offline: 1, offline_cameras: [{ cameraIndexCode: 'cam1', cameraName: 'Puerta' }] },
          recorders: { total: 1, online: 1, offline: 0 },
          findings: [{ code: 'CAM_OFFLINE', severity: 'warning' }],
        },
      },
      fleet: {
        ok: true,
        data: {
          fleet: 'critical',
          devices_total: 2,
          ok: 1,
          warning: 0,
          critical: 1,
          unreachable: 0,
          devices: [{ alias: 'nvr', status: 'critical' }, { alias: 'acs1', status: 'ok' }],
        },
      },
    });
    const d = diffSnapshots(prev, next);
    assert.equal(d.site.from, 'ok');
    assert.equal(d.site.to, 'warning');
    assert.equal(d.fleet.from, 'ok');
    assert.equal(d.fleet.to, 'critical');
    assert.deepEqual(d.cameras.newly_offline.map((c) => c.id), ['cam1']);
    assert.ok(d.devices.some((x) => x.alias === 'nvr' && x.change === 'changed' && x.to === 'critical'));
    assert.ok(d.devices.some((x) => x.alias === 'acs1' && x.change === 'added'));
    assert.ok(d.findings.new.includes('CAM_OFFLINE'));
    assert.ok(d.findings.new.includes('nvr:critical'));
    const text = renderDiff(d);
    assert.ok(text.includes('Puerta'));
    assert.ok(text.includes('CAM_OFFLINE'));
  });

  it('no inventa cambios cuando la foto es igual', () => {
    const d = diffSnapshots(base(), base());
    assert.deepEqual(d.cameras.newly_offline, []);
    assert.deepEqual(d.devices, []);
    assert.deepEqual(d.findings.new, []);
    assert.ok(renderDiff(d).includes('Sin cambios'));
  });
});

const withChannels = (ids) => base({
  channels: {
    nvr: {
      ok: true,
      data: { channels: ids.map((id) => ({ id: String(id), state: 'offline' })) },
    },
  },
});

describe('baseline de canales', () => {
  it('parsea ids y rangos, sin duplicados', () => {
    assert.deepEqual(parseChannelList('1,3-5,5'), ['1', '3', '4', '5']);
    assert.throws(() => parseChannelList('1,x'), /Canal invalido/);
  });

  it('marca los canales esperados y separa esperados de inesperados', () => {
    const snap = withChannels([1, 2, 3]);
    const baseline = markBaseline(emptyBaseline(), 'nvr', ['1', '2', '3'], {
      note: 'Sin camaras conectadas',
      now: new Date('2026-01-01T00:00:00Z'),
    });
    const out = applyBaseline(snap, baseline);
    assert.equal(out.channels_summary.expected_offline, 3);
    assert.equal(out.channels_summary.unexpected_offline, 0);
    assert.equal(out.fleet.data.devices[0].channel_counts.expected_offline, 3);
    assert.equal(out.fleet.data.devices[0].channels[0].note, 'Sin camaras conectadas');
  });

  it('sin baseline, todos los canales offline son inesperados', () => {
    const out = applyBaseline(withChannels([1, 2, 3]), emptyBaseline());
    assert.equal(out.channels_summary.expected_offline, 0);
    assert.equal(out.channels_summary.unexpected_offline, 3);
  });

  it('persiste y borra el baseline sin secretos', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-baseline-'));
    const baseline = markBaseline(emptyBaseline(), 'nvr', ['1', '2']);
    await writeBaseline(baseline, { dir });
    const back = readBaseline({ dir });
    assert.equal(back.devices.nvr.channels['1'].expected_offline, true);
    const cleared = clearBaseline(back, 'nvr', ['1']);
    assert.equal(cleared.devices.nvr.channels['1'], undefined);
    assert.ok(cleared.devices.nvr.channels['2']);
    const all = clearBaseline(cleared, 'nvr');
    assert.equal(all.devices.nvr, undefined);
  });

  it('el diff marca como inesperado un canal nuevo offline', () => {
    const baseline = markBaseline(emptyBaseline(), 'nvr', Array.from({ length: 15 }, (_, i) => String(i + 1)));
    const prev = applyBaseline(withChannels(Array.from({ length: 15 }, (_, i) => i + 1)), baseline);
    const next = applyBaseline(withChannels(Array.from({ length: 16 }, (_, i) => i + 1)), baseline);
    const d = diffSnapshots(prev, next);
    assert.deepEqual(d.channels.newly_unexpected, [{ alias: 'nvr', id: '16' }]);
  });
});

const chanSnap = (channels) => base({ channels: { nvr: { ok: true, data: { channels } } } });
const offline = (n) => Array.from({ length: n }, (_, i) => ({ id: String(i + 1), state: 'offline' }));

describe('alertas', () => {
  it('la primera foto resume y no inunda con 15 canales', () => {
    const snap = applyBaseline(chanSnap(offline(15)), emptyBaseline());
    const alerts = buildAlerts(null, snap);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].code, 'CHANNELS_UNEXPECTED');
    assert.equal(alerts[0].count, 15);
  });

  it('solo avisa de un canal que pasa a offline sin baseline', () => {
    const baseline = markBaseline(emptyBaseline(), 'nvr', ['1']);
    const prev = applyBaseline(chanSnap([{ id: '1', state: 'offline' }, { id: '2', state: 'online' }]), baseline);
    const next = applyBaseline(chanSnap([{ id: '1', state: 'offline' }, { id: '2', state: 'online' }, { id: '3', state: 'offline' }]), baseline);
    const alerts = buildAlerts(prev, next);
    const channel = alerts.find((a) => a.code === 'CHANNEL_UNEXPECTED');
    assert.ok(channel);
    assert.deepEqual(channel.ids, ['3']);
    assert.ok(!alerts.some((a) => a.code === 'CHANNELS_UNEXPECTED'));
  });

  it('no repite lo que ya estaba igual', () => {
    const baseline = markBaseline(emptyBaseline(), 'nvr', ['1']);
    const snap = applyBaseline(chanSnap([{ id: '1', state: 'offline' }, { id: '3', state: 'offline' }]), baseline);
    assert.deepEqual(buildAlerts(snap, snap), []);
  });

  it('aplica cooldown por huella', () => {
    const a = { severity: 'warning', code: 'TEST', message: 'hola' };
    const fp = alertFingerprint(a);
    const r = filterAlerts([a], { last: { [fp]: 1000 } }, { now: 2000, cooldownMs: 5000 });
    assert.equal(r.send.length, 0);
    assert.equal(r.skipped.length, 1);
    const later = filterAlerts([a], { last: { [fp]: 1000 } }, { now: 9000, cooldownMs: 5000 });
    assert.equal(later.send.length, 1);
  });

  it('el payload es texto sin secretos', () => {
    const snap = applyBaseline(chanSnap(offline(2)), emptyBaseline());
    const payload = alertPayload(buildAlerts(null, snap), snap);
    assert.ok(payload.text.includes('1 alerta(s)'));
    assert.ok(payload.text.includes('2 canal(es)'));
    assert.ok(payload.text.includes('HikMCP'));
    assert.ok(!JSON.stringify(payload).includes('pass'));
  });

  it('persiste el estado de alertas', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-alert-'));
    await writeAlertState({ version: 1, updated_at: null, last: { x: 123 } }, { dir });
    assert.equal(readAlertState({ dir }).last.x, 123);
  });

  it('imprime una programacion sin incrustar el webhook', () => {
    const win = scheduleCommand({ platform: 'win32', time: '07:30', taskName: 'Hik alert', root: 'C:\\repo' });
    assert.match(win.command, /schtasks/);
    assert.match(win.command, /\/ST 07:30/);
    assert.ok(!win.command.includes('webhook'));
    assert.ok(win.command.includes('run-alert.ps1'), 'win32 ejecuta el wrapper, que carga alert.env');
    const cron = scheduleCommand({ platform: 'linux', time: '07:30', root: '/repo' });
    assert.match(cron.command, /^30 7 \* \* \*/);
    assert.ok(cron.command.includes('alert --json'));
  });
  it('schedule install guarda el webhook en alert.env tambien en POSIX', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-sched-'));
    const hd = join(dir, 'health');
    await scheduleInstall({ action: 'install', time: '08:00', taskName: 't', dir: hd, webhook: 'https://hooks.example/x' }, { platform: 'linux' });
    assert.equal(readFileSync(join(hd, 'alert.env'), 'utf8'), 'HIKMCP_ALERT_WEBHOOK=https://hooks.example/x\n');
  });
});

describe('webhook v1 y outbox', () => {
  it('renderAlertWrapper no incrusta el webhook', () => {
    const text = renderAlertWrapper({ node: process.execPath, script: 'scripts/health.mjs', dir: '/tmp/h' });
    assert.ok(!text.includes('https://hooks.example/x'));
    assert.ok(text.includes('alert.env'));
  });
  it('writeAlertEnv escribe la variable en alert.env', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-alertenv-'));
    await writeAlertEnv(dir, 'https://hooks.example/x');
    assert.equal(readFileSync(join(dir, 'alert.env'), 'utf8'), 'HIKMCP_ALERT_WEBHOOK=https://hooks.example/x\n');
  });
  it('scheduleCommand carga alert.env en la rama cron', () => {
    const line = scheduleCommand({ platform: 'linux', time: '09:00', taskName: 'HikMCP', root: '/repo', dir: '/tmp/h' });
    assert.ok(line.command.includes('alert.env'));
    assert.ok(!line.command.includes('https://hooks.example/x'));
  });
  const snap = base({
    device_sites: { nvr: 'Chihuahua' },
    sites: { Chihuahua: { devices: 1, ok: 0, warning: 0, critical: 1, unreachable: 0, unknown: 0 } },
  });
  const alert = { severity: 'critical', code: 'DEVICE_CRITICAL', message: 'nvr caido', alias: 'nvr' };

  it('publica el contrato v1 con sitio, severidad y clave de deduplicacion', () => {
    const payload = alertPayload([alert], snap, { reportUrl: 'https://informe.local/x' });
    assert.equal(payload.schema_version, ALERT_SCHEMA_VERSION);
    assert.match(payload.id, /^evt_[0-9a-f]{12}$/);
    assert.equal(payload.severity, 'critical');
    assert.deepEqual(payload.sites, ['Chihuahua']);
    assert.equal(payload.alerts[0].event, 'DEVICE_CRITICAL');
    assert.equal(payload.alerts[0].site, 'Chihuahua');
    assert.equal(payload.alerts[0].device, 'nvr');
    assert.ok(payload.alerts[0].dedupe_key);
    assert.equal(payload.report_url, 'https://informe.local/x');
    assert.ok(!JSON.stringify(payload).includes('pass'));
  });

  it('el id es estable para la misma transicion', () => {
    assert.equal(alertPayload([alert], snap).id, alertPayload([alert], snap).id);
    assert.notEqual(alertPayload([alert], snap).id, alertPayload([{ ...alert, message: 'otro' }], snap).id);
  });

  it('adapta Slack, Teams y generico sin inventar formato', () => {
    const payload = alertPayload([alert], snap);
    assert.equal(webhookFormat('https://hooks.slack.com/services/x'), 'slack');
    assert.equal(webhookFormat('https://outlook.office.com/webhook/x'), 'teams');
    assert.equal(webhookFormat('https://n8n.local/webhook/x'), 'generic');
    assert.equal(webhookFormat('https://n8n.local/webhook/x', 'teams'), 'teams');
    assert.equal(formatWebhookBody(payload, 'generic'), payload);
    const slack = formatWebhookBody(payload, 'slack');
    assert.ok(slack.blocks.length >= 3);
    assert.ok(slack.text.includes('HikMCP'));
    const teams = formatWebhookBody(payload, 'teams');
    assert.equal(teams.attachments[0].content.type, 'AdaptiveCard');
    assert.ok(JSON.stringify(teams).includes('Chihuahua'));
  });

  it('reintenta un 500 y no reintenta un 400', async () => {
    let calls = 0;
    const retry = await deliverWebhook('https://example.test/hook', { text: 'x' }, {
      fetchFn: async () => ({ ok: ++calls > 1, status: calls > 1 ? 200 : 500 }),
      sleep: async () => {},
    });
    assert.equal(retry.ok, true);
    assert.equal(calls, 2);

    calls = 0;
    const noRetry = await deliverWebhook('https://example.test/hook', { text: 'x' }, {
      fetchFn: async () => { calls += 1; return { ok: false, status: 400 }; },
      sleep: async () => {},
    });
    assert.equal(noRetry.ok, false);
    assert.equal(calls, 1);
  });

  it('guarda el fallo en la cola y lo entrega cuando vence el backoff', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-outbox-'));
    const payload = alertPayload([alert], snap);
    await queueWebhook({
      url: 'https://example.test/hook',
      body: formatWebhookBody(payload, 'generic'),
      payload,
      error: 'HTTP 500',
      now: 1_000,
    }, { dir });
    assert.equal(readOutbox({ dir }).length, 1);

    const tooSoon = await flushWebhookOutbox({ dir, now: 2_000, fetchFn: async () => ({ ok: true, status: 200 }), sleep: async () => {} });
    assert.equal(tooSoon.sent, 0);
    assert.equal(tooSoon.remaining, 1);

    let delivered = 0;
    const later = await flushWebhookOutbox({
      dir,
      now: 1_000 + 5 * 60 * 1000 + 1,
      fetchFn: async () => { delivered += 1; return { ok: true, status: 200 }; },
      sleep: async () => {},
    });
    assert.equal(later.sent, 1);
    assert.equal(delivered, 1);
    assert.equal(readOutbox({ dir }).length, 0);
  });

  it('un fallo del reintento actualiza intentos y backoff sin perder la alerta', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-outbox-'));
    const payload = alertPayload([alert], snap);
    await queueWebhook({ url: 'https://example.test/hook', body: payload, payload, now: 1_000 }, { dir });
    const r = await flushWebhookOutbox({
      dir,
      now: 1_000 + 5 * 60 * 1000 + 1,
      fetchFn: async () => ({ ok: false, status: 500 }),
      sleep: async () => {},
    });
    assert.equal(r.failed, 1);
    const [entry] = readOutbox({ dir });
    assert.equal(entry.attempts, 2);
    assert.ok(Date.parse(entry.next_attempt_at) > 1_000);
  });
});

describe('informe semanal', () => {
  it('lee snapshots recientes y genera CSV/HTML sin secretos', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-report-'));
    const d = join(dir, 'health');
    const now = new Date('2026-01-10T12:00:00Z');
    await saveSnapshot(base({
      generated_at: '2026-01-09T12:00:00.000Z',
      site: {
        ok: true,
        data: {
          status: 'warning',
          cameras: { total: 2, online: 1, offline: 1, offline_cameras: [{ id: 'c1', name: 'Cam 1' }] },
          recorders: { total: 1, online: 1, offline: 0 },
          findings: [],
        },
      },
    }), { dir: d, now: new Date('2026-01-09T12:00:00Z') });
    await saveSnapshot(base({ generated_at: '2026-01-10T12:00:00.000Z' }), { dir: d, now });

    const rows = reportRows({ dir: d, days: 7, now });
    assert.equal(rows.length, 2);
    const csv = renderReportCsv(rows);
    assert.ok(csv.includes('timestamp,site,fleet'));
    assert.ok(!csv.includes('pass'));
    const html = renderReportHtml(rows);
    assert.ok(html.includes('HikMCP'));
    assert.ok(!html.includes('password'));
  });
});

describe('almacenamiento', () => {
  it('guarda snapshots y encuentra el ultimo y el anterior', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-health-'));
    const d = join(dir, 'health');
    await saveSnapshot(base(), { dir: d, now: new Date('2026-01-01T10:00:00Z') });
    const second = base({ generated_at: '2026-01-02T10:00:00.000Z' });
    const saved = await saveSnapshot(second, { dir: d, now: new Date('2026-01-02T10:00:00Z') });
    await saveDiff({ from: 'a', to: 'b', changes: [] }, { dir: d, now: new Date('2026-01-02T10:00:00Z') });
    const latest = loadLatest({ dir: d });
    const previous = loadPrevious({ dir: d });
    assert.equal(latest.snapshot.generated_at, second.generated_at);
    assert.equal(previous.snapshot.generated_at, base().generated_at);
    assert.ok(saved.file.endsWith('health-20260102T100000Z.json'));
    assert.ok(readFileSync(join(d, 'latest.json'), 'utf8').includes('2026-01-02'));
  });

  it('renderiza salud sin secretos', () => {
    const text = renderHealth(base());
    assert.ok(text.includes('Salud HikMCP'));
    assert.ok(text.includes('2/2 camaras online'));
    assert.ok(!text.includes('pass'));
  });
});

describe('sitios', () => {
  it('lee alias -> HIKDEVICE_SITE sin tocar contrasenas', () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-sites-'));
    writeFileSync(join(dir, 'nvr.env'), 'HIKDEVICE_HOST=10.0.0.5\nHIKDEVICE_PASS=super-secreta\nHIKDEVICE_SITE=Chihuahua\n');
    writeFileSync(join(dir, 'acs1.env'), 'HIKDEVICE_HOST=10.0.0.6\nHIKDEVICE_PASS=otra\nHIKDEVICE_SITE=Chihuahua\n');
    writeFileSync(join(dir, 'cam1.env'), 'HIKDEVICE_HOST=10.0.0.7\n');
    const map = readDeviceSites({ devicesDir: dir });
    assert.equal(map.get('nvr'), 'Chihuahua');
    assert.equal(map.get('acs1'), 'Chihuahua');
    assert.equal(map.has('cam1'), false);
    assert.ok(!JSON.stringify([...map]).includes('super-secreta'));
    assert.equal(readDeviceSites({ devicesDir: join(dir, 'no-existe') }).size, 0);
  });

  it('agrupa conteos por sitio y aparta los equipos sin sitio', () => {
    const sites = groupSites([
      { alias: 'nvr', status: 'ok' },
      { alias: 'acs1', status: 'critical' },
      { alias: 'cam1', status: 'warning' },
      { alias: 'switch1', status: 'unreachable' },
    ], new Map([['nvr', 'Chihuahua'], ['acs1', 'Chihuahua'], ['cam1', 'Juarez']]));
    assert.deepEqual(sites.Chihuahua, { devices: 2, ok: 1, warning: 0, critical: 1, unreachable: 0, unknown: 0 });
    assert.equal(sites.Juarez.warning, 1);
    assert.equal(sites[NO_SITE].unreachable, 1);
    assert.equal(siteStatus(sites.Chihuahua), 'critical');
    assert.equal(siteStatus(sites.Juarez), 'warning');
    assert.equal(siteStatus({ devices: 1, ok: 1 }), 'ok');
  });

  it('el resumen y la foto muestran una linea por sitio', () => {
    const snap = base({
      sites: {
        Chihuahua: { devices: 2, ok: 1, warning: 0, critical: 1, unreachable: 0 },
        Juarez: { devices: 1, ok: 1, warning: 0, critical: 0, unreachable: 0 },
      },
    });
    const s = summarizeSnapshot(snap);
    assert.equal(s.sites.Chihuahua.critical, 1);
    const text = renderHealth(snap);
    assert.ok(text.includes('Sitio Chihuahua: 2 equipo(s) -> 1 ok, 0 warning, 1 critical'));
    assert.ok(text.includes('Sitio Juarez: 1 equipo(s) -> 1 ok'));
  });

  it('avisa de la transicion de un sitio y dice donde esta el equipo', () => {
    const prev = base({ sites: { A: { devices: 1, ok: 1, warning: 0, critical: 0, unreachable: 0 } }, device_sites: { nvr: 'A' } });
    const next = base({
      sites: { A: { devices: 1, ok: 0, warning: 0, critical: 1, unreachable: 0 } },
      device_sites: { nvr: 'A' },
      fleet: {
        ok: true,
        data: { fleet: 'critical', devices_total: 1, ok: 0, warning: 0, critical: 1, unreachable: 0, devices: [{ alias: 'nvr', status: 'critical' }] },
      },
    });
    const alerts = buildAlerts(prev, next);
    assert.ok(alerts.some((a) => a.code === 'SITE_HEALTH_WORSENED' && a.message.includes('Sitio A')));
    const dev = alerts.find((a) => a.code === 'DEVICE_CRITICAL');
    assert.ok(dev);
    assert.ok(dev.message.includes('(sitio A)'));
    assert.ok(alertPayload(alerts, next).text.includes('Sitios: A: crítico'));
  });

  it('la primera foto dice que sitio tiene equipos caidos', () => {
    const snap = base({
      sites: {
        B: { devices: 2, ok: 1, warning: 0, critical: 1, unreachable: 0 },
        A: { devices: 1, ok: 1, warning: 0, critical: 0, unreachable: 0 },
      },
    });
    const alerts = buildAlerts(null, snap);
    const down = alerts.find((a) => a.code === 'SITE_DEVICES_DOWN');
    assert.ok(down);
    assert.equal(down.site, 'B');
    assert.ok(down.message.includes('1 de 2'));
    assert.ok(!alerts.some((a) => a.site === 'A'));
  });

  it('el informe semanal incluye la linea de sitios sin secretos', () => {
    const rows = [{
      at: '2026-01-10T00:00:00.000Z',
      site: 'ok',
      fleet: 'ok',
      cameras_online: 1,
      cameras_total: 1,
      cameras_offline: 0,
      channels_expected: 0,
      channels_unexpected: 0,
      devices_ok: 1,
      devices_warning: 0,
      devices_critical: 0,
      devices_unreachable: 0,
      sites: { Chihuahua: { devices: 1, ok: 1, warning: 0, critical: 0, unreachable: 0 } },
    }];
    const html = renderReportHtml(rows, { days: 7 });
    assert.ok(html.includes('Sitios (última foto)'));
    assert.ok(html.includes('Chihuahua'));
    assert.ok(!html.includes('password'));
  });
});
