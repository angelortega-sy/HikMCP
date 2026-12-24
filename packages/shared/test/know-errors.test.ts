import { describe, expect, it } from 'vitest';
import { annotateErrorCodes, describeError, lookupError } from '../src/know/errors.js';
import { hkcErrorEntries } from '../src/know/hkcErrors.js';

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

describe('Hik-Connect A.4 catalog', () => {
  it('covers every appendix family, not just the auth four', () => {
    // The catalog is imported from the A.4 tables, so spot-check one per family.
    expect(lookupError('hkc', 'CCF038034')?.meaning).toMatch(/tarjeta/i);
    expect(lookupError('hkc', 'VMS040016')?.drill_into).toBe('hkc_acs_access');
    expect(lookupError('hkc', 'OPEN000503')?.drill_into).toBe('hkc_camera_list');
    expect(lookupError('hkc', 'THD_ISAPI_0x60000019')?.meaning).toMatch(/parametros|parámetros/i);
    expect(lookupError('hkc', 'LAP000004')?.advice).toMatch(/reintenta/i);
    expect(hkcErrorEntries().length).toBeGreaterThanOrEqual(220);
  });

  it('live measurements override the manual and are marked live', () => {
    const area = lookupError('hkc', 'OPEN000510');
    expect(area?.live).toBe(true);
    expect(area?.meaning).toContain('Area name already exist');
    expect(area?.advice).toMatch(/areaID|nombre nuevo/i);
    expect(lookupError('hkc', 'OPEN000009')?.advice).toMatch(/recurso/i);
    // Codes absent from A.4 that were measured in the field.
    expect(lookupError('hkc', 'EVZ60019')?.live).toBe(true);
    expect(lookupError('hkc', 'LAP000020')?.live).toBe(true);
    expect(lookupError('hkc', 'EVZ20010')?.live).toBe(true);
  });

  it('annotates nested per-row errorCode and leaves "0" alone', () => {
    const payload: any = {
      addDeviceResponse: { deviceList: [{ errorCode: 'EVZ20010' }, { errorCode: '0' }, { errorCode: 'NOPE999' }] },
      ok: { errorCode: '0' },
    };
    const out: any = annotateErrorCodes('hkc', payload);
    expect(out.addDeviceResponse.deviceList[0].errorExplanation).toContain('EVZ20010');
    expect(out.addDeviceResponse.deviceList[0].errorExplanation).toContain('[operator]');
    expect(out.addDeviceResponse.deviceList[1]).not.toHaveProperty('errorExplanation');
    expect(out.addDeviceResponse.deviceList[2].errorExplanation).toContain('sin tabla');
    expect(out.ok).not.toHaveProperty('errorExplanation');
  });
});
