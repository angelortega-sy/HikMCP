import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A one-time handoff for the Hik-Connect verification code. The code is read
// from the device by hd_hikconnect_info, written to a 0600 file outside the
// repo, and handed to hkc_device_manage as an opaque ref. That keeps the secret
// out of the model context, the audit trail and the terminal.
const REF = /^vcr_[A-Za-z0-9_-]{16,128}$/;
const DEFAULT_TTL_SECONDS = 600;
const MAX_TTL_SECONDS = 3600;

export interface OnboardSecretPut {
  verifyCodeRef: string;
  expiresAt: string;
  ttlSeconds: number;
}

export interface OnboardSecretRead {
  code: string;
  expiresAt: string;
  deviceRef: string | null;
}

interface StoredSecret {
  code: string;
  createdAt: string;
  expiresAt: string;
  deviceRef: string | null;
}

function secretDir(): string {
  return process.env.HIKMCP_ONBOARD_DIR || join(tmpdir(), 'hikmcp-onboard');
}

function secretPath(ref: string): string {
  if (!REF.test(ref)) throw new Error('Invalid verifyCodeRef.');
  return join(secretDir(), `${ref}.json`);
}

function parseStored(raw: string, ref: string): StoredSecret {
  let stored: StoredSecret;
  try {
    stored = JSON.parse(raw) as StoredSecret;
  } catch {
    throw new Error(`verifyCodeRef ${ref.slice(0, 12)}... is corrupt.`);
  }
  if (typeof stored?.code !== 'string' || !stored.code) {
    throw new Error(`verifyCodeRef ${ref.slice(0, 12)}... is corrupt.`);
  }
  if (!stored.expiresAt || Date.parse(stored.expiresAt) <= Date.now()) {
    throw new Error(`verifyCodeRef ${ref.slice(0, 12)}... expired; run hd_hikconnect_info again.`);
  }
  return stored;
}

/** Store a verification code and return only an opaque, short-lived ref. */
export async function putOnboardSecret(
  code: string,
  opts: { deviceRef?: string; ttlSeconds?: number } = {},
): Promise<OnboardSecretPut> {
  if (typeof code !== 'string' || !code.trim()) throw new Error('Cannot store an empty verification code.');
  if (code.length > 128) throw new Error('Verification code is too long to store.');
  const ttlSeconds = Math.min(Math.max(Math.trunc(opts.ttlSeconds ?? DEFAULT_TTL_SECONDS), 30), MAX_TTL_SECONDS);
  const ref = `vcr_${randomBytes(24).toString('base64url')}`;
  const dir = secretDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const now = new Date();
  const stored: StoredSecret = {
    code,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
    deviceRef: opts.deviceRef ?? null,
  };
  // wx: never overwrite an existing ref, even if randomBytes somehow repeats.
  await writeFile(join(dir, `${ref}.json`), JSON.stringify(stored), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return { verifyCodeRef: ref, expiresAt: stored.expiresAt, ttlSeconds };
}

/**
 * Read a ref. With consume:true the file is atomically claimed first, so two
 * callers cannot both spend the same one-time code. Dry-runs use
 * consume:false and leave the ref usable for the real call.
 */
export async function readOnboardSecret(
  ref: string,
  opts: { consume?: boolean } = {},
): Promise<OnboardSecretRead> {
  const file = secretPath(ref);
  const consume = opts.consume !== false;
  let readPath = file;
  let claimed: string | null = null;

  if (consume) {
    claimed = `${file}.${randomBytes(6).toString('hex')}.claim`;
    try {
      await rename(file, claimed);
    } catch {
      throw new Error(`verifyCodeRef ${ref.slice(0, 12)}... not found, already used or expired; run hd_hikconnect_info again.`);
    }
    readPath = claimed;
  }

  try {
    let raw: string;
    try {
      raw = await readFile(readPath, 'utf8');
    } catch {
      throw new Error(`verifyCodeRef ${ref.slice(0, 12)}... not found or expired; run hd_hikconnect_info again.`);
    }
    const stored = parseStored(raw, ref);
    return { code: stored.code, expiresAt: stored.expiresAt, deviceRef: stored.deviceRef };
  } finally {
    if (claimed) await rm(claimed, { force: true }).catch(() => undefined);
  }
}
