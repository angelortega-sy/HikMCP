// Manual verification against the real HikCentral gateway. NOT part of the test suite.
// Run: node servers/hikcentral-mcp/scripts/live-verify.mjs
// Requires HIKCENTRAL_HOST, HIKCENTRAL_APPKEY, HIKCENTRAL_APPSECRET (+ optional HIKCENTRAL_USERID)
// in the environment (or a root .env loaded by the caller).
// Local gateways with self-signed certs need NODE_TLS_REJECT_UNAUTHORIZED=0 for this run only.
// HIKCENTRAL_TIMEOUT_MS defaults to 60000 here: some on-prem gateways answer slowly (>10s).
// NEVER prints secrets or full PII. PTZ runs as dry_run: zero traffic for the control call.
import { hcPost, hcPostPaged, readConfig, redact } from '@hikmcp/shared';
import { runTool } from '../dist/tools.js';

const mask = (s) => (typeof s === 'string' && s.length > 6 ? `${s.slice(0, 3)}***${s.slice(-2)}` : '***');

process.env.HIKCENTRAL_TIMEOUT_MS ??= '60000';
const cfg = readConfig(process.env);

const step = async (name, fn) => {
  try {
    const out = await fn();
    console.log(`OK   ${name}: ${JSON.stringify(redact(out))?.slice(0, 200)}`);
  } catch (e) {
    console.log(`FAIL ${name}: ${e.code ?? ''} ${e.message}`);
  }
};

await step('common/version', () => hcPost(cfg, '/api/common/v1/version', {}));

let firstId = null;
await step('resource/cameras pageSize 5', async () => {
  const rows = await hcPostPaged(cfg, '/api/resource/v1/cameras', { pageNo: 1, pageSize: 5 });
  const first = rows?.[0] ?? null;
  firstId = first?.indexCode ?? first?.cameraIndexCode ?? first?.id ?? null;
  return { count: rows?.length ?? 0, first: mask(firstId) };
});

if (firstId) {
  await step('ptz dry_run (no traffic)', () =>
    runTool('hc_ptz_control', { cameraId: firstId, direction: 'left', confirmed: true, dry_run: true }, cfg));
} else {
  console.log('SKIP  ptz dry_run: no cameras returned');
}

let firstDoor = null;
await step('resource/doors pageSize 5', async () => {
  const rows = await runTool('hc_door_list', { pageNo: 1, pageSize: 5 }, cfg);
  firstDoor = rows?.[0]?.doorIndexCode ?? null;
  return { count: rows?.length ?? 0 };
});

if (firstDoor) {
  await step('door dry_run (no traffic)', () =>
    runTool('hc_door_control', { doorIndexCodes: [firstDoor], controlType: 2, controlDirection: 0, confirmed: true, dry_run: true }, cfg));
} else {
  console.log('SKIP  door dry_run: no doors returned');
}
await step('alarm dry_run (no traffic)', () =>
  runTool('hc_alarm_trigger', { ruleIndexCodes: '1', description: 'live-verify dry run', alarmPriority: 3, triggerPopupWindows: 0, confirmed: true, dry_run: true }, cfg));

// Person/vehicle: counts only, never records (PII).
await step('resource/persons pageSize 5', async () => {
  const rows = await runTool('hc_person_search', { pageNo: 1, pageSize: 5 }, cfg);
  return { count: rows?.length ?? 0 };
});
await step('resource/vehicleGroups pageSize 5', async () => {
  const rows = await runTool('hc_vehicle_group_list', { pageNo: 1, pageSize: 5 }, cfg);
  return { count: rows?.length ?? 0, first: mask(rows?.[0]?.vehicleGroupIndexCode ?? null) };
});
await step('resource/vehicles pageSize 5', async () => {
  const groups = await runTool('hc_vehicle_group_list', { pageNo: 1, pageSize: 5 }, cfg);
  const g = groups?.[0]?.vehicleGroupIndexCode ?? null;
  if (!g) return { skipped: 'no vehicle groups configured' };
  const rows = await runTool('hc_vehicle_search', { pageNo: 1, pageSize: 5, vehicleGroupIndexCode: g }, cfg);
  return { count: rows?.length ?? 0 };
});

if (firstId) {
  // Playback URLs for a small window ending now. Returns URLs only.
  const end = new Date();
  const begin = new Date(end.getTime() - 5 * 60 * 1000);
  const iso = (d) => {
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const pad = (n) => String(Math.abs(n)).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(off / 60)}:${pad(off % 60)}`;
  };
  await step('video/playbackURLs (URLs only)', () =>
    runTool('hc_video_playback_urls', { cameraIndexCode: firstId, beginTime: iso(begin), endTime: iso(end) }, cfg));
  await step('video download dry_run (no traffic)', () =>
    runTool('hc_video_download', { url: 'rtsp://live-verify.invalid/x', authentication: 'dry-run', beginTime: iso(begin), endTime: iso(end), confirmed: true, dry_run: true }, cfg));
} else {
  console.log('SKIP  playback/download: no cameras returned');
}

// Subscriptions: dry_run only (never registers a real callback).
await step('event subscribe dry_run (no traffic)', () =>
  runTool('hc_event_subscribe', { eventTypes: [131331], eventDest: 'https://live-verify.invalid/eventRcv', token: 'dry-run', confirmed: true, dry_run: true }, cfg));
await step('event unsubscribe dry_run (no traffic)', () =>
  runTool('hc_event_unsubscribe', { eventTypes: [131331], confirmed: true, dry_run: true }, cfg));
console.log('done');
