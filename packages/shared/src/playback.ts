// What can actually open a HikCentral stream URL.
//
// Why this exists: `hc_preview_urls` hands out bare URLs, and a bare `rtsp://`
// reads like "here is your video" to an agent that has no way to know no
// browser can play it. Observed live (2026-10-01): asked for "the stream", an
// agent got the default RTSP URL and presented it as something a web page could
// use. The raw URL is preserved untouched; this adds the translation next to
// it, the same rule the camera tools follow with `state`.

export type StreamProtocol = 'hls' | 'rtsp' | 'rtmp' | 'websocket';

export interface ProtocolInfo {
  protocol: StreamProtocol;
  /** True only for HLS: Safari plays it natively, Chrome/Edge/Firefox via hls.js. */
  browser: boolean;
  /** What can open it, most convenient first. */
  opens_with: string[];
  /** One line the agent can act on. */
  advice: string;
}

export function describeProtocol(protocol: string): ProtocolInfo {
  switch (protocol) {
    case 'hls':
      return {
        protocol: 'hls',
        browser: true,
        opens_with: ['Safari (nativo)', 'Chrome/Edge/Firefox (hls.js)', 'VLC'],
        advice:
          'Abre esto en el navegador con hc_view_camera, que genera la pagina del reproductor. La playlist caduca en segundos: pide la URL justo antes de reproducir y no la guardes. OJO codec (medido 2026-10-02): si la camara emite en H.265, Chrome/Edge/Firefox cargan la playlist (los segundos avanzan) pero no pintan frames — solo Safari o VLC lo decodifican. En un sitio Windows la solucion es el substream en H.264, no otro player.',
      };
    case 'rtsp':
      return {
        protocol: 'rtsp',
        browser: false,
        opens_with: ['VLC', 'VSPlayer (Hikvision)', 'ffmpeg', 'go2rtc/MediaMTX (puente WebRTC)'],
        advice:
          'Ningun navegador reproduce RTSP. Si el objetivo es verlo en el navegador, pide protocol "hls" (o hc_view_camera, que ya lo pide).',
      };
    case 'rtmp':
      return {
        protocol: 'rtmp',
        browser: false,
        opens_with: ['VLC', 'ffmpeg'],
        advice: 'RTMP no se reproduce en el navegador. Para verlo en navegador pide protocol "hls".',
      };
    case 'websocket':
      return {
        protocol: 'websocket',
        browser: false,
        opens_with: ['cliente de HikCentral (ws:// propietario, NO es WebRTC/WHEP)'],
        advice:
          'El ws:// de HikCentral es un protocolo propio: no lo abre un navegador normal. Para ver en navegador pide protocol "hls".',
      };
    default:
      return {
        protocol: protocol as StreamProtocol,
        browser: false,
        opens_with: [],
        advice: `Protocolo desconocido ("${protocol}"): no se puede afirmar con que se abre.`,
      };
  }
}
