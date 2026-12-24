import { describe, expect, it } from 'vitest';
import { isOrderedWindow, normalizeGatewayTime, toGatewayTime } from '../src/hikTime.js';

// Fixed local instant: 2026-09-29T13:51:20 local time.
const local = new Date(2026, 8, 29, 13, 51, 20);
const OFF = -local.getTimezoneOffset();
const sign = OFF < 0 ? '-' : '+';
const abs = Math.abs(OFF);
const TZ = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;

describe('toGatewayTime', () => {
  it('renders yyyy-MM-ddTHH:mm:ss with a numeric offset and no milliseconds', () => {
    expect(toGatewayTime(local)).toBe(`2026-09-29T13:51:20${TZ}`);
    expect(toGatewayTime(local)).not.toMatch(/\./);
  });
});

describe('normalizeGatewayTime', () => {
  it('appends the local offset to a naive timestamp', () => {
    expect(normalizeGatewayTime('2026-09-29T13:51:20')).toBe(`2026-09-29T13:51:20${TZ}`);
  });

  it('drops milliseconds, which the gateway rejects', () => {
    expect(normalizeGatewayTime('2026-09-29T13:51:20.500')).toBe(`2026-09-29T13:51:20${TZ}`);
  });

  it('keeps an explicit numeric offset and drops milliseconds', () => {
    // The instant is preserved; the rendering uses the local offset, so this
    // asserts equality against the same instant rather than the original wall time.
    const out = normalizeGatewayTime('2020-01-15T00:00:00.000+08:00');
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(out).toBe(toGatewayTime(new Date('2020-01-15T00:00:00+08:00')));
  });

  it('converts a trailing Z instead of passing it through', () => {
    const out = normalizeGatewayTime('2020-01-15T00:00:00Z');
    expect(out).not.toMatch(/Z$/);
    expect(out).toBe(toGatewayTime(new Date('2020-01-15T00:00:00Z')));
  });

  it('accepts a space separator', () => {
    expect(normalizeGatewayTime('2026-09-29 13:51:20')).toBe(`2026-09-29T13:51:20${TZ}`);
  });

  it('defaults missing seconds to 00', () => {
    expect(normalizeGatewayTime('2026-09-29T13:51')).toBe(`2026-09-29T13:51:00${TZ}`);
  });

  it('accepts epoch millis as number or string', () => {
    const ms = local.getTime();
    expect(normalizeGatewayTime(ms)).toBe(`2026-09-29T13:51:20${TZ}`);
    expect(normalizeGatewayTime(String(ms))).toBe(`2026-09-29T13:51:20${TZ}`);
  });

  it('treats a 10-digit value as epoch seconds', () => {
    const secs = Math.floor(local.getTime() / 1000);
    expect(normalizeGatewayTime(String(secs))).toBe(`2026-09-29T13:51:20${TZ}`);
  });

  it('accepts a Date instance', () => {
    expect(normalizeGatewayTime(local)).toBe(`2026-09-29T13:51:20${TZ}`);
  });

  it('throws instead of silently using the current time', () => {
    expect(() => normalizeGatewayTime('')).toThrow(/empty/);
    expect(() => normalizeGatewayTime('ayer')).toThrow(/Invalid HikCentral timestamp/);
    expect(() => normalizeGatewayTime('2026-13-45T99:99:99')).toThrow();
  });

  it('always produces the exact shape the gateway accepts', () => {
    const out = normalizeGatewayTime('2026-09-29T13:51:20');
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  });
});

describe('isOrderedWindow', () => {
  it('accepts an ordered window', () => {
    expect(isOrderedWindow('2026-09-29T13:00:00', '2026-09-29T14:00:00')).toBe(true);
  });

  it('rejects an inverted window', () => {
    expect(isOrderedWindow('2026-09-29T14:00:00', '2026-09-29T13:00:00')).toBe(false);
  });
});
