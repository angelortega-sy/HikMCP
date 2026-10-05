import { describe, expect, it } from 'vitest';
import { describeProtocol } from '../src/playback.js';

describe('describeProtocol', () => {
  it('only hls is browser playable', () => {
    expect(describeProtocol('hls').browser).toBe(true);
    for (const p of ['rtsp', 'rtmp', 'websocket']) expect(describeProtocol(p).browser, p).toBe(false);
  });

  it('rtsp names the native players, VSPlayer included', () => {
    const info = describeProtocol('rtsp');
    expect(info.opens_with).toContain('VLC');
    expect(info.opens_with.some((s) => /VSPlayer/.test(s))).toBe(true);
    expect(info.advice).toMatch(/hls/);
  });

  it('a protocol a browser cannot open never claims otherwise', () => {
    const info = describeProtocol('rtsp');
    expect(info.opens_with.some((s) => /navegador|browser|safari|chrome/i.test(s))).toBe(false);
    expect(describeProtocol('websocket').advice).toMatch(/no lo abre un navegador/);
  });

  it('hls warns about the H.265 trap instead of promising playback', () => {
    // Measured 2026-10-02: with H.265 the playlist loads (seconds tick) but
    // Chrome/Edge/Firefox paint no frames. An advice that only says "open in
    // the browser" replays that afternoon; the codec caveat must be pinned here
    // so it cannot be edited out silently.
    const info = describeProtocol('hls');
    expect(info.advice).toMatch(/H\.265/);
    expect(info.advice).toMatch(/Safari|VLC/);
    expect(info.advice).toMatch(/H\.264/);
  });

  it('an unknown protocol is admitted, not guessed', () => {
    const info = describeProtocol('ws');
    expect(info.browser).toBe(false);
    expect(info.opens_with).toEqual([]);
    expect(info.advice).toMatch(/desconocido/);
  });
});
