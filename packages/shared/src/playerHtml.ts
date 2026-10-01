// Self-contained HLS player page. No build step, no npm deps: the page loads
// hls.js from a CDN and talks straight to the gateway's HLS endpoint.
//
// Why this exists: HikCentral hands out *URLs*, never frames. An AI agent
// cannot watch a stream, and an operator does not want to install a player.
// A browser can play HLS natively, so we generate a page that does it for them.
//
// The rendered page embeds a live stream token. Treat the file (and the
// loopback URL it is served from, see playerServe.ts) as a secret: keep it in a
// private temp dir and refresh it rather than keeping it around.

import { describeProtocol } from './playback.js';

export interface PlayerOptions {
  cameraId: string;
  cameraName?: string;
  url: string;
  /** Playback URLs get a seek bar; live preview does not. */
  live?: boolean;
  /** RTSP/RTMP cannot play in a browser: we show copy-paste commands instead. */
  protocol?: 'hls' | 'websocket' | 'rtsp' | 'rtmp';
}

// Embedding a URL inside <script> needs both JSON escaping and protection
// against a literal "</script>" inside the value closing the tag early.
function jsString(value: string): string {
  return JSON.stringify(value).replace(/<\//g, '<\\/');
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string
  ));
}

export function renderPlayerHtml(opts: PlayerOptions): string {
  const protocol = opts.protocol ?? 'hls';
  const title = opts.cameraName ? `${opts.cameraName} (${opts.cameraId})` : `Camara ${opts.cameraId}`;
  const live = opts.live !== false;
  // Only HLS is natively playable in a browser. websocket needs a JS bridge,
  // rtsp/rtmp need a native player; for those we document the command.
  // One source of truth for "what opens this": shared/playback.ts.
  const info = describeProtocol(protocol);
  const browserPlayable = info.browser;

  const nonHlsPanel = `
    <div class="panel">
      <p class="lead">Este protocolo no se reproduce en el navegador.</p>
      <p>Ábrelo con un reproductor nativo: ${escapeHtml(info.opens_with.join(' · '))}.</p>
      <p>Usá la URL y la autenticación de abajo:</p>
      <label>URL</label><textarea id="u" rows="3" readonly></textarea>
      <p class="lead">La autenticación va aparte: volvé a pedirla con
      <code>hc_preview_urls</code>, no se escribe en este archivo.</p>
      <pre id="cmd"></pre>
    </div>`;

  return `<!doctype html>
<html lang="es"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1"></script>
<style>
  :root{color-scheme:dark}
  *{box-sizing:border-box}
  body{margin:0;background:#0b0e14;color:#e6e9ef;font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
  .wrap{max-width:1280px;margin:0 auto;padding:20px}
  header{display:flex;align-items:center;gap:12px;margin-bottom:14px;flex-wrap:wrap}
  h1{font-size:17px;font-weight:600;margin:0;letter-spacing:.2px}
  .id{color:#8b93a7;font-size:12px;font-family:ui-monospace,monospace}
  .dot{width:8px;height:8px;border-radius:50%;background:#3ddc84;box-shadow:0 0 8px #3ddc84}
  .dot.off{background:#f2545b;box-shadow:0 0 8px #f2545b}
  .pill{font-size:11px;padding:2px 8px;border-radius:999px;background:#1c2230;color:#9aa4bb;text-transform:uppercase;letter-spacing:.6px}
  .stage{position:relative;background:#000;border:1px solid #1e2532;border-radius:12px;overflow:hidden}
  video{display:block;width:100%;max-height:70vh;background:#000}
  .bar{display:flex;align-items:center;gap:8px;padding:10px 12px;background:#11151d;border-top:1px solid #1e2532}
  button{background:#1c2230;color:#e6e9ef;border:1px solid #2a3345;border-radius:7px;padding:6px 11px;cursor:pointer;font:inherit;font-size:13px}
  button:hover{background:#232b3b}
  .status{margin-left:auto;font-size:12px;color:#8b93a7;font-family:ui-monospace,monospace}
  .panel{margin-top:16px;background:#11151d;border:1px solid #1e2532;border-radius:12px;padding:14px}
  .lead{font-size:15px;margin:0 0 6px}
  label{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:#8b93a7;margin:10px 0 4px}
  textarea{width:100%;background:#0b0e14;color:#9aa4bb;border:1px solid #232b3b;border-radius:7px;padding:8px;font:12px ui-monospace,monospace;resize:vertical}
  pre{background:#0b0e14;border:1px solid #232b3b;border-radius:7px;padding:10px;overflow:auto;font:12px ui-monospace,monospace;color:#9aa4bb}
  .err{display:none;margin-top:10px;background:#2a1418;border:1px solid #6b2732;color:#ffb4bc;border-radius:9px;padding:10px;font-size:13px}
</style></head>
<body><div class="wrap">
  <header>
    <span class="dot" id="dot"></span>
    <h1>${escapeHtml(title)}</h1>
    <span class="id">${escapeHtml(opts.cameraId)}</span>
    <span class="pill">${escapeHtml(protocol)}</span>
    <span class="pill">${live ? 'vivo' : 'grabado'}</span>
  </header>
  ${browserPlayable ? '' : nonHlsPanel}
  <div class="stage">
    <video id="v" ${live ? 'autoplay muted' : 'controls'} playsinline></video>
    <div class="bar">
      <button onclick="location.reload()">Reconectar</button>
      ${live ? '<button onclick="v.muted=!v.muted">Audio on/off</button>' : ''}
      <button onclick="v.requestFullscreen()">Pantalla completa</button>
      <span class="status" id="s">iniciando...</span>
    </div>
  </div>
  <div class="err" id="err"></div>
</div>
<script>
const URL_ = ${jsString(opts.url)};
const LIVE = ${live ? 'true' : 'false'};
const v = document.getElementById('v'), s = document.getElementById('s');
const dot = document.getElementById('dot'), err = document.getElementById('err');
${browserPlayable ? '' : `
document.getElementById('u').value = URL_;
document.getElementById('cmd').textContent = [
  '# ffmpeg (una imagen PNG):',
  'ffmpeg -y -rtsp_transport tcp -i "' + URL_ + '" -frames:v 1 frame.png',
  '',
  '# VLC:',
  'vlc "' + URL_ + '"',
  '',
  '# VSPlayer (Hikvision): añade la URL como dispositivo de red',
  '# go2rtc/MediaMTX: úsala como origen y verás el stream en el navegador por WebRTC',
].join('\\n');
`}
function say(t, ok){ s.textContent = t; dot.className = ok === false ? 'dot off' : 'dot'; }
function fail(m){ err.style.display = 'block'; err.textContent = m; say('error', false); }

if (${browserPlayable ? 'Hls.isSupported()' : 'false'}) {
  // Hikvision emits 0.3-0.4s fMP4 segments. The default buffer heuristics
  // stall on them (bufferStalledError), so we run low-latency with a short
  // live window and aggressive fragment retries.
  const hls = new Hls({
    lowLatencyMode: true,
    liveSyncDurationCount: LIVE ? 3 : 1,
    liveMaxLatencyDurationCount: LIVE ? 12 : 60,
    backBufferLength: 0,
    maxBufferLength: 10,
    enableWorker: true,
    manifestLoadingMaxRetry: 4,
    levelLoadingMaxRetry: 4,
    fragLoadingMaxRetry: 8,
    fragLoadingRetryDelay: 500,
  });
  hls.on(Hls.Events.MANIFEST_PARSED, () => { if (LIVE) v.play().catch(() => {}); say(LIVE ? 'en vivo' : 'listo', true); });
  hls.on(Hls.Events.LEVEL_UPDATED, () => { if (LIVE) say('en vivo', true); });
  hls.on(Hls.Events.FRAG_BUFFERED, () => { err.style.display = 'none'; });
  hls.on(Hls.Events.ERROR, (e, d) => {
    if (!d.fatal) { say('reconectando...', false); return; }
    if (d.type === Hls.ErrorTypes.NETWORK_ERROR) { say('reconectando...', false); hls.startLoad(); }
    else if (d.type === Hls.ErrorTypes.MEDIA_ERROR) { say('recuperando...', false); hls.recoverMediaError(); }
    else { fail(d.details + ' — ' + (d.reason ?? '')); }
  });
  hls.loadSource(URL_);
  hls.attachMedia(v);
} else if (${browserPlayable ? 'true' : 'false'}) {
  v.src = URL_;                       // Safari plays HLS natively
  v.addEventListener('playing', () => say(LIVE ? 'en vivo' : 'listo', true));
  v.addEventListener('error', () => fail('el navegador no pudo reproducir el stream'));
} else {
  say('usa un reproductor externo', false);
}
</script>
</body></html>`;
}
