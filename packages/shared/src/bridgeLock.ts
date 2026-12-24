// Integrity pin for the RTSP bridge binary.
//
// Why this file exists: `pnpm setup-player --install` downloads an executable
// from a third party and runs it. Pinning the version alone is not enough --
// "the latest v1.9.14" is a moving target the moment upstream re-uploads an
// asset -- so the installer verifies the SHA-256 of the file it is about to
// move into place, BEFORE the rename that makes it the binary we trust.
//
// Read the guarantee honestly, because this is TOFU (trust on first use):
//   - go2rtc's releases publish NO checksums.txt (measured 2026-10-02: the URL
//     404s and the 13 assets carry no manifest), so there is no upstream hash
//     to compare against. The values below were computed from a download we
//     inspected.
//   - What this DOES catch: a truncated download, a corrupted unzip, a proxy
//     that mangled the bytes, or upstream silently changing an asset.
//   - What this does NOT catch: an upstream release that was already
//     compromised when we pinned it. It is not a signature and not a
//     provenance guarantee.
//
// Only platforms we actually verified appear here. An absent entry means
// "unknown integrity", and the installer refuses to install in that case
// unless the operator passes --allow-unverified. A silent download of an
// unverified executable is exactly the thing this exists to prevent.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { bridgeAssetFor } from './bridge.js';

/** go2rtc version this lock pins. Bump together with the hashes below. */
export const BRIDGE_VERSION = '1.9.14';

/**
 * SHA-256 of the executable that `setup-player` ends up running, keyed by
 * `${platform}/${arch}` exactly as Node reports them (process.platform /
 * process.arch). Computed from the extracted binary, so it is comparable
 * across both the zipped assets (win/mac) and the bare ones (linux/freebsd).
 */
export const BRIDGE_LOCK: Readonly<Record<string, string>> = {
  // go2rtc_win64.zip -> go2rtc.exe, 19737088 bytes, measured 2026-10-02.
  'win32/x64': '923d57252e8139a69c52e4acc1e399a640244a8ef457fd9b7267a25847d68f8c',
};

/** The pinned hash for an OS/CPU pair, or null when we have not verified it. */
export function bridgeSha256(platform: string, arch: string): string | null {
  return BRIDGE_LOCK[`${platform}/${arch}`] ?? null;
}

/** Human label for the platform/arch pair, used in refusal messages. */
export function bridgeTargetLabel(platform: string, arch: string): string {
  return `${platform}/${arch} (${bridgeAssetFor(platform, arch).file})`;
}

/**
 * True when `file` hashes to `expected`. Compares case-insensitively: the
 * lock is lowercase and PowerShell's Get-FileHash prints uppercase, and a
 * mismatch caused only by casing would look like a tampered binary.
 */
export async function verifyBridgeFile(file: string, expected: string): Promise<boolean> {
  const hash = createHash('sha256');
  await new Promise<void>((res, rej) => {
    createReadStream(file).on('data', (c) => hash.update(c)).on('end', res).on('error', rej);
  });
  return hash.digest('hex').toLowerCase() === expected.toLowerCase();
}

/** The actual hash of a file, lowercased. For the message of a failed check. */
export async function bridgeFileHash(file: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((res, rej) => {
    createReadStream(file).on('data', (c) => hash.update(c)).on('end', res).on('error', rej);
  });
  return hash.digest('hex').toLowerCase();
}