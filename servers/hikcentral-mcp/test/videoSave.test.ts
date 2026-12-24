import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTool, VIDEO_SAVE_MAX_BYTES } from '../src/tools.js';
import type { HcConfig } from '@hikmcp/shared';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn() }));
import { hcPost } from '@hikmcp/shared';

const cfg: HcConfig = { host: '10.0.0.5:443', appKey: 'k', appSecret: 's' };
let dir: string;
type Saved = { saved?: boolean; file: string; bytes: number; attempts?: number };

/** BodyInit wants Uint8Array<ArrayBuffer>, not a pooled Buffer. */
const body = (...parts: Buffer[]): Uint8Array<ArrayBuffer> => {
  const buf = Buffer.concat(parts);
  const out = new Uint8Array(new ArrayBuffer(buf.byteLength));
  out.set(buf);
  return out;
};

/** A real MP4 head: 'ftyp' sits at offset 4, brand 'mp42'. */
const mp4 = (bytes = 32): Uint8Array<ArrayBuffer> =>
  body(Buffer.from([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]), Buffer.alloc(Math.max(0, bytes - 12)));

/** The provisional body the gateway serves right after percent 100 (measured
 * live 2026-10-20): header "IMKH", no ftyp, no moov, no mdat, does not play. */
const provisional = (bytes = 32): Uint8Array<ArrayBuffer> => body(Buffer.from('IMKH', 'latin1'), Buffer.alloc(Math.max(0, bytes - 4)));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hc-video-'));
  process.env.HIKCENTRAL_VIDEO_DIR = dir;
  // The queued "once" answers must not leak from one test into the next: the
  // wait test queues three of them.
  vi.mocked(hcPost).mockReset();
  // The settle loop waits between retries; the tests must not.
  process.env.HIKCENTRAL_VIDEO_SETTLE_DELAY_MS = '0';
});
afterEach(() => {
  delete process.env.HIKCENTRAL_VIDEO_DIR;
  delete process.env.HIKCENTRAL_VIDEO_SETTLE_DELAY_MS;
  vi.unstubAllGlobals();
});

describe('hc_video_download_status save:true', () => {
  it('without save only polls, no fetch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://10.0.0.5/download/x.mp4' });
    const out = await runTool('hc_video_download_status', { downloadID: 7 }, cfg) as Saved;
    expect(out.saved).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('not finished yet: does not fetch, says to retry', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '40', url: '' });
    const out = await runTool('hc_video_download_status', { downloadID: 7, save: true }, cfg) as Saved;
    expect(out.saved).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('wait polls until the job is ready: the first poll always answers 0', async () => {
    // Measured live 2026-10-19: the first downloadURL after the download ALWAYS
    // answers percent 0 (the job is only queued). Without wait, that reads like
    // a broken job. With wait, the tool polls until 100 and says how many
    // attempts it needed.
    vi.mocked(hcPost)
      .mockResolvedValueOnce({ percent: '0' })
      .mockResolvedValueOnce({ percent: '0' })
      .mockResolvedValueOnce({ percent: '100', url: 'http://10.0.0.5/download/x.mp4' });
    const out = await runTool('hc_video_download_status', { downloadID: 7, wait: 10 }, cfg) as Saved & { attempts: number; percent: string };
    expect(out.percent).toBe('100');
    expect(out.attempts).toBe(3);
  });

  it('without wait it polls once and says the first answer is not a verdict', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '0' });
    const out = await runTool('hc_video_download_status', { downloadID: 7 }, cfg) as Saved & { attempts: number; percent: string; hint?: string };
    expect(out.percent).toBe('0');
    expect(out.attempts).toBe(1);
    expect(out.hint).toMatch(/FIRST poll/);
  });

  it('writes the clip from the gateway into the video dir with a sanitised name', async () => {
    const body = mp4();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://10.0.0.5/download/20261002_ABC.mp4' });
    const out = await runTool('hc_video_download_status', { downloadID: '12/../34', save: true }, cfg) as Saved;
    expect(out.saved).toBe(true);
    expect(out.bytes).toBe(body.byteLength);
    expect(out.file).toBe(join(dir, '1234.mp4'));
    expect([...readFileSync(out.file)]).toEqual([...body]);
  });

  it('refuses a url that does not point at the gateway', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://169.254.169.254/latest/meta-data' });
    await expect(runTool('hc_video_download_status', { downloadID: 9, save: true }, cfg)).rejects.toThrow(/not the gateway/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('aborts above the size cap and leaves no partial file', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x', { status: 200, headers: { 'content-length': String(VIDEO_SAVE_MAX_BYTES + 1) } })));
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://10.0.0.5/download/big.mp4' });
    await expect(runTool('hc_video_download_status', { downloadID: 11, save: true }, cfg)).rejects.toThrow(/cap/);
    expect(existsSync(join(dir, '11.mp4'))).toBe(false);
    expect(existsSync(join(dir, '11.mp4.part'))).toBe(false);
  });
});

// Measured live 2026-10-20: the gateway serves a PROVISIONAL body the moment
// percent reaches 100 (header "IMKH", 8.101.718 bytes, does not play) and the
// SAME url serves the real 7.483.531-byte MP4 ~10 s later. Saving the
// provisional body writes a file that looks like a clip and plays like
// nothing, so the fetch has to be retried until the container is real.
describe('save settles on a playable container', () => {
  it('retries the same url and saves the real MP4, not the provisional body', async () => {
    const good = mp4(64);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(provisional(64), { status: 200 }))
      .mockResolvedValueOnce(new Response(good, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://10.0.0.5/download/x.mp4' });

    const out = await runTool('hc_video_download_status', { downloadID: 21, save: true }, cfg) as Saved;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out.saved).toBe(true);
    expect(out.attempts).toBe(2);
    expect(out.bytes).toBe(good.byteLength);
    // The provisional body must NOT be what landed on disk.
    expect([...readFileSync(out.file)]).toEqual([...good]);
  });

  it('leaves no file behind when the clip never becomes playable', async () => {
    const fetchMock = vi.fn(async () => new Response(provisional(64), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://10.0.0.5/download/x.mp4' });

    await expect(runTool('hc_video_download_status', { downloadID: 22, save: true }, cfg)).rejects.toThrow(/provisional/);
    expect(existsSync(join(dir, '22.mp4'))).toBe(false);
    expect(existsSync(join(dir, '22.mp4.part'))).toBe(false);
  });

  it('retries when the body does not match the announced length', async () => {
    const good = mp4(64);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(good, { status: 200, headers: { 'content-length': String(good.byteLength + 10) } }))
      .mockResolvedValueOnce(new Response(good, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://10.0.0.5/download/x.mp4' });

    const out = await runTool('hc_video_download_status', { downloadID: 23, save: true }, cfg) as Saved;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out.saved).toBe(true);
    expect(existsSync(join(dir, '23.mp4'))).toBe(true);
  });

  it('accepts an AVI clip on the RIFF/AVI signature', async () => {
    const avi = body(Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('AVI ', 'latin1'), Buffer.alloc(16));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(avi, { status: 200 })));
    vi.mocked(hcPost).mockResolvedValueOnce({ percent: '100', url: 'http://10.0.0.5/download/x.avi' });

    const out = await runTool('hc_video_download_status', { downloadID: 24, save: true }, cfg) as Saved;
    expect(out.saved).toBe(true);
    expect(out.file).toBe(join(dir, '24.avi'));
  });
});
