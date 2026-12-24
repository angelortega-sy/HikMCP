import type { HppClient } from './hppClient.js';

export const HPP_DEFAULT_PAGE_SIZE = 50;
export const HPP_MAX_PAGE_SIZE = 500;

export interface PagedEnvelope<T = unknown> { total: number; returned: number; has_more: boolean; rows: T[]; }

export function normalizePageSize(n: unknown): number {
  const v = typeof n === 'string' ? Number(n) : n;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) return HPP_DEFAULT_PAGE_SIZE;
  return Math.min(Math.floor(v), HPP_MAX_PAGE_SIZE);
}

export function pagedResult<T>(rows: T[], total: number): PagedEnvelope<T> {
  const t = typeof total === 'number' && Number.isFinite(total) ? total : rows.length;
  return { total: t, returned: rows.length, has_more: rows.length < t, rows };
}

export async function fetchPage<T>(client: HppClient, path: string, body: Record<string, unknown>): Promise<PagedEnvelope<T>> {
  const pageSize = normalizePageSize(body.pageSize);
  const pageNo = Number(body.pageNo ?? 1) >= 1 ? Math.floor(Number(body.pageNo ?? 1)) : 1;
  const data = await client.hppPost(path, { ...body, pageNo, pageSize }) as { rows?: T[]; total?: number } | null;
  if (!data) return { total: 0, returned: 0, has_more: false, rows: [] };
  return pagedResult<T>(data.rows ?? [], data.total as number);
}
