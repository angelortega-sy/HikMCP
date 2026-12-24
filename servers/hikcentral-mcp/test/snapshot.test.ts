import { describe, expect, it } from 'vitest';
import { formatSnapshot } from '../src/tools.js';

describe('formatSnapshot', () => {
  it('returns data-uri captures as an MCP image block', () => {
    const out = formatSnapshot('data:image/jpeg;base64,/9j/ABC');
    expect(out).toEqual({ content: [{ type: 'image', data: '/9j/ABC', mimeType: 'image/jpeg' }] });
  });
  it('returns anything else as text JSON', () => {
    const out = formatSnapshot({ code: '0' });
    expect(out).toEqual({ content: [{ type: 'text', text: JSON.stringify({ code: '0' }) }] });
  });
});
