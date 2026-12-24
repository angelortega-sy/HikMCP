// Serve a rendered player page over loopback, so browsers can actually play it.
//
// Why this exists: the player was written to a file and opened as `file://`.
// Chrome and Firefox refuse cross-origin XHR from `file://` pages, and hls.js
// needs exactly that to pull the playlist, so the page loaded but the video
// never started there (Safari plays HLS natively and hid the problem). Serving
// the page from http://127.0.0.1 keeps page and stream on the same http scheme,
// which removes that restriction and any mixed-content question with it.
//
// Posture: loopback only, random port, unguessable one-shot path, and the
// listener closes itself after TTL_MS. At most one page is served at a time: a
// new call replaces the previous one, so nothing keeps listening once the
// operator walks away.

import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';

export const PLAYER_TTL_MS = 15 * 60_000;

export interface ServedPlayer {
  url: string;
  port: number;
  expiresInMs: number;
}

let active: { server: Server; timer: NodeJS.Timeout } | null = null;

function close(): Promise<void> {
  return new Promise((resolve) => {
    const current = active;
    if (!current) return resolve();
    active = null;
    clearTimeout(current.timer);
    current.server.closeAllConnections?.();
    current.server.close(() => resolve());
  });
}

/** Stop the loopback listener now (also used by tests and shutdown). */
export function stopPlayerServer(): Promise<void> {
  return close();
}

export async function servePlayerHtml(html: string): Promise<ServedPlayer> {
  // One listener at a time: the previous page (and its URL) dies here.
  await close();
  const token = randomBytes(18).toString('hex');
  // The page embeds a live stream URL: only the first GET gets it. A reload
  // answers 404 and the caller asks hc_view_camera for a fresh page.
  let consumed = false;
  const server = createServer((req, res) => {
    if (consumed || req.method !== 'GET' || req.url !== `/${token}`) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    consumed = true;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  // Never keep the host process alive for this: the MCP server outlives the page.
  server.unref();
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const timer = setTimeout(() => void close(), PLAYER_TTL_MS);
  timer.unref();
  active = { server, timer };
  return { url: `http://127.0.0.1:${port}/${token}`, port, expiresInMs: PLAYER_TTL_MS };
}
