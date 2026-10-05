import { describe, expect, it } from 'vitest';
import { parseMultipart } from '../src/isapi.js';

// Shape captured from the real NVR (V4.90.310) alertStream, boundary=boundary.
const SAMPLE = [
  '--boundary',
  'Content-Type: application/xml; charset="UTF-8"',
  'Content-Length: 470',
  '',
  '<EventNotificationAlert version="1.0" xmlns="http://www.hikvision.com/ver20/XMLSchema">',
  '<ipAddress>192.168.10.164</ipAddress><portNo>80</portNo>',
  '<eventType>videoloss</eventType><eventState>inactive</eventState>',
  '</EventNotificationAlert>',
  '--boundary',
  'Content-Type: application/xml; charset="UTF-8"',
  '',
  '<EventNotificationAlert><eventType>VMD</eventType></EventNotificationAlert>',
  '--boundary--',
  '',
].join('\r\n');

describe('parseMultipart', () => {
  it('splits the device stream into parts', () => {
    const parts = parseMultipart(SAMPLE, 'boundary');
    expect(parts).toHaveLength(2);
  });

  it('keeps the part headers', () => {
    const parts = parseMultipart(SAMPLE, 'boundary');
    expect(parts[0]!.headers).toContain('application/xml');
  });

  it('strips the boundary noise from the body', () => {
    const parts = parseMultipart(SAMPLE, 'boundary');
    expect(parts[0]!.body.startsWith('<EventNotificationAlert')).toBe(true);
    expect(parts[0]!.body.includes('--boundary')).toBe(false);
  });

  it('parses each XML part', () => {
    const parts = parseMultipart(SAMPLE, 'boundary');
    expect(parts[0]!.xml).toMatchObject({ eventType: 'videoloss', eventState: 'inactive' });
    expect(parts[1]!.xml).toMatchObject({ eventType: 'VMD' });
  });

  it('ignores the closing --boundary-- marker', () => {
    const parts = parseMultipart(SAMPLE, 'boundary');
    expect(parts.some((p) => p.body.includes('boundary--'))).toBe(false);
  });

  it('tolerates bare LF separators, not just CRLF', () => {
    const lf = SAMPLE.replace(/\r\n/g, '\n');
    expect(parseMultipart(lf, 'boundary')).toHaveLength(2);
  });

  it('returns nothing for an empty stream instead of throwing', () => {
    expect(parseMultipart('', 'boundary')).toEqual([]);
  });

  it('parses a JSON part instead of dropping it (ACS terminals emit JSON on alertStream)', () => {
    // Shape measured live 2026-10-05 on a DS-K1T342MFWX-E1 (V4.48.0): the
    // terminal answers alertStream with application/json parts, so a tool
    // that only kept XML parts reported zero events on a working stream.
    const json = '--b\r\nContent-Type: application/json; charset="UTF-8"\r\n\r\n{"eventType":"AccessControllerEvent"}\r\n--b--';
    const parts = parseMultipart(json, 'b');
    expect(parts).toHaveLength(1);
    expect(parts[0]!.xml).toBeUndefined();
    expect(parts[0]!.json).toEqual({ eventType: 'AccessControllerEvent' });
  });

  it('leaves json undefined for malformed JSON instead of throwing', () => {
    const bad = '--b\r\nContent-Type: application/json\r\n\r\n{nope\r\n--b--';
    expect(parseMultipart(bad, 'b')[0]!.json).toBeUndefined();
  });
});
