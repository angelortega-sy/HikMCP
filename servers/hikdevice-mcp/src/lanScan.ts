import { HcError, tcpProbe } from '@hikmcp/shared';

// hd_lan_scan / hd_onboard_status: the "que ves?" view, hiktools-style.
// A plain TCP sweep from the MCP host's network position: no credentials, no
// protocol handshake, read-only by nature. It answers "what is alive on this
// subnet" BEFORE any device is configured, which is exactly the onboarding
// question ("que ves? no agregados"). The NVR's own adoptable-camera list
// (hd_channel_search) comes later and needs NVR credentials; this needs none.
//
// Two deliberate limits, both load-bearing:
//  - RFC1918 + loopback only. A port scanner that accepts 8.8.8.0/24 is a
//    weapon; refusing public ranges keeps this a LAN onboarding tool.
//  - /24 max (254 hosts). Bigger ranges must be sliced by the caller; an MCP
//    call must not run for minutes.
//  - 192.168.254.x (the NVR's internal PoE network) is NOT scannable from the
//    PC: it is isolated inside the recorder. Cameras there only appear via
//    hd_channel_status, never via this scan. The output says so.

export interface LanHost {
  ip: string;
  verdict: 'host_up' | 'ports_closed' | 'host_down';
  open_ports: { port: number; latencyMs: number }[];
  closed: { port: number; reason: string }[];
  /** Best-effort guess from the port triple, never a certainty. */
  guess: 'hikvision_candidate' | 'http_device' | 'rtsp_device' | 'mgmt_port_only' | 'other' | 'silent';
}

export interface LanScanResult {
  subnet: string;
  scanned: number;
  up: number;
  down: number;
  ports_closed: number;
  hosts: LanHost[];
}

/** Parse "192.168.10.0/24" or a bare "192.168.10.5" into the host list. */
export function hostsForSubnet(input: string): { cidr: string; hosts: string[] } {
  const raw = input.trim();
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/.exec(raw);
  if (!m) throw new HcError('BAD_ARG', `subnet must be CIDR (192.168.10.0/24) or a bare IPv4, got '${raw}'.`);
  const octets = m[1].split('.').map(Number);
  if (octets.some((o) => o > 255)) throw new HcError('BAD_ARG', `'${m[1]}' is not a valid IPv4 address.`);
  const prefix = m[2] === undefined ? 32 : Number(m[2]);
  if (prefix < 24 || prefix > 32) {
    throw new HcError('BAD_ARG', `Refusing /${prefix}: only /24.. /32 (max 254 hosts) so one call never runs for minutes. Slice bigger ranges into /24 calls.`);
  }
  const [a, b] = octets;
  const privateRange = a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (!privateRange) {
    throw new HcError('BAD_ARG', `Refusing to scan public address '${m[1]}': this tool only sweeps private LAN ranges (10/8, 172.16/12, 192.168/16) and loopback.`);
  }
  const base = ((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3];
  const size = 2 ** (32 - prefix);
  const net = Math.floor(base / size) * size;
  const hosts: string[] = [];
  for (let i = 0; i < size; i++) {
    if (size > 2 && (i === 0 || i === size - 1)) continue; // network + broadcast
    const v = net + i;
    hosts.push(`${(v >>> 24) & 255}.${(v >>> 16) & 255}.${(v >>> 8) & 255}.${v & 255}`);
  }
  return { cidr: `${octets.join('.')}/${prefix}`, hosts };
}

function guessFor(open: Set<number>, anyAnswer: boolean): LanHost['guess'] {
  if (!anyAnswer) return 'silent';
  if (open.has(80) && open.has(8000)) return 'hikvision_candidate';
  if (open.has(8000)) return 'mgmt_port_only';
  if (open.has(80)) return 'http_device';
  if (open.has(554)) return 'rtsp_device';
  return 'other';
}

export async function scanHosts(
  ips: string[],
  ports: number[],
  timeoutMs: number,
  concurrency: number,
): Promise<LanHost[]> {
  const out: LanHost[] = new Array(ips.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, ips.length) }, async () => {
    while (next < ips.length) {
      const i = next++;
      const ip = ips[i];
      const probes = await Promise.all(ports.map((port) => tcpProbe(ip, port, timeoutMs)));
      const open = probes.filter((x) => x.reachable);
      const refused = probes.filter((x) => !x.reachable && x.reason === 'ECONNREFUSED');
      const verdict = open.length > 0 ? 'host_up' : refused.length === probes.length ? 'ports_closed' : 'host_down';
      const openSet = new Set(open.map((x) => x.port));
      out[i] = {
        ip,
        verdict,
        open_ports: open.map((x) => ({ port: x.port, latencyMs: x.latencyMs ?? 0 })),
        closed: probes.filter((x) => !x.reachable).map((x) => ({ port: x.port, reason: x.reason ?? 'unknown' })),
        guess: guessFor(openSet, open.length > 0 || refused.length > 0),
      };
    }
  });
  await Promise.all(workers);
  return out;
}

export async function lanScan(
  subnet: string,
  ports: number[],
  timeoutMs: number,
  concurrency: number,
): Promise<LanScanResult> {
  const { cidr, hosts } = hostsForSubnet(subnet);
  const list = await scanHosts(hosts, ports, timeoutMs, concurrency);
  list.sort((x, y) => x.ip.localeCompare(y.ip, undefined, { numeric: true }));
  return {
    subnet: cidr,
    scanned: list.length,
    up: list.filter((h) => h.verdict === 'host_up').length,
    down: list.filter((h) => h.verdict === 'host_down').length,
    ports_closed: list.filter((h) => h.verdict === 'ports_closed').length,
    hosts: list,
  };
}

export interface OnboardProfile {
  name: string;
  host: string;
  kind?: string;
}

/** Correlate a scan with the configured profiles: the hiktools answer. */
export function correlateOnboard(scan: LanScanResult, profiles: OnboardProfile[]): {
  seen: LanHost[];
  already_added: { ip: string; alias: string; kind: string; open_ports: number[] }[];
  new_candidates: LanHost[];
  configured_not_seen: { alias: string; host: string; kind: string; note: string }[];
} {
  const ipOf = (h: string) => h.split(':')[0].toLowerCase();
  const byIp = new Map(profiles.map((p) => [ipOf(p.host), p]));
  const seen = scan.hosts.filter((h) => h.verdict === 'host_up');
  const seenIps = new Set(seen.map((h) => h.ip));
  const already_added = seen
    .filter((h) => byIp.has(h.ip))
    .map((h) => ({ ip: h.ip, alias: byIp.get(h.ip)!.name, kind: byIp.get(h.ip)!.kind ?? 'nvr', open_ports: h.open_ports.map((p) => p.port) }));
  const new_candidates = seen.filter(
    (h) => !byIp.has(h.ip) && (h.guess === 'hikvision_candidate' || h.guess === 'mgmt_port_only' || h.guess === 'http_device' || h.guess === 'rtsp_device'),
  );
  const configured_not_seen = profiles
    .filter((p) => !seenIps.has(ipOf(p.host)))
    .map((p) => ({
      alias: p.name,
      host: p.host,
      kind: p.kind ?? 'nvr',
      note: 'Configured but silent in this sweep: powered off, wrong subnet/VLAN, or the sweep timeout was too short for it.',
    }));
  return { seen, already_added, new_candidates, configured_not_seen };
}
