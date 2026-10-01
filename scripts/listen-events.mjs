#!/usr/bin/env node
/**
 * Listening Mode receiver (ISAPI chapter 12.2).
 *
 * Arming Mode is a poll: we open `hd_event_stream` and the device streams at us.
 * Listening Mode is the opposite: the recorder POSTs each alarm to an HTTP
 * server configured on itself, so THIS process has to be reachable FROM the
 * device. It binds 0.0.0.0, prints the LAN addresses to hand to the recorder,
 * and never uses 127.0.0.1 for that reason.
 *
 * It is a script and not an MCP tool on purpose, the same rule as add-device:
 * an MCP server is spawned by the client and lives inside its stdio session, and
 * this repo does not open long-lived listening ports there. This process is
 * explicit, visible in a terminal, and dies with Ctrl-C.
 *
 * Zero dependencies: node:http plus the shared parsers that already decode the
 * device's XML/JSON and multipart bodies.
 *
 * Usage:
 *   pnpm listen-events                        # 0.0.0.0:8899, any path
 *   pnpm listen-events --port 8899 --path /events
 *   pnpm listen-events --save-images ./captures
 *   pnpm listen-events --json                 # machine-readable lines only
 */
import { networkInterfaces } from 'node:os';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { parseMultipart, xmlToObject } = await import(`file://${join(root, 'packages/shared/dist/index.js').replace(/\\/g, '/')}`);

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};

if (flag('help') || flag('h')) {
  console.log(`listen-events — recibe los eventos que el equipo sube (ISAPI Listening Mode).

  --port <n>          puerto de escucha (default 8899)
  --path <ruta>       acepta solo esa ruta (default: cualquiera)
  --save-images <dir> guarda las imagenes que acompañen al evento
  --json              imprime solo JSON (una linea por evento)
  --help              esta ayuda

Pasos:
  1. Deja esto corriendo.
  2. Da al equipo la direccion LAN que imprime al arrancar.
  3. Configuralo (dry_run primero):
       hd_event_http_set { "ipAddress": "<IP LAN>", "port": ${opt('port', '8899')}, "dry_run": true }
       hd_event_http_set { "ipAddress": "<IP LAN>", "port": ${opt('port', '8899')}, "confirmed": true, "dry_run": false }
  4. Comprueba la cadena entera:  hd_event_http_test { "id": 1 }
`);
  process.exit(0);
}

const port = Number(opt('port', '8899'));
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`listen-events: --port debe ser 1-65535 (recibido "${opt('port', '')}").`);
  process.exit(1);
}
const onlyPath = opt('path', null);
const imageDir = opt('save-images', null);
const jsonOnly = flag('json');
if (imageDir) mkdirSync(imageDir, { recursive: true });

/** Split a raw multipart body into parts, keeping binary bodies as bytes. */
function splitMultipart(buf, boundary) {
  const sep = Buffer.from(`--${boundary}`);
  const parts = [];
  let start = buf.indexOf(sep);
  if (start < 0) return parts;
  start += sep.length;
  while (start < buf.length) {
    const next = buf.indexOf(sep, start);
    const end = next < 0 ? buf.length : next;
    let chunk = buf.subarray(start, end);
    // Strip the CRLF that precedes the next boundary, not the body's own bytes.
    if (chunk.subarray(-2).toString('latin1') === '\r\n') chunk = chunk.subarray(0, chunk.length - 2);
    const cut = chunk.indexOf('\r\n\r\n');
    if (cut >= 0) {
      parts.push({
        headers: chunk.subarray(0, cut).toString('latin1').trim(),
        body: chunk.subarray(cut + 4),
      });
    }
    if (next < 0) break;
    start = next + sep.length;
  }
  return parts;
}

const headerOf = (headers, name) => {
  const m = headers.match(new RegExp(`${name}\\s*:\\s*([^;\\r\\n]+)`, 'i'));
  return m ? m[1].trim() : '';
};
const dispositionName = (headers) => {
  const m = headers.match(/name="([^"]+)"/i);
  return m ? m[1] : '';
};

/** Pick the alarm fields an operator asks about first, keep the rest. */
function summarize(node) {
  if (!node || typeof node !== 'object') return {};
  const g = (k) => node[k] ?? node[k.charAt(0).toUpperCase() + k.slice(1)];
  const event = g('eventType') ?? g('EventType');
  const state = g('eventState') ?? g('EventState');
  const when = g('dateTime') ?? g('DateTime');
  const channel = g('channelID') ?? g('ChannelID') ?? g('channelName');
  const desc = g('eventDescription') ?? g('EventDescription');
  return {
    ...(event !== undefined ? { eventType: event } : {}),
    ...(state !== undefined ? { eventState: state } : {}),
    ...(when !== undefined ? { dateTime: when } : {}),
    ...(channel !== undefined ? { channel: channel } : {}),
    ...(desc !== undefined ? { eventDescription: desc } : {}),
    ...(g('ipAddress') !== undefined ? { ipAddress: g('ipAddress') } : {}),
    ...(g('uuid') !== undefined ? { uuid: g('uuid') } : {}),
  };
}

let received = 0;
const server = createServer((req, res) => {
  const url = req.url ?? '/';
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('listen-events: POST only (this is an alarm receiver, not a web server).\n');
    return;
  }
  if (onlyPath && url !== onlyPath) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`listen-events: expecting ${onlyPath}.\n`);
    return;
  }

  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const type = String(req.headers['content-type'] ?? '');
    let event;
    let pictures = [];

    if (type.includes('multipart/')) {
      const boundary = (type.match(/boundary=([^;]+)/i) ?? [])[1]?.replace(/"/g, '') ?? '';
      for (const part of splitMultipart(raw, boundary)) {
        const name = dispositionName(part.headers);
        if (name === 'Event_Type' || headerOf(part.headers, 'content-type').includes('xml')) {
          const text = part.body.toString('utf8').trim();
          if (text.startsWith('<')) {
            try { event = xmlToObject(text); } catch { event = { raw: text }; }
          } else if (text.startsWith('{')) {
            try { event = JSON.parse(text); } catch { event = { raw: text }; }
          }
        } else if (part.body.length) {
          pictures.push(part.body);
        }
      }
    } else {
      const text = raw.toString('utf8').trim();
      if (text.startsWith('{') || text.startsWith('[')) {
        try { event = JSON.parse(text); } catch { event = { raw: text }; }
      } else if (text.startsWith('<')) {
        try { event = xmlToObject(text); } catch { event = { raw: text }; }
      } else if (text) {
        event = { raw: text };
      }
    }

    received += 1;
    const stamp = new Date().toISOString();
    const brief = summarize(event);
    const saved = [];
    if (imageDir) {
      pictures.forEach((buf, i) => {
        const file = join(imageDir, `${stamp.replace(/[:.]/g, '-')}-${received}-${i + 1}.jpg`);
        writeFileSync(file, buf);
        saved.push(file);
      });
    }

    if (jsonOnly) {
      console.log(JSON.stringify({ received, at: stamp, from: req.socket.remoteAddress, url, content_type: type || null, event, pictures: saved.length ? saved : undefined }));
    } else {
      const line = [brief.eventType ?? '(sin eventType)', brief.eventState ?? '', brief.channel !== undefined ? `canal ${brief.channel}` : '', brief.dateTime ?? '']
        .filter(Boolean)
        .join(' · ');
      console.log(`\n#${received} ${line || '(evento sin campos reconocidos)'}`);
      console.log(`   de ${req.socket.remoteAddress} -> ${url}${saved.length ? ` · ${saved.length} imagen(es): ${saved.join(', ')}` : ''}`);
      console.log(JSON.stringify(event ?? { note: 'cuerpo vacio' }, null, 2));
    }

    // The device treats a non-2xx as a failed upload and retries; answer fast.
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('OK\n');
  });
});

server.on('error', (e) => {
  if (e?.code === 'EADDRINUSE') {
    console.error(`listen-events: el puerto ${port} ya esta en uso. Prueba --port <otro>.`);
  } else {
    console.error(`listen-events: ${e?.message ?? e}`);
  }
  process.exit(1);
});

server.listen(port, '0.0.0.0', () => {
  const lan = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
  console.log(`listen-events: escuchando en 0.0.0.0:${port}${onlyPath ? ` (solo ${onlyPath})` : ''}`);
  console.log('Direcciones que puedes darle al equipo:');
  console.log(`  local  http://127.0.0.1:${port}/      (no sirve para el equipo: el que debe alcanzarnos es EL)`);
  for (const ip of lan) console.log(`  LAN    http://${ip}:${port}/`);
  if (!lan.length) console.log('  (sin IP de LAN detectada: revisa la red o usa la IP de la VPN)');
  console.log('\nConfigura el equipo (dry_run primero) y luego pruebalo de extremo a extremo:');
  console.log(`  hd_event_http_set { "ipAddress": "${lan[0] ?? '<IP LAN>'}", "port": ${port}${onlyPath ? `, "url": "${onlyPath}"` : ''}, "dry_run": true }`);
  console.log(`  hd_event_http_test { "id": 1 }`);
  console.log('\nNota: este receptor no pide contrasena (diseno: LAN de confianza). Cualquiera en esa');
  console.log('red podria enviarle lineas, y los eventos pueden traer caras o matriculas: no lo');
  console.log('expongas a internet. Ctrl-C para parar.\n');
});

process.on('SIGINT', () => {
  console.log(`\nlisten-events: parando. Eventos recibidos: ${received}.`);
  server.close(() => process.exit(0));
});
