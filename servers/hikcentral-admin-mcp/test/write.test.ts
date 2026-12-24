import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BbConfig } from '@hikmcp/shared';
import { runTool, type RunContext } from '../src/tools.js';

// hca_write: the curated write path. Nothing here touches the network: fetch is
// stubbed and every test asserts which requests were (or were not) allowed.

interface Call { url: string; body: string }

const AREAS = [
  {
    ID: 16, GUID: 'GUID-16', Name: '192.168.10.164', SiteID: 0, SiteName: 'HikCentral Professional', SMSID: -1, SMSName: '',
    SMSbyTVWall: 0, ParentAreaID: -1, SequenceIndex: 8, AreaType: 0, IsTop: 0, SubAreaAvailable: 1, IsLinkEmap: 0,
    Area: [{ ID: 17, SiteID: 0, AreaType: 0, Name: 'child' }], CustomField: [], GroupInfo: [],
  },
  {
    ID: 18, GUID: 'GUID-18', Name: 'with-door', SiteID: 0, SiteName: 'HikCentral Professional', SMSID: -1, SMSName: '',
    SMSbyTVWall: 0, ParentAreaID: -1, SequenceIndex: 9, AreaType: 0, IsTop: 0, SubAreaAvailable: 1, IsLinkEmap: 0,
    Area: [], CustomField: [], GroupInfo: [],
  },
  {
    ID: 20, GUID: 'GUID-20', Name: 'empty-area', SiteID: 0, SiteName: 'HikCentral Professional', SMSID: -1, SMSName: '',
    SMSbyTVWall: 0, ParentAreaID: -1, SequenceIndex: 10, AreaType: 0, IsTop: 0, SubAreaAvailable: 1, IsLinkEmap: 0,
    Area: [], CustomField: [], GroupInfo: [],
  },
];

const CAMERA = {
  ID: 315, Type: 1001, GUID: 'G-315', Name: 'IPCamera 1', Online: 0, AreaID: 16, AreaName: '192.168.10.164',
  ResourceID: 248, ResourceType: 1001, SiteID: 0, SiteName: 'HikCentral Professional', ParentID: 16, Collected: 0,
  AbilityPTZ: 1, ElementSerialNumber: 'SN-315', WakeupState: 0, SubResourceType: 0, SequenceIndex: 1, Method: 0,
  ThumbnailInfo: { Url: 'Vsm://thumb' },
};
const DOOR = { ...CAMERA, ID: 500, Type: 1002, GUID: 'G-500', Name: 'door', AreaID: 18, AreaName: 'with-door', ResourceID: 249 };

const ELEMENTS: Record<number, unknown[]> = { 1001: [CAMERA], 1002: [DOOR] };

function stub() {
  const calls: Call[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const call = { url: String(input), body: String((init as RequestInit | undefined)?.body ?? '') };
    calls.push(call);
    const headers = new Headers({ 'content-type': 'application/json' });
    let payload: unknown = { ResponseStatus: { ErrorModule: 0, ErrorCode: 1 } };
    if (call.url.includes('Platform/V1/Security/Crypto')) {
      headers.append('set-cookie', 'CRYPTO=crypto; Path=/');
      payload = { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: { CryptoResponse: { Salt: 's'.repeat(64), Challenge: 'c'.repeat(32), Iterations1: 1, Iterations2: 1 } } } };
    } else if (call.url.includes('Platform/V1/Login')) {
      headers.append('set-cookie', 'SID=sid; Path=/');
      payload = { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: { Login: { UserName: 'admin', SoftVersion: 'V3.1.0.0', WebSessionValidityTime: 30 } } } };
    } else if (call.url.includes('/LogicalResource/Areas') && call.url.includes('MT=GET')) {
      payload = { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: { AreaList: { Area: AREAS, TotalNum: AREAS.length } } } };
    } else if (call.url.includes('/LogicalResource/Elements') && call.url.includes('MT=GET')) {
      const types = Number(JSON.parse(call.body || '{}')?.ElementsRequest?.Types ?? 0);
      payload = { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: { ElementList: { Element: ELEMENTS[types] ?? [], TotalNum: (ELEMENTS[types] ?? []).length } } } };
    } else if (call.url.includes('MT=')) {
      // any real write that got this far
      payload = { ResponseStatus: { ErrorModule: 0, ErrorCode: 0, Data: {} } };
    }
    return new Response(JSON.stringify(payload), { status: 200, headers });
  });
  return calls;
}

let hostSeq = 0;
const ctxFor = (): RunContext => {
  hostSeq += 1;
  const host = `write-${hostSeq}.test`;
  const cfg: BbConfig = { host, user: 'admin', pass: 'x', timeoutMs: 2000, loginAddress: host };
  return { env: {} as NodeJS.ProcessEnv, cfg: () => cfg };
};

const writes = (calls: Call[]): Call[] => calls.filter((c) => /MT=(POST|PUT|DELETE)/.test(c.url) && !c.url.includes('Platform/V1/Login'));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('hca_write area_add', () => {
  it('sends nothing by default and asks for confirmation first', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'area_add', name: 'nueva' }, ctxFor())) as { sent: boolean; blocked: string };
    expect(out.sent).toBe(false);
    expect(out.blocked).toBe('not_confirmed');
    expect(calls).toHaveLength(0);
  });

  it('sends nothing on a dry run (confirmed, dry_run default) and returns the preview', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'area_add', name: 'nueva', confirmed: true }, ctxFor())) as { sent: boolean; blocked: string; request: { body: { AreaList: { Area: Array<Record<string, unknown>> } } } };
    expect(out.sent).toBe(false);
    expect(out.blocked).toBe('dry_run');
    expect(calls).toHaveLength(0);
    expect(out.request.body.AreaList.Area[0]).toEqual({ Name: 'nueva', ParentAreaID: -1, SiteID: 0 });
  });

  it('refuses without confirmation even with dry_run:false', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'area_add', name: 'nueva', dry_run: false }, ctxFor())) as { sent: boolean; blocked: string };
    expect(out.sent).toBe(false);
    expect(out.blocked).toBe('not_confirmed');
    expect(calls).toHaveLength(0);
  });

  it('sends the measured AreaList wrapper when confirmed and dry_run:false', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'area_add', name: 'nueva', confirmed: true, dry_run: false }, ctxFor())) as { sent: boolean; code: number };
    expect(out.sent).toBe(true);
    expect(out.code).toBe(0);
    const post = writes(calls).find((c) => c.url.includes('MT=POST'));
    expect(post?.url).toContain('DeviceResource/V1/LogicalResource/Areas');
    expect(post?.body).toContain('AreaList');
  });

  it('inherits the site of a real parent area', async () => {
    stub();
    const out = (await runTool('hca_write', { action: 'area_add', name: 'hija', parentAreaId: 16 }, ctxFor())) as { request: { body: { AreaList: { Area: Array<Record<string, unknown>> } } } };
    expect(out.request.body.AreaList.Area[0]).toEqual({ Name: 'hija', ParentAreaID: 16, SiteID: 0 });
  });

  it('refuses a parent area that does not exist', async () => {
    stub();
    await expect(runTool('hca_write', { action: 'area_add', name: 'x', parentAreaId: 999 }, ctxFor())).rejects.toThrow(/área padre 999 no existe/);
  });
});

describe('hca_write area_update', () => {
  it('is read-modify-write: keeps the whole record and patches only the name', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'area_update', areaId: 16, name: 'renombrada' }, ctxFor())) as {
      sent: boolean;
      request: { body: { Area: Record<string, unknown> } };
      context: { diff: { Name: { from: string; to: string } } };
    };
    expect(out.sent).toBe(false);
    expect(writes(calls)).toHaveLength(0);
    expect(out.request.body.Area.GUID).toBe('GUID-16');
    expect(out.request.body.Area.ID).toBe(16);
    expect(out.request.body.Area.Name).toBe('renombrada');
    expect(out.request.body.Area.SequenceIndex).toBe(8);
    expect(out.context.diff.Name).toEqual({ from: '192.168.10.164', to: 'renombrada' });
  });

  it('needs something to change', async () => {
    stub();
    await expect(runTool('hca_write', { action: 'area_update', areaId: 16 }, ctxFor())).rejects.toThrow(/name.*parentAreaId/);
  });

  it('refuses an area that does not exist', async () => {
    stub();
    await expect(runTool('hca_write', { action: 'area_update', areaId: 999, name: 'x' }, ctxFor())).rejects.toThrow(/área 999 no existe/);
  });
});

describe('hca_write area_delete', () => {
  it('refuses an area with sub-areas and sends nothing', async () => {
    const calls = stub();
    await expect(runTool('hca_write', { action: 'area_delete', areaId: 16, confirmed: true, dry_run: false }, ctxFor())).rejects.toThrow(/subárea/);
    expect(writes(calls)).toHaveLength(0);
  });

  it('refuses an area that still has elements assigned', async () => {
    const calls = stub();
    await expect(runTool('hca_write', { action: 'area_delete', areaId: 18, confirmed: true, dry_run: false }, ctxFor())).rejects.toThrow(/elemento\(s\) asignados/);
    expect(writes(calls)).toHaveLength(0);
  });

  it('deletes an empty area when confirmed and dry_run:false', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'area_delete', areaId: 20, confirmed: true, dry_run: false }, ctxFor())) as { sent: boolean; code: number };
    expect(out.sent).toBe(true);
    expect(out.code).toBe(0);
    const del = writes(calls).find((c) => c.url.includes('MT=DELETE'));
    expect(del?.url).toContain('DeviceResource/V1/LogicalResource/Areas/20');
  });
});

describe('hca_write element_move', () => {
  it('previews the whole element record with only the area fields changed', async () => {
    const calls = stub();
    const out = (await runTool('hca_write', { action: 'element_move', elementId: 315, targetAreaId: 20 }, ctxFor())) as {
      sent: boolean;
      request: { body: { Element: Record<string, unknown> } };
      context: { diff: { AreaID: { from: number; to: number }; AreaName: { from: string; to: string } } };
    };
    expect(out.sent).toBe(false);
    expect(writes(calls)).toHaveLength(0);
    expect(out.request.body.Element.GUID).toBe('G-315');
    expect(out.request.body.Element.AreaID).toBe(20);
    expect(out.request.body.Element.AreaName).toBe('empty-area');
    expect(out.context.diff.AreaID).toEqual({ from: 16, to: 20 });
  });

  it('refuses a target area that does not exist', async () => {
    stub();
    await expect(runTool('hca_write', { action: 'element_move', elementId: 315, targetAreaId: 999 }, ctxFor())).rejects.toThrow(/área destino 999 no existe/);
  });

  it('refuses an element that is not in the requested type', async () => {
    stub();
    await expect(runTool('hca_write', { action: 'element_move', elementId: 999, elementType: 1001, targetAreaId: 20 }, ctxFor())).rejects.toThrow(/elemento 999 no existe/);
  });
});
