import { describe, expect, it } from 'vitest';
import { renderPlayerHtml } from '../src/playerHtml.js';

const base = { cameraId: '193', url: 'http://192.168.10.11:83/live.m3u8' };

describe('renderPlayerHtml', () => {
  it('embeds the stream url and the camera identity', () => {
    const html = renderPlayerHtml({ ...base, cameraName: 'Camara de conteo' });
    expect(html).toContain('http://192.168.10.11:83/live.m3u8');
    expect(html).toContain('Camara de conteo');
    expect(html).toContain('193');
  });

  it('falls back to a generic title when the name is missing', () => {
    expect(renderPlayerHtml(base)).toContain('Camara 193');
  });

  it('hls is browser playable: loads hls.js and tunes the live buffer', () => {
    const html = renderPlayerHtml(base);
    expect(html).toContain('hls.js@1'); // pinned major, never a bare "latest"
    expect(html).toContain('lowLatencyMode');
  });

  it('never renders any authentication material', () => {
    // The generator has no field for it, so it physically cannot leak it.
    const html = renderPlayerHtml({ ...base, protocol: 'rtsp' });
    expect(html).not.toMatch(/authorization/i);
    expect(html).not.toContain('Authentication');
  });

  it('rtsp is NOT rendered as playable and offers a native player instead', () => {
    const html = renderPlayerHtml({ ...base, url: 'rtsp://h:554/x', protocol: 'rtsp' });
    expect(html).toContain('ffmpeg');
    expect(html).toContain('vlc');
    expect(html).toContain('no se reproduce en el navegador');
    // The page itself carries the translation: which players open this.
    expect(html).toContain('VLC');
    expect(html).toContain('VSPlayer');
    expect(html).toContain('go2rtc');
  });

  it('autoplay+muted only for live, controls for playback', () => {
    expect(renderPlayerHtml({ ...base, live: true })).toContain('autoplay muted');
    expect(renderPlayerHtml({ ...base, live: false })).toContain('controls');
  });

  it('escapes html in the camera name so it cannot inject markup', () => {
    const html = renderPlayerHtml({ ...base, cameraName: '<script>alert(1)</script>' });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('escapes a closing script tag inside the url', () => {
    const html = renderPlayerHtml({ ...base, url: 'http://h/live.m3u8</script><img src=x>' });
    expect(html).not.toContain('</script><img src=x>');
    expect(html).toContain('<\\/script>');
  });

  it('tunes the buffer for Hikvision 0.3s fMP4 segments', () => {
    const html = renderPlayerHtml(base);
    expect(html).toContain('liveSyncDurationCount: LIVE ? 3 : 1');
    expect(html).toContain('backBufferLength: 0');
  });
});
