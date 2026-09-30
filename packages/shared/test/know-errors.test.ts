import { describe, expect, it } from 'vitest';
import { describeError, lookupError } from '../src/know/errors.js';

describe('error knowledge (first batch)', () => {
  it('finds live gateway codes', () => {
    expect(lookupError('hc', 128)?.fix_by).toBe('agent');
    expect(lookupError('hc', '129')?.drill_into).toBe('hd_channel_status');
  });
  it('finds HPP appendix codes and the 7-day token one', () => {
    const e = lookupError('hpp', 'LAP500004');
    expect(e?.live).toBe(true);
    expect(e?.drill_into).toBe('hpp_whoami');
  });
  it('finds ISAPI firmware codes', () => {
    expect(lookupError('isapi', '403')?.fix_by).toBe('operator');
    expect(lookupError('isapi', 503)?.live).toBe(true);
  });
  it('returns undefined for untabulated codes (never invent)', () => {
    expect(lookupError('hc', '999')).toBeUndefined();
    expect(describeError('hpp', 'XXX')).toContain('sin tabla');
  });
  it('every entry cites a source', () => {
    for (const [d, c] of [['hc', '2'], ['hpp', 'EVZ20007'], ['isapi', '7']] as const) {
      expect(lookupError(d, c)?.source.length).toBeGreaterThan(0);
    }
  });
  it('second batch: key, rate-limit and binding codes resolve', () => {
    expect(lookupError('hpp', 'LAP300002')?.fix_by).toBe('agent');
    expect(lookupError('hpp', 'LAP500007')?.meaning).toContain('limit');
    expect(lookupError('hpp', 'EVZ20008')?.drill_into).toBe('hd_net_check');
    expect(lookupError('hpp', 'EVZ20013')?.fix_by).toBe('operator');
    expect(lookupError('hpp', 'VMS022554')?.fix_by).toBe('agent');
  });
});
