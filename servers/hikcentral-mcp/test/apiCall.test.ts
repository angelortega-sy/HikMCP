import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HcConfig } from '@hikmcp/shared';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost } from '@hikmcp/shared';
import { runTool } from '../src/tools.js';

const cfg: HcConfig = { host: 'dummy', appKey: 'k', appSecret: 's' };

beforeEach(() => vi.mocked(hcPost).mockReset());

describe('hc_api_call', () => {
  it('runs a documented read directly and names the endpoint', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ total: 1, list: [{ orgIndexCode: '1' }] });
    const out = await runTool('hc_api_call', { path: '/api/resource/v1/org/orgList', body: { pageNo: 1, pageSize: 10 } }, cfg) as { endpoint: { read: boolean }; data: unknown };
    expect(out.endpoint.read).toBe(true);
    expect(out.data).toEqual({ total: 1, list: [{ orgIndexCode: '1' }] });
    expect(vi.mocked(hcPost).mock.calls[0][1]).toBe('/api/resource/v1/org/orgList');
    expect(vi.mocked(hcPost).mock.calls[0][2]).toEqual({ pageNo: 1, pageSize: 10 });
  });

  it('refuses an undocumented route before any traffic and suggests the closest ones', async () => {
    await expect(runTool('hc_api_call', { path: '/api/resource/v1/org/orgListt' }, cfg)).rejects.toThrow(/not a documented gateway route.*orgList/);
    expect(hcPost).not.toHaveBeenCalled();
  });

  it('treats a write as a write no matter what the caller says', async () => {
    await expect(runTool('hc_api_call', { path: '/api/resource/v1/person/single/delete', body: { personId: '9' } }, cfg)).rejects.toThrow(/confirmed:true/);
    const dry = await runTool('hc_api_call', { path: '/api/resource/v1/person/single/delete', body: { personId: '9' }, confirmed: true }, cfg) as { dry_run: boolean; path: string };
    expect(dry.dry_run).toBe(true);
    expect(hcPost).not.toHaveBeenCalled();
  });

  it('sends a confirmed write only with dry_run:false', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce(null);
    await runTool('hc_api_call', { path: '/api/resource/v1/person/single/delete', body: { personId: '9' }, confirmed: true, dry_run: false }, cfg);
    expect(vi.mocked(hcPost).mock.calls[0][1]).toBe('/api/resource/v1/person/single/delete');
  });

  it('truncates a huge answer instead of flooding the context', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ blob: 'x'.repeat(200_000) });
    const out = await runTool('hc_api_call', { path: '/api/resource/v1/cameras', body: {} }, cfg) as { data: { truncated: boolean } };
    expect(out.data.truncated).toBe(true);
  });
});
