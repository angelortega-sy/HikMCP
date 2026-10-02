// Where is the RTSP->browser bridge, if there is one.
//
// This is deliberately the ONE place that answers "is go2rtc available on this
// machine?", because there are two consumers that must never disagree: the
// setup-player script (which downloads it) and hd_doctor (which reports it).
// A bridge the tool believes in and the script cannot find is worse than no
// bridge at all, so both read the same two locations.
//
// Why a bridge is only sometimes needed (measured 2026-10-02, do not re-derive):
// ISAPI has NO HLS. Zero mentions of m3u8/HLS exist across every official
// manual in .knowledge/raw, and hd_video_search returns an RTSP playback_uri
// that no browser can play. So a recorder channel that is not in HikCentral has
// no browser route at all until go2rtc (or MediaMTX) turns that RTSP into
// WebRTC/HLS. The route that needs NO install is hc_video_playback_urls with
// protocol:'hls', which the gateway serves from its own media server.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Cache dir written by `pnpm setup-player --install`. Git-ignored. */
export const BRIDGE_CACHE_DIR = join('.cache', 'hikmcp');

/** Binary name per platform. go2rtc ships as go2rtc.exe on Windows. */
export function bridgeExeName(platform: string = process.platform): string {
  return platform === 'win32' ? 'go2rtc.exe' : 'go2rtc';
}

/**
 * The executable name `setup-player` would use for an OS/CPU pair, as a plain
 * lowercase slug. Kept here so the doctor's message can name the exact asset.
 */
export function bridgeAssetFor(platform: string, arch: string): { file: string; zipped: boolean } {
  if (platform === 'win32') {
    const win = arch === 'arm64' ? 'win_arm64' : arch === 'ia32' ? 'win32' : 'win64';
    return { file: `go2rtc_${win}.zip`, zipped: true };
  }
  if (platform === 'darwin') {
    return { file: `go2rtc_mac_${arch === 'arm64' ? 'arm64' : 'amd64'}.zip`, zipped: true };
  }
  // Linux and freebsd ship bare executables: no zip step in the installer.
  const cpu = arch === 'arm64' ? 'arm64' : arch === 'ia32' ? 'i386' : 'amd64';
  return { file: `go2rtc_${platform}_${cpu}`, zipped: false };
}

export interface BridgeLocation { path: string; source: 'cache' | 'path'; }

/**
 * Locate go2rtc without executing it.
 *
 * Running it to ask its version was the first attempt and it is wrong twice
 * over: it depends on the shell resolving PATH the same way on every OS, and it
 * has a side effect (the bridge starts listening on 1984/8555/1935) just to
 * answer a question. We only look at paths.
 */
export function findBridge(root: string, platform: string = process.platform): BridgeLocation | null {
  const exe = bridgeExeName(platform);
  const cached = join(root, BRIDGE_CACHE_DIR, exe);
  if (existsSync(cached)) return { path: cached, source: 'cache' };
  const onPath = whichOnPath(exe, platform);
  return onPath ? { path: onPath, source: 'path' } : null;
}

function whichOnPath(exe: string, platform: string): string | null {
  try {
    const cmd = platform === 'win32' ? 'where' : 'sh';
    const args = platform === 'win32' ? [exe] : ['-c', `command -v ${exe}`];
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const first = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    return first || null;
  } catch {
    // "where"/"sh" missing, or the binary is not there. Both mean the same.
    return null;
  }
}
