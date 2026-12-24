// Lookups behind the generic passthrough tools (hc_api_call, hpp_api_call,
// hd_isapi_call). The catalogues are generated from the vendor docs by
// scripts/build-endpoint-catalog.mjs and versioned, because doc/ is git-ignored
// and a clean clone must still know which routes exist.
import { HC_ENDPOINTS } from './hcEndpoints.js';
import { HPP_ENDPOINTS } from './hppEndpoints.js';
import { HKC_ENDPOINTS } from './hkcEndpoints.js';
import { ISAPI_ENDPOINTS, type IsapiEndpoint } from './isapiEndpoints.js';
import { BB_ENDPOINTS } from './bbEndpoints.js';
import type { BbEndpoint, HcEndpoint, HkcEndpoint, HppEndpoint } from './types.js';

export type { BbEndpoint, HcEndpoint, HkcEndpoint, HppEndpoint } from './types.js';
export type { IsapiEndpoint } from './isapiEndpoints.js';
export { HC_ENDPOINTS, HPP_ENDPOINTS, HKC_ENDPOINTS, ISAPI_ENDPOINTS, BB_ENDPOINTS };

const ARTEMIS = /^\/artemis(?=\/)/i;
const HPCGW = /^\/api\/hpcgw(?=\/)/i;
const HCCGW = /^\/api\/hccgw(?=\/)/i;
const HCCGW_PREFIX = '/api/hccgw';

const hcByPath = new Map(HC_ENDPOINTS.map((e) => [e.path, e]));

/** Exact match on the documented route. The gateway is case-sensitive, so the
 *  lookup is too; a near miss is reported with the closest documented paths. */
export function findHcEndpoint(path: string): HcEndpoint | undefined {
  const clean = path.trim().replace(ARTEMIS, '').replace(/\/+$/, '');
  return hcByPath.get(clean);
}

const templateRe = (template: string): RegExp =>
  new RegExp(`^${template.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[A-Za-z0-9_-]+')}$`);
const hppMatchers = HPP_ENDPOINTS.map((e) => ({ e, re: templateRe(e.path) }));
// ISAPI has thousands of routes, so the generated catalogue is an AUGMENTATION,
// never a gate (the denylist below stays the gate): it tells us whether a route
// is documented, whether the docs show it as a read, and what route a near miss
// probably meant. `path` may arrive with or without the leading /ISAPI.
const isapiMatchers = ISAPI_ENDPOINTS.map((e) => ({ e, re: templateRe(e.path) }));

/** Documented ISAPI route for a concrete path (numeric ids match `{id}`). */
export function findIsapiEndpoint(path: string): IsapiEndpoint | undefined {
  const clean = path.trim().split('?')[0].replace(/\/+$/, '');
  const full = /^\/ISAPI(\/|$)/i.test(clean) ? clean : `/ISAPI${clean}`;
  return isapiMatchers.find((m) => m.re.test(full))?.e;
}

/** Documented ISAPI routes closest to a near miss, for an informational hint. */
export function nearestIsapiRoutes(path: string, n = 5): string[] {
  const clean = path.trim().split('?')[0].replace(/\/+$/, '');
  const full = /^\/ISAPI(\/|$)/i.test(clean) ? clean : `/ISAPI${clean}`;
  return nearestPaths(full, ISAPI_ENDPOINTS, n);
}

/** HPP routes may carry `{id}` placeholders; the caller passes the concrete path. */
export function findHppEndpoint(path: string): HppEndpoint | undefined {
  const clean = path.trim().split('?')[0].replace(HPCGW, '').replace(/\/+$/, '');
  return hppMatchers.find((m) => m.re.test(clean))?.e;
}

const hkcMatchers = HKC_ENDPOINTS.map((e) => ({ e, re: templateRe(e.path) }));

// Bumblebee templates carry `${id}` (as the bundles build them) or `{id}`
// (as the docs write them), so the placeholder is neutralised before escaping.
const bbTemplateRe = (template: string): RegExp => {
  const marked = template.replace(/\$\{[^}]+\}|\{[^}]+\}/g, '\u0000');
  const escaped = marked.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\u0000/g, '[A-Za-z0-9_-]+');
  return new RegExp(`^${escaped}$`, 'i');
};
const bbMatchers = BB_ENDPOINTS.map((e) => ({ e, re: bbTemplateRe(e.path) }));
const bbByPath = new Map(BB_ENDPOINTS.map((e) => [e.path.toLowerCase(), e]));

const stripBb = (path: string): string =>
  path.trim().replace(/^\/+/, '').replace(/^ISAPI\/Bumblebee\//i, '').replace(/\/+$/, '');

/**
 * Internal Bumblebee route for a concrete path, with or without the
 * `/ISAPI/Bumblebee` prefix; ids match the `${id}`/`{id}` placeholders.
 */
export function findBbEndpoint(path: string): BbEndpoint | undefined {
  const clean = stripBb(path);
  return bbByPath.get(clean.toLowerCase()) ?? bbMatchers.find((m) => m.re.test(clean))?.e;
}

/** Internal routes closest to a near miss, for the passthrough hint. */
export function nearestBbRoutes(path: string, n = 5): string[] {
  return nearestPaths(stripBb(path), BB_ENDPOINTS, n);
}

/** Route count per Bumblebee module, biggest first (the shape of the surface). */
export function bbModuleCounts(): { module: string; routes: number }[] {
  const counts = new Map<string, number>();
  for (const e of BB_ENDPOINTS) counts.set(e.module, (counts.get(e.module) ?? 0) + 1);
  return [...counts.entries()].map(([module, routes]) => ({ module, routes })).sort((a, b) => b.routes - a.routes);
}
/**
 * Hik-Connect routes. The catalogue stores the FULL documented path
 * (/api/hccgw/...), but the tool accepts it with or without the prefix, and
 * `{id}` placeholders match a concrete id.
 */
export function findHkcEndpoint(path: string): HkcEndpoint | undefined {
  const clean = path.trim().split('?')[0].replace(/\/+$/, '');
  const full = HCCGW.test(clean) ? clean : `${HCCGW_PREFIX}${clean.startsWith('/') ? '' : '/'}${clean}`;
  return hkcMatchers.find((m) => m.re.test(full))?.e;
}

/** Up to `n` documented paths sharing the most segments with `path`, for the error message. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Closest documented routes to a refused one: shared segments first, then how
 * close the last segment is (a typo like `cameraz` must surface `cameras`).
 */
export function nearestPaths(path: string, catalog: readonly { path: string }[], n = 5): string[] {
  const want = path.toLowerCase().split(/[/?]/).filter(Boolean);
  const last = want[want.length - 1] ?? '';
  return catalog
    .map((e) => {
      const segs = e.path.toLowerCase().split('/').filter(Boolean);
      const shared = want.filter((w) => segs.includes(w)).length;
      const tail = segs[segs.length - 1] ?? '';
      const closeness = last ? 1 - editDistance(last, tail) / Math.max(last.length, tail.length) : 0;
      return { p: e.path, s: shared + 2 * Math.max(0, closeness) };
    })
    .filter((x) => x.s > 0.5)
    .sort((a, b) => b.s - a.s)
    .slice(0, n)
    .map((x) => x.p);
}

// ISAPI has no machine-readable catalogue (thousands of routes across six PDFs),
// so hd_isapi_call validates the shape and blocks what can brick or wipe a unit.
// Those operations either have a dedicated, double-gated tool or must be done
// by a human at the device.
const ISAPI_DENY: readonly { re: RegExp; why: string }[] = [
  { re: /^\/System\/(factoryReset|factoryDefault)/i, why: 'factory reset wipes the whole configuration' },
  { re: /^\/System\/updateFirmware/i, why: 'firmware upgrade can brick the unit' },
  { re: /^\/System\/upgradeStatus/i, why: 'firmware upgrade belongs to a human at the device' },
  { re: /^\/System\/configurationData/i, why: 'configuration export/import carries every credential of the unit' },
  { re: /^\/System\/reboot/i, why: 'use hd_reboot (double-gated)' },
  { re: /^\/System\/activate/i, why: 'device activation sets the admin password' },
  { re: /^\/ContentMgmt\/Storage\/(hdd|nas)(\/[^/]+)?\/format/i, why: 'disk format deletes every recording' },
  { re: /^\/ContentMgmt\/Storage\/format/i, why: 'disk format deletes every recording' },
  { re: /^\/Security\/(users|userCheck|adminAccesses|challenge|emailCertification)/i, why: 'account and credential management is out of scope for an agent' },
  { re: /^\/Event\/notification\/alertStream/i, why: 'it is a never-ending stream: use hd_event_stream (bounded)' },
];
// POSTs that only read. Everything else that is not GET is a write.
const ISAPI_POST_READS: readonly RegExp[] = [
  /^\/ContentMgmt\/search\/?$/i,
  /^\/ContentMgmt\/logSearch\/?$/i,
  /^\/AccessControl\/AcsEvent\b/i,
  /^\/AccessControl\/UserInfo\/Search\b/i,
  /^\/AccessControl\/CardInfo\/Search\b/i,
  /^\/Traffic\/channels\/\d+\/vehicleDetect\/plates\b/i,
];

export interface IsapiRoute {
  /** Path relative to /ISAPI, with query string, as isapiRequest expects it. */
  path: string;
  read: boolean;
  /** Whether the generated ISAPI catalogue documents this route. */
  known: boolean;
  /** Documented routes closest to a near miss (empty when the route is known). */
  suggest: string[];
}

/** Validates an ISAPI uri for hd_isapi_call. Throws with the reason, never guesses. */
export function checkIsapiRoute(method: 'GET' | 'PUT' | 'POST' | 'DELETE', uri: string): IsapiRoute {
  const clean = uri.trim().replace(/^\/+/, '');
  if (!/^ISAPI\//i.test(clean)) throw new Error(`uri must start with 'ISAPI/' (got '${uri}'), e.g. ISAPI/System/deviceInfo.`);
  if (clean.includes('..') || /[\s\\#]|%2e|%2f|:\/\//i.test(clean)) {
    throw new Error('uri must be a plain ISAPI path: no "..", whitespace, backslash, fragment, encoded dots/slashes or scheme.');
  }
  // Decode in a loop so double-encoded attacks cannot slip past the checks:
  // every check below runs on the fully decoded route, while the errors keep
  // the original uri and the reason.
  let decoded = clean;
  for (let i = 0; i < 5; i++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      throw new Error(`Refused: uri '${uri}' is blocked in hd_isapi_call (percent-encoding does not decode).`);
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (/[\x00-\x1f\x7f\\;]|%5c|%00/i.test(decoded)) {
    throw new Error(`Refused: uri '${uri}' is blocked in hd_isapi_call (control character, backslash, semicolon or leftover encoded null/backslash).`);
  }
  if (decoded.includes('..') || /[\s\\#]|%2e|%2f|:\/\//i.test(decoded)) {
    throw new Error(`uri '${uri}' must be a plain ISAPI path: no "..", whitespace, backslash, fragment, encoded dots/slashes or scheme.`);
  }
  const path = `/${clean.replace(/^ISAPI\//i, '')}`;
  const bare = `/${decoded.replace(/^ISAPI\//i, '').split('?')[0]}`;
  const deny = ISAPI_DENY.find((d) => d.re.test(bare));
  if (deny) throw new Error(`Refused: ${method} ${bare} is blocked in hd_isapi_call (${deny.why}).`);
  const known = findIsapiEndpoint(bare);
  // The catalogue augments the heuristic: a route the docs only ever show as GET
  // stays a read even for POST. It never downgrades a write to a read.
  const read = method === 'GET'
    || (method === 'POST' && (ISAPI_POST_READS.some((r) => r.test(bare)) || known?.read === true));
  return { path, read, known: known !== undefined, suggest: known ? [] : nearestIsapiRoutes(bare) };
}

export const PASSTHROUGH_MAX_CHARS = 60_000;

/** Keeps a huge answer from flooding the model's context: past the cap the
 *  caller gets a preview and the size, and is told to narrow the request. */
export function capPayload(data: unknown, maxChars = PASSTHROUGH_MAX_CHARS): unknown {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  if (text === undefined || text.length <= maxChars) return data;
  return {
    truncated: true,
    total_chars: text.length,
    preview: text.slice(0, maxChars),
    hint: 'Response truncated. Narrow it: smaller pageSize, a filter, or a more specific endpoint.',
  };
}
