import { createHmac, randomUUID } from 'node:crypto';

export const ACCEPT = 'application/json';
export const CONTENT_TYPE = 'application/json;charset=UTF-8';

export interface SignInput { method: string; path: string; appKey: string; appSecret: string; timestamp?: string; nonce?: string; }

export function buildCanonical(method: string, path: string, appKey: string, timestamp: string, nonce: string): string {
  return [method.toUpperCase(), ACCEPT, CONTENT_TYPE, `x-ca-key:${appKey}`, `x-ca-nonce:${nonce}`, `x-ca-timestamp:${timestamp}`, path].join('\n');
}

export function signRequest(input: SignInput): { timestamp: string; nonce: string; signature: string } {
  const timestamp = input.timestamp ?? String(Date.now());
  const nonce = input.nonce ?? randomUUID();
  const canonical = buildCanonical(input.method, input.path, input.appKey, timestamp, nonce);
  const signature = createHmac('sha256', input.appSecret).update(canonical, 'utf8').digest('base64');
  return { timestamp, nonce, signature };
}
