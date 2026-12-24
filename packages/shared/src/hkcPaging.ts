import type { HkcClient } from './hkcClient.js';

/**
 * Hik-Connect for Teams pages DIFFERENTLY from HPP: the guide asks for
 * pageIndex (not pageNo) and answers with totalCount (not total), and the
 * collection lives under a different key per route (area[], device[],
 * camera[]). This helper keeps that shape in one place instead of spreading
 * the field names across the tools.
 */
export const HKC_DEFAULT_PAGE_SIZE = 50;
export const HKC_MAX_PAGE_SIZE = 500;

export interface HkcPagedResult<T = unknown> {
  total: number | null;
  returned: number;
  has_more: boolean;
  rows: T[];
  /** Present when the route did not use the expected collection key. */
  raw?: unknown;
}

export function normalizeHkcPageSize(n: unknown): number {
  const v = typeof n === 'string' ? Number(n) : n;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) return HKC_DEFAULT_PAGE_SIZE;
  return Math.min(Math.floor(v), HKC_MAX_PAGE_SIZE);
}

export async function fetchHkcPage<T = unknown>(
  client: HkcClient,
  path: string,
  body: Record<string, unknown>,
  collectionKey: string,
): Promise<HkcPagedResult<T>> {
  const pageSize = normalizeHkcPageSize(body.pageSize);
  const pageIndex = Number(body.pageIndex ?? 1) >= 1 ? Math.floor(Number(body.pageIndex ?? 1)) : 1;
  const data = await client.hkcPost(path, { ...body, pageIndex, pageSize }) as Record<string, unknown> | null;
  if (!data) return { total: 0, returned: 0, has_more: false, rows: [] };
  const rows = Array.isArray(data[collectionKey]) ? data[collectionKey] as T[] : [];
  const total = typeof data.totalCount === 'number' ? data.totalCount : null;
  const out: HkcPagedResult<T> = {
    total,
    returned: rows.length,
    has_more: total !== null ? rows.length < total : false,
    rows,
  };
  // A route that does not use the expected key must not look like "no data":
  // the raw body travels next to it.
  if (!rows.length && Object.keys(data).length) out.raw = data;
  return out;
}
