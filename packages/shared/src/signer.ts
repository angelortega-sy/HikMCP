import { createHmac } from 'node:crypto';

export interface SignInput { method: string; path: string; appKey: string; appSecret: string; timestamp?: string; }

export function buildCanonical(method: string, path: string, appKey: string, timestamp: string): string {
  return ['POST', 'application/json', '', 'application/json', '', `x-ca-key:${appKey}\nx-ca-timestamp:${timestamp}`, path].join('\n');
}

export function signRequest(input: SignInput): { timestamp: string; signature: string } {
  const timestamp = input.timestamp ?? String(Date.now());
  const canonical = buildCanonical(input.method, input.path, input.appKey, timestamp);
  const signature = createHmac('sha256', input.appSecret).update(canonical, 'utf8').digest('base64');
  return { timestamp, signature };
}
