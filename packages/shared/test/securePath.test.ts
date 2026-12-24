import { describe, expect, it, vi } from 'vitest';
import { icaclsArgs, securePath } from '../src/securePath.js';
describe('securePath', () => {
  it('concede solo al usuario actual y reporta ok', async () => {
    const run = vi.fn(async () => ({ code: 0, out: 'ok' }));
    const r = await securePath('C:\\x\\s.env', run as never);
    expect(run).toHaveBeenCalledOnce();
    expect(r.ok).toBe(true);
  });
  it('no lanza si icacls falla', async () => {
    const run = vi.fn(async () => { throw new Error('denegado'); });
    const r = await securePath('C:\\x\\s.env', run as never);
    expect(r.ok).toBe(false);
  });
  it('construye el /grant con permiso usuario:(R,W)', () => {
    expect(icaclsArgs('C:/x/s.env', 'alice')).toEqual(['C:/x/s.env', '/inheritance:r', '/grant:r', 'alice:(R,W)']);
  });
});
