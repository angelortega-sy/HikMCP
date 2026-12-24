/**
 * HikCentral timestamps are ISO 8601 with a NUMERIC UTC offset and NO
 * milliseconds: `2026-09-29T13:51:20-06:00`.
 *
 * Verified live against a real gateway (HikCentral Professional V3.1.0.0) on
 * 2026-09-29, endpoint /api/video/v1/cameras/playbackURLs:
 *   - `2026-09-29T13:51:20`            -> HikCentral 2 "[beginTime parameter error]"
 *   - `2026-09-29T13:51:20.000`        -> HikCentral 2 (milliseconds rejected)
 *   - `2026-09-29T13:51:20Z`           -> HikCentral 2 (`Z` rejected)
 *   - `2026-09-29T13:51:20-06:00`      -> OK
 * The published YAML example (`...T00:00:00+08:00`) matches; its prose
 * mentioning `.SSS` is wrong and the gateway agrees with the example.
 *
 * Clients (LLMs included) naturally pass naive local timestamps, so this
 * helper accepts the loose forms and always emits the strict one.
 */

const OFFSET_SUFFIX = /(Z|[+-]\d{2}:?\d{2})$/i;
const NAIVE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/;

function offsetOf(d: Date): string {
  const mins = -d.getTimezoneOffset();
  const sign = mins < 0 ? '-' : '+';
  const abs = Math.abs(mins);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/** Format a Date as the exact string the HikCentral gateway accepts. */
export function toGatewayTime(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
    + `T${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}${offsetOf(date)}`;
}

/**
 * Normalize any of these into the strict gateway format:
 *   2026-09-29T13:51:20            -> naive local, offset appended
 *   2026-09-29T13:51:20.500-06:00  -> offset kept, ms dropped
 *   2026-09-29T13:51:20Z           -> converted to the local offset
 *   2026-09-29 13:51:20            -> space separator accepted
 *   "1759150000000" / 1759150000000 -> epoch millis
 *
 * Throws on anything else so a bad window fails loudly instead of being
 * silently reinterpreted as "now".
 */
export function normalizeGatewayTime(input: string | number | Date, now: Date = new Date()): string {
  if (input instanceof Date) return toGatewayTime(input);

  if (typeof input === 'number') return toGatewayTime(new Date(input));

  const raw = String(input).trim();
  if (!raw) throw new Error(`Invalid HikCentral timestamp: empty value`);

  // Epoch millis, with or without string wrapper.
  if (/^\d{10,14}$/.test(raw)) {
    const n = Number(raw);
    const ms = raw.length <= 10 ? n * 1000 : n;
    const asDate = new Date(ms);
    if (Number.isNaN(asDate.getTime())) throw new Error(`Invalid HikCentral timestamp: ${raw}`);
    return toGatewayTime(asDate);
  }

  const m = NAIVE.exec(raw);
  if (m) {
    const [, y, mo, d, h, mi, s] = m;
    const [Y, MO, D, H, MI, S] = [Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s ?? '0')];
    // `new Date(2026, 12, 45, 99, ...)` rolls over silently, so a typo like
    // "2026-13-45T99:99:99" would become a *valid but wrong* window. Reject the
    // out-of-range components explicitly instead of querying the wrong footage.
    if (MO < 1 || MO > 12 || D < 1 || D > 31 || H > 23 || MI > 59 || S > 60) {
      throw new Error(`Invalid HikCentral timestamp (component out of range): ${raw}`);
    }
    const local = new Date(Y, MO - 1, D, H, MI, S);
    if (Number.isNaN(local.getTime())) throw new Error(`Invalid HikCentral timestamp: ${raw}`);
    // Reject dates that JS had to roll over, e.g. 2026-02-31.
    if (local.getFullYear() !== Y || local.getMonth() !== MO - 1 || local.getDate() !== D) {
      throw new Error(`Invalid HikCentral timestamp (no such calendar date): ${raw}`);
    }
    return toGatewayTime(local);
  }

  // Already carries an offset: keep the instant, drop milliseconds, re-render.
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid HikCentral timestamp: ${raw}`);
  if (OFFSET_SUFFIX.test(raw)) return toGatewayTime(parsed);

  throw new Error(`Invalid HikCentral timestamp: ${raw}`);
}

/**
 * True when `begin`/`end` form a window the gateway can accept. Purely a
 * client-side guard: the gateway reports code 140 ("recording setting does not
 * exist") for windows with no footage, which no format check can predict.
 */
export function isOrderedWindow(begin: string, end: string): boolean {
  return new Date(begin).getTime() <= new Date(end).getTime();
}
