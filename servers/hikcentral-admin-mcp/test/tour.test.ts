// hca_tour: the UI map. Nothing here touches the network: fetch is stubbed with
// the server menu (AllSubMenu + NavigationMenu + SubMenus), so the assertions are
// about the mapping, not about HikCentral.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BbConfig } from '@hikmcp/shared';
import { runTool, type RunContext } from '../src/tools.js';

interface Call {
  url: string;
  body: string;
}

const SECTIONS = [
  { ID: 's_menu_devrsc_resource_area', NameKey: 'subgroup_of_resources', Url: '/resource/area' },
  { ID: 's_menu_alarm_search_alarm', NameKey: 'search_alarm', Url: '/event/searchAlarm' },
  { ID: 's_menu_basevideo_qm_recording_schedule_template', NameKey: 'recording_schedule_template', Url: '/video/recordingSchedule' },
];

const MODULES = [
  {
    ID: 's_menu_navigation_basic_manage',
    NameKey: 'basic_manage',
    Url: '',
    MenuItem: [
      { ID: 's_menu_devrsc_resource', NameKey: 'resource', Url: '/resource' },
      { ID: 's_menu_alarm_event', NameKey: 'event', Url: '/event/overview' },
      { ID: 's_menu_basevideo_video', NameKey: 'video', Url: '/video/overview' },
    ],
  },
];

const DEVICE_MENU = [
  {
    ID: 's_menu_devrsc_resource_area',
    NameKey: 'subgroup_of_resources',
    Url: '/resource/area',
    ConfiguredPermissionID: 'perm_area',
    ControlItemID: 'ctrl_area',
  },
];

function stub(): Call[] {
  const calls: Call[] = [];
  const envelope = (code: number, data: unknown): Response =>
    new Response(JSON.stringify({ ResponseStatus: { ErrorModule: 0, ErrorCode: code, Data: data } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: String(init?.body ?? '') });
    if (url.includes('Security/Crypto')) {
      return new Response(
        JSON.stringify({
          ResponseStatus: {
            ErrorModule: 0,
            ErrorCode: 0,
            Data: { CryptoResponse: { Salt: 's'.repeat(64), Challenge: 'c'.repeat(32), Iterations1: 1, Iterations2: 1 } },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'CRYPTO=crypto; Path=/' } },
      );
    }
    if (url.includes('Platform/V1/Login')) {
      return new Response(
        JSON.stringify({
          ResponseStatus: {
            ErrorModule: 0,
            ErrorCode: 0,
            Data: { Login: { UserName: 'admin', SoftVersion: 'V3.1.0.0', WebSessionValidityTime: 30 } },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'SID=sid; Path=/' } },
      );
    }
    if (url.includes('Portal/AllSubMenu')) return envelope(0, { MenuList: { MenuItem: SECTIONS } });
    if (url.includes('Platform/V1/NavigationMenu')) return envelope(0, { NavigationMenuItemList: { MenuItem: MODULES } });
    if (url.includes('DeviceResource/V1/SubMenus')) return envelope(0, { MenuItemList: { MenuItem: DEVICE_MENU } });
    return envelope(0, {});
  });
  return calls;
}

let hostSeq = 0;
function ctxFor(): RunContext {
  hostSeq += 1;
  const host = `tour-${hostSeq}.test`;
  const cfg: BbConfig = { host, user: 'admin', pass: 'x', timeoutMs: 2000, loginAddress: host };
  return { env: {} as NodeJS.ProcessEnv, cfg: () => cfg };
}

afterEach(() => {
  vi.restoreAllMocks();
});

interface TourSection {
  id: string;
  sidebarSelector: string | null;
  nameKey: string | null;
  route: string | null;
  module: { id: string; route: string } | null;
  tools: string[];
  permissionId: string | null;
  controlItemId: string | null;
}

describe('hca_tour', () => {
  it('maps an area query to the section, its sidebar id, the module and the tools that touch it', async () => {
    stub();
    const out = (await runTool('hca_tour', { query: 'area' }, ctxFor())) as {
      totalSections: number;
      sections: TourSection[];
      navigation: string[];
    };
    expect(out.totalSections).toBe(3);
    const hit = out.sections.find((s) => s.id === 's_menu_devrsc_resource_area');
    expect(hit?.sidebarSelector).toBe('li#s_menu_devrsc_resource_area');
    expect(hit?.route).toBe('/resource/area');
    expect(hit?.module?.id).toBe('s_menu_devrsc_resource');
    expect(hit?.tools.join(' ')).toContain('hca_inventory');
    expect(hit?.tools.join(' ')).toContain('area_add');
    expect(hit?.permissionId).toBe('perm_area');
    expect(hit?.controlItemId).toBe('ctrl_area');
    expect(out.navigation.length).toBeGreaterThan(0);
  });

  it('finds alarms through the Spanish synonym and names the acknowledge tool', async () => {
    stub();
    const out = (await runTool('hca_tour', { query: 'alarmas' }, ctxFor())) as { sections: TourSection[] };
    const hit = out.sections.find((s) => s.id === 's_menu_alarm_search_alarm');
    expect(hit?.module?.id).toBe('s_menu_alarm_event');
    expect(hit?.tools.join(' ')).toContain('alarm_affirm');
  });

  it('is accent-insensitive and returns nothing when there is no match', async () => {
    stub();
    const accented = (await runTool('hca_tour', { query: 'grabación' }, ctxFor())) as { sections: TourSection[] };
    expect(accented.sections.some((s) => s.id.includes('recording'))).toBe(true);
    const none = (await runTool('hca_tour', { query: 'zzz-no-existe' }, ctxFor())) as { matched: number; sections: unknown[] };
    expect(none.matched).toBe(0);
    expect(none.sections).toEqual([]);
  });
});
