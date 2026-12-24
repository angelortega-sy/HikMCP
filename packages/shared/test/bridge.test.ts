// The bridge lookup is the one place that answers "is go2rtc on this machine?",
// shared by the setup-player script and hd_doctor. These tests pin the
// resolution rules that the manual measurement established, so a future
// platform does not silently pick the wrong asset.
import { describe, expect, it, vi } from 'vitest';
import { bridgeAssetFor, bridgeExeName, BRIDGE_CACHE_DIR, findBridge } from '../src/bridge.js';
import { BRIDGE_LOCK, BRIDGE_VERSION, bridgeFileHash, bridgeSha256, bridgeTargetLabel, verifyBridgeFile } from '../src/bridgeLock.js';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const execCalls: unknown[] = [];
vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  return {
    ...orig,
    execFileSync: (cmd: string, args: string[], opts: unknown) => {
      execCalls.push({ cmd, opts });
      // PATH lookup succeeds on Windows, misses everywhere else: the
      // pre-existing 'returns null' test depends on the miss path.
      if (cmd === 'where') return 'C:\\tools\\go2rtc.exe\n';
      throw new Error('not found');
    },
  };
});

describe('bridgeExeName', () => {
  it('appends .exe only on Windows', () => {
    // Measured: the go2rtc win64 zip contains exactly one entry, go2rtc.exe.
    expect(bridgeExeName('win32')).toBe('go2rtc.exe');
    expect(bridgeExeName('linux')).toBe('go2rtc');
    expect(bridgeExeName('darwin')).toBe('go2rtc');
  });
});

describe('bridgeAssetFor', () => {
  it('maps Windows to the arm32/64 variants', () => {
    expect(bridgeAssetFor('win32', 'x64')).toEqual({ file: 'go2rtc_win64.zip', zipped: true });
    expect(bridgeAssetFor('win32', 'ia32')).toEqual({ file: 'go2rtc_win32.zip', zipped: true });
    expect(bridgeAssetFor('win32', 'arm64')).toEqual({ file: 'go2rtc_win_arm64.zip', zipped: true });
  });

  it('maps macOS to the two published zips', () => {
    expect(bridgeAssetFor('darwin', 'arm64')).toEqual({ file: 'go2rtc_mac_arm64.zip', zipped: true });
    expect(bridgeAssetFor('darwin', 'x64')).toEqual({ file: 'go2rtc_mac_amd64.zip', zipped: true });
  });

  it('knows Linux ships BARE binaries, not zips', () => {
    // This is the asymmetry that would break an installer that assumed a zip:
    // only win/mac are zipped on the go2rtc release page.
    expect(bridgeAssetFor('linux', 'x64')).toEqual({ file: 'go2rtc_linux_amd64', zipped: false });
    expect(bridgeAssetFor('linux', 'arm64')).toEqual({ file: 'go2rtc_linux_arm64', zipped: false });
    expect(bridgeAssetFor('freebsd', 'x64')).toEqual({ file: 'go2rtc_freebsd_amd64', zipped: false });
  });

  it('maps armv7l to armv6, NOT to amd64', () => {
    // The regression that made the first version of this table unsafe: a
    // Raspberry Pi (Node arch string "armv7l") was offered go2rtc_linux_amd64,
    // a binary that cannot execute there at all. go2rtc publishes no armv7
    // asset, so armv6 is the correct floor for 32-bit ARM userspace.
    expect(bridgeAssetFor('linux', 'armv7l')).toEqual({ file: 'go2rtc_linux_armv6', zipped: false });
    // The other non-amd64 names Node can report must not collapse either.
    expect(bridgeAssetFor('linux', 'arm')).toEqual({ file: 'go2rtc_linux_arm', zipped: false });
    expect(bridgeAssetFor('linux', 'ia32')).toEqual({ file: 'go2rtc_linux_i386', zipped: false });
    expect(bridgeAssetFor('linux', 'mipsel')).toEqual({ file: 'go2rtc_linux_mipsel', zipped: false });
  });

  it('throws for an unknown platform instead of guessing', () => {
    // Guessing silently is how the amd64-on-armv7l bug shipped.
    expect(() => bridgeAssetFor('sunos', 'x64')).toThrow(/No go2rtc asset/);
  });
});

describe('findBridge', () => {
  const empty = () => mkdtempSync(join(tmpdir(), 'hikmcp-bridge-'));

  it('prefers the pnpm setup-player cache over PATH', () => {
    // Two consumers read this function; if the cache won the wrong way the
    // doctor would report a bridge the script cannot see.
    const root = empty();
    mkdirSync(join(root, BRIDGE_CACHE_DIR), { recursive: true });
    writeFileSync(join(root, BRIDGE_CACHE_DIR, 'go2rtc'), 'x');
    expect(findBridge(root, 'linux')).toEqual({ path: join(root, BRIDGE_CACHE_DIR, 'go2rtc'), source: 'cache' });
  });

  it('finds the Windows cache entry by its .exe name', () => {
    const root = empty();
    mkdirSync(join(root, BRIDGE_CACHE_DIR), { recursive: true });
    writeFileSync(join(root, BRIDGE_CACHE_DIR, 'go2rtc.exe'), 'x');
    expect(findBridge(root, 'win32')?.source).toBe('cache');
  });

  it('returns null instead of throwing when nothing is installed', () => {
    // hd_doctor turns this into an info finding with the exact command, so a
    // throw here would break the diagnosis it exists to provide.
    expect(findBridge(empty(), 'linux')).toBeNull();
  });
});

describe('bridge integrity lock', () => {
  it('accepts the pinned hash and rejects anything else, case-insensitively', async () => {
    // The case-insensitive compare is load-bearing: the lock stores lowercase
    // and PowerShell's Get-FileHash prints uppercase, so a strict compare
    // would report a tampered binary for a perfectly good one.
    const dir = mkdtempSync(join(tmpdir(), 'hikmcp-sha-'));
    const file = join(dir, 'go2rtc.exe');
    writeFileSync(file, 'contenido de prueba');
    const real = await bridgeFileHash(file);
    expect(await verifyBridgeFile(file, real)).toBe(true);
    expect(await verifyBridgeFile(file, real.toUpperCase())).toBe(true);
    expect(await verifyBridgeFile(file, '0'.repeat(64))).toBe(false);
  });

  it('reports the locked hash only for the platforms we measured', () => {
    // Absent means "unknown integrity", and the installer refuses in that
    // case rather than downloading an unverified executable silently.
    expect(bridgeSha256('win32', 'x64')).toMatch(/^[0-9a-f]{64}$/);
    expect(bridgeSha256('linux', 'armv7l')).toBeNull();
    expect(bridgeSha256('darwin', 'arm64')).toBeNull();
  });

  it('names the asset in the refusal message so the operator can fix it', () => {
    expect(bridgeTargetLabel('linux', 'armv7l')).toContain('go2rtc_linux_armv6');
  });

  it('pins a version, and the lock is not silently empty', () => {
    expect(BRIDGE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Object.keys(BRIDGE_LOCK).length).toBeGreaterThan(0);
  });
});

describe('whichOnPath timeout', () => {
  it('bounds the PATH lookup so a hung resolver cannot stall the server', () => {
    // findBridge runs inside hd_doctor: an execFileSync without timeout would
    // block the whole MCP server if `where`/`sh` ever hung (network share,
    // antivirus). The timeout is the only thing standing between that and a
    // dead server, so it is pinned here.
    execCalls.length = 0;
    const root = mkdtempSync(join(tmpdir(), 'hikmcp-bridge-timeout-'));
    expect(findBridge(root, 'win32')).toEqual({ path: 'C:\\tools\\go2rtc.exe', source: 'path' });
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]).toMatchObject({ cmd: 'where', opts: { timeout: 10_000 } });
  });
});
