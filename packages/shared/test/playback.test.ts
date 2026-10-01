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

  it('an unknown protocol is admitted, not guessed', () => {
    const info = describeProtocol('ws');
    expect(info.browser).toBe(false);
    expect(info.opens_with).toEqual([]);
    expect(info.advice).toMatch(/desconocido/);
  });
});
