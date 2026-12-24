import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { isapiDelete, isapiGet, isapiPost, isapiPut, isapiRequest, isapiStream, HcError, bridgeExeName, listGuides, type DeviceConfig } from '@hikmcp/shared';
import { TOOL_DEFS, runTool, trackIdForChannel, visibleTools } from '../src/tools.js';

vi.mock('@hikmcp/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hikmcp/shared')>();
  return {
    ...actual,
    isapiGet: vi.fn(),
    isapiPost: vi.fn(),
    isapiPut: vi.fn(),
    isapiDelete: vi.fn(),
    isapiStream: vi.fn(),
    isapiRequest: vi.fn(),
  };
});

const cfg: DeviceConfig = { host: '1.2.3.4', user: 'u', pass: 'p' };

/** Mocks are shared across the file, so read the LAST call, never [0]. */
const lastGet = () => {
  const calls = vi.mocked(isapiGet).mock.calls;
  return calls[calls.length - 1];
};

afterEach(() => {
  vi.mocked(isapiGet).mockReset();
  vi.mocked(isapiPost).mockReset();
  vi.mocked(isapiPut).mockReset();
  vi.mocked(isapiDelete).mockReset();
  vi.mocked(isapiStream).mockReset();
});

describe('TOOL_DEFS gate', () => {
  it('registers every tool, so a tool cannot exist without being reachable', async () => {
    // Same regression gate added to hikcentral on 2026-09-30, where
    // hc_site_health passed every name-list test while the server exposed only
    // 24 of 25 tools: the list was right, the registration was missing. This
    // asks the real server what it serves over stdio.
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const run = promisify(execFile);

    const dir = await mkdtemp(join(tmpdir(), 'hdmcp-gate-'));
    const envFile = join(dir, '.env');
    // Valid shape so the server boots to tools/list; it never talks to a device.
    await writeFile(
      envFile,
      ['HIKDEVICE_HOST=127.0.0.1', 'HIKDEVICE_USER=u', 'HIKDEVICE_PASS=p', 'HIKDEVICE_READONLY=0'].join('\n'),
    );
    const entry = new URL('../dist/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const script = [
      "const { spawn } = require('node:child_process');",
      `const c = spawn(process.execPath, [${JSON.stringify(entry)}], { env: { ...process.env, HIKDEVICE_ENV_FILE: ${JSON.stringify(envFile)}, HIKDEVICE_SECRET_DIR: ${JSON.stringify(join(dir, 'none'))} }, stdio: ['pipe','pipe','pipe'] });`,
      'let buf = "";',
      'c.stdout.on("data", (d) => {',
      '  buf += d;',
      '  for (const line of buf.split("\\n").slice(0, -1)) {',
      '    const m = line.trim(); if (!m) continue;',
      '    const msg = JSON.parse(m);',
      '    if (msg.id === 1) { c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n"); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\\n"); }',
      '    if (msg.id === 2) { console.log(JSON.stringify(msg.result.tools.map((t) => t.name))); c.kill(); process.exit(0); }',
      '  }',
      '  buf = buf.slice(buf.lastIndexOf("\\n") + 1);',
      '});',
      'c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "gate", version: "0" } } }) + "\\n");',
      'setTimeout(() => { c.kill(); process.exit(3); }, 20000);',
    ].join('\n');

    try {
      const { stdout } = await run(process.execPath, ['-e', script], { timeout: 25000 });
      const served = JSON.parse(stdout.trim().split('\n').pop() as string) as string[];
      expect([...served].sort()).toEqual(TOOL_DEFS.map((t) => t.name).sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('boots unconfigured: full catalog on list, missing vars named on call', async () => {
    // Lazy config (2026-10-01): clients and CI spawn the server with zero
    // operator secrets. Boot must still reach tools/list with the whole
    // catalog; the call itself fails naming the missing vars (never values).
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const run = promisify(execFile);

    const dir = await mkdtemp(join(tmpdir(), 'hdmcp-noconfig-'));
    const emptyFile = join(dir, 'empty.env');
    await writeFile(emptyFile, '');
    const entry = new URL('../dist/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const script = [
      "const { spawn } = require('node:child_process');",
      'const env = { ...process.env };',
      'for (const k of Object.keys(env)) if (/^(HIKCENTRAL|HIKDEVICE|HPP)_/.test(k)) delete env[k];',
      `env.HIKDEVICE_ENV_FILE = ${JSON.stringify(emptyFile)};`,
      `env.HIKDEVICE_SECRET_DIR = ${JSON.stringify(join(dir, 'none'))};`,
      `const c = spawn(process.execPath, [${JSON.stringify(entry)}], { env, stdio: ['pipe','pipe','pipe'] });`,
      'let buf = "", list = null;',
      'c.stdout.on("data", (d) => {',
      '  buf += d;',
      '  for (const line of buf.split("\\n").slice(0, -1)) {',
      '    const m = line.trim(); if (!m) continue;',
      '    const msg = JSON.parse(m);',
      '    if (msg.id === 1) { c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n"); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\\n"); }',
      '    if (msg.id === 2) { list = msg.result.tools.map((t) => t.name); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hd_device_info", arguments: {} } }) + "\\n"); }',
      '    if (msg.id === 3) { console.log(JSON.stringify({ list, call: msg.result })); c.kill(); process.exit(0); }',
      '  }',
      '  buf = buf.slice(buf.lastIndexOf("\\n") + 1);',
      '});',
      'c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "gate", version: "0" } } }) + "\\n");',
      'setTimeout(() => { c.kill(); process.exit(3); }, 20000);',
    ].join('\n');

    try {
      const { stdout } = await run(process.execPath, ['-e', script], { timeout: 25000 });
      const { list, call } = JSON.parse(stdout.trim().split('\n').pop() as string) as { list: string[]; call: { isError: boolean; content: { text: string }[] } };
      expect([...list].sort()).toEqual(TOOL_DEFS.map((t) => t.name).sort());
      expect(call.isError).toBe(true);
      expect(call.content[0].text).toMatch(/HIKDEVICE_HOST/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('exposes exactly the 57 hd_* tools', () => {
    expect(TOOL_DEFS.map((t) => t.name)).toHaveLength(57);
  });

  it('lists the same tool names an integrator would expect', () => {
    expect(TOOL_DEFS.map((t) => t.name)).toEqual([
      'hd_device_info', 'hd_hikconnect_info', 'hd_system_info', 'hd_storage_checks',
      'hd_input_channels', 'hd_channel_status', 'hd_channel_search', 'hd_network_interfaces',
      'hd_net_check', 'hd_lan_scan', 'hd_onboard_status', 'hd_sadp_scan', 'hd_sadp_activate', 'hd_sadp_set_network',
      'hd_onvif_discover', 'hd_onvif_info', 'hd_onvif_stream', 'hd_onvif_snapshot', 'hd_onvif_ptz',
      'hd_fleet_health', 'hd_knowledge_search', 'hd_doctor', 'hd_guide', 'hd_storage_mounts', 'hd_record_tracks', 'hd_video_search',
      'hd_event_capabilities', 'hd_event_stream', 'hd_event_http_hosts', 'hd_event_watch', 'hd_event_http_test',
      'hd_isapi_call', 'hd_site_health', 'hd_acs_doors', 'hd_acs_workstatus', 'hd_acs_events', 'hd_acs_users', 'hd_acs_user_add', 'hd_acs_door_open',
      'hd_acs_capabilities', 'hd_acs_rights', 'hd_acs_policy', 'hd_acs_cards',
      'hd_acs_biometrics', 'hd_acs_readers', 'hd_acs_doors_config', 'hd_acs_groups', 'hd_acs_intercom', 'hd_acs_voice',
      'hd_event_subscribe', 'hd_event_http_set', 'hd_event_trigger_set', 'hd_channel_add',
      'hd_channel_move', 'hd_channel_remove', 'hd_smart_test', 'hd_reboot',
    ]);
  });

  it('prefixes every tool with hd_ so it cannot collide with the other servers', () => {
    for (const t of TOOL_DEFS) expect(t.name.startsWith('hd_')).toBe(true);
  });

  it('marks only the state-changing tools as writes', () => {
    // Cross-check: anything that looks destructive must be declared a write.
    // A hybrid tool (read AND write on the same name) also passes: it is not a
    // pure read, it gates its own write branches (confirmed + dry_run +
    // READONLY), and it stays visible with HIKDEVICE_READONLY=1 on purpose.
    for (const t of TOOL_DEFS) {
      if (/(reboot|delete|remove|restore|shutdown|format|config|start|subscrib)/i.test(t.name)) {
        expect(t.write || (t as { hybrid?: boolean }).hybrid, `${t.name} looks destructive but is neither write nor hybrid`).toBe(true);
      }
    }
    expect(TOOL_DEFS.filter((t) => t.write).map((t) => t.name)).toEqual(['hd_sadp_activate', 'hd_sadp_set_network', 'hd_onvif_ptz', 'hd_acs_user_add', 'hd_acs_door_open', 'hd_event_subscribe', 'hd_event_http_set', 'hd_event_trigger_set', 'hd_channel_add', 'hd_channel_move', 'hd_channel_remove', 'hd_smart_test', 'hd_reboot']);
  });
});

describe('hd_isapi_call', () => {
  afterEach(() => vi.mocked(isapiRequest).mockReset());

  it('runs a GET directly against the path isapiRequest expects', async () => {
    vi.mocked(isapiRequest).mockResolvedValue({ Time: { timeMode: 'NTP' } });
    const r = await runTool('hd_isapi_call', { uri: 'ISAPI/System/time' }, cfg) as { read: boolean; data: unknown };
    expect(r.read).toBe(true);
    expect(r.data).toEqual({ Time: { timeMode: 'NTP' } });
    expect(vi.mocked(isapiRequest).mock.calls[0].slice(1, 3)).toEqual(['GET', '/System/time']);
  });

  it('keeps a PUT in dry_run until the caller confirms and opts out', async () => {
    const put = { method: 'PUT', uri: 'ISAPI/System/time', body: '<Time><timeMode>NTP</timeMode></Time>' };
    await expect(runTool('hd_isapi_call', put, cfg)).rejects.toThrow(/confirmed:true/);
    const dry = await runTool('hd_isapi_call', { ...put, confirmed: true }, cfg) as { dry_run: boolean };
    expect(dry.dry_run).toBe(true);
    expect(isapiRequest).not.toHaveBeenCalled();
    vi.mocked(isapiRequest).mockResolvedValue(null);
    await runTool('hd_isapi_call', { ...put, confirmed: true, dry_run: false }, cfg);
    expect(vi.mocked(isapiRequest).mock.calls[0].slice(1, 4)).toEqual(['PUT', '/System/time', put.body]);
  });

  it('sends a JSON body as an object, so it is not encoded twice', async () => {
    vi.mocked(isapiRequest).mockResolvedValue(null);
    await runTool('hd_isapi_call', { method: 'POST', uri: 'ISAPI/ContentMgmt/search', body: '{"a":1}' }, cfg);
    expect(vi.mocked(isapiRequest).mock.calls[0][3]).toEqual({ a: 1 });
  });

  it('refuses writes in readonly, and the denylist even with confirmed', async () => {
    await expect(runTool('hd_isapi_call', { method: 'PUT', uri: 'ISAPI/System/time', body: '<Time/>', confirmed: true, dry_run: false }, { ...cfg, readOnly: true })).rejects.toThrow(/READONLY/);
    await expect(runTool('hd_isapi_call', { method: 'PUT', uri: 'ISAPI/ContentMgmt/Storage/hdd/1/format', confirmed: true, dry_run: false }, cfg)).rejects.toThrow(/Refused/);
    expect(isapiRequest).not.toHaveBeenCalled();
  });
});

describe('readonly enforcement', () => {
  it('hides the write tools when the device config is readonly', () => {
    expect(visibleTools({ ...cfg, readOnly: true })).toEqual([
      'hd_device_info', 'hd_hikconnect_info', 'hd_system_info', 'hd_storage_checks',
      'hd_input_channels', 'hd_channel_status', 'hd_channel_search', 'hd_network_interfaces',
      'hd_net_check', 'hd_lan_scan', 'hd_onboard_status', 'hd_sadp_scan',
      'hd_onvif_discover', 'hd_onvif_info', 'hd_onvif_stream', 'hd_onvif_snapshot',
      'hd_fleet_health', 'hd_knowledge_search', 'hd_doctor', 'hd_guide', 'hd_storage_mounts', 'hd_record_tracks', 'hd_video_search',
      'hd_event_capabilities', 'hd_event_stream', 'hd_event_http_hosts', 'hd_event_watch', 'hd_event_http_test',
      'hd_isapi_call', 'hd_site_health', 'hd_acs_doors', 'hd_acs_workstatus', 'hd_acs_events', 'hd_acs_users',
      'hd_acs_capabilities', 'hd_acs_rights', 'hd_acs_policy', 'hd_acs_cards',
      'hd_acs_biometrics', 'hd_acs_readers', 'hd_acs_doors_config', 'hd_acs_groups', 'hd_acs_intercom', 'hd_acs_voice',
    ]);
  });

  it('shows every tool when not readonly', () => {
    expect(visibleTools(cfg)).toHaveLength(57);
  });

  it('refuses to run hd_reboot in readonly mode even if called directly', async () => {
    await expect(runTool('hd_reboot', { confirmed: true }, { ...cfg, readOnly: true }))
      .rejects.toThrow(/READONLY/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('refuses to run hd_event_subscribe in readonly mode even if called directly', async () => {
    await expect(runTool('hd_event_subscribe', { eventTypes: ['VMD'], confirmed: true }, { ...cfg, readOnly: true }))
      .rejects.toThrow(/READONLY/);
    expect(isapiPut).not.toHaveBeenCalled();
  });
});

describe('read tools hit the right ISAPI path', () => {
  it('hd_device_info -> /System/deviceInfo', async () => {
    await runTool('hd_device_info', {}, cfg);
    const call = lastGet()!;
    expect(call[0]).toMatchObject({ host: '1.2.3.4' });
    expect(call[1]).toBe('/System/deviceInfo');
  });

  it('hd_storage_checks -> /ContentMgmt/Storage/hdd', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ hdd: { id: 1, capacity: 100, freeSpace: 50 } });
    await runTool('hd_storage_checks', {}, cfg);
    expect(lastGet()![1]).toBe('/ContentMgmt/Storage/hdd');
  });

  it('hd_input_channels -> /ContentMgmt/InputProxy/channels', async () => {
    await runTool('hd_input_channels', {}, cfg);
    expect(lastGet()![1]).toBe('/ContentMgmt/InputProxy/channels');
  });

  it('hd_channel_status -> /ContentMgmt/InputProxy/channels/status', async () => {
    // `online` only exists on the /status resource, not on /channels.
    await runTool('hd_channel_status', {}, cfg);
    expect(lastGet()![1]).toBe('/ContentMgmt/InputProxy/channels/status');
  });

  it('hd_network_interfaces -> /System/Network/interfaces', async () => {
    await runTool('hd_network_interfaces', {}, cfg);
    expect(lastGet()![1]).toBe('/System/Network/interfaces');
  });

  it('returns whatever the device said, without reshaping it', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ deviceName: 'NVR', deviceID: 'x' });
    await expect(runTool('hd_device_info', {}, cfg)).resolves.toEqual({ deviceName: 'NVR', deviceID: 'x' });
  });
});

describe('hd_hikconnect_info', () => {
  it('returns the short serial and a one-time ref, never the code', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hd-onboard-'));
    const old = process.env.HIKMCP_ONBOARD_DIR;
    process.env.HIKMCP_ONBOARD_DIR = dir;
    vi.mocked(isapiGet).mockImplementation(async (_cfg, path) => {
      if (path === '/System/deviceInfo') {
        return {
          model: 'DS-7616NXI-K2/16P/VPro',
          firmwareVersion: 'V4.90.310',
          serialNumber: 'DS-7616NXI-K2/16P/VPro20240101AAWRL12345678',
          shortSerialNumber: 'GR7399999',
          deviceID: '48475237-3339-3939-3939-04eecd130eee',
          deviceType: 'NVR',
        };
      }
      if (path === '/System/Network/EZVIZ') {
        return {
          enabled: 'true',
          registerStatus: 'true',
          bindStatus: 'unbind',
          serverAddress: { addressingFormatType: 'hostname', hostName: 'litedev.us.hik-connect.com' },
          verificationCode: '9876543210',
          streamEncrypteEnabled: 'true',
        };
      }
      throw new Error(`unexpected path ${path}`);
    });
    try {
      const out = await runTool('hd_hikconnect_info', { codeTtlSeconds: 120 }, cfg) as Record<string, unknown>;
      expect(JSON.stringify(out)).not.toContain('9876543210');
      expect(out).toMatchObject({
        model: 'DS-7616NXI-K2/16P/VPro',
        shortSerialNumber: 'GR7399999',
        codeAvailable: true,
        codeLength: 10,
        hikconnect: {
          enabled: true,
          registerStatus: true,
          bindStatus: 'unbind',
          serverAddress: 'litedev.us.hik-connect.com',
        },
      });
      const ref = out.verifyCodeRef as string;
      expect(ref).toMatch(/^vcr_[A-Za-z0-9_-]{16,128}$/);
      expect(readFileSync(join(dir, `${ref}.json`), 'utf8')).toContain('9876543210');
    } finally {
      if (old === undefined) delete process.env.HIKMCP_ONBOARD_DIR;
      else process.env.HIKMCP_ONBOARD_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('explains a disabled Hik-Connect instead of handing out a ref', async () => {
    vi.mocked(isapiGet).mockImplementation(async (_cfg, path) => {
      if (path === '/System/deviceInfo') return { shortSerialNumber: 'GR7399999' };
      return { enabled: 'false', registerStatus: 'false', bindStatus: 'unbind' };
    });
    const out = await runTool('hd_hikconnect_info', {}, cfg) as Record<string, unknown>;
    expect(out.codeAvailable).toBe(false);
    expect(out.verifyCodeRef).toBeNull();
    expect((out.notes as string[]).join(' ')).toMatch(/deshabilitado/i);
  });
});

// Verified live on the operator's NVR (V4.90.310, admin account): the OLD path
// /ISAPI/Storage/checks answers 403, but the documented one
// /ISAPI/ContentMgmt/Storage/hdd (ISAPI guide, ch. 11) returns 200 with real
// disk data. The 403 case here is a device that really denies it.
describe('storage', () => {
  const forbidden = () => Object.assign(new Error('Device denied this operation (HTTP 403).'), { code: 'FORBIDDEN' });

  it('uses the documented ContentMgmt path, not the 403 one', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ hdd: { id: 1, capacity: 3815447, freeSpace: 1400832 } });
    await runTool('hd_storage_checks', {}, cfg);
    const last = vi.mocked(isapiGet).mock.calls.at(-1) as unknown as [unknown, string, unknown?];
    expect(last[1]).toBe('/ContentMgmt/Storage/hdd');
  });

  it('derives GB and used percent from the MB figures the device reports', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ hdd: { id: 1, hddName: 'hdd2', status: 'ok', capacity: 3815447, freeSpace: 1400832 } });
    const out = await runTool('hd_storage_checks', {}, cfg) as { disks: Record<string, unknown>[]; total: number };
    expect(out.total).toBe(1);
    expect(out.disks[0].capacityMB).toBe(3815447);
    expect(out.disks[0].capacityGB).toBe(3726);
    expect(out.disks[0].freeGB).toBe(1368);
    expect(out.disks[0].usedPercent).toBe(63);
  });

  it('handles several disks reported as a repeated tag', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ hdd: [{ id: 1, capacity: 100, freeSpace: 50 }, { id: 2, capacity: 200, freeSpace: 200 }] });
    const out = await runTool('hd_storage_checks', {}, cfg) as { total: number };
    expect(out.total).toBe(2);
  });

  it('returns a NO_DISKS finding instead of throwing when the device reports no disk at all', async () => {
    vi.mocked(isapiGet).mockResolvedValue({});
    const out = await runTool('hd_storage_checks', {}, cfg) as { total: number; finding: { code: string; severity: string } };
    expect(out.total).toBe(0);
    expect(out.finding.code).toBe('NO_DISKS');
    expect(out.finding.severity).toBe('warn');
  });

  it('rethrows a 403 instead of reporting zero disks', async () => {
    vi.mocked(isapiGet).mockRejectedValue(forbidden());
    const err = await runTool('hd_storage_checks', {}, cfg).catch((e) => e as Error);
    expect((err as Error).message).toContain('403');
  });
});

describe('record locations', () => {
  it('hd_storage_mounts reads where recordings are written', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ Mount: [] });
    await runTool('hd_storage_mounts', {}, cfg);
    const last = vi.mocked(isapiGet).mock.calls.at(-1) as unknown as [unknown, string, unknown?];
    expect(last[1]).toBe('/ContentMgmt/record/storageMounts');
  });

  it('hd_record_tracks asks for the JSON flavour the firmware honours', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ Track: [] });
    await runTool('hd_record_tracks', {}, cfg);
    const last = vi.mocked(isapiGet).mock.calls.at(-1) as unknown as [unknown, string, unknown?];
    expect(last[1]).toBe('/ContentMgmt/record/tracks?format=json');
  });
});

// The shapes below are the manual's own example (§A.2.71) with the track id
// corrected to what the recorder actually uses, including the two details that
// break naive parsers: responseStatus is the STRING 'true', and
// searchMatchItem lives inside a matchList CONTAINER.
const SEARCH_OK = {
  searchID: '{C77384AD-66A0-0001-E7C2-1151F04F90B0}',
  responseStatus: 'true',
  responseStatusStrg: 'OK',
  numOfMatches: 2,
  matchList: { searchMatchItem: [
    {
      sourceID: '{0000000000-0000-0000-0000-000000000000}',
      trackID: 801,
      timeSpan: { startTime: '2017-03-14T10:32:01Z', endTime: '2017-03-14T10:40:42Z' },
      mediaSegmentDescriptor: {
        contentType: 'video', codecType: 'H.264-BP',
        playbackURI: 'rtsp://10.17.132.49/Streaming/tracks/801/?starttime=20170314T103201Z&endtime=20170314T104042Z&name=ch01&size=260358144',
      },
    },
    {
      sourceID: '{0000000000-0000-0000-0000-000000000001}',
      trackID: 801,
      timeSpan: { startTime: '2017-03-14T11:00:00Z', endTime: '2017-03-14T11:10:00Z' },
      mediaSegmentDescriptor: {
        contentType: 'video', codecType: 'H.264-BP',
        playbackURI: 'rtsp://10.17.132.49/Streaming/tracks/801/?starttime=20170314T110000Z&endtime=20170314T111000Z&name=ch01&size=1',
      },
    },
  ] },
};

// Live measurement on the lab NVR (V4.90.310, UTC-6): /System/time answers with
// this shape. The offset comes from localTime, NOT from timeZone (POSIX style,
// where + means WEST) nor from windowsZone (prose).
const CLOCK_UTC_MINUS_6 = {
  timeMode: 'platform', platformType: 'EZVIZ',
  localTime: '2017-03-14T05:00:00-06:00',
  timeZone: 'CST+6:00:00', windowsZone: 'Central Standard Time (Mexico)',
};

describe('trackIdForChannel', () => {
  // Measured: <trackID>8</trackID> against a real NVR answers
  // "400 statusCode 6: Invalid track id"; 801 returns real segments. An NVR
  // track is <channel> x 100 + 1, which is NOT the channel id.
  it('maps channel 8 to track 801, the way the recorder numbers its tracks', () => {
    expect(trackIdForChannel(8)).toBe(801);
    expect(trackIdForChannel(1)).toBe(101);
    expect(trackIdForChannel(16)).toBe(1601);
  });
});

describe('hd_video_search', () => {
  // Zoned window: no clock read, no conversion, the literal stamps are sent.
  const win = { channelId: 8, startTime: '2017-03-14T10:00:00Z', endTime: '2017-03-14T12:00:00Z' };
  const lastPost = () => {
    const calls = vi.mocked(isapiPost).mock.calls;
    return calls[calls.length - 1] as unknown as [unknown, string, string];
  };

  // The envelope test. This block is what the MODEL reads before the docs, so
  // on 2026-10-02 it still advertised possible_without_installing:true and sent
  // the agent to hc_video_playback_urls {protocol:'hls'} — measured 404 in this
  // gateway install. A tool that promises a route the hardware does not serve
  // is worse than one that says it does not work, so the flag is pinned here:
  // flipping it back to true must fail this test, not a user's afternoon.
  it('does not promise a browser route for recorded playback', async () => {
    vi.mocked(isapiPost).mockResolvedValue(SEARCH_OK);
    const out = await runTool('hd_video_search', win, cfg) as Record<string, unknown>;
    const bp = out.browser_playback as Record<string, unknown>;
    expect(bp.possible_without_installing).toBe(false);
    expect(String(bp.verdict)).toMatch(/No verified browser route/);
    const truths = bp.measured_2026_10_02 as Record<string, string>;
    // The three measurements that produced that verdict, by name.
    expect(truths['gateway HLS, LIVE']).toMatch(/WORKS/);
    expect(truths['gateway HLS, RECORDED']).toMatch(/404/);
    expect(truths['go2rtc bridge, RECORDED']).toMatch(/1400 < 2564/);
    // No step may hand the model a URL it cannot open.
    expect(JSON.stringify(out)).not.toMatch(/NO hay que instalar nada|no hay que instalar/i);
  });

  it('POSTs the documented XML and reads both segments out of matchList', async () => {
    vi.mocked(isapiPost).mockResolvedValue(SEARCH_OK);
    const out = await runTool('hd_video_search', win, cfg) as Record<string, unknown>;
    const [_, path, body] = lastPost();
    expect(path).toBe('/ContentMgmt/search?TimeType=local');
    // The schema's real element name has one P: "searchResultPostion".
    expect(body).toContain('<searchResultPostion>0</searchResultPostion>');
    // channelId 8 becomes track 801. Sending 8 raw is what the device rejects.
    expect(body).toContain('<trackID>801</trackID>');
    expect(body).toContain('<startTime>2017-03-14T10:00:00Z</startTime>');
    expect(out.channel_id).toBe(8);
    expect(out.track_id).toBe(801);
    expect(out.track_id_source).toMatch(/8 x 100 \+ 1/);
    expect(out.total_matches).toBe(2);
    expect(out.returned).toBe(2);
    expect(out.has_more).toBe(false);
    const segs = out.segments as Array<Record<string, unknown>>;
    expect(segs).toHaveLength(2);
    expect(segs[0].playback_uri).toContain('rtsp://');
    expect(segs[0].start_time).toBe('2017-03-14T10:32:01Z');
    expect(segs[0].codec).toBe('H.264-BP');
    expect(segs[0].track_id).toBe(801);
  });

  it('accepts an explicit trackId for a standalone camera, and says where it came from', async () => {
    vi.mocked(isapiPost).mockResolvedValue(SEARCH_OK);
    const out = await runTool('hd_video_search', { ...win, channelId: undefined, trackId: 101 }, cfg) as Record<string, unknown>;
    expect(lastPost()[2]).toContain('<trackID>101</trackID>');
    expect(out.track_id).toBe(101);
    expect(out.track_id_source).toBe('given as trackId');
    expect(out.channel_id).toBeUndefined();
  });

  it('requires at least one of channelId or trackId before any request', async () => {
    await expect(runTool('hd_video_search', { startTime: win.startTime, endTime: win.endTime }, cfg))
      .rejects.toThrow(/channelId is required/);
    expect(isapiPost).not.toHaveBeenCalled();
  });

  it('a single match is not an array of one that gets dropped', async () => {
    // xmlToObject collapses a single repeated tag to a bare object, not a list.
    const one = { ...SEARCH_OK, numOfMatches: 1, matchList: { searchMatchItem: SEARCH_OK.matchList.searchMatchItem[0] } };
    vi.mocked(isapiPost).mockResolvedValue(one);
    const out = await runTool('hd_video_search', win, cfg) as Record<string, unknown>;
    expect(out.returned).toBe(1);
    expect((out.segments as unknown[])).toHaveLength(1);
  });

  it('sends a naive window as recorder local digits and reports its real UTC', async () => {
    // Measured 2026-10-02 against the gateway: the NVR labels and compares
    // segments in LOCAL wall-clock digits followed by a fake Z. Converting
    // local to real UTC (the old behaviour) missed by the offset.
    vi.mocked(isapiGet).mockResolvedValue(CLOCK_UTC_MINUS_6);
    vi.mocked(isapiPost).mockResolvedValue(SEARCH_OK);
    const out = await runTool('hd_video_search',
      { channelId: 8, startTime: '2017-03-14T05:00:00', endTime: '2017-03-14T06:00:00' }, cfg) as Record<string, unknown>;
    expect(lastGet()?.[1]).toBe('/System/time');
    expect(lastPost()[2]).toContain('<startTime>2017-03-14T05:00:00Z</startTime>');
    expect(lastPost()[2]).toContain('<endTime>2017-03-14T06:00:00Z</endTime>');
    expect(out.searched_window_device).toEqual({ start: '2017-03-14T05:00:00Z', end: '2017-03-14T06:00:00Z' });
    expect(out.searched_window_utc).toEqual({ start: '2017-03-14T11:00:00Z', end: '2017-03-14T12:00:00Z' });
    expect(out.recorder_clock_at_query).toMatch(/-06:00/);
    expect(String(out.time_interpreted_as)).toBe('recorder local time as written (recorder clock is UTC-06:00)');
  });

  it('annotates each segment label with its real local and UTC time', async () => {
    vi.mocked(isapiGet).mockResolvedValue(CLOCK_UTC_MINUS_6);
    vi.mocked(isapiPost).mockResolvedValue(SEARCH_OK);
    const out = await runTool('hd_video_search', { channelId: 8, startTime: '2017-03-14T10:00:00', endTime: '2017-03-14T12:00:00' }, cfg) as Record<string, unknown>;
    const seg = (out.segments as Array<Record<string, unknown>>)[0];
    expect(seg.start_time).toBe('2017-03-14T10:32:01Z');
    expect(seg.start_local).toBe('2017-03-14T10:32:01-06:00');
    expect(seg.start_utc).toBe('2017-03-14T16:32:01Z');
  });

  it('takes the recorder offset from localTime, not from the machine running the server', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ ...CLOCK_UTC_MINUS_6, localTime: '2017-03-14T05:00:00+09:30' });
    vi.mocked(isapiPost).mockResolvedValue(SEARCH_OK);
    const out = await runTool('hd_video_search', { channelId: 8, startTime: '2017-03-14T00:00:00Z', endTime: '2017-03-14T01:00:00Z' }, cfg) as Record<string, unknown>;
    expect(lastPost()[2]).toContain('<startTime>2017-03-14T09:30:00Z</startTime>');
    expect(String(out.time_interpreted_as)).toMatch(/UTC\+09:30/);
  });

  it('converts an offset timestamp to recorder local digits instead of sending it raw', async () => {
    // Sent verbatim, the offset is ignored by the firmware: measured 0 matches.
    vi.mocked(isapiGet).mockResolvedValue(CLOCK_UTC_MINUS_6);
    vi.mocked(isapiPost).mockResolvedValue(SEARCH_OK);
    await runTool('hd_video_search',
      { channelId: 8, startTime: '2017-03-14T11:00:00Z', endTime: '2017-03-14T12:00:00Z' }, cfg);
    expect(lastPost()[2]).toContain('<startTime>2017-03-14T05:00:00Z</startTime>');
    await runTool('hd_video_search',
      { channelId: 8, startTime: '2017-03-14T05:00:00-06:00', endTime: '2017-03-14T06:00:00-06:00' }, cfg);
    expect(lastPost()[2]).toContain('<startTime>2017-03-14T05:00:00Z</startTime>');
    expect(lastPost()[2]).not.toContain('-06:00');
  });

  it('says the offset is unknown when the device refuses /System/time', async () => {
    // Operator accounts get 403 here. Degrade honestly instead of guessing six
    // hours in the wrong direction.
    vi.mocked(isapiGet).mockRejectedValue(new HcError('FORBIDDEN', 'Device HTTP 403 on GET /System/time'));
    vi.mocked(isapiPost).mockResolvedValue(SEARCH_OK);
    const out = await runTool('hd_video_search',
      { channelId: 8, startTime: '2017-03-14T05:00:00', endTime: '2017-03-14T06:00:00' }, cfg) as Record<string, unknown>;
    expect(String(out.time_interpreted_as)).toMatch(/offset unknown/);
    // Digits as written: for naive input that is exactly right.
    expect(lastPost()[2]).toContain('<startTime>2017-03-14T05:00:00Z</startTime>');
    expect(out.searched_window_utc).toBeNull();
  });

  it('lets timeZone:"UTC" read a naive window as an instant', async () => {
    vi.mocked(isapiGet).mockResolvedValue(CLOCK_UTC_MINUS_6);
    vi.mocked(isapiPost).mockResolvedValue(SEARCH_OK);
    await runTool('hd_video_search',
      { channelId: 8, startTime: '2017-03-14T11:00:00', endTime: '2017-03-14T12:00:00', timeZone: 'UTC' }, cfg);
    expect(lastPost()[2]).toContain('<startTime>2017-03-14T05:00:00Z</startTime>');
  });

  it('rejects a window that collapses to nothing once converted', async () => {
    vi.mocked(isapiGet).mockResolvedValue(CLOCK_UTC_MINUS_6);
    await expect(runTool('hd_video_search',
      { channelId: 8, startTime: '2017-03-14T06:00:00', endTime: '2017-03-14T05:00:00' }, cfg))
      .rejects.toThrow(/after startTime/);
    expect(isapiPost).not.toHaveBeenCalled();
  });

  it('rejects a non-ISO timestamp', async () => {
    await expect(runTool('hd_video_search', { ...win, startTime: '14:00' }, cfg)).rejects.toThrow();
    expect(isapiPost).not.toHaveBeenCalled();
  });

  it('zero matches is a finding with next steps, not an empty failure', async () => {
    vi.mocked(isapiPost).mockResolvedValue({ responseStatus: 'true', responseStatusStrg: 'OK', numOfMatches: 0 });
    const out = await runTool('hd_video_search', win, cfg) as Record<string, unknown>;
    expect(out.total_matches).toBe(0);
    expect(out.segments).toEqual([]);
    expect(String(out.finding)).toMatch(/No recorded segment/);
    const steps = (out.next_steps as unknown[]).map(String).join(' ');
    expect(steps).toMatch(/hd_record_tracks/);
    // Measured: record/tracks reports Enable=false/Size=1 for every track even
    // when video exists, so the hint must not treat it as proof of absence.
    expect(steps).toMatch(/Enable="false"/);
  });

  it('honours offset for pagination and reports the next one', async () => {
    // 5 matches exist but this page only returns 2: has_more must be true and
    // next_offset must point past what was actually returned, not past maxResults.
    vi.mocked(isapiPost).mockResolvedValue({ ...SEARCH_OK, numOfMatches: 5 });
    const out = await runTool('hd_video_search', { ...win, offset: 2 }, cfg) as Record<string, unknown>;
    expect(lastPost()[2]).toContain('<searchResultPostion>2</searchResultPostion>');
    expect(out.total_matches).toBe(5);
    expect(out.returned).toBe(2);
    expect(out.has_more).toBe(true);
    expect(out.next_offset).toBe(4);
    // Last page: 2 returned of 5 with offset 4 would be 1 left, so no more.
    const done = await runTool('hd_video_search', { ...win, offset: 4 }, cfg) as Record<string, unknown>;
    expect(done.has_more).toBe(false);
    expect(done.next_offset).toBeNull();
  });

  it('raises a device error when responseStatus is the string false', async () => {
    // The trap: `if (root.responseStatus)` is truthy for 'false'.
    vi.mocked(isapiPost).mockResolvedValue({ responseStatus: 'false', responseStatusStrg: 'Invalid search condition', subCode: '4' });
    await expect(runTool('hd_video_search', win, cfg)).rejects.toThrow(/Invalid search condition/);
  });

  it('needs no confirmation: it is a read', async () => {
    vi.mocked(isapiPost).mockResolvedValue(SEARCH_OK);
    await expect(runTool('hd_video_search', win, cfg)).resolves.toBeTruthy();
  });
});

describe('hd_smart_test is gated per action', () => {
  it('reads status without needing confirmation', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ progress: 10 });
    await runTool('hd_smart_test', { hddId: 2, action: 'status' }, cfg);
    const last = vi.mocked(isapiGet).mock.calls.at(-1) as unknown as [unknown, string, unknown?];
    expect(last[1]).toBe('/ContentMgmt/Storage/hdd/2/SMARTTest/status');
  });

  it('refuses to start a self-test without confirmed', async () => {
    await expect(runTool('hd_smart_test', { hddId: 2, action: 'start' }, cfg)).rejects.toThrow(/Refused/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('start is a dry run by default, even with confirmed', async () => {
    const out = await runTool('hd_smart_test', { hddId: 2, action: 'start', confirmed: true }, cfg) as { dry_run: boolean; path: string; method: string };
    expect(out.dry_run).toBe(true);
    expect(out.path).toBe('/ContentMgmt/Storage/hdd/2/SMARTTest/start');
    expect(out.method).toBe('PUT');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('really starts the test when confirmed and dry_run are both off', async () => {
    vi.mocked(isapiPut).mockResolvedValue(null);
    await runTool('hd_smart_test', { hddId: 2, action: 'start', confirmed: true, dry_run: false }, cfg);
    expect(isapiPut).toHaveBeenCalledTimes(1);
  });
});

describe('permission-gated endpoints', () => {
  const forbidden = () => Object.assign(new Error('Device denied this operation (HTTP 403).'), { code: 'FORBIDDEN' });

  it('hd_system_info falls back to other endpoints when SystemInfo is 403', async () => {
    vi.mocked(isapiGet).mockImplementation(async (_c: DeviceConfig, path: string) => {
      if (path === '/System/SystemInfo') throw forbidden();
      if (path === '/System/time') throw forbidden();
      return { deviceName: 'NVR', model: 'DS-7616' };
    });
    const out = await runTool('hd_system_info', {}, cfg) as { _fallback: string; deviceInfo: unknown };
    expect(out._fallback).toContain('403');
    expect(out.deviceInfo).toEqual({ deviceName: 'NVR', model: 'DS-7616' });
  });

  it('hd_system_info still returns the direct payload when SystemInfo works', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ deviceName: 'NVR', memoryUsage: 30 });
    const out = await runTool('hd_system_info', {}, cfg);
    expect(out).toEqual({ deviceName: 'NVR', memoryUsage: 30 });
  });
});

describe('hd_reboot is double-gated', () => {
  it('refuses without confirmed:true', async () => {
    await expect(runTool('hd_reboot', { confirmed: false }, cfg)).rejects.toThrow(/confirmed/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('warns that it interrupts video and recording when not confirmed', async () => {
    await expect(runTool('hd_reboot', { confirmed: false }, cfg)).rejects.toThrow(/interrupts/);
  });

  it('sends nothing to the device on dry_run and reports the method', async () => {
    const out = await runTool('hd_reboot', { confirmed: true, dry_run: true }, cfg);
    expect(out).toEqual({ dry_run: true, path: '/System/reboot', method: 'PUT' });
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('confirmed:true alone is a dry_run: the default never reboots', async () => {
    vi.mocked(isapiPut).mockClear();
    const r = await runTool('hd_reboot', { confirmed: true }, cfg) as { dry_run: boolean };
    expect(r.dry_run).toBe(true);
    expect(isapiPut).not.toHaveBeenCalled();
  });
  it('reboot really is a PUT once confirmed with dry_run:false', async () => {
    vi.mocked(isapiPut).mockResolvedValue({});
    await runTool('hd_reboot', { confirmed: true, dry_run: false }, cfg);
    const calls = vi.mocked(isapiPut).mock.calls;
    const call = calls[calls.length - 1]!;
    expect(call[1]).toBe('/System/reboot');
    expect(call[2]).toEqual({});
  });
});

describe('device alias routing', () => {
  const profiles = [
    { ...cfg, name: 'default' },
    { ...cfg, name: 'lab', host: '10.0.0.1' },
  ];

  it('routes to the selected profile host', async () => {
    await runTool('hd_device_info', { device: 'lab' }, profiles);
    expect(lastGet()![0]).toMatchObject({ host: '10.0.0.1' });
  });

  it('defaults to the first profile', async () => {
    await runTool('hd_device_info', {}, profiles);
    expect(lastGet()![0]).toMatchObject({ host: '1.2.3.4' });
  });

  it('lists the available aliases and touches no device on a bad alias', async () => {
    await expect(runTool('hd_device_info', { device: 'nope' }, profiles)).rejects.toThrow(/default, lab/);
    expect(isapiGet).not.toHaveBeenCalled();
  });
});

describe('unknown tools', () => {
  it('names the available tools instead of failing opaquely', async () => {
    await expect(runTool('hd_not_a_tool', {}, cfg)).rejects.toThrow(/hd_device_info/);
  });
});

describe('hd_channel_move runs the 3-PUT dance instead of the model discovering it', () => {
  // Mirrors the live ch2→ch12 move (2026-10-02): destination manual with its
  // own .254.13, source freed to plug&play, destination bound to the camera.
  const channels = {
    InputProxyChannel: [
      { id: 2, sourceInputPortDescriptor: { proxyProtocol: 'HIKVISION', ipAddress: '192.168.1.83', managePortNo: 8000, connMode: 'manual' } },
      { id: 12, sourceInputPortDescriptor: { proxyProtocol: 'HIKVISION', ipAddress: '192.168.254.13', managePortNo: 8000, connMode: 'plugplay' } },
    ],
  };
  const status = {
    InputProxyChannelStatus: [
      { id: 2, sourceInputPortDescriptor: { ipAddress: '192.168.254.18', connMode: 'plugplay' }, online: 'false', chanDetectResult: 'notExist' },
      { id: 12, sourceInputPortDescriptor: { ipAddress: '192.168.1.83', connMode: 'manual' }, online: 'true', chanDetectResult: 'connect' },
    ],
  };
  const move = { from: 2, to: 12, ipAddress: '192.168.1.83', user: 'admin', password: '0123456789abcdef', confirmed: true };
  const lastPuts = () => vi.mocked(isapiPut).mock.calls as unknown as [unknown, string, string][];

  beforeEach(() => {
    vi.mocked(isapiGet).mockImplementation(async (_c: DeviceConfig, path: string) => {
      if (path === '/ContentMgmt/InputProxy/channels') return channels;
      if (path === '/ContentMgmt/InputProxy/channels/status') return status;
      throw new Error(`endpoint unavailable: ${path}`);
    });
    vi.mocked(isapiPut).mockResolvedValue({});
  });

  it('refuses without confirmed and sends nothing', async () => {
    await expect(runTool('hd_channel_move', { ...move, confirmed: false }, cfg)).rejects.toThrow(/confirmed/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('dry_run prints the 3 steps in order with the password masked and sends nothing', async () => {
    const out = await runTool('hd_channel_move', move, cfg) as { dry_run: boolean; steps: { step: string; path: string; body: string }[] };
    expect(out.dry_run).toBe(true);
    expect(out.steps).toHaveLength(3);
    expect(out.steps[0].path).toBe('/ContentMgmt/InputProxy/channels/12');
    expect(out.steps[0].body).toContain('<connMode>manual</connMode>');
    expect(out.steps[0].body).toContain('<ipAddress>192.168.254.13</ipAddress>');
    expect(out.steps[1].path).toBe('/ContentMgmt/InputProxy/channels/2');
    expect(out.steps[1].body).toContain('<connMode>plugplay</connMode>');
    expect(out.steps[2].body).toContain('<ipAddress>192.168.1.83</ipAddress>');
    expect(JSON.stringify(out.steps)).not.toContain('0123456789abcdef');
    expect(JSON.stringify(out.steps)).toContain('***');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('skips step A when the destination is already manual', async () => {
    vi.mocked(isapiGet).mockImplementation(async (_c: DeviceConfig, path: string) => {
      if (path === '/ContentMgmt/InputProxy/channels') {
        return { InputProxyChannel: [{ id: 12, sourceInputPortDescriptor: { ipAddress: '192.168.254.13', connMode: 'manual' } }] };
      }
      return status;
    });
    const out = await runTool('hd_channel_move', { ...move, from: 12, to: 12, confirmed: true }, cfg).catch((e) => e as Error);
    // from === to is refused before any read: same channel is not a move.
    expect((out as Error).message).toMatch(/same channel/);
  });

  it('refuses a camera IP sitting on a third channel, naming it', async () => {
    vi.mocked(isapiGet).mockImplementation(async (_c: DeviceConfig, path: string) => {
      if (path === '/ContentMgmt/InputProxy/channels') {
        return { InputProxyChannel: [...channels.InputProxyChannel, { id: 5, sourceInputPortDescriptor: { ipAddress: '192.168.1.83', connMode: 'manual' } }] };
      }
      return status;
    });
    await expect(runTool('hd_channel_move', move, cfg)).rejects.toThrow(/channel 5/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('refuses to steal a channel holding a different camera', async () => {
    await expect(runTool('hd_channel_move', { ...move, ipAddress: '192.168.1.99' }, cfg)).rejects.toThrow(/never steals/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('sends the 3 PUTs in order and closes with both channels re-read', async () => {
    const out = await runTool('hd_channel_move', { ...move, dry_run: false }, cfg) as { moved: boolean; verify: { id: unknown; state: string }[] };
    expect(out.moved).toBe(true);
    const puts = lastPuts();
    expect(puts).toHaveLength(3);
    expect(puts.map((c) => c[1])).toEqual([
      '/ContentMgmt/InputProxy/channels/12',
      '/ContentMgmt/InputProxy/channels/2',
      '/ContentMgmt/InputProxy/channels/12',
    ]);
    // The real password goes on the wire, never the mask.
    expect(puts[2][2]).toContain('<password>0123456789abcdef</password>');
    expect(puts[2][2]).not.toContain('***');
    expect(out.verify.find((c) => Number(c.id) === 12)?.state).toBe('online');
    expect(out.verify.find((c) => Number(c.id) === 2)?.state).toBe('offline');
  });

  it('a 403 names account, duplicate IP and firmware instead of blaming one', async () => {
    vi.mocked(isapiPut).mockRejectedValue(new HcError('FORBIDDEN', 'Device HTTP 403'));
    const err = await runTool('hd_channel_move', { ...move, dry_run: false }, cfg).then(() => null, (e) => e as HcError);
    expect(err).toBeInstanceOf(HcError);
    expect((err as HcError).code).toBe('FORBIDDEN');
    const msg = (err as HcError).message;
    expect(msg).toMatch(/Administrator profile/);
    expect(msg).toMatch(/DUPLICATE IP/);
    expect(msg).toMatch(/FIRMWARE/);
    expect(msg).toMatch(/nothing was applied/);
  });

  it('is registered as a write', () => {
    expect(TOOL_DEFS.find((t) => t.name === 'hd_channel_move')?.write).toBe(true);
  });
});

describe('hd_channel_move keeps the camera password out of the chat', () => {
  // Same fixture shape as the dance block above.
  const channels = {
    InputProxyChannel: [
      { id: 2, sourceInputPortDescriptor: { proxyProtocol: 'HIKVISION', ipAddress: '192.168.1.83', managePortNo: 8000, connMode: 'manual' } },
      { id: 12, sourceInputPortDescriptor: { proxyProtocol: 'HIKVISION', ipAddress: '192.168.254.13', managePortNo: 8000, connMode: 'plugplay' } },
    ],
  };
  const status = {
    InputProxyChannelStatus: [
      { id: 2, sourceInputPortDescriptor: { ipAddress: '192.168.254.18', connMode: 'plugplay' }, online: 'false', chanDetectResult: 'notExist' },
      { id: 12, sourceInputPortDescriptor: { ipAddress: '192.168.1.83', connMode: 'manual' }, online: 'true', chanDetectResult: 'connect' },
    ],
  };
  const noChatMove = { from: 2, to: 12, ipAddress: '192.168.1.83', user: 'admin', confirmed: true };
  const puts = () => vi.mocked(isapiPut).mock.calls as unknown as [unknown, string, string][];

  beforeEach(() => {
    vi.mocked(isapiGet).mockImplementation(async (_c: DeviceConfig, path: string) => {
      if (path === '/ContentMgmt/InputProxy/channels') return channels;
      if (path === '/ContentMgmt/InputProxy/channels/status') return status;
      throw new Error(`endpoint unavailable: ${path}`);
    });
    vi.mocked(isapiPut).mockResolvedValue({});
  });

  it('useRecorderPassword sends the profile password without it crossing the chat', async () => {
    const out = await runTool('hd_channel_move', { ...noChatMove, useRecorderPassword: true, dry_run: false }, { ...cfg, pass: 'rec0rder-pw' }) as { moved: boolean };
    expect(out.moved).toBe(true);
    const bodies = puts().map((c) => c[2]).join('\n');
    expect(bodies).toContain('<password>rec0rder-pw</password>');
    expect(JSON.stringify(out)).not.toContain('rec0rder-pw');
  });

  it('a real run without any source refuses with the no-chat option, sending nothing', async () => {
    await expect(runTool('hd_channel_move', { ...noChatMove, dry_run: false }, cfg)).rejects.toThrow(/useRecorderPassword/);
    await expect(runTool('hd_channel_move', { ...noChatMove, dry_run: false }, cfg)).rejects.toThrow(/Never paste/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('dry_run without a source shows steps with no password element and sends nothing', async () => {
    const out = await runTool('hd_channel_move', noChatMove, cfg) as { dry_run: boolean; steps: { body: string }[]; password_source: string };
    expect(out.dry_run).toBe(true);
    expect(out.steps).toHaveLength(3);
    expect(JSON.stringify(out.steps)).not.toContain('<password>');
    expect(out.password_source).toMatch(/pending/);
    expect(isapiPut).not.toHaveBeenCalled();
  });
});

describe('alarm events (ISAPI chapter 12, arming mode)', () => {
  it('hd_event_capabilities asks the device which event types it can report', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ EventList: { Event: [{ type: 'VMD' }] } });
    await runTool('hd_event_capabilities', {}, cfg);
    expect(lastGet()![1]).toBe('/Event/notification/subscribeEventCap');
  });

  it('hd_event_stream reads the multipart stream and returns parsed events', async () => {
    vi.mocked(isapiStream).mockResolvedValue({
      parts: [
        { headers: 'Content-Type: application/xml', body: '<a/>', xml: { eventType: 'videoloss' } },
        { headers: 'Content-Type: application/xml', body: '<b/>', xml: { eventType: 'VMD' } },
      ],
      truncated: true,
      elapsedMs: 5000,
    });
    const out = (await runTool('hd_event_stream', {}, cfg)) as { events: unknown[]; returned: number; truncated: boolean };
    expect(out.returned).toBe(2);
    expect(out.truncated).toBe(true);
    expect(out.events[0]).toEqual({ eventType: 'videoloss' });
  });

  it('hd_event_stream returns JSON parts too (ACS terminals emit JSON, not XML)', async () => {
    // Measured live 2026-10-05 on a DS-K1T342MFWX-E1: alertStream parts are
    // application/json, so filtering on xml alone returned zero events.
    vi.mocked(isapiStream).mockResolvedValue({
      parts: [
        { headers: 'Content-Type: application/json', body: '{}', json: { eventType: 'AccessControllerEvent', eventState: 'active' } },
        { headers: 'Content-Type: application/xml', body: '<a/>', xml: { eventType: 'videoloss' } },
        { headers: 'Content-Type: text/plain', body: 'heartbeat' },
      ],
      truncated: true,
      elapsedMs: 5000,
    });
    const out = (await runTool('hd_event_stream', {}, cfg)) as { events: unknown[]; returned: number; parts: number };
    expect(out.returned).toBe(2);
    expect(out.parts).toBe(3);
    expect(out.events[0]).toEqual({ eventType: 'AccessControllerEvent', eventState: 'active' });
  });

  it('reports a truncated stream as expected, not as a failure', async () => {
    // The device never closes this connection, so `truncated: true` is the
    // normal outcome and the tool must not throw.
    vi.mocked(isapiStream).mockResolvedValue({ parts: [], truncated: true, elapsedMs: 5000 });
    const out = (await runTool('hd_event_stream', {}, cfg)) as { returned: number; truncated: boolean; hint: string };
    expect(out.returned).toBe(0);
    expect(out.truncated).toBe(true);
    expect(out.hint).toMatch(/interval/);
  });

  it('always passes a bounded budget so the call cannot hang the client', async () => {
    vi.mocked(isapiStream).mockResolvedValue({ parts: [], truncated: true, elapsedMs: 500 });
    await runTool('hd_event_stream', {}, cfg);
    const call = vi.mocked(isapiStream).mock.calls.at(-1)!;
    expect(call[1]).toBe('/Event/notification/alertStream');
    // Default covers the ~10 s device heartbeat: a shorter window usually
    // returns zero events and reads as "nothing is happening".
    expect(call[2]).toMatchObject({ budgetMs: 12000, maxParts: 20 });
  });

  it('rejects a budget above the ceiling before opening a socket', async () => {
    await expect(runTool('hd_event_stream', { budgetMs: 600_000 }, cfg)).rejects.toThrow();
    expect(isapiStream).not.toHaveBeenCalled();
  });

  it('rejects a budget below the floor so the stream is not useless', async () => {
    await expect(runTool('hd_event_stream', { budgetMs: 10 }, cfg)).rejects.toThrow();
    expect(isapiStream).not.toHaveBeenCalled();
  });

  it('hd_event_subscribe refuses without confirmation and never touches the device', async () => {
    await expect(runTool('hd_event_subscribe', { eventTypes: ['VMD'] }, cfg)).rejects.toThrow(/confirmed/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('hd_event_subscribe defaults to dry_run and prints the body it would send', async () => {
    const out = (await runTool('hd_event_subscribe', { eventTypes: ['VMD', 'diskfull'], confirmed: true }, cfg)) as
      { dry_run: boolean; path: string; method: string; body: { eventList: { event: { type: string }[] } } };
    expect(out.dry_run).toBe(true);
    expect(out.path).toBe('/Event/notification/subscribeEvent');
    expect(out.method).toBe('PUT');
    expect(out.body.eventList.event.map((e) => e.type)).toEqual(['VMD', 'diskfull']);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('hd_event_subscribe sends the ISAPI XML shape when dry_run is off', async () => {
    vi.mocked(isapiPut).mockResolvedValue({});
    await runTool('hd_event_subscribe', { eventTypes: ['VMD'], confirmed: true, dry_run: false }, cfg);
    const call = vi.mocked(isapiPut).mock.calls.at(-1)!;
    expect(call[1]).toBe('/Event/notification/subscribeEvent');
    expect(call[2]).toEqual({ eventList: { event: [{ type: 'VMD' }] } });
  });

  it('rejects an empty event type list', async () => {
    await expect(runTool('hd_event_subscribe', { eventTypes: [], confirmed: true }, cfg)).rejects.toThrow();
    expect(isapiPut).not.toHaveBeenCalled();
  });

  // Verified live 2026-09-30 on a DS-7616NXI-K2/16P/VPro V4.90.310 with an
  // operator-level account (lab-ro), re-measured 2026-10-01 with an
  // Administrator profile (admin): GET and PUT on
  // /Event/notification/subscribeEvent both answer 403 regardless of
  // account. Digest auth succeeded both times, so the password is fine;
  // the endpoint is closed on this firmware. The message must say what was
  // measured on both accounts, never blame credentials that already work,
  // and never fall back to the generic "lacks the permission" wording.
  it('explains a refused subscription as a firmware limit, not a wrong password', async () => {
    vi.mocked(isapiPut).mockRejectedValue(new HcError('FORBIDDEN', 'Device refused this operation (HTTP 403) on PUT /Event/notification/subscribeEvent. The credentials were accepted...'));
    const err = await runTool('hd_event_subscribe', { eventTypes: ['VMD'], confirmed: true, dry_run: false }, cfg)
      .then(() => null, (e) => e as HcError);
    expect(err).toBeInstanceOf(HcError);
    expect((err as HcError).code).toBe('FORBIDDEN');
    const m = (err as HcError).message;
    expect(m).toMatch(/firmware\/configuration limitation/i);
    expect(m).toMatch(/not a credentials problem/i);
    // The 403 was measured with both an operator account and an
    // Administrator profile: the message must say so instead of acquitting
    // or blaming accounts.
    expect(m).toMatch(/operator-level/i);
    expect(m).toMatch(/Administrator profile/i);
    // It must route the reader to what still works on this unit.
    expect(m).toMatch(/hd_event_stream/);
    expect(m).toMatch(/hd_event_capabilities/);
    // And it must not claim the account was the problem.
    expect(m).not.toMatch(/lacks the permission/i);
  });

  it('does not swallow a non-403 failure into the firmware explanation', async () => {
    vi.mocked(isapiPut).mockRejectedValue(new HcError('NETWORK', 'Device unreachable at http://10.0.0.1'));
    const err = await runTool('hd_event_subscribe', { eventTypes: ['VMD'], confirmed: true, dry_run: false }, cfg)
      .then(() => null, (e) => e as HcError);
    expect((err as HcError).code).toBe('NETWORK');
    expect((err as HcError).message).not.toMatch(/firmware\/configuration limitation/i);
  });
});

// Fixtures below are the real response shapes captured live from the operator's
// NVR (DS-7616NXI-K2/16P/VPro, V4.90.310), not invented ones. In particular
// `online` is the string "true"/"false" and `online` does not exist on
// /ContentMgmt/InputProxy/channels at all.
const LIVE = {
  '/System/deviceInfo': { deviceName: 'Network Video Recorder', model: 'DS-7616NXI-K2/16P/VPro', serialNumber: 'SN-1616260314', firmwareVersion: 'V4.90.310' },
  '/ContentMgmt/Storage/hdd': { hdd: { id: 2, hddName: 'hdd2', status: 'ok', capacity: 3815447, freeSpace: 1397760 } },
  '/ContentMgmt/InputProxy/channels/status': {
    InputProxyChannelStatus: [
      { id: 1, sourceInputPortDescriptor: { proxyProtocol: 'HIKVISION', ipAddress: '192.168.254.16', managePortNo: 8000, connMode: 'plugplay' }, online: 'true', chanDetectResult: 'connect' },
      { id: 2, sourceInputPortDescriptor: { proxyProtocol: 'HIKVISION', ipAddress: '192.168.254.2', managePortNo: 8000, connMode: 'plugplay' }, online: 'false', chanDetectResult: 'notExist' },
    ],
  },
  '/ContentMgmt/record/storageMounts': { Mount: [{ id: 5, path: '/dev/sdb', dir: '/sdb1', descr: 'disk2, mount1' }] },
};

/** Installs a per-path table. Pass an Error as the value to make that endpoint
 *  fail, which is how the permission-gated paths behave for real. */
function mockDevice(overrides: Record<string, unknown | Error> = {}) {
  const table: Record<string, unknown> = { ...LIVE };
  for (const [path, value] of Object.entries(overrides)) {
    if (value instanceof Error) delete table[path];
    else table[path] = value;
  }
  vi.mocked(isapiGet).mockImplementation(async (_c: DeviceConfig, path: string) => {
    if (!(path in table)) throw overrides[path] instanceof Error ? overrides[path] as Error : new Error(`endpoint unavailable: ${path}`);
    return table[path];
  });
}

type Health = {
  status: string;
  summary: string;
  host: string;
  profile: string;
  findings: { severity: string; code: string; message: string; drill_into?: string }[];
  channels: { total: number; online: number; offline: number; unknown: number; detail: { id: unknown; state: string; advice?: string }[] };
  disks: { total: number; worstUsedPercent: number };
  degraded: { endpoint: string; error: string }[];
  events: { windowMs: number; types: string[] } | null;
  device: { model: string; firmware: string } | null;
};

const codes = (h: Health) => h.findings.map((f) => f.code);

describe('hd_event_http_*: Listening Mode, the push counterpart of Arming Mode', () => {
  // Shape measured live on 2026-10-01 (DS-7616NXI-K2/16P/VPro, V4.90.310): the
  // device answers this endpoint with a single collapsed child, no list wrapper.
  const emptySlot = {
    HttpHostNotification: { id: 1, url: '', protocolType: 'HTTP', parameterFormatType: 'XML', addressingFormatType: 'hostname', hostName: '', portNo: 80, httpAuthenticationMethod: 'none' },
  };

  it('calls an empty slot empty instead of leaving the reader with url:""', async () => {
    vi.mocked(isapiGet).mockResolvedValue(emptySlot);
    const out = (await runTool('hd_event_http_hosts', {}, cfg)) as { hosts: Record<string, unknown>[]; configured: number };
    expect(out.hosts[0].state).toBe('empty');
    expect(out.hosts[0].target).toBe(null);
    expect(String(out.hosts[0].advice)).toMatch(/listen-events/);
    expect(out.configured).toBe(0);
    // The raw field survives next to the translation, per the repo rule.
    expect(out.hosts[0].portNo).toBe(80);
  });

  it('marks a configured host and reports where the device will push', async () => {
    vi.mocked(isapiGet).mockResolvedValue({
      HttpHostNotification: [{ id: 1, url: 'http://10.0.0.5:8899/', ipAddress: '10.0.0.5', addressingFormatType: 'ipaddress', portNo: 8899 }],
    });
    const out = (await runTool('hd_event_http_hosts', {}, cfg)) as { hosts: Record<string, unknown>[]; configured: number };
    expect(out.hosts).toHaveLength(1);
    expect(out.hosts[0].state).toBe('configured');
    expect(out.hosts[0].target).toBe('http://10.0.0.5:8899/');
    expect(out.configured).toBe(1);
  });

  describe('hd_event_watch', () => {
  // The receiver binds the port the RECORDER targets, so the slot decides the
  // port. Port 0 is not usable (the device would have no fixed port to hit), so
  // these tests use real high ports and let the OS confirm the bind.
  const slot = (ip: string, port: number) => ({
    HttpHostNotification: [{ id: 1, url: '/', ipAddress: ip, portNo: port, addressingFormatType: 'ipaddress', protocolType: 'HTTP' }],
  });
  const freePort = async (): Promise<number> => {
    const s = createServer();
    await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
    const p = (s.address() as AddressInfo).port;
    await new Promise<void>((ok) => s.close(() => ok()));
    return p;
  };
  const alarmXml = (channel: number, at: string): string =>
    `<?xml version="1.0" encoding="UTF-8"?><NotificationAlert><eventType>VMD</eventType><eventState>active</eventState><dateTime>${at}</dateTime><channelID>${channel}</channelID><eventDescription>Motion</eventDescription></NotificationAlert>`;

  it('binds the port from the slot, not a random one, and returns what arrived', async () => {
    const port = await freePort();
    vi.mocked(isapiGet).mockResolvedValue(slot('127.0.0.1', port));
    const watch = runTool('hd_event_watch', { budgetMs: 8000, maxEvents: 1, any_source: true }, cfg);
    // Give the listener a moment, then POST like the recorder does.
    await new Promise((ok) => setTimeout(ok, 150));
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/xml' },
      body: alarmXml(8, '2026-10-01T14:48:27-06:00'),
    });
    // 2xx is mandatory: a non-2xx makes the device treat the upload as failed
    // and retry it forever.
    expect(res.status).toBe(200);
    const out = (await watch) as { listening: Record<string, unknown>; events_received: number; events: Record<string, unknown>[] };
    expect(out.listening.port).toBe(port);
    expect(out.events_received).toBe(1);
    expect(out.events[0].brief).toMatchObject({ eventType: 'VMD', eventState: 'active', channel: 8 });
  });

  it('never mutates the recorder: it only reads the slot', async () => {
    const port = await freePort();
    vi.mocked(isapiGet).mockResolvedValue(slot('127.0.0.1', port));
    await runTool('hd_event_watch', { budgetMs: 1000 }, cfg);
    expect(isapiPut).not.toHaveBeenCalled();
    expect(isapiPost).not.toHaveBeenCalled();
    expect(isapiDelete).not.toHaveBeenCalled();
  });

  it('refuses when the slot id does not exist, and says what to do instead', async () => {
    vi.mocked(isapiGet).mockResolvedValue(slot('127.0.0.1', 9999));
    await expect(runTool('hd_event_watch', { id: 4 }, cfg)).rejects.toThrow(/hd_event_http_set/);
  });

  it('reports the silent failure of push mode: slot points at another machine', async () => {
    const port = await freePort();
    // 203.0.113.0/24 is TEST-NET-3 (RFC 5737): guaranteed never a local NIC.
    vi.mocked(isapiGet).mockResolvedValue(slot('203.0.113.7', port));
    const out = (await runTool('hd_event_watch', { budgetMs: 1000 }, cfg)) as {
      events_received: number; finding: string; next_steps: string[]; target_is_this_machine: boolean;
    };
    expect(out.events_received).toBe(0);
    expect(out.target_is_this_machine).toBe(false);
    // An empty list is not a finding; these are the reasons it can be empty.
    expect(out.finding).toMatch(/No POST/);
    expect(String(out.next_steps.join(' '))).toMatch(/203\.0\.113\.7/);
    expect(String(out.next_steps.join(' '))).toMatch(/hd_event_http_set/);
  });

  it('explains EADDRINUSE as the running receiver, not as a mystery', async () => {
    const port = await freePort();
    const hog = createServer();
    await new Promise<void>((ok) => hog.listen(port, '0.0.0.0', ok));
    try {
      vi.mocked(isapiGet).mockResolvedValue(slot('127.0.0.1', port));
      await expect(runTool('hd_event_watch', { budgetMs: 1000 }, cfg)).rejects.toThrow(new RegExp(`Port ${port} is already in use`));
      await expect(runTool('hd_event_watch', { budgetMs: 1000 }, cfg)).rejects.toThrow(/pnpm listen-events/);
    } finally {
      await new Promise<void>((ok) => hog.close(() => ok()));
    }
  });

    it('needs no confirmation: listening changes nothing', () => {
      const w = TOOL_DEFS.find((t) => t.name === 'hd_event_watch');
      expect(w?.write).toBe(false);
    });
  });

  it('refuses to configure a host without explicit approval and sends nothing', async () => {
    await expect(runTool('hd_event_http_set', { ipAddress: '10.0.0.5' }, cfg)).rejects.toThrow(/Refused/);
    expect(isapiPut).not.toHaveBeenCalled();
  });
  it('is dry_run by default, printing the exact XML the device would receive', async () => {
    const out = (await runTool('hd_event_http_set', { ipAddress: '10.0.0.5', confirmed: true }, cfg)) as {
      dry_run: boolean;
      body: string;
    };
    expect(out.dry_run).toBe(true);
    // XML the firmware accepts (§16.2.156/158, List wrapper): no eventMode,
    // isapi.org namespace. Bare node or JSON answers HTTP 400 on V4.90.310.
    expect(out.body).toContain('<HttpHostNotificationList');
    expect(out.body).toContain('<ipAddress>10.0.0.5</ipAddress>');
    expect(out.body).toContain('<addressingFormatType>ipaddress</addressingFormatType>');
    expect(out.body).toContain('<portNo>8899</portNo>');
    expect(out.body).toContain('<httpAuthenticationMethod>none</httpAuthenticationMethod>');
    expect(out.body).toContain('http://www.isapi.org/ver20/XMLSchema');
    expect(out.body).not.toContain('eventMode');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('PUTs the host as XML to the same path the device reported, once approved', async () => {
    vi.mocked(isapiPut).mockResolvedValue({ statusCode: 1 });
    await runTool('hd_event_http_set', { ipAddress: '10.0.0.5', confirmed: true, dry_run: false }, cfg);
    const [callCfg, path, body] = vi.mocked(isapiPut).mock.calls.at(-1)!;
    // runTool normalizes a bare DeviceConfig into a named profile, so compare
    // the connection fields, not object identity.
    expect(callCfg).toMatchObject({ host: '1.2.3.4', user: 'u' });
    expect(path).toBe('/Event/notification/httpHosts');
    expect(typeof body).toBe('string');
    expect(body as string).toContain('<ipAddress>10.0.0.5</ipAddress>');
  });

  it('needs exactly one kind of address', async () => {
    await expect(runTool('hd_event_http_set', { ipAddress: '10.0.0.5', host: 'nvr', confirmed: true }, cfg)).rejects.toThrow();
    await expect(runTool('hd_event_http_set', { confirmed: true }, cfg)).rejects.toThrow();
  });

  it('tests the chain against the host already stored on the device', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ HttpHostNotification: { id: 1, url: 'http://10.0.0.5:8899/', ipAddress: '10.0.0.5', portNo: 8899 } });
    vi.mocked(isapiPost).mockResolvedValue({ errorDescription: 'success' });
    const out = (await runTool('hd_event_http_test', { id: 1 }, cfg)) as { target: string };
    expect(out.target).toBe('http://10.0.0.5:8899/');
    expect(vi.mocked(isapiPost).mock.calls.at(-1)![1]).toBe('/Event/notification/httpHosts/1/test');
  });

  it('says there is nothing to test when that id is not configured', async () => {
    vi.mocked(isapiGet).mockResolvedValue(emptySlot);
    await expect(runTool('hd_event_http_test', { id: 7 }, cfg)).rejects.toThrow(/No listening host with id 7/);
    expect(isapiPost).not.toHaveBeenCalled();
  });

  it('explains a 403 as a unit limitation, not a wrong password', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ HttpHostNotification: { id: 1, url: 'http://10.0.0.5:8899/' } });
    vi.mocked(isapiPost).mockRejectedValue(new HcError('FORBIDDEN', 'Device refused this operation (HTTP 403)'));
    await expect(runTool('hd_event_http_test', { id: 1 }, cfg)).rejects.toThrow(/V4\.90\.310[\s\S]*Arming Mode|Arming Mode/);
  });

  it('refuses to touch a trigger without explicit approval and PUTs nothing', async () => {
    vi.mocked(isapiGet).mockResolvedValue({
      id: 'VMD-8',
      eventType: 'VMD',
      dynVideoInputChannelID: 8,
      EventTriggerNotificationList: {
        EventTriggerNotification: { id: 'record-8', notificationMethod: 'record', dynVideoInputID: 8 },
      },
    });
    await expect(runTool('hd_event_trigger_set', { triggerId: 'VMD-8', notifications: [{ id: 'center-8', notificationMethod: 'center' }] }, cfg)).rejects.toThrow(/Refused/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('merges: keeps the existing linkage and only adds the missing notification', async () => {
    vi.mocked(isapiGet).mockResolvedValue({
      id: 'VMD-8',
      eventType: 'VMD',
      dynVideoInputChannelID: 8,
      EventTriggerNotificationList: {
        EventTriggerNotification: { id: 'record-8', notificationMethod: 'record', dynVideoInputID: 8 },
      },
    });
    const out = (await runTool('hd_event_trigger_set', { triggerId: 'VMD-8', notifications: [{ id: 'center-8', notificationMethod: 'center' }], confirmed: true }, cfg)) as {
      dry_run: boolean;
      kept: string[];
      added: string[];
      body: string;
    };
    expect(out.dry_run).toBe(true);
    expect(out.kept).toEqual(['record-8']);
    expect(out.added).toEqual(['center-8']);
    // Full trigger document (§16.2.132, isapi.org namespace), never a bare node.
    expect(out.body).toContain('<EventTrigger version="2.0"');
    expect(out.body).toContain('<id>VMD-8</id>');
    expect(out.body).toContain('<notificationMethod>center</notificationMethod>');
    expect(out.body).toContain('<notificationMethod>record</notificationMethod>');
    expect(out.body).toContain('<dynVideoInputID>8</dynVideoInputID>');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('is idempotent: a notification that is already there is skipped, not duplicated', async () => {
    vi.mocked(isapiGet).mockResolvedValue({
      id: 'VMD-8',
      eventType: 'VMD',
      dynVideoInputChannelID: 8,
      EventTriggerNotificationList: {
        EventTriggerNotification: [
          { id: 'record-8', notificationMethod: 'record', dynVideoInputID: 8 },
          { id: 'center-8', notificationMethod: 'center' },
        ],
      },
    });
    const out = (await runTool('hd_event_trigger_set', { triggerId: 'VMD-8', notifications: [{ id: 'center-8', notificationMethod: 'center' }], confirmed: true }, cfg)) as {
      added: string[];
      skipped: string[];
      body: string;
    };
    expect(out.added).toEqual([]);
    expect(out.skipped).toEqual(['center-8']);
    expect(out.body.match(/<id>center-8<\/id>/g)).toHaveLength(1);
  });

  it('says there is nothing to link when the trigger id does not exist', async () => {
    vi.mocked(isapiGet).mockResolvedValue({});
    await expect(runTool('hd_event_trigger_set', { triggerId: 'VMD-99', notifications: [{ id: 'center-99', notificationMethod: 'center' }], confirmed: true }, cfg)).rejects.toThrow(/No trigger VMD-99/);
    expect(isapiPut).not.toHaveBeenCalled();
  });
});

describe('hd_site_health: the composed answer', () => {
  it('reads the four endpoints it needs and nothing else', async () => {
    mockDevice();
    await runTool('hd_site_health', {}, cfg);
    expect(vi.mocked(isapiGet).mock.calls.map((c) => c[1]).sort()).toEqual([
      '/ContentMgmt/InputProxy/channels/status',
      '/ContentMgmt/Storage/hdd',
      '/ContentMgmt/record/storageMounts',
      '/System/deviceInfo',
    ]);
  });

  it('reports a healthy site as ok with no findings', async () => {
    mockDevice({
      '/ContentMgmt/Storage/hdd': { hdd: { id: 1, hddName: 'hdd1', status: 'ok', capacity: 3815447, freeSpace: 3433902 } },
      '/ContentMgmt/InputProxy/channels/status': { InputProxyChannelStatus: [{ id: 1, sourceInputPortDescriptor: { ipAddress: '10.0.0.1' }, online: 'true', chanDetectResult: 'connect' }] },
    });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.status).toBe('ok');
    expect(h.findings).toEqual([]);
    expect(h.channels).toMatchObject({ total: 1, online: 1, offline: 0 });
  });

  it('never writes: it composes GETs only', async () => {
    mockDevice();
    await runTool('hd_site_health', {}, cfg);
    expect(isapiPut).not.toHaveBeenCalled();
    expect(isapiStream).not.toHaveBeenCalled();
  });

  it('identifies the device so the report is attributable', async () => {
    mockDevice();
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.device).toMatchObject({ model: 'DS-7616NXI-K2/16P/VPro', firmware: 'V4.90.310' });
    expect(h.host).toBe('1.2.3.4');
  });
});

describe('hd_site_health: the online-is-a-string trap', () => {
  it('reads "false" as offline, not as a truthy non-empty string', async () => {
    // `if (c.online)` would mark this camera ONLINE, because "false" is truthy.
    mockDevice();
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.channels.offline).toBe(1);
    expect(h.channels.online).toBe(1);
    expect(h.channels.detail.find((c) => c.id === 2)?.state).toBe('offline');
  });

  it('still accepts a real boolean, in case a firmware sends one', async () => {
    mockDevice({
      '/ContentMgmt/InputProxy/channels/status': {
        InputProxyChannelStatus: [
          { id: 1, sourceInputPortDescriptor: {}, online: true },
          { id: 2, sourceInputPortDescriptor: {}, online: false },
        ],
      },
    });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.channels).toMatchObject({ online: 1, offline: 1, unknown: 0 });
  });

  it('treats a missing online field as unknown, never as offline', async () => {
    // `online` does not exist on /ContentMgmt/InputProxy/channels. Reporting
    // those as down would invent a full-site outage out of a schema difference.
    mockDevice({
      '/ContentMgmt/InputProxy/channels/status': {
        InputProxyChannelStatus: [{ id: 1, sourceInputPortDescriptor: { ipAddress: '10.0.0.1' } }],
      },
    });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.channels).toMatchObject({ total: 1, online: 0, offline: 0, unknown: 1 });
    expect(codes(h)).toContain('CHANNEL_STATE_UNKNOWN');
    expect(h.findings.find((f) => f.code === 'CHANNEL_STATE_UNKNOWN')?.severity).toBe('info');
    expect(codes(h)).not.toContain('CAMERAS_OFFLINE');
  });

  it('turns chanDetectResult into an actionable next step', async () => {
    mockDevice({
      '/ContentMgmt/InputProxy/channels/status': {
        InputProxyChannelStatus: [
          { id: 1, sourceInputPortDescriptor: { ipAddress: '10.0.0.9', managePortNo: 554 }, online: 'false', chanDetectResult: 'netUnreachable' },
        ],
      },
    });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.channels.detail[0].advice).toMatch(/subnet|gateway|firewall/i);
  });

  it('escalates to critical when every single camera is down', async () => {
    mockDevice({
      '/ContentMgmt/InputProxy/channels/status': {
        InputProxyChannelStatus: [
          { id: 1, sourceInputPortDescriptor: {}, online: 'false', chanDetectResult: 'notExist' },
          { id: 2, sourceInputPortDescriptor: {}, online: 'false', chanDetectResult: 'notExist' },
        ],
      },
    });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.findings.find((f) => f.code === 'CAMERAS_OFFLINE')?.severity).toBe('critical');
    expect(h.status).toBe('critical');
  });

  it('stays a warning when only some cameras are down', async () => {
    mockDevice();
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.findings.find((f) => f.code === 'CAMERAS_OFFLINE')?.severity).toBe('warning');
  });
});

describe('hd_site_health: disk thresholds', () => {
  const withDisk = (usedPercent: number, status = 'ok') => {
    const cap = 1000;
    mockDevice({
      '/ContentMgmt/Storage/hdd': { hdd: { id: 1, hddName: 'hdd1', status, capacity: cap, freeSpace: cap - Math.round((cap * usedPercent) / 100) } },
    });
  };

  it('warns at the warning threshold', async () => {
    withDisk(85);
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.findings.find((f) => f.code === 'DISK_USAGE')?.severity).toBe('warning');
    expect(codes(h)).not.toContain('DISK_FULL');
  });

  it('goes critical at the critical threshold', async () => {
    withDisk(93);
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.findings.find((f) => f.code === 'DISK_FULL')?.severity).toBe('critical');
    expect(h.status).toBe('critical');
  });

  it('honours caller-supplied thresholds, because "full" is site policy', async () => {
    withDisk(70);
    const h = (await runTool('hd_site_health', { diskWarnPercent: 60, diskCriticalPercent: 65 }, cfg)) as Health;
    expect(codes(h)).toContain('DISK_FULL');
  });

  it('rejects thresholds that overlap instead of silently picking one', async () => {
    mockDevice();
    await expect(runTool('hd_site_health', { diskWarnPercent: 90, diskCriticalPercent: 80 }, cfg)).rejects.toThrow();
    expect(isapiGet).not.toHaveBeenCalled();
  });

  it('flags a disk whose status is not ok even when it has room', async () => {
    withDisk(10, 'error');
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    const f = h.findings.find((x) => x.code === 'DISK_HEALTH');
    expect(f?.severity).toBe('critical');
    // It should say which tool answers it rather than leaving the agent to guess.
    expect(f?.drill_into).toBe('hd_smart_test');
  });

  it('reports zero disks instead of an empty happy path', async () => {
    mockDevice({ '/ContentMgmt/Storage/hdd': {} });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(codes(h)).toContain('NO_DISKS');
    expect(h.status).toBe('critical');
  });

  it('warns when nothing is mounted: a healthy disk nobody writes to', async () => {
    mockDevice({ '/ContentMgmt/record/storageMounts': { Mount: [] } });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(codes(h)).toContain('NO_STORAGE_MOUNTS');
  });

  it('handles several disks reported as a repeated tag', async () => {
    mockDevice({
      '/ContentMgmt/Storage/hdd': {
        hdd: [
          { id: 1, hddName: 'hdd1', status: 'ok', capacity: 1000, freeSpace: 200 },
          { id: 2, hddName: 'hdd2', status: 'ok', capacity: 1000, freeSpace: 950 },
        ],
      },
    });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.disks.total).toBe(2);
    expect(h.disks.worstUsedPercent).toBe(80);
    expect(codes(h)).toEqual(expect.arrayContaining(['DISK_USAGE']));
  });

  it('does not emit a NaN usedPercent for a zero-capacity entry', async () => {
    // NaN serialises to null, which reads as "no data" and hides a dead disk.
    mockDevice({ '/ContentMgmt/Storage/hdd': { hdd: { id: 1, hddName: 'hdd1', status: 'ok', capacity: 0, freeSpace: 0 } } });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.disks.worstUsedPercent).toBe(0);
    expect((h.findings.find((f) => f.code === 'DISK_USAGE')?.message as string | undefined) ?? '').not.toContain('null');
  });
});

describe('hd_site_health: partial failures stay visible', () => {
  const forbidden = () => Object.assign(new Error('Device denied this operation (HTTP 403).'), { code: 'FORBIDDEN' });

  it('reports a denied disk endpoint as UNKNOWN, not as "no disks"', async () => {
    // The most dangerous bug this tool could have: a 403 becoming NO_DISKS.
    mockDevice({ '/ContentMgmt/Storage/hdd': forbidden() });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(codes(h)).toContain('STORAGE_UNREPORTED');
    expect(codes(h)).not.toContain('NO_DISKS');
    expect(h.degraded.map((d) => d.endpoint)).toContain('/ContentMgmt/Storage/hdd');
    expect(h.status).toBe('critical');
  });

  it('reports a denied channel endpoint as UNKNOWN, not as "all cameras down"', async () => {
    mockDevice({ '/ContentMgmt/InputProxy/channels/status': forbidden() });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(codes(h)).toContain('CHANNEL_STATUS_UNREPORTED');
    expect(codes(h)).not.toContain('CAMERAS_OFFLINE');
    expect(h.channels).toMatchObject({ total: 0, online: 0, offline: 0, unknown: 0 });
  });

  it('keeps reporting the parts that did answer', async () => {
    mockDevice({
      '/ContentMgmt/Storage/hdd': forbidden(),
      '/ContentMgmt/InputProxy/channels/status': forbidden(),
    });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.degraded).toHaveLength(2);
    expect(h.device?.model).toBe('DS-7616NXI-K2/16P/VPro');
    expect(h.summary).toContain('2 endpoint(s)');
  });

  it('does not throw when every endpoint fails', async () => {
    mockDevice({
      '/System/deviceInfo': forbidden(),
      '/ContentMgmt/Storage/hdd': forbidden(),
      '/ContentMgmt/InputProxy/channels/status': forbidden(),
      '/ContentMgmt/record/storageMounts': forbidden(),
    });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.degraded).toHaveLength(4);
    expect(h.device).toBeNull();
    expect(h.status).toBe('critical');
  });

  it('names the tool that drills into each finding', async () => {
    mockDevice({ '/ContentMgmt/Storage/hdd': forbidden() });
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(h.findings.find((f) => f.code === 'STORAGE_UNREPORTED')?.drill_into).toBe('hd_storage_checks');
  });
});

describe('hd_site_health: alarms are opt-in', () => {
  it('does not open the alarm stream by default', async () => {
    mockDevice();
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(isapiStream).not.toHaveBeenCalled();
    expect(h.events).toBeNull();
  });

  it('reads a bounded alarm window when asked, and reports what arrived', async () => {
    mockDevice();
    vi.mocked(isapiStream).mockResolvedValue({
      parts: [
        { headers: '', body: '', xml: { eventType: 'videoloss' } },
        { headers: '', body: '', xml: { eventType: 'VMD' } },
        { headers: '', body: '', xml: { eventType: 'videoloss' } },
      ],
      truncated: true,
      elapsedMs: 2000,
    });
    const h = (await runTool('hd_site_health', { includeEvents: true, eventBudgetMs: 2000 }, cfg)) as Health;
    const call = vi.mocked(isapiStream).mock.calls.at(-1)!;
    expect(call[1]).toBe('/Event/notification/alertStream');
    expect(call[2]).toMatchObject({ budgetMs: 2000 });
    // de-duplicated: the same alarm type twice is one fact, not two.
    expect(h.events?.types).toEqual(['videoloss', 'VMD']);
  });

  it('raises alarm-shaped events above plain ones', async () => {
    mockDevice();
    vi.mocked(isapiStream).mockResolvedValue({ parts: [{ headers: '', body: '', xml: { eventType: 'diskfull' } }], truncated: true, elapsedMs: 1000 });
    const h = (await runTool('hd_site_health', { includeEvents: true }, cfg)) as Health;
    expect(h.findings.find((f) => f.code === 'ACTIVE_EVENTS')?.severity).toBe('warning');
  });

  it('leaves an empty alarm window out of the findings entirely', async () => {
    // The NVR is quiet inside the budget; that is not news.
    mockDevice();
    vi.mocked(isapiStream).mockResolvedValue({ parts: [], truncated: true, elapsedMs: 2000 });
    const h = (await runTool('hd_site_health', { includeEvents: true }, cfg)) as Health;
    expect(codes(h)).not.toContain('ACTIVE_EVENTS');
    expect(h.events?.types).toEqual([]);
  });

  it('a failed alarm read degrades the report instead of failing it', async () => {
    mockDevice();
    vi.mocked(isapiStream).mockRejectedValue(new Error('Device HTTP 403 on GET /ISAPI/Event/notification/alertStream'));
    const h = (await runTool('hd_site_health', { includeEvents: true }, cfg)) as Health;
    expect(h.degraded.map((d) => d.endpoint)).toContain('/Event/notification/alertStream');
    // Storage and channels still reported.
    expect(h.disks.total).toBe(1);
  });

  it('raises a finding when the alarm stream was requested and refused', async () => {
    // Regression: a 403 on a limited account only landed in `degraded`, so the
    // agent could read "no events" and repeat it. A requested source that
    // fails must never look like a source that is quiet.
    mockDevice();
    vi.mocked(isapiStream).mockRejectedValue(new Error('Device HTTP 403 on GET /ISAPI/Event/notification/alertStream'));
    const h = (await runTool('hd_site_health', { includeEvents: true }, cfg)) as Health;
    const f = h.findings.find((x) => x.code === 'EVENT_STREAM_UNREPORTED');
    expect(f).toBeDefined();
    expect(f?.severity).toBe('warning');
    expect(f?.drill_into).toBe('hd_event_stream');
    expect(f?.message).toContain('403');
    // And the report still carries the rest of the site.
    expect(h.channels.total).toBe(2);
    expect(codes(h)).not.toContain('ACTIVE_EVENTS');
  });

  it('does not raise that finding when the caller never asked for events', async () => {
    mockDevice();
    vi.mocked(isapiStream).mockRejectedValue(new Error('boom'));
    const h = (await runTool('hd_site_health', {}, cfg)) as Health;
    expect(codes(h)).not.toContain('EVENT_STREAM_UNREPORTED');
  });

  it('rejects an unbounded alarm window before opening a socket', async () => {
    mockDevice();
    await expect(runTool('hd_site_health', { includeEvents: true, eventBudgetMs: 600_000 }, cfg)).rejects.toThrow();
    expect(isapiStream).not.toHaveBeenCalled();
  });
});

// The raw ISAPI row is a trap for an agent: `online` is the STRING "false",
// which is truthy, so `if (c.online)` reports every camera online. These tests
// pin that hd_channel_status resolves it, and says so in words.
describe('hd_channel_status speaks in words, not firmware codes', () => {
  type Chan = { id: number; ip?: string; state: string; detect?: string; advice?: string };
  type Status = { total: number; online: number; offline: number; unknown: number; channels: Chan[]; hint: string };

  it('resolves the string online into counts', async () => {
    mockDevice();
    const r = (await runTool('hd_channel_status', {}, cfg)) as Status;
    expect(r.total).toBe(2);
    expect(r.online).toBe(1);
    expect(r.offline).toBe(1);
    expect(r.unknown).toBe(0);
  });

  it('an offline channel carries the cause and what to do about it', async () => {
    mockDevice();
    const r = (await runTool('hd_channel_status', {}, cfg)) as Status;
    const down = r.channels.find((c) => c.state === 'offline');
    expect(down?.detect).toBe('notExist');
    expect(down?.advice).toMatch(/cannot reach the camera/i);
  });

  it('does not hand back the raw "false" string where an agent would read it as truthy', async () => {
    mockDevice();
    const r = (await runTool('hd_channel_status', {}, cfg)) as Status;
    for (const c of r.channels) expect(c).not.toHaveProperty('online');
  });

  it('an absent online field is unknown, never offline', async () => {
    mockDevice({
      '/ContentMgmt/InputProxy/channels/status': { InputProxyChannelStatus: [{ id: 9, chanDetectResult: 'notExist' }] },
    });
    const r = (await runTool('hd_channel_status', {}, cfg)) as Status;
    expect(r.unknown).toBe(1);
    expect(r.offline).toBe(0);
  });

  it('the hint tells the agent the states are already translated', async () => {
    mockDevice();
    const r = (await runTool('hd_channel_status', {}, cfg)) as Status;
    expect(r.hint).toMatch(/online \| offline \| unknown/);
  });

  it('speaks the same vocabulary as hd_site_health', async () => {
    mockDevice();
    const r = (await runTool('hd_channel_status', {}, cfg)) as Status;
    const h = (await runTool('hd_site_health', {}, cfg)) as { channels: { total: number; online: number; offline: number; unknown: number } };
    expect({ total: r.total, online: r.online, offline: r.offline, unknown: r.unknown }).toEqual({
      total: h.channels.total,
      online: h.channels.online,
      offline: h.channels.offline,
      unknown: h.channels.unknown,
    });
  });
});

describe('hd_net_check answers network-or-device in one call', () => {
  type Target = { host: string; label: string; verdict: string; advice: string; open_ports: { port: number }[] };
  type Net = { total: number; up: number; down: number; ports_closed: number; targets: Target[]; degraded?: unknown[]; hint: string };

  /** Real loopback sockets: the probe path is real, only ISAPI is mocked. */
  async function withEchoServer(fn: (port: number) => Promise<void>): Promise<void> {
    const { createServer } = await import('node:net');
    const server = createServer((sock) => sock.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      await fn((server.address() as { port: number }).port);
    } finally {
      server.close();
    }
  }

  it('marks an answering host up and reports the open port', async () => {
    await withEchoServer(async (port) => {
      const r = (await runTool('hd_net_check', { hosts: ['127.0.0.1'], ports: [port], discover: false, timeoutMs: 300 }, cfg)) as Net;
      const loop = r.targets.find((t) => t.host === '127.0.0.1');
      expect(loop?.verdict).toBe('host_up');
      expect(loop?.open_ports).toEqual([{ port, latencyMs: expect.any(Number) }]);
    });
  });

  it('a refused port is ports_closed, never host_down', async () => {
    const { createServer } = await import('node:net');
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const closed = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const r = (await runTool('hd_net_check', { hosts: ['127.0.0.1'], ports: [closed], discover: false, timeoutMs: 1000 }, cfg)) as Net;
    const loop = r.targets.find((t) => t.host === '127.0.0.1');
    expect(loop?.verdict).toBe('ports_closed');
    expect(r.ports_closed).toBe(1);
  });

  it('an offline camera that answers is a credentials problem, not a cable', async () => {
    await withEchoServer(async (port) => {
      mockDevice({
        '/ContentMgmt/InputProxy/channels/status': {
          InputProxyChannelStatus: [{
            id: 3, online: 'false', chanDetectResult: 'userLocked',
            sourceInputPortDescriptor: { ipAddress: '127.0.0.1', managePortNo: 8000 },
          }],
        },
      });
      const r = (await runTool('hd_net_check', { hosts: [], ports: [port], discover: true, timeoutMs: 300 }, { ...cfg, host: '10.255.255.1' })) as Net;
      const cam = r.targets.find((t) => t.label === 'camera ch3');
      expect(cam?.verdict).toBe('host_up');
      expect(cam?.advice).toMatch(/credentials or protocol/);
    });
  });

  it('a dead discovery still probes the explicit hosts and says so', async () => {
    await withEchoServer(async (port) => {
      mockDevice({ '/ContentMgmt/InputProxy/channels/status': new Error('403nahm') });
      const r = (await runTool('hd_net_check', { hosts: ['127.0.0.1'], ports: [port], discover: true, timeoutMs: 300 }, cfg)) as Net;
      expect(r.degraded?.length).toBe(1);
      expect(r.up).toBe(1);
    });
  });

  it('rejects absurd bounds instead of hanging the client', async () => {
    await expect(runTool('hd_net_check', { ports: [], discover: false }, cfg)).rejects.toThrow();
    await expect(runTool('hd_net_check', { timeoutMs: 600_000, discover: false }, cfg)).rejects.toThrow();
  });
});

describe('hd_knowledge_search: offline docs, no device needed', () => {
  type Know = { hits: unknown[]; indexed_docs: number; corpus_hint?: string };

  // Development machines DO have a corpus at the repo root, and discovery now
  // climbs up to find it, so pin the engine to a path that cannot exist: this
  // test is about running with no device, not about which corpus is on disk.
  async function offline<T>(fn: () => Promise<T>): Promise<T> {
    const prev = process.env.HIKMCP_KNOWLEDGE_DIR;
    process.env.HIKMCP_KNOWLEDGE_DIR = '/nonexistent-hikmcp-corpus';
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete process.env.HIKMCP_KNOWLEDGE_DIR;
      else process.env.HIKMCP_KNOWLEDGE_DIR = prev;
    }
  }

  it('answers from the local corpus without resolving a device profile', async () => {
    // No corpus reachable, so the engine reports the hint instead of throwing —
    // and it never touched ISAPI to get there.
    const out = await offline(() => runTool('hd_knowledge_search', { query: 'statusCode', topK: 3 }, cfg) as Promise<Know>);
    expect(Array.isArray(out.hits)).toBe(true);
    expect(typeof out.indexed_docs).toBe('number');
    expect(out.corpus_hint).toMatch(/extract-manuals/);
    expect(isapiGet).not.toHaveBeenCalled();
  });

  it('works with an empty profile list (no credentials at all)', async () => {
    const out = await offline(() => runTool('hd_knowledge_search', { query: 'multipart' }, []) as Promise<Know>);
    expect(out.corpus_hint).toMatch(/extract-manuals/);
  });

  it('rejects a query that is too short before doing anything', async () => {
    await expect(runTool('hd_knowledge_search', { query: 'a' }, cfg)).rejects.toThrow();
  });
});

describe('channels: adopting a camera the recorder can already reach', () => {
  // The shape the recorder reports for a camera that is not on a channel yet.
  // It carries the camera's OWN credentials; those must never come back out.
  const CANDIDATE = {
    id: '1',
    proxyProtocol: 'HIKVISION',
    addressingFormatType: 'ipaddress',
    ipAddress: '192.168.254.20',
    managePortNo: 8000,
    srcInputPortNums: 1,
    serialNumber: 'DS-2CD2043G2-IU20220101AAWR123456789',
    deviceModel: 'DS-2CD2043G2-IU',
    firmwareVersion: 'V5.7.3',
    macAddress: '01:17:24:45:D9:F4',
    userName: 'admin',
    password: 'camera-secret',
  };

  type Candidate = { address: string; protocol: string; managePort: unknown; model: unknown };
  type Search = { total: number; candidates: Candidate[]; hint: string };
  type AddDry = { dry_run: boolean; path: string; method: string; srcInputPort: number; body: string };

  it('lists what could be adopted, minus the camera credentials', async () => {
    mockDevice({ '/ContentMgmt/InputProxy/search': { VideoSourceDescriptor: CANDIDATE } });
    const r = (await runTool('hd_channel_search', {}, cfg)) as Search;
    expect(lastGet()[1]).toBe('/ContentMgmt/InputProxy/search');
    expect(r.total).toBe(1);
    expect(r.candidates[0]).toMatchObject({
      address: '192.168.254.20',
      protocol: 'HIKVISION',
      managePort: 8000,
      model: 'DS-2CD2043G2-IU',
    });
    // Handing the agent the camera's password would be a leak with no use.
    expect(r.candidates[0]).not.toHaveProperty('password');
    expect(r.candidates[0]).not.toHaveProperty('userName');
    expect(JSON.stringify(r)).not.toContain('camera-secret');
  });

  it('reads an empty answer as "nothing to adopt", never as a broken endpoint', async () => {
    // Measured live on V4.90.310: 200 with a bare <VideoSourceList/> when every
    // camera the recorder can reach is already on a channel.
    mockDevice({ '/ContentMgmt/InputProxy/search': {} });
    const r = (await runTool('hd_channel_search', {}, cfg)) as Search;
    expect(r.total).toBe(0);
    expect(r.candidates).toEqual([]);
    expect(r.hint).toMatch(/hd_net_check/);
  });

  it('refuses to bind a channel until the user confirms', async () => {
    await expect(
      runTool('hd_channel_add', { id: 3, ipAddress: '192.168.254.20', user: 'admin', password: 'labtest1' }, cfg),
    ).rejects.toThrow(/confirmed:true/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('shows the exact XML on dry_run and sends nothing', async () => {
    const r = (await runTool(
      'hd_channel_add',
      { id: 3, ipAddress: '192.168.254.20', user: 'admin', password: 'p&ss"word', confirmed: true },
      cfg,
    )) as AddDry;
    expect(r.dry_run).toBe(true);
    expect(r.path).toBe('/ContentMgmt/InputProxy/channels/3');
    expect(r.method).toBe('PUT');
    expect(r.srcInputPort).toBe(3);
    // One bare node per channel (manual §15.2.8): the list endpoint sets ALL
    // channels, so a one-entry list could clear the other slots. No <?xml ?>:
    // the recorder counts a declaration as a second root tag ("two root tags").
    expect(r.body).toContain('<InputProxyChannel version=');
    expect(r.body).not.toContain('<InputProxyChannelList');
    expect(r.body).not.toContain('<?xml');
    expect(r.body).toContain('<id>3</id>');
    expect(r.body).toContain('<proxyProtocol>HIKVISION</proxyProtocol>');
    expect(r.body).toContain('<ipAddress>192.168.254.20</ipAddress>');
    expect(r.body).toContain('<srcInputPort>3</srcInputPort>');
    expect(r.body).toContain('<managePortNo>8000</managePortNo>');
    expect(r.body).toContain('<userName>admin</userName>');
    // The preview goes back to the model: the camera password never does.
    expect(r.body).toContain('<password>***</password>');
    expect(r.body).not.toContain('p&amp;ss');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('escapes the real password in the document it sends', async () => {
    vi.mocked(isapiPut).mockResolvedValue({ statusCode: 1, statusString: 'OK' });
    await runTool(
      'hd_channel_add',
      { id: 3, ipAddress: '192.168.254.20', user: 'admin', password: 'p&ss"word', confirmed: true, dry_run: false },
      cfg,
    );
    expect(String(vi.mocked(isapiPut).mock.calls.at(-1)?.[2])).toContain('<password>p&amp;ss&quot;word</password>');
  });

  it('PUTs the single channel node once confirmed, with a hostname instead of an IP', async () => {
    vi.mocked(isapiPut).mockResolvedValue({ statusCode: 1, statusString: 'OK' });
    const r = await runTool(
      'hd_channel_add',
      { id: 4, host: 'cam-lab.lan', user: 'admin', password: 'labtest1', confirmed: true, dry_run: false },
      cfg,
    );
    expect(r).toEqual({ statusCode: 1, statusString: 'OK' });
    const [callCfg, path, body] = vi.mocked(isapiPut).mock.calls[0];
    expect(callCfg).toMatchObject({ host: '1.2.3.4', user: 'u' });
    expect(path).toBe('/ContentMgmt/InputProxy/channels/4');
    expect(String(body)).toContain('<addressingFormatType>hostname</addressingFormatType>');
    expect(String(body)).toContain('<hostName>cam-lab.lan</hostName>');
    expect(String(body)).not.toContain('<ipAddress>');
  });

  it('demands exactly one of ipAddress or host', async () => {
    await expect(
      runTool('hd_channel_add', { id: 3, user: 'u', password: 'labtest1', confirmed: true }, cfg),
    ).rejects.toThrow();
    await expect(
      runTool('hd_channel_add', { id: 3, ipAddress: '192.168.254.20', host: 'cam-lab.lan', user: 'u', password: 'labtest1', confirmed: true }, cfg),
    ).rejects.toThrow();
  });

  it('sends connMode manual on an explicit manual bind', async () => {
    const r = (await runTool(
      'hd_channel_add',
      { id: 5, connMode: 'manual', ipAddress: '192.168.1.83', srcInputPort: 1, user: 'admin', password: 'labtest12', confirmed: true },
      cfg,
    )) as AddDry;
    expect(r.dry_run).toBe(true);
    expect(r.path).toBe('/ContentMgmt/InputProxy/channels/5');
    expect(r.body).toContain('<connMode>manual</connMode>');
    expect(r.body).toContain('<ipAddress>192.168.1.83</ipAddress>');
    expect(r.body).toContain('<srcInputPort>1</srcInputPort>');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('hands a slot back to plug&play without address or credentials', async () => {
    const r = (await runTool(
      'hd_channel_add',
      { id: 15, connMode: 'plugplay', confirmed: true },
      cfg,
    )) as AddDry;
    expect(r.dry_run).toBe(true);
    expect(r.path).toBe('/ContentMgmt/InputProxy/channels/15');
    expect(r.body).toContain('<connMode>plugplay</connMode>');
    expect(r.body).not.toContain('<ipAddress>');
    expect(r.body).not.toContain('<hostName>');
    expect(r.body).not.toContain('<userName>');
    expect(r.body).not.toContain('<password>');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('demands user and password for a manual bind', async () => {
    await expect(
      runTool('hd_channel_add', { id: 5, ipAddress: '192.168.1.83', confirmed: true }, cfg),
    ).rejects.toThrow(/user/);
  });

  it('mirrors the recorder web shape (name, streamType, tails)', async () => {
    const r = (await runTool(
      'hd_channel_add',
      { id: 2, name: 'IPCamera 02', ipAddress: '192.168.254.2', user: 'admin', password: 'labtest12', confirmed: true },
      cfg,
    )) as AddDry;
    expect(r.body).toContain('<name>IPCamera 02</name>');
    expect(r.body).toContain('<streamType>auto</streamType>');
    expect(r.body).toContain('<model/>');
    expect(r.body).toContain('<certificateValidationEnabled>false</certificateValidationEnabled>');
    expect(r.body).toContain('<defaultAdminPortEnabled>false</defaultAdminPortEnabled>');
    // The web flips plug&play to manual keeping the address first and only
    // then edits the params, so the name rides along untouched in both steps.
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('refuses to delete a channel without confirmation, then DELETEs it', async () => {
    await expect(runTool('hd_channel_remove', { id: 3 }, cfg)).rejects.toThrow(/confirmed:true/);
    expect(isapiDelete).not.toHaveBeenCalled();

    const dry = (await runTool('hd_channel_remove', { id: 3, confirmed: true }, cfg)) as {
      dry_run: boolean;
      path: string;
      method: string;
    };
    expect(dry).toMatchObject({
      dry_run: true,
      path: '/ContentMgmt/InputProxy/channels/3',
      method: 'DELETE',
    });
    expect(isapiDelete).not.toHaveBeenCalled();

    vi.mocked(isapiDelete).mockResolvedValue({ statusCode: 1, statusString: 'OK' });
    await runTool('hd_channel_remove', { id: 3, confirmed: true, dry_run: false }, cfg);
    expect(vi.mocked(isapiDelete).mock.calls[0][1]).toBe('/ContentMgmt/InputProxy/channels/3');
  });

  // Verified live 2026-10-01: DELETE /ContentMgmt/InputProxy/channels/16
  // answers 403 even with an Administrator profile (admin, 12/12) on a
  // DS-7616NXI-K2/16P/VPro V4.90.310 — the channel round-trip is blocked by
  // firmware, not by account level. The message must carry the admin
  // measurement and read as a firmware limitation, never as credentials.
  it('explains a refused channel delete as a firmware limit measured as admin', async () => {
    vi.mocked(isapiDelete).mockRejectedValue(new HcError('FORBIDDEN', 'Device refused this operation (HTTP 403) on DELETE /ContentMgmt/InputProxy/channels/16. The credentials were accepted...'));
    const err = await runTool('hd_channel_remove', { id: 16, confirmed: true, dry_run: false }, cfg)
      .then(() => null, (e) => e as HcError);
    expect(err).toBeInstanceOf(HcError);
    expect((err as HcError).code).toBe('FORBIDDEN');
    const m = (err as HcError).message;
    expect(m).toMatch(/Administrator profile/i);
    expect(m).toMatch(/firmware limitation/i);
    expect(m).toMatch(/401/);
  });
});

describe('hd_fleet_health: the NOC round over every profile', () => {
  const fleetProfiles = (hosts: string[]) =>
    hosts.map((host, i) => ({ ...cfg, name: `site-${i + 1}`, host, kind: 'nvr' }));
  const fleetMock = (deadHost?: string) => {
    vi.mocked(isapiGet).mockImplementation(async (c: DeviceConfig, path: string) => {
      if (c.host === deadHost) throw new HcError('TIMEOUT', `connect ETIMEDOUT ${c.host}:80`);
      const v = (LIVE as Record<string, unknown>)[path];
      if (v === undefined) throw new Error(`endpoint unavailable: ${path}`);
      return v;
    });
  };
  type Fleet = {
    fleet: string; devices_total: number; ok: number; critical: number; unreachable: number;
    needs_attention: { alias: string; status: string; drill_into: string; device_arg: string }[];
    devices: { alias: string; kind: string; status: string; criticals?: string[]; error?: string }[];
    finding?: { code: string };
  };

  it('rolls every profile up: ok fleet when all sites are ok', async () => {
    // LIVE has ch2 offline (notExist) → CHANNEL_OFFLINE warning, so build an
    // all-online override for the ok case.
    fleetMock();
    vi.mocked(isapiGet).mockImplementation(async (c: DeviceConfig, path: string) => {
      if (path === '/ContentMgmt/InputProxy/channels/status') {
        return { InputProxyChannelStatus: [{ id: 1, sourceInputPortDescriptor: { ipAddress: '10.0.0.1' }, online: 'true', chanDetectResult: 'connect' }] };
      }
      const v = (LIVE as Record<string, unknown>)[path];
      if (v === undefined) throw new Error(`endpoint unavailable: ${path}`);
      return v;
    });
    const r = (await runTool('hd_fleet_health', {}, fleetProfiles(['10.0.0.1', '10.0.0.2']))) as Fleet;
    expect(r.fleet).toBe('ok');
    expect(r.devices_total).toBe(2);
    expect(r.needs_attention).toEqual([]);
    expect(r.devices.map((d) => d.alias)).toEqual(['site-1', 'site-2']);
  });

  it('one dead device never fails the round: unreachable + fleet critical', async () => {
    fleetMock('10.0.0.9');
    const r = (await runTool('hd_fleet_health', {}, fleetProfiles(['10.0.0.1', '10.0.0.9']))) as Fleet;
    expect(r.unreachable).toBe(1);
    expect(r.fleet).toBe('critical');
    const dead = r.devices.find((d) => d.alias === 'site-2')!;
    expect(dead.status).toBe('unreachable');
    expect(dead.error).toMatch(/ETIMEDOUT/);
    // needs_attention carries the drill-down args, worst-first by construction.
    expect(r.needs_attention[0]).toMatchObject({ alias: 'site-2', drill_into: 'hd_doctor', device_arg: 'site-2' });
    // The live site still reported through the same round.
    expect(r.devices.find((d) => d.alias === 'site-1')!.status).not.toBe('unreachable');
  });

  it('returns a finding, not an error, with zero profiles', async () => {
    const r = (await runTool('hd_fleet_health', {}, [])) as Fleet;
    expect(r.fleet).toBe('unknown');
    expect(r.finding?.code).toBe('FLEET_NO_PROFILES');
  });

  it('is read-only: never PUTs, never opens the event stream', async () => {
    fleetMock();
    await runTool('hd_fleet_health', {}, fleetProfiles(['10.0.0.1']));
    expect(isapiPut).not.toHaveBeenCalled();
    expect(isapiStream).not.toHaveBeenCalled();
  });
});

describe('hd_acs_*: access-control reads on an ACS terminal', () => {
  const acsCfg = { ...cfg, name: 'acs-1', kind: 'acs' };

  it('hd_acs_doors extracts the door list and flags itself verified-live', async () => {
    vi.mocked(isapiGet).mockResolvedValue({ AcsCfg: { DoorInfos: [{ doorNo: 1, doorName: 'Main' }, { doorNo: 2, doorName: 'Side' }] } });
    const r = (await runTool('hd_acs_doors', {}, acsCfg)) as { doors_total: number; doors: { door_no: number; name: string }[]; verified_live: boolean };
    expect(vi.mocked(isapiGet).mock.calls[0][1]).toBe('/AccessControl/AcsCfg?format=json');
    expect(r.doors_total).toBe(2);
    expect(r.doors[0]).toMatchObject({ door_no: 1, name: 'Main' });
    expect(r.verified_live).toBe(true);
  });

  it('hd_acs_doors on a non-ACS unit reads as wrong device, never as no doors', async () => {
    vi.mocked(isapiGet).mockRejectedValue(new HcError('NOT_FOUND', 'Device answered 404 on GET /ISAPI/AccessControl/AcsCfg?format=json.'));
    const err = await runTool('hd_acs_doors', {}, cfg).then(() => null, (e) => e as Error);
    expect(err?.message).toMatch(/not an ACS terminal/);
  });

  it('hd_acs_doors on a 403 reads as ambiguous, never as a wrong-device fact', async () => {
    // Measured 2026-10-05 on V4.90.310: a nonexistent route also answers 403,
    // so 403 alone cannot tell "not ACS" from "no permission".
    vi.mocked(isapiGet).mockRejectedValue(new HcError('FORBIDDEN', 'Device refused this operation (HTTP 403) on GET /ISAPI/AccessControl/AcsCfg?format=json.'));
    const err = await runTool('hd_acs_doors', {}, cfg).then(() => null, (e) => e as Error);
    expect(err?.message).toMatch(/ambiguous/);
    expect(err?.message).toMatch(/Administrator/);
    expect(err?.message).not.toMatch(/usually means the profile is not an ACS terminal/);
  });

  it('hd_acs_events posts AcsEventCond and maps InfoList with pagination', async () => {
    vi.mocked(isapiPost).mockResolvedValue({
      AcsEvent: {
        searchID: 's', responseStatusStrg: 'OK', numOfMatches: 1, totalMatches: 1,
        InfoList: [{ major: 5, minor: 1, time: '2026-10-01T14:48:27-06:00', doorNo: 1, cardNo: '123', employeeNoString: '7', name: 'Ana', type: 1, serialNo: 9 }],
      },
    });
    const r = (await runTool('hd_acs_events', { startTime: '2026-10-01T14:00:00-06:00', endTime: '2026-10-01T15:00:00-06:00' }, acsCfg)) as {
      total_matches: number; events: { time: string; door_no: number; employee_no: string; name: string }[]; verified_live: boolean;
    };
    const [c, path, body] = vi.mocked(isapiPost).mock.calls[0] as unknown as [DeviceConfig, string, { AcsEventCond: Record<string, unknown> }];
    expect(path).toBe('/AccessControl/AcsEvent?format=json');
    expect(body.AcsEventCond).toMatchObject({ maxResults: 10, searchResultPosition: 0 });
    expect(r.total_matches).toBe(1);
    expect(r.events[0]).toMatchObject({ time: '2026-10-01T14:48:27-06:00', door_no: 1, employee_no: '7', name: 'Ana' });
    expect(r.verified_live).toBe(true);
  });

  it('hd_acs_events passes offset through as searchResultPosition (live 2026-10-05: offset 8045 returned serials 8046+)', async () => {
    vi.mocked(isapiPost).mockResolvedValue({
      AcsEvent: {
        searchID: 's', responseStatusStrg: 'OK', numOfMatches: 2, totalMatches: 8052,
        InfoList: [{ major: 5, minor: 75, time: '2026-10-05T07:21:00-12:00', doorNo: 1, serialNo: 8046 }, { major: 5, minor: 75, time: '2026-10-05T07:22:00-12:00', doorNo: 1, serialNo: 8047 }],
      },
    });
    const r = (await runTool('hd_acs_events', { offset: 8045, maxResults: 10 }, acsCfg)) as {
      total_matches: number; returned: number; has_more: boolean; next_offset: number; events: { serial_no: number }[];
    };
    const [, , body] = vi.mocked(isapiPost).mock.calls[0] as unknown as [DeviceConfig, string, { AcsEventCond: Record<string, unknown> }];
    expect(body.AcsEventCond).toMatchObject({ searchResultPosition: 8045, maxResults: 10 });
    expect(r.events.map((e) => e.serial_no)).toEqual([8046, 8047]);
    expect(r.has_more).toBe(true);
    expect(r.next_offset).toBe(8047);
  });

  it('hd_acs_events requires the window as a pair and ordered', async () => {
    await expect(runTool('hd_acs_events', { startTime: '2026-10-01T14:00:00-06:00' }, acsCfg)).rejects.toThrow(/pair/);
    expect(isapiPost).not.toHaveBeenCalled();
  });

  it('hd_acs_events treats MORE as pagination, not a refusal (live 2026-10-05)', async () => {
    vi.mocked(isapiPost).mockResolvedValue({
      AcsEvent: {
        searchID: 's', responseStatusStrg: 'MORE', numOfMatches: 10, totalMatches: 42,
        InfoList: [{ major: 5, minor: 1, time: '2026-10-05T10:00:00-06:00', doorNo: 1 }],
      },
    });
    const r = (await runTool('hd_acs_events', {}, acsCfg)) as {
      total_matches: number; returned: number; has_more: boolean; next_offset: number;
    };
    expect(r.total_matches).toBe(42);
    expect(r.has_more).toBe(true);
    expect(r.next_offset).toBe(1);
  });

  it('hd_acs_users lists everybody without employeeNo and maps UserInfo', async () => {
    vi.mocked(isapiPost).mockResolvedValue({
      UserInfoSearch: {
        searchID: 's', responseStatusStrg: 'OK', numOfMatches: 1, totalMatches: 1,
        UserInfo: [{ employeeNo: '7', name: 'Ana', userType: 'normal', numOfCard: 1, numOfFP: 1, numOfFace: 1 }],
      },
    });
    const r = (await runTool('hd_acs_users', {}, acsCfg)) as { search_all: boolean; users: { employee_no: string; name: string; num_of_card: number; num_of_fp: number; num_of_face: number }[] };
    const [, path, body] = vi.mocked(isapiPost).mock.calls[0] as unknown as [DeviceConfig, string, { UserInfoSearchCond: Record<string, unknown> }];
    expect(path).toBe('/AccessControl/UserInfo/Search?format=json');
    expect(body.UserInfoSearchCond).not.toHaveProperty('EmployeeNoList');
    expect(r.search_all).toBe(true);
    expect(r.users[0]).toMatchObject({ employee_no: '7', name: 'Ana', num_of_card: 1, num_of_fp: 1, num_of_face: 1 });
  });

  it('hd_acs_users with employeeNo searches that person only', async () => {
    vi.mocked(isapiPost).mockResolvedValue({ UserInfoSearch: { responseStatusStrg: 'OK', totalMatches: 0, numOfMatches: 0 } });
    const r = (await runTool('hd_acs_users', { employeeNo: '999' }, acsCfg)) as { finding: string };
    const [, , body] = vi.mocked(isapiPost).mock.calls[0] as unknown as [DeviceConfig, string, { UserInfoSearchCond: Record<string, unknown> }];
    expect(body.UserInfoSearchCond).toMatchObject({ EmployeeNoList: [{ employeeNo: '999' }] });
    expect(r.finding).toMatch(/999/);
  });

  it('hd_acs_users treats MORE as pagination like events, not a refusal', async () => {
    vi.mocked(isapiPost).mockResolvedValue({
      UserInfoSearch: {
        searchID: 's', responseStatusStrg: 'MORE', numOfMatches: 1, totalMatches: 3,
        UserInfo: [{ employeeNo: '7', name: 'Ana', userType: 'normal' }],
      },
    });
    const r = (await runTool('hd_acs_users', {}, acsCfg)) as { users: { employee_no: string }[]; has_more: boolean; next_offset: number };
    expect(r.users[0]).toMatchObject({ employee_no: '7' });
    expect(r.has_more).toBe(true);
    expect(r.next_offset).toBe(1);
  });

  it('hd_acs_user_add needs confirmed:true and sends nothing without it', async () => {
    await expect(runTool('hd_acs_user_add', { employeeNo: '3' }, acsCfg)).rejects.toThrow(/confirmed/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('hd_acs_user_add dry_run shows the exact SetUp body with zero traffic', async () => {
    const r = (await runTool('hd_acs_user_add', { employeeNo: '3', name: 'Angel', confirmed: true }, acsCfg)) as {
      dry_run: boolean; path: string; method: string; body: { UserInfo: Record<string, unknown> };
    };
    expect(r.dry_run).toBe(true);
    expect(r.path).toBe('/AccessControl/UserInfo/SetUp?format=json');
    expect(r.method).toBe('PUT');
    expect(r.body.UserInfo).toMatchObject({ employeeNo: '3', name: 'Angel', userType: 'normal', doorRight: '1', Valid: { enable: false } });
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('hd_acs_user_add real PUT reports enrollment and the verify step', async () => {
    vi.mocked(isapiPut).mockResolvedValue({ ResponseStatus: { statusCode: '1', statusString: 'OK' } });
    const r = (await runTool('hd_acs_user_add', { employeeNo: '3', name: 'Angel', confirmed: true, dry_run: false }, acsCfg)) as {
      enrolled: boolean; next_steps: string[];
    };
    const [, path, body] = vi.mocked(isapiPut).mock.calls[0] as unknown as [DeviceConfig, string, { UserInfo: Record<string, unknown> }];
    expect(path).toBe('/AccessControl/UserInfo/SetUp?format=json');
    expect(body.UserInfo).toMatchObject({ employeeNo: '3' });
    expect(r.enrolled).toBe(true);
    expect(r.next_steps.join(' ')).toMatch(/hd_acs_users/);
  });

  it('hd_acs_user_add refuses in readonly mode even if called directly', async () => {
    await expect(runTool('hd_acs_user_add', { employeeNo: '3', confirmed: true }, { ...acsCfg, readOnly: true }))
      .rejects.toThrow(/READONLY/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('hd_acs_door_open needs confirmed:true even for a dry_run, and sends nothing', async () => {
    // The preview must not be a free pass: confirmed is required before the
    // tool even computes the body, exactly like hd_acs_user_add.
    await expect(runTool('hd_acs_door_open', {}, acsCfg)).rejects.toThrow(/confirmed/);
    await expect(runTool('hd_acs_door_open', { dry_run: true }, acsCfg)).rejects.toThrow(/confirmed/);
    await expect(runTool('hd_acs_door_open', { confirmed: false, dry_run: false }, acsCfg)).rejects.toThrow(/confirmed/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('hd_acs_door_open dry_run returns the exact verified RemoteControlDoor body with zero traffic', async () => {
    const r = (await runTool('hd_acs_door_open', { confirmed: true }, acsCfg)) as {
      dry_run: boolean; path: string; method: string; body: string;
    };
    expect(r.dry_run).toBe(true);
    expect(r.path).toBe('/AccessControl/RemoteControl/door/1');
    expect(r.method).toBe('PUT');
    // Byte-for-byte the body measured live 2026-10-05 on a DS-K1T342MFWX-E1:
    // isapi.org/ver20 namespace (no /XMLSchema suffix), no XML declaration.
    expect(r.body).toBe('<RemoteControlDoor version="2.0" xmlns="http://www.isapi.org/ver20"><cmd>open</cmd></RemoteControlDoor>');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('hd_acs_door_open honours doorNo in the path', async () => {
    const r = (await runTool('hd_acs_door_open', { doorNo: 2, confirmed: true }, acsCfg)) as { path: string };
    expect(r.path).toBe('/AccessControl/RemoteControl/door/2');
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('hd_acs_door_open real PUT reports opened:true and the verify step', async () => {
    // Response measured live 2026-10-05: statusCode 1 (numeric), statusString OK.
    vi.mocked(isapiPut).mockResolvedValue({ ResponseStatus: { statusCode: 1, statusString: 'OK', subStatusCode: 'ok' } });
    const r = (await runTool('hd_acs_door_open', { confirmed: true, dry_run: false }, acsCfg)) as {
      opened: boolean; doorNo: number; verified_live: boolean; next_steps: string[];
    };
    const [, path, body] = vi.mocked(isapiPut).mock.calls[0] as unknown as [DeviceConfig, string, string];
    expect(path).toBe('/AccessControl/RemoteControl/door/1');
    expect(body).toBe('<RemoteControlDoor version="2.0" xmlns="http://www.isapi.org/ver20"><cmd>open</cmd></RemoteControlDoor>');
    expect(r.opened).toBe(true);
    expect(r.doorNo).toBe(1);
    expect(r.verified_live).toBe(true);
    expect(r.next_steps.join(' ')).toMatch(/Confirm.*physically|confirm the door physically/i);
  });

  it('hd_acs_door_open does not claim success on a non-OK ResponseStatus', async () => {
    // A statusCode other than 1 with a non-OK statusString is a refusal: the
    // tool must say so with the raw, never report opened:true.
    vi.mocked(isapiPut).mockResolvedValue({ ResponseStatus: { statusCode: 4, statusString: 'Invalid Operation' } });
    const err = await runTool('hd_acs_door_open', { confirmed: true, dry_run: false }, acsCfg)
      .then(() => null, (e) => e as Error);
    expect(err?.message).toMatch(/did not confirm/);
    expect(err?.message).toMatch(/Invalid Operation/);
  });

  it('hd_acs_door_open refuses in readonly mode even if called directly', async () => {
    await expect(runTool('hd_acs_door_open', { confirmed: true }, { ...acsCfg, readOnly: true }))
      .rejects.toThrow(/READONLY/);
    expect(isapiPut).not.toHaveBeenCalled();
  });

  it('acs reads stay registered in readonly (they change nothing)', async () => {
    expect(visibleTools({ ...cfg, readOnly: true })).toEqual(expect.arrayContaining(['hd_acs_doors', 'hd_acs_workstatus', 'hd_acs_events', 'hd_acs_users']));
  });

  it('hd_acs_workstatus reads AcsWorkStatus and flags itself verified-live', async () => {
    // Shape measured live 2026-10-06 on a DS-K1T342MFWX-E1 (acs1): the door
    // state source on models where hd_acs_doors returns doors=[].
    vi.mocked(isapiGet).mockResolvedValue({
      AcsWorkStatus: { doorLock: 0, doorStatus: 4, magneticStatus: 0, readerOnline: 1, cardNum: 1, doorOnline: 1 },
    });
    const r = (await runTool('hd_acs_workstatus', {}, acsCfg)) as {
      verified_live: boolean; door_lock: number; door_status: number; reader_online: number; card_num: number;
    };
    expect(vi.mocked(isapiGet).mock.calls[0][1]).toBe('/AccessControl/AcsWorkStatus?format=json');
    expect(r.verified_live).toBe(true);
    expect(r).toMatchObject({ door_lock: 0, door_status: 4, reader_online: 1, card_num: 1 });
  });

  it('hd_acs_workstatus on a non-ACS unit reads as wrong device', async () => {
    vi.mocked(isapiGet).mockRejectedValue(new HcError('NOT_FOUND', 'Device answered 404 on GET /ISAPI/AccessControl/AcsWorkStatus?format=json.'));
    const err = await runTool('hd_acs_workstatus', {}, cfg).then(() => null, (e) => e as Error);
    expect(err?.message).toMatch(/not an ACS terminal/);
  });
});

describe('hd_doctor', () => {
  // A doctor that needs working credentials cannot report that the credentials
  // are the problem, so these tests pin that it answers with a finding, not a
  // throw, in every broken state — and never prints a value.
  const codes = (r: unknown) => (r as { findings: Array<{ code: string }> }).findings.map((f) => f.code);
  const find = (r: unknown, code: string) =>
    (r as { findings: Array<{ code: string; message: string; fix?: string; severity: string }> })
      .findings.find((f) => f.code === code)!;

  it('reports missing credentials as a finding, not a crash', async () => {
    const r = await runTool('hd_doctor', {}, {
      load: () => { throw new HcError('CONFIG', 'Missing env (values hidden): HIKDEVICE_HOST, HIKDEVICE_USER, HIKDEVICE_PASS'); },
    } as never);
    expect(codes(r)).toContain('HD_NO_CREDENTIALS');
    expect(find(r, 'HD_NO_CREDENTIALS').severity).toBe('error');
    // The fix has to name the command, or the agent cannot act on it.
    expect(find(r, 'HD_NO_CREDENTIALS').fix).toMatch(/pnpm add-device/);
  });

  it('works with zero credentials at all: probe defaults to false', async () => {
    const r = await runTool('hd_doctor', {}, { load: () => { throw new HcError('CONFIG', 'no creds'); } } as never) as { probed: boolean };
    expect(r.probed).toBe(false);
    expect(codes({ findings: [] })).toBeDefined();
  });

  it('names every profile and stays clean on a healthy config', async () => {
    const r = await runTool('hd_doctor', {}, [
      { ...cfg, name: 'lab-ro' }, { ...cfg, name: 'admin' },
    ] as never) as { findings: Array<{ code: string; message: string; severity: string }>; errors: number; verdict: string };
    const okCodes = r.findings.filter((f) => f.code === 'HD_PROFILES').map((f) => f.message);
    expect(okCodes[0]).toMatch(/lab-ro, admin/);
    // Two profiles and no HIKDEVICE_PROFILES is the ambiguity warning, not an error.
    expect(codes(r)).toContain('HD_NO_PROFILE_LIST');
    expect(find(r, 'HD_NO_PROFILE_LIST').severity).toBe('warn');
  });

  it('lists device kinds as info without breaking the HD_PROFILES contract', async () => {
    const r = await runTool('hd_doctor', {}, [
      { ...cfg, name: 'nvr', kind: 'nvr' }, { ...cfg, name: 'cam', kind: 'camera' },
    ] as never) as { findings: Array<{ code: string; message: string; severity: string; fix?: string }> };
    expect(r.findings.filter((f) => f.code === 'HD_PROFILES').map((f) => f.message)[0]).toMatch(/nvr, cam/);
    const kinds = r.findings.find((f) => f.code === 'HD_DEVICE_KINDS');
    expect(kinds?.severity).toBe('info');
    expect(kinds?.message).toMatch(/cam \(camera\)/);
    expect(kinds?.fix).toMatch(/secrets\/<alias>\.env/);
  });

  it('flags a profile listed in HIKDEVICE_PROFILES that does not resolve', async () => {
    const prev = process.env.HIKDEVICE_PROFILES;
    process.env.HIKDEVICE_PROFILES = 'lab-ro,ghost-north';
    try {
      const r = await runTool('hd_doctor', {}, [{ ...cfg, name: 'lab-ro' }] as never);
      expect(codes(r)).toContain('HD_PROFILE_MISSING');
      expect(find(r, 'HD_PROFILE_MISSING').message).toMatch(/ghost-north/);
      expect(find(r, 'HD_PROFILE_MISSING').fix).toMatch(/secrets\/ghost-north\.env/);
    } finally {
      if (prev === undefined) delete process.env.HIKDEVICE_PROFILES; else process.env.HIKDEVICE_PROFILES = prev;
    }
  });

  it('rejects a host that is not an address and says what to write instead', async () => {
    const r = await runTool('hd_doctor', {}, [{ ...cfg, name: 'bad', host: '192.168.10.999' }] as never);
    expect(find(r, 'HD_HOST').message).toMatch(/octet above 255/);
    expect(find(r, 'HD_HOST').fix).toMatch(/bare host/);
  });

  it('reports the readonly gate, because a hidden write is the #1 "it just vanished"', async () => {
    const on = await runTool('hd_doctor', {}, [cfg] as never);
    // Default in the test env is readonly per cfg; assert the code exists either way.
    expect(codes(on).some((c) => c === 'HIKDEVICE_READONLY' || c === 'HIKDEVICE_READWRITE')).toBe(true);
  });

  it('never prints the password, even with probe off', async () => {
    // A distinctive value: asserting on a 1-char fixture password would pass
    // by accident on any 'p' in the report and prove nothing.
    const secret = 'zzNEVERLEAKMEzz';
    const r = await runTool('hd_doctor', {}, [{ ...cfg, name: 'lab-ro', pass: secret }] as never);
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  it('is a read: no confirmation, no dry_run', async () => {
    expect(TOOL_DEFS.find((t) => t.name === 'hd_doctor')?.write).toBe(false);
    await expect(runTool('hd_doctor', {}, [cfg] as never)).resolves.toBeDefined();
  });

  // The bridge finding (2026-10-02). The real bug it prevents: someone asks
  // "why can't I watch this recording in the browser", gets an RTSP URI and no
  // route. It has to name the install command.
  it('names the install command when there is no bridge', async () => {
    const r = await runTool('hd_doctor', {}, [cfg] as never);
    const codes2 = codes(r);
    const bridgeCode = codes2.includes('HD_NO_PLAYBACK_BRIDGE') ? 'HD_NO_PLAYBACK_BRIDGE' : 'HD_PLAYBACK_BRIDGE';
    const finding = find(r, bridgeCode);
    if (bridgeCode === 'HD_NO_PLAYBACK_BRIDGE') {
      // info, not warn: a gateway camera is watchable with no install at all,
      // and a warn on every install trains people to ignore the warnings.
      expect(finding.severity).toBe('info');
      expect(finding.fix).toMatch(/pnpm setup-player --install/);
      // The fix must also say when it does NOT apply, or it becomes noise.
      expect(finding.fix).toMatch(/hc_video_playback_urls/);
      expect(finding.fix).toMatch(/protocol:"hls"/);
    } else {
      expect(finding.severity).toBe('ok');
      expect(finding.message).toMatch(/go2rtc/);
    }
  });

  it('reports the bridge as present when the cache has it', async () => {
    // Cover both branches explicitly: the "no bridge" message must not be the
    // only thing ever asserted, or the ok path could rot unnoticed.
    const prevCwd = process.cwd();
    const root = mkdtempSync(join(tmpdir(), 'hikmcp-doctor-'));
    mkdirSync(join(root, '.cache', 'hikmcp'), { recursive: true });
    writeFileSync(join(root, '.cache', 'hikmcp', bridgeExeName()), 'x');
    try {
      process.chdir(root);
      const r = await runTool('hd_doctor', {}, [cfg] as never);
      expect(codes(r)).toContain('HD_PLAYBACK_BRIDGE');
      expect(codes(r)).not.toContain('HD_NO_PLAYBACK_BRIDGE');
    } finally {
      process.chdir(prevCwd);
    }
  });
});

describe('hd_guide', () => {
  // La guia es conocimiento puro: tiene que responder con el equipo apagado,
  // sin credenciales y sin resolver ningun perfil. Ese es el contrato.
  const offline = { load: () => { throw new HcError('CONFIG', 'no creds'); } } as never;

  it('explica un 403 y devuelve la guia que lo desarrolla', async () => {
    const r = (await runTool('hd_guide', { action: 'error', http_status: 403 }, offline)) as {
      explanation: string;
      guides: Array<{ id: string; ui_path?: string }>;
    };
    expect(r.explanation).toMatch(/HTTP 403/);
    expect(r.explanation).toMatch(/acepto las credenciales/);
    expect(r.guides.map((g) => g.id)).toContain('http-403-route');
  });

  it('mapea un 404 a la guia de ruta inexistente', async () => {
    const r = (await runTool('hd_guide', { action: 'error', http_status: 404 }, offline)) as {
      explanation: string;
      guides: Array<{ id: string }>;
    };
    expect(r.explanation).toMatch(/HTTP 404/);
    expect(r.guides.map((g) => g.id)).toContain('wrong-device-404');
  });

  it('traduce un statusCode/subStatusCode del manual', async () => {
    const r = (await runTool('hd_guide', {
      action: 'error', http_status: 400, status_code: 5, sub_status_code: 'badXmlFormat',
    }, offline)) as { explanation: string; guides: Array<{ id: string }> };
    expect(r.explanation).toMatch(/XML format error/);
    expect(r.guides.map((g) => g.id)).toEqual(expect.arrayContaining(['invalid-xml', 'invalid-content']));
  });

  it('encuentra un sintoma en espanol y trae la ruta de la UI', async () => {
    const r = (await runTool('hd_guide', { action: 'symptom', symptom: 'la camara esta offline' }, offline)) as {
      matches: Array<{ guide: { id: string; ui_path?: string; fix?: { tool?: string } } }>;
    };
    expect(r.matches[0]?.guide.id).toBe('channel-offline');
    expect(r.matches[0]?.guide.ui_path).toBeTruthy();
    expect(r.matches[0]?.guide.fix?.tool).toBeTruthy();
  });

  it('lista las guias disponibles sin tocar el equipo', async () => {
    const r = (await runTool('hd_guide', { action: 'list' }, offline)) as {
      count: number; guides: Array<{ id: string }>;
    };
    expect(r.count).toBeGreaterThan(20);
    expect(r.guides.map((g) => g.id)).toContain('no-recording');
  });

  it('devuelve la guia completa por id y falla limpio con un id inventado', async () => {
    const ok = (await runTool('hd_guide', { guide: 'no-recording' }, offline)) as {
      found: boolean; guide: { checks: unknown[]; source: string };
    };
    expect(ok.found).toBe(true);
    expect(ok.guide.checks.length).toBeGreaterThan(0);
    expect(ok.guide.source).toBeTruthy();
    const bad = (await runTool('hd_guide', { guide: 'nope' }, offline)) as { found: boolean; available: unknown[] };
    expect(bad.found).toBe(false);
    expect(bad.available.length).toBeGreaterThan(20);
  });

  it('no manda al cliente a una tool hd_* que no existe', () => {
    const names = new Set<string>(TOOL_DEFS.map((t) => t.name));
    const bad: string[] = [];
    for (const g of listGuides()) {
      const tools = [...g.checks.map((c) => c.tool), g.fix?.tool].filter((x): x is string => Boolean(x));
      for (const t of tools) if (t.startsWith('hd_') && !names.has(t)) bad.push(`${g.id}: ${t}`);
    }
    expect(bad).toEqual([]);
  });

  it('es solo lectura y no exige confirmacion', async () => {
    expect(TOOL_DEFS.find((t) => t.name === 'hd_guide')?.write).toBe(false);
    await expect(runTool('hd_guide', {}, offline)).resolves.toBeDefined();
  });
});
