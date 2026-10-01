// ISAPI Listening Mode (chapter 12.2): the recorder POSTs each alarm to an
// HTTP server configured on itself. This module is the RECIPIENT side of that
// conversation, shared by `scripts/listen-events.mjs` and the `hd_event_watch`
// tool so there is one implementation and one set of live-verified behaviours.
//
// Why not `parseMultipart` from isapi.ts: that one decodes into STRINGS and
// trims them, which is right for `isapiStream` and wrong here — a Listening
// Mode upload carries the alarm snapshot as binary image parts, and trimming /
// re-encoding through UTF-8 would corrupt the JPEG. Everything below keeps
// Buffers, which is what the 43-POST verification run exercised.

import { xmlToObject } from './isapi.js';

export interface MultipartPart {
  headers: string;
  body: Buffer;
}

export interface ParsedAlarm {
  /** The decoded alarm tree (XML/JSON object), or `{ raw }` when unparseable. */
  event: unknown;
  /** Binary parts that are not the event descriptor: the alarm snapshots. */
  pictures: Buffer[];
}

/** Split a raw multipart body into parts, keeping binary bodies as bytes. */
export function splitMultipart(buf: Buffer, boundary: string): MultipartPart[] {
  const sep = Buffer.from(`--${boundary}`);
  const parts: MultipartPart[] = [];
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

const headerOf = (headers: string, name: string): string => {
  const m = headers.match(new RegExp(`${name}\\s*:\\s*([^;\\r\\n]+)`, 'i'));
  return m ? m[1].trim() : '';
};
const dispositionName = (headers: string): string => {
  const m = headers.match(/name="([^"]+)"/i);
  return m ? m[1] : '';
};

/**
 * Decode one alarm upload. The recorder sends `multipart/form-data` when the
 * event carries a snapshot (field `Event_Type`, XML or JSON), and bare XML or
 * JSON otherwise. Unparseable bodies come back as `{ raw }` instead of throwing:
 * a malformed upload is still evidence, and dropping it would hide a real
 * problem with the link.
 */
export function parseAlarmBody(raw: Buffer, contentType: string): ParsedAlarm {
  const type = String(contentType ?? '');
  let event: unknown;
  const pictures: Buffer[] = [];

  const decode = (text: string): unknown => {
    const t = text.trim();
    if (t.startsWith('<')) {
      try { return xmlToObject(t); } catch { return { raw: t }; }
    }
    if (t.startsWith('{') || t.startsWith('[')) {
      try { return JSON.parse(t); } catch { return { raw: t }; }
    }
    return t ? { raw: t } : undefined;
  };

  if (type.includes('multipart/')) {
    const boundary = (type.match(/boundary=([^;]+)/i) ?? [])[1]?.replace(/"/g, '') ?? '';
    for (const part of splitMultipart(raw, boundary)) {
      const name = dispositionName(part.headers);
      if (name === 'Event_Type' || headerOf(part.headers, 'content-type').includes('xml')) {
        const parsed = decode(part.body.toString('utf8'));
        if (parsed !== undefined) event = parsed;
      } else if (part.body.length) {
        pictures.push(part.body);
      }
    }
  } else {
    const parsed = decode(raw.toString('utf8'));
    if (parsed !== undefined) event = parsed;
  }

  return { event: event ?? null, pictures };
}

export interface AlarmBrief {
  eventType?: unknown;
  eventState?: unknown;
  dateTime?: unknown;
  channel?: unknown;
  eventDescription?: unknown;
  ipAddress?: unknown;
  uuid?: unknown;
}

/**
 * Pick the alarm fields an operator asks about first, keep the rest.
 * The `g` helper covers both the lowerCamel names the JSON/SDK-style uploads
 * use and the PascalCase the XML ones use — measured on the same NVR.
 */
export function summarizeAlarm(node: unknown): AlarmBrief {
  if (!node || typeof node !== 'object') return {};
  const n = node as Record<string, unknown>;
  const g = (k: string): unknown => n[k] ?? n[k.charAt(0).toUpperCase() + k.slice(1)];
  const out: AlarmBrief = {};
  const put = (key: keyof AlarmBrief, value: unknown): void => {
    if (value !== undefined) out[key] = value;
  };
  put('eventType', g('eventType'));
  put('eventState', g('eventState'));
  put('dateTime', g('dateTime'));
  put('channel', g('channelID') ?? g('channelName'));
  put('eventDescription', g('eventDescription'));
  put('ipAddress', g('ipAddress'));
  put('uuid', g('uuid'));
  return out;
}
