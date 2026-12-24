import { describe, expect, it } from 'vitest';
import { buildCanonical, signRequest } from '../src/signer.js';

const NONCE = '00000000-0000-4000-8000-000000000000';

describe('signer', () => {
  it('builds the canonical string (live-verified contract)', () => {
    expect(buildCanonical('POST', '/api/common/v1/version', 'demoKey123', '1727625600000', NONCE))
      .toBe('POST\napplication/json\napplication/json;charset=UTF-8\nx-ca-key:demoKey123\nx-ca-nonce:00000000-0000-4000-8000-000000000000\nx-ca-timestamp:1727625600000\n/api/common/v1/version');
  });
  it('signs with HMAC-SHA256+base64 (pinned vector)', () => {
    const { signature } = signRequest({ method: 'POST', path: '/api/common/v1/version', appKey: 'demoKey123', appSecret: 'demoSecretABC', timestamp: '1727625600000', nonce: NONCE });
    expect(signature).toBe('/HoarDzVGNrtCTrG0g7QfFsjm8a++r12zNMCVMS4ovg=');
  });
  it('defaults timestamp to epoch ms and generates a nonce when omitted', () => {
    const before = Date.now();
    const { timestamp, nonce } = signRequest({ method: 'POST', path: '/x', appKey: 'k', appSecret: 's' });
    expect(Number(timestamp)).toBeGreaterThanOrEqual(before);
    expect(nonce).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});
