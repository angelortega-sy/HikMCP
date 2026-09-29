import { describe, expect, it, vi } from 'vitest';
import { fetchPage, normalizePageSize, pagedResult, HPP_DEFAULT_PAGE_SIZE, HPP_MAX_PAGE_SIZE } from '../src/hppPaging.js';
import { createHppClient } from '../src/hppClient.js';

const BASE = Date.parse('2026-01-01T00:00:00Z');

function clientWith(data: unknown) {
  const fetchFn = vi.fn(async (url: string) => new Response(
    JSON.stringify({ errorCode: '0', message: 'OK', data: url.includes('/token/get')
      ? { accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }
      : data }),
    { status: 200 },
  ));
  return createHppClient({ appKey: 'ak', secretKey: 'sk' }, fetchFn, () => BASE);
}

describe('normalizePageSize', () => {
  it('defaults to 50', () => expect(normalizePageSize(undefined)).toBe(HPP_DEFAULT_PAGE_SIZE));
  it('caps at 500', () => expect(normalizePageSize(9999)).toBe(HPP_MAX_PAGE_SIZE));
  it('rejects nonsense to the default', () => {
    expect(normalizePageSize(0)).toBe(HPP_DEFAULT_PAGE_SIZE);
    expect(normalizePageSize(-3)).toBe(HPP_DEFAULT_PAGE_SIZE);
    expect(normalizePageSize('abc')).toBe(HPP_DEFAULT_PAGE_SIZE);
  });
  it('keeps a valid value', () => expect(normalizePageSize(25)).toBe(25));
});

describe('pagedResult', () => {
  it('reports has_more from total vs returned', () => {
    expect(pagedResult([{ id: 1 }, { id: 2 }], 10)).toEqual({ total: 10, returned: 2, has_more: true, rows: [{ id: 1 }, { id: 2 }] });
  });
  it('has_more is false when everything came back', () => {
    expect(pagedResult([{ id: 1 }], 1).has_more).toBe(false);
  });
  it('treats a missing total as complete', () => {
    const r = pagedResult([{ id: 1 }], undefined as unknown as number);
    expect(r.total).toBe(1);
    expect(r.has_more).toBe(false);
  });
});

describe('fetchPage', () => {
  it('sends pageNo/pageSize and returns the envelope', async () => {
    const c = clientWith({ rows: [{ id: 1 }], total: 3, page: 1, pageSize: 50, totalPage: 1 });
    const out = await fetchPage(c, '/v1/site/search', { pageSize: 50 });
    expect(out).toEqual({ total: 3, returned: 1, has_more: true, rows: [{ id: 1 }] });
  });

  it('returns an empty envelope when data is null', async () => {
    const c = clientWith(null);
    expect(await fetchPage(c, '/v1/site/search', {})).toEqual({ total: 0, returned: 0, has_more: false, rows: [] });
  });

  it('surfaces a missing rows field as an empty page, not a crash', async () => {
    const c = clientWith({ total: 5 });
    const out = await fetchPage(c, '/v1/site/search', {});
    expect(out.rows).toEqual([]);
    expect(out.total).toBe(5);
  });
});
