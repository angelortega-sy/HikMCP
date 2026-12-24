import { createServer } from 'node:net';
import { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { correlateOnboard, hostsForSubnet, lanScan, scanHosts } from '../src/lanScan.js';
import { runTool } from '../src/tools.js';

describe('hostsForSubnet', () => {
  it('expands a /30 to its two usable hosts', () => {
    expect(hostsForSubnet('192.168.10.0/30').hosts).toEqual(['192.168.10.1', '192.168.10.2']);
  });

  it('treats a bare IP as a single host', () => {
    expect(hostsForSubnet('192.168.10.164').hosts).toEqual(['192.168.10.164']);
  });

  it('counts 254 usable hosts in a /24', () => {
    const { hosts } = hostsForSubnet('192.168.10.0/24');
    expect(hosts).toHaveLength(254);
    expect(hosts[0]).toBe('192.168.10.1');
    expect(hosts[253]).toBe('192.168.10.254');
  });

  it('refuses public ranges: a LAN tool must not scan the internet', async () => {
    await expect(lanScan('8.8.8.0/24', [80], 250, 8)).rejects.toThrow(/private LAN/);
  });

  it('refuses ranges bigger than /24 so one call never runs for minutes', async () => {
    await expect(lanScan('192.168.0.0/16', [80], 250, 8)).rejects.toThrow(/\/24/);
  });

  it('rejects garbage input with an actionable message', () => {
    expect(() => hostsForSubnet('nope')).toThrow(/CIDR/);
    expect(() => hostsForSubnet('192.168.10.999/24')).toThrow(/valid IPv4/);
  });
});

describe('scanHosts (loopback, no real network)', () => {
  it('finds a listening port and marks the host up', async () => {
    const srv = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const [h] = await scanHosts(['127.0.0.1'], [port, 1], 1000, 4);
      expect(h.verdict).toBe('host_up');
      expect(h.open_ports.map((p) => p.port)).toEqual([port]);
    } finally {
      srv.close();
    }
  });

  it('reports ports_closed when the host answers but the port refuses', async () => {
    // Port 1 on loopback: nothing listens, connection refused fast.
    const [h] = await scanHosts(['127.0.0.1'], [1], 1000, 4);
    expect(h.verdict).toBe('ports_closed');
  });
});

describe('correlateOnboard', () => {
  const scan = {
    subnet: '192.168.10.0/24', scanned: 254, up: 2, down: 250, ports_closed: 2,
    hosts: [
      { ip: '192.168.10.11', verdict: 'host_up', open_ports: [{ port: 80, latencyMs: 1 }], closed: [], guess: 'http_device' },
      { ip: '192.168.10.164', verdict: 'host_up', open_ports: [{ port: 80, latencyMs: 2 }, { port: 8000, latencyMs: 2 }], closed: [], guess: 'hikvision_candidate' },
    ],
  } as never;

  it('splits seen into already-added and new candidates', () => {
    const c = correlateOnboard(scan, [{ name: 'nvr', host: '192.168.10.164', kind: 'nvr' }]);
    expect(c.already_added.map((a) => a.alias)).toEqual(['nvr']);
    expect(c.new_candidates.map((h) => h.ip)).toEqual(['192.168.10.11']);
    expect(c.configured_not_seen).toEqual([]);
  });

  it('flags a configured profile the sweep did not see', () => {
    const c = correlateOnboard(scan, [
      { name: 'nvr', host: '192.168.10.164', kind: 'nvr' },
      { name: 'ghost', host: '192.168.10.99', kind: 'camera' },
    ]);
    expect(c.configured_not_seen.map((g) => g.alias)).toEqual(['ghost']);
  });
});

describe('hd_lan_scan / hd_onboard_status via runTool', () => {
  it('hd_lan_scan refuses a public subnet without touching the network', async () => {
    await expect(runTool('hd_lan_scan', { subnet: '8.8.8.0/24' }, [])).rejects.toThrow(/private LAN/);
  });

  it('hd_onboard_status works with zero profiles: everything seen is new', async () => {
    const srv = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const r = await runTool('hd_onboard_status', { subnet: '127.0.0.1', ports: [port], timeoutMs: 1000, concurrency: 8 }, []) as {
        up: number; new_count: number; already_added: unknown[]; configured_not_seen: unknown[];
      };
      expect(r.up).toBe(1);
      expect(r.already_added).toEqual([]);
      expect(r.configured_not_seen).toEqual([]);
    } finally {
      srv.close();
    }
  });

  it('hd_onboard_status tolerates a loader that throws CONFIG (fresh install)', async () => {
    const loader = { load: () => { throw Object.assign(new Error('no creds'), { code: 'CONFIG' }); } };
    const srv = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const r = await runTool('hd_onboard_status', { subnet: '127.0.0.1', ports: [port], timeoutMs: 1000, concurrency: 8 }, loader as never) as { up: number };
      expect(r.up).toBe(1);
    } finally {
      srv.close();
    }
  });
});
