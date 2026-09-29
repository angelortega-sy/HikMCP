import { describe, expect, it } from 'vitest';
import { buildCanonical, signRequest } from '../src/signer.js';

describe('signer', () => {
  it('builds the canonical string', () => {
    expect(buildCanonical('POST', '/api/common/v1/version', 'demoKey123', '1727625600000'))
      .toBe('POST\napplication/json\n\napplication/json\n\nx-ca-key:demoKey123\nx-ca-timestamp:1727625600000\n/api/common/v1/version');
  });
  it('signs with HMAC-SHA256+base64 (pinned vector)', () => {
    const { signature } = signRequest({ method: 'POST', path: '/api/common/v1/version', appKey: 'demoKey123', appSecret: 'demoSecretABC', timestamp: '1727625600000' });
    expect(signature).toBe('RJjvbVxaGHd8Y2Ndp0KGTl35ZHTX7kHuxJl29aL2Qg8=');
  });
  it('defaults timestamp to epoch ms when omitted', () => {
    const before = Date.now();
    const { timestamp } = signRequest({ method: 'POST', path: '/x', appKey: 'k', appSecret: 's' });
    expect(Number(timestamp)).toBeGreaterThanOrEqual(before);
  });
});
