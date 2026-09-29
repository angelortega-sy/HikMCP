import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditLog } from '../src/audit.js';

describe('auditLog', () => {
  afterEach(() => vi.restoreAllMocks());
  it('writes one JSON line to stderr with redacted args', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    auditLog({ tool: 'hc_ptz_control', ok: true, ms: 12, args: { cameraId: 'c1', appSecret: 's3cr3t' } });
    expect(write).toHaveBeenCalledTimes(1);
    const line = String(write.mock.calls[0][0]);
    const entry = JSON.parse(line);
    expect(entry.tool).toBe('hc_ptz_control');
    expect(entry.ok).toBe(true);
    expect(entry.ms).toBe(12);
    expect(typeof entry.ts).toBe('string');
    expect(entry.args).toEqual({ cameraId: 'c1', appSecret: '***' });
  });
  it('marks failures', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    auditLog({ tool: 'hc_snapshot', ok: false, ms: 3, error: 'HTTP_502' });
    const entry = JSON.parse(String(write.mock.calls[0][0]));
    expect(entry.ok).toBe(false);
    expect(entry.error).toBe('HTTP_502');
  });
});
