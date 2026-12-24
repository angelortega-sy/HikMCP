import { describe, expect, it } from 'vitest';
import { parseAlarmBody, splitMultipart, summarizeAlarm } from '../src/eventHttp.js';

// Shapes below come from the live uploads a DS-7616NXI-K2/16P/VPro (V4.90.310)
// POSTed to a receiver on 2026-10-01, not from the manual. Three formats were
// observed: multipart/form-data with the event in an `Event_Type` part, plain
// XML, and plain JSON.

const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x41), Buffer.from([0xff, 0xd9])]);

const multipart = (eventXml: string, withImage = true): { body: Buffer; type: string } => {
  const b = '----HikBoundary1';
  const parts: Buffer[] = [];
  parts.push(Buffer.from(
    `--${b}\r\nContent-Disposition: form-data; name="Event_Type"\r\nContent-Type: text/xml\r\n\r\n${eventXml}\r\n`,
  ));
  if (withImage) {
    parts.push(Buffer.from(
      `--${b}\r\nContent-Disposition: form-data; name="picture.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`,
    ), jpeg, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${b}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${b}` };
};

const EVENT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<NotificationAlert>
  <eventType>VMD</eventType>
  <eventState>active</eventState>
  <dateTime>2026-10-01T14:48:27-06:00</dateTime>
  <channelID>8</channelID>
  <eventDescription>Motion detected</eventDescription>
  <ipAddress>192.168.10.164</ipAddress>
  <uuid>abc-123</uuid>
</NotificationAlert>`;

describe('splitMultipart', () => {
  it('keeps binary parts as bytes instead of decoding them', () => {
    const { body, type } = multipart(EVENT_XML);
    const boundary = (type.match(/boundary=(.+)$/) as RegExpMatchArray)[1];
    const parts = splitMultipart(body, boundary);
    expect(parts).toHaveLength(2);
    // The point of this module: a UTF-8 round-trip would corrupt the JPEG.
    // 0xff 0xd8 is the SOI marker and must survive byte-for-byte.
    expect(parts[1].body.equals(jpeg)).toBe(true);
  });

  it('returns nothing when the boundary is absent, instead of throwing', () => {
    expect(splitMultipart(Buffer.from('not multipart at all'), 'nope')).toEqual([]);
  });

  it('strips the CRLF that precedes the next boundary but not the body bytes', () => {
    const { body, type } = multipart(EVENT_XML, false);
    const boundary = (type.match(/boundary=(.+)$/) as RegExpMatchArray)[1];
    const parts = splitMultipart(body, boundary);
    expect(parts).toHaveLength(1);
    expect(parts[0].body.toString('utf8').endsWith('\r\n')).toBe(false);
  });
});

describe('parseAlarmBody', () => {
  it('reads the event part and keeps the snapshot out of the text', () => {
    const { body, type } = multipart(EVENT_XML);
    const out = parseAlarmBody(body, type);
    expect((out.event as Record<string, unknown>).eventType).toBe('VMD');
    expect(out.pictures).toHaveLength(1);
    expect(out.pictures[0].equals(jpeg)).toBe(true);
  });

  it('handles a bare XML upload with no parts at all', () => {
    const out = parseAlarmBody(Buffer.from(EVENT_XML), 'application/xml');
    // Numbers come back typed: ISAPI's xmlToObject converts numeric leaves.
    // `channel` is therefore a number here and a string in the JSON case, and
    // the caller must not assume either.
    expect((out.event as Record<string, unknown>).channelID).toBe(8);
    expect(out.pictures).toEqual([]);
  });

  it('handles a bare JSON upload', () => {
    const out = parseAlarmBody(Buffer.from(JSON.stringify({ eventType: 'VMD', channelID: 8 })), 'application/json');
    expect((out.event as Record<string, unknown>).eventType).toBe('VMD');
  });

  it('keeps a malformed body as evidence instead of throwing', () => {
    // A truncated upload is a real link problem; dropping it would hide it.
    const out = parseAlarmBody(Buffer.from('<NotificationAlert><eventType>VMD'), 'application/xml');
    expect(out.event).toEqual({ raw: '<NotificationAlert><eventType>VMD' });
  });
});

describe('summarizeAlarm', () => {
  it('reads the PascalCase the XML uploads use', () => {
    const { event } = parseAlarmBody(Buffer.from(EVENT_XML), 'application/xml');
    expect(summarizeAlarm(event)).toEqual({
      eventType: 'VMD',
      eventState: 'active',
      dateTime: '2026-10-01T14:48:27-06:00',
      // channelID is numeric in XML uploads, so `channel` comes back typed.
      channel: 8,
      eventDescription: 'Motion detected',
      ipAddress: '192.168.10.164',
      uuid: 'abc-123',
    });
  });

  it('reads the lowerCamel names the JSON/SDK-style uploads use', () => {
    expect(summarizeAlarm({ eventType: 'IVS', eventState: 'inactive', dateTime: 'x', channelID: 3 }))
      .toMatchObject({ eventType: 'IVS', eventState: 'inactive', dateTime: 'x', channel: 3 });
  });

  it('falls back to channelName when there is no channel id', () => {
    expect(summarizeAlarm({ channelName: 'camara-principal' }).channel).toBe('camara-principal');
  });

  it('omits absent fields rather than inventing nulls', () => {
    expect(summarizeAlarm({ eventType: 'VMD' })).toEqual({ eventType: 'VMD' });
  });

  it('returns nothing for a non-object instead of throwing', () => {
    expect(summarizeAlarm('plain text')).toEqual({});
    expect(summarizeAlarm(null)).toEqual({});
  });
});
