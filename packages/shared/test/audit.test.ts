import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  it('masks the stream authentication and validateCode that tool output keeps', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    auditLog({ tool: 'hc_video_download', ok: true, ms: 1, args: { url: 'rtsp://x', authentication: 'stream-cred', nested: { validateCode: 'ABCDEF' } } });
    const line = String(write.mock.calls[0][0]);
    expect(line).not.toContain('stream-cred');
    expect(line).not.toContain('ABCDEF');
    expect(JSON.parse(line).args).toEqual({ url: 'rtsp://x', authentication: '***', nested: { validateCode: '***' } });
  });
  it('marks failures', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    auditLog({ tool: 'hc_snapshot', ok: false, ms: 3, error: 'HTTP_502' });
    const entry = JSON.parse(String(write.mock.calls[0][0]));
    expect(entry.ok).toBe(false);
    expect(entry.error).toBe('HTTP_502');
  });
  it('appends to HIKCENTRAL_AUDIT_FILE when set (redacted)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-'));
    const file = join(dir, 'audit.log');
    process.env.HIKCENTRAL_AUDIT_FILE = file;
    try {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      auditLog({ tool: 'hc_ptz_control', ok: true, ms: 5, args: { appSecret: 's3cr3t' } });
      const lines = readFileSync(file, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({ tool: 'hc_ptz_control', args: { appSecret: '***' } });
    } finally {
      delete process.env.HIKCENTRAL_AUDIT_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
