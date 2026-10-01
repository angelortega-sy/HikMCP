import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createHppClient, HPP_TOKEN_HOST, redact } from '@hikmcp/shared';
import { runTool } from '../src/tools.js';
import { CAMERA_LIST_DATA, DEVICE_INFO_DATA, DEVICE_LIST_DATA, SITE_SEARCH_DATA, TOKEN_DATA } from './fixtures.js';

const BASE = Date.parse('2026-01-01T00:00:00Z');

const envelope = (data: unknown) => new Response(JSON.stringify({ errorCode: '0', message: 'OK', data }), { status: 200 });

function deps(dataFor: (path: string) => unknown) {
  const fetchFn = vi.fn(async (url: string) => {
    if (url === `${HPP_TOKEN_HOST}/api/hpcgw/v1/token/get`) return envelope(TOKEN_DATA);
    const path = url.slice(url.indexOf('/api/hpcgw') + '/api/hpcgw'.length);
    return envelope(dataFor(path));
  });
  return { client: createHppClient({ appKey: 'ak', secretKey: 'sk' }, fetchFn, () => BASE), fetchFn };
}

// vi.fn(async (url: string) => ...) types `calls` as [url: string], but the real
// client passes (url, init); widen once here instead of casting at each assertion.
const callsOf = (m: ReturnType<typeof vi.fn>): Array<[string, RequestInit]> =>
  m.mock.calls as unknown as Array<[string, RequestInit]>;

const bodyOf = (m: ReturnType<typeof vi.fn>, needle: string): Record<string, unknown> => {
  const call = callsOf(m).find((c) => c[0].includes(needle));
  if (!call) throw new Error(`no fetch call containing ${needle}`);
  return JSON.parse(String(call[1].body)) as Record<string, unknown>;
};

const byPath = (m: Record<string, unknown>) => (p: string) => m[p];

beforeEach(() => { vi.clearAllMocks(); });

describe('hpp_whoami', () => {
  it('reports areaDomain and expiry without leaking the token', async () => {
    // whoami reads currentAuth(), so one real call must happen first to fetch the token.
    const d = deps(byPath({ '/v1/site/search': SITE_SEARCH_DATA }));
    await d.client.hppPost('/v1/site/search', { pageNo: 1, pageSize: 1 });
    const out = await runTool('hpp_whoami', {}, d) as Record<string, unknown>;
    expect(out.areaDomain).toBe(TOKEN_DATA.areaDomain);
    expect(out.validity_ms).toBeGreaterThan(0);
    expect(out.validity_days).toBeGreaterThan(0);
    expect(JSON.stringify(out)).not.toContain(TOKEN_DATA.accessToken);
  });
  it('keeps validity visible through redact (no token substring in keys)', async () => {
    // Regression 2026-10-01: the field was `token_valid_ms`, and redact()
    // masks any key containing 'token', so the agent saw *** and could not
    // tell how many days the token had left.
    const d = deps(byPath({ '/v1/site/search': SITE_SEARCH_DATA }));
    await d.client.hppPost('/v1/site/search', { pageNo: 1, pageSize: 1 });
    const out = await runTool('hpp_whoami', {}, d);
    const served = JSON.stringify(redact(out));
    expect(served).toContain('validity_ms');
    expect(served).not.toContain('***');
  });
});

describe('hpp_site_list', () => {
  it('posts to site/search and returns the paged envelope', async () => {
    const d = deps(byPath({ '/v1/site/search': SITE_SEARCH_DATA }));
    const out = await runTool('hpp_site_list', { pageSize: 2 }, d) as Record<string, unknown>;
    expect(out.total).toBe(1);
    expect(out.returned).toBe(1);
    expect(out.has_more).toBe(false);
    expect(bodyOf(d.fetchFn, '/v1/site/search')).toEqual({ pageNo: 1, pageSize: 2 });
  });
});

describe('hpp_device_list', () => {
  it('posts device/list and passes siteID and onlineOnly filters', async () => {
    const d = deps(byPath({ '/v1/device/list': DEVICE_LIST_DATA }));
    await runTool('hpp_device_list', { siteID: '8a748950a0c82d9a01a0ee2138b63739', onlineOnly: true }, d);
    expect(bodyOf(d.fetchFn, '/v1/device/list')).toEqual({
      pageNo: 1, pageSize: 50, siteID: '8a748950a0c82d9a01a0ee2138b63739', onlineOnly: true,
    });
  });

  it('keeps deviceSerial visible in the output', async () => {
    const d = deps(byPath({ '/v1/device/list': DEVICE_LIST_DATA }));
    const out = await runTool('hpp_device_list', {}, d);
    expect(JSON.stringify(out)).toContain('GR7399999');
  });
});

describe('hpp_camera_list', () => {
  it('sends deviceSerial (NOT serialNo) and normalizes the flat array', async () => {
    const d = deps(byPath({ '/v1/device/camera/list': CAMERA_LIST_DATA }));
    const out = await runTool('hpp_camera_list', { deviceSerial: 'GR7399999' }, d) as Record<string, unknown>;
    const body = bodyOf(d.fetchFn, '/v1/device/camera/list');
    expect(body.deviceSerial).toBe('GR7399999');
    expect(body.serialNo).toBeUndefined();
    expect(out.subscribed).toBe(2);
    expect(Array.isArray(out.cameras)).toBe(true);
    expect((out.cameras as unknown[]).length).toBe(2);
  });

  it('throws a legible HPP error when the gateway returns an object instead of an array', async () => {
    const d = deps(byPath({ '/v1/device/camera/list': { rows: [] } }));
    await expect(runTool('hpp_camera_list', { deviceSerial: 'GR7399999' }, d)).rejects.toThrow(/camera\/list/i);
  });

  it('rejects a missing deviceSerial before any network call', async () => {
    const d = deps(byPath({}));
    await expect(runTool('hpp_camera_list', {}, d)).rejects.toThrow(/deviceSerial/i);
    expect(d.fetchFn).not.toHaveBeenCalled();
  });
});

describe('hpp_device_info / hpp_upgrade_state', () => {
  it('device_info returns firmware and category for a deviceSerial', async () => {
    const d = deps(byPath({ '/v1/device/info': DEVICE_INFO_DATA }));
    const out = await runTool('hpp_device_info', { deviceSerial: 'GR7399999' }, d) as Record<string, unknown>;
    expect(out.deviceVersion).toBe('V4.90.310 build 260128');
    expect(out.deviceCategory).toBe('NVR');
  });

  it('upgrade_state returns the upgrade fields only', async () => {
    const d = deps(byPath({ '/v1/device/upgrade/state': DEVICE_INFO_DATA }));
    const out = await runTool('hpp_upgrade_state', { deviceSerial: 'GR7399999' }, d) as Record<string, unknown>;
    expect(out).toEqual({ deviceSerial: 'GR7399999', upgradeState: 'idle', upgradeProgress: 0, latestVersion: 'V4.90.310' });
  });
});

describe('hpp_alarm_picture', () => {
  it('returns the URL and flags encryption, without embedding an image', async () => {
    const d = deps(byPath({ '/v1/alarm/pictureurl': { url: 'https://p.hik/x.jpg', isEncrypt: 1 } }));
    const out = await runTool('hpp_alarm_picture', { deviceSerial: 'GR7399999', channelNo: 1 }, d) as Record<string, unknown>;
    expect(out.picture_url).toBe('https://p.hik/x.jpg');
    expect(out.is_encrypted).toBe(true);
    expect(JSON.stringify(out)).not.toContain('base64');
  });

  it('flags a non-encrypted picture as not encrypted', async () => {
    const d = deps(byPath({ '/v1/alarm/pictureurl': { url: 'https://p.hik/y.jpg', isEncrypt: 0 } }));
    const out = await runTool('hpp_alarm_picture', { deviceSerial: 'GR7399999', channelNo: 2 }, d) as Record<string, unknown>;
    expect(out.is_encrypted).toBe(false);
  });
});

describe('hpp_knowledge_search', () => {
  it('answers offline from the local corpus without an HPP client', async () => {
    // Development machines DO have a corpus at the repo root, and discovery now
    // climbs up to find it, so pin the engine to a path that cannot exist: this
    // test is about running with no client, not about which corpus is on disk.
    const prev = process.env.HIKMCP_KNOWLEDGE_DIR;
    process.env.HIKMCP_KNOWLEDGE_DIR = '/nonexistent-hikmcp-corpus';
    try {
      const out = await runTool('hpp_knowledge_search', { query: 'errorCode' }, { client: null }) as Record<string, unknown>;
      expect(Array.isArray(out.hits)).toBe(true);
      expect(out.corpus_hint).toMatch(/extract-manuals/);
    } finally {
      if (prev === undefined) delete process.env.HIKMCP_KNOWLEDGE_DIR;
      else process.env.HIKMCP_KNOWLEDGE_DIR = prev;
    }
  });

  it('rejects a query that is too short', async () => {
    await expect(runTool('hpp_knowledge_search', { query: 'a' }, { client: null })).rejects.toThrow();
  });
});

describe('hpp_device_add', () => {
  const add = { siteId: '8a748950a0c82d9a01a0ee2138b63739', deviceSerial: 'GR7399999', validateCode: 'ABCD1234' };

  it('refuses to register a device until the user confirms', async () => {
    const d = deps(byPath({}));
    await expect(runTool('hpp_device_add', add, d)).rejects.toThrow(/confirmed:true/);
    expect(d.fetchFn).not.toHaveBeenCalled();
  });

  it('shows the exact body on dry_run and sends nothing', async () => {
    const d = deps(byPath({}));
    const out = await runTool('hpp_device_add', { ...add, confirmed: true }, d) as Record<string, unknown>;
    expect(out.dry_run).toBe(true);
    expect(out.path).toBe('/v2/device/add');
    expect(out.method).toBe('POST');
    expect(out.body).toEqual({ siteId: add.siteId, deviceList: [{ deviceSerial: 'GR7399999', validateCode: 'ABCD1234' }] });
    expect(d.fetchFn).not.toHaveBeenCalled();
  });

  it('POSTs device/add once confirmed and splits success from failure', async () => {
    const d = deps(byPath({
      '/v2/device/add': { addSuccessList: [{ deviceSerial: 'GR7399999', deviceName: 'NVR' }], addFailedList: [] },
    }));
    const out = await runTool('hpp_device_add', { ...add, confirmed: true, dry_run: false }, d) as Record<string, unknown>;
    expect(bodyOf(d.fetchFn, '/v2/device/add')).toEqual({
      siteId: add.siteId, deviceList: [{ deviceSerial: 'GR7399999', validateCode: 'ABCD1234' }],
    });
    expect(out.added_count).toBe(1);
    expect(out.failed_count).toBe(0);
  });

  it('never echoes the validateCode back to the agent', async () => {
    const d = deps(byPath({
      '/v2/device/add': { addSuccessList: [{ deviceSerial: 'GR7399999' }], addFailedList: [] },
    }));
    const out = await runTool('hpp_device_add', { ...add, confirmed: true, dry_run: false }, d);
    expect(JSON.stringify(redact(out))).not.toContain('ABCD1234');
  });

  it('stops a serial longer than the guide allows before any call', async () => {
    const d = deps(byPath({}));
    await expect(runTool('hpp_device_add', { ...add, deviceSerial: 'TOOLONGSERIAL', confirmed: true }, d)).rejects.toThrow();
    expect(d.fetchFn).not.toHaveBeenCalled();
  });
});

describe('cross-cutting', () => {
  it('rejects an unknown tool name', async () => {
    const d = deps(byPath({}));
    await expect(runTool('hpp_site_list_v2', {}, d)).rejects.toThrow(/Unknown tool/);
  });

  it('audits every call to stderr with redacted args', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const d = deps(byPath({ '/v1/site/search': SITE_SEARCH_DATA }));
    await runTool('hpp_site_list', {}, d);
    const entry = JSON.parse(String(write.mock.calls[0][0]));
    expect(entry.tool).toBe('hpp_site_list');
    expect(entry.ok).toBe(true);
    write.mockRestore();
  });
});
