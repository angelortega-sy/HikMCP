import { afterEach, describe, expect, it } from 'vitest';
import { PLAYER_TTL_MS, servePlayerHtml, stopPlayerServer } from '../src/playerServe.js';

afterEach(async () => {
  await stopPlayerServer();
});

describe('servePlayerHtml', () => {
  it('serves the page from loopback on an unguessable one-shot path', async () => {
    const served = await servePlayerHtml('<html><body>hola</body></html>');
    expect(served.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{36}$/);
    expect(served.expiresInMs).toBe(PLAYER_TTL_MS);
    const res = await fetch(served.url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toContain('hola');
  });

  it('serves the page once: a second GET of the same url is a 404', async () => {
    const served = await servePlayerHtml('<html>una vez</html>');
    expect((await fetch(served.url)).status).toBe(200);
    expect((await fetch(served.url)).status).toBe(404);
  });

  it('answers 404 without the token', async () => {
    const served = await servePlayerHtml('<html></html>');
    const wrong = await fetch(served.url.replace(/[0-9a-f]{36}$/, 'f'.repeat(36)));
    expect(wrong.status).toBe(404);
  });

  it('holds one listener at a time: a new page replaces the previous url', async () => {
    const first = await servePlayerHtml('<html>uno</html>');
    const second = await servePlayerHtml('<html>dos</html>');
    expect(second.url).not.toBe(first.url);
    expect(await (await fetch(second.url)).text()).toContain('dos');
    await expect(fetch(first.url)).rejects.toThrow();
  });

  it('stopPlayerServer closes the port', async () => {
    const served = await servePlayerHtml('<html></html>');
    await stopPlayerServer();
    await expect(fetch(served.url)).rejects.toThrow();
  });
});
