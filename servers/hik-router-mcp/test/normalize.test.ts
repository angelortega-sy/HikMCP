import { describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { normalizeHikuiResult } from '../src/normalize.js';

const text = (t: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });
const parse = (r: CallToolResult) => JSON.parse((r.content[0] as { text: string }).text);

describe('normalizeHikuiResult', () => {
  it('unwraps the Artemis success envelope to bare data', () => {
    const r = normalizeHikuiResult(text(JSON.stringify({ code: '0', msg: 'Success', data: { total: 3, list: [] } })));
    expect(r.isError).toBeFalsy();
    expect(parse(r)).toEqual({ total: 3, list: [] });
  });

  it('turns a non-zero Artemis code into the unified error shape', () => {
    const r = normalizeHikuiResult(text(JSON.stringify({ code: '0x0240100f', msg: 'No permission' })));
    // no `data` key -> left untouched
    expect(parse(r).code).toBe('0x0240100f');
  });

  it('maps a code+data failure envelope to {error, message} and marks isError', () => {
    const r = normalizeHikuiResult(text(JSON.stringify({ code: '0x01', msg: 'bad', data: null })));
    expect(r.isError).toBe(true);
    expect(parse(r)).toEqual({ error: '0x01', message: 'bad' });
  });

  it('maps the Python failure dict {error,code} to {error, message}', () => {
    const r = normalizeHikuiResult(text(JSON.stringify({ error: 'connection refused', code: 'HTTP_500' })));
    expect(r.isError).toBe(true);
    expect(parse(r)).toEqual({ error: 'HTTP_500', message: 'connection refused' });
  });

  it('handles a bare readonly error without a code', () => {
    const r = normalizeHikuiResult(text(JSON.stringify({ error: 'readonly' })));
    expect(r.isError).toBe(true);
    expect(parse(r)).toEqual({ error: 'ERROR', message: 'readonly' });
  });

  it('leaves ordinary hikui results (gate, ui tools) untouched', () => {
    const gate = text(JSON.stringify({ status: 'confirmation_required', token: 'abc' }));
    expect(normalizeHikuiResult(gate)).toBe(gate);
    const ui = text(JSON.stringify({ sections: ['Device'], ok: true }));
    expect(normalizeHikuiResult(ui)).toBe(ui);
  });

  it('passes through non-JSON and non-text content', () => {
    const raw = text('not json at all');
    expect(normalizeHikuiResult(raw)).toBe(raw);
    const img: CallToolResult = { content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] };
    expect(normalizeHikuiResult(img)).toBe(img);
  });
});
