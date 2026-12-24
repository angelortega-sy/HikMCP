import { describe, expect, it } from 'vitest';
import { envFlag } from '../src/envFlag.js';
describe('envFlag', () => {
  it('acepta 1/true/yes/on sin distinguir mayusculas', () => {
    for (const v of ['1', 'true', 'TRUE', 'yes', 'Yes', 'on', 'ON', ' 1 ']) expect(envFlag(v)).toBe(true);
  });
  it('rechaza vacio, 0, false, no y cualquier otro texto', () => {
    for (const v of [undefined, '', '0', 'false', 'no', '2', 'si']) expect(envFlag(v)).toBe(false);
  });
});
