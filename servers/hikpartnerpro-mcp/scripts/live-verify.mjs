// Manual verification against the real HPP gateway. NOT part of the test suite.
// Run: node servers/hikpartnerpro-mcp/scripts/live-verify.mjs
// Requires HPP_APP_KEY and HPP_APP_SECRET in the environment (or a .env).
// NEVER prints the access token, the secret, or a full device serial.
import { createHppClient, readHppConfig } from '@hikmcp/shared';

const mask = (s) => (typeof s === 'string' && s.length > 6 ? `${s.slice(0, 3)}***${s.slice(-2)}` : '***');

const cfg = readHppConfig(process.env);
const client = createHppClient(cfg);

const step = async (name, fn) => {
  try {
    const out = await fn();
    console.log(`OK   ${name}: ${JSON.stringify(out)?.slice(0, 200)}`);
  } catch (e) {
    console.log(`FAIL ${name}: ${e.code ?? ''} ${e.message}`);
  }
};

// The first call triggers the token fetch, so every later step reuses it.
await step('site/search', async () => {
  const res = await client.hppPost('/v1/site/search', { pageNo: 1, pageSize: 5 });
  return { total: res?.total, rows: res?.rows?.map((r) => ({ siteName: r.siteName, siteID: mask(r.siteID) })) };
});
await step('device/list', async () => {
  const res = await client.hppPost('/v1/device/list', { pageNo: 1, pageSize: 5 });
  return { total: res?.total, rows: res?.rows?.map((r) => ({ name: r.deviceName, serial: mask(r.deviceSerial), online: r.deviceOnlineStatus, fw: r.deviceVersion })) };
});
console.log('done');
