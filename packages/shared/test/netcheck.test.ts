import { describe, expect, it } from 'vitest';
import { createServer } from 'node:net';
import { tcpProbe } from '../src/netcheck.js';

// Real sockets against 127.0.0.1: no mocks, no network, deterministic.
async function withEchoServer(fn: (port: number) => Promise<void>): Promise<void> {
  const server = createServer((sock) => sock.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(port);
  } finally {
    server.close();
  }
}

describe('tcpProbe', () => {
  it('reports an open port as reachable with latency', async () => {
    await withEchoServer(async (port) => {
      const p = await tcpProbe('127.0.0.1', port, 2000);
      expect(p.reachable).toBe(true);
      expect(typeof p.latencyMs).toBe('number');
      expect(p.reason).toBeUndefined();
    });
  });

  it('reports a closed port as refused, not as host-down', async () => {
    // Open a port and close it again: nothing answers there now, but the
    // address is routable, so the kernel refuses instead of timing out.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const closed = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const p = await tcpProbe('127.0.0.1', closed, 2000);
    expect(p.reachable).toBe(false);
    expect(p.reason).toBe('ECONNREFUSED');
  });

  it('reports an unresolvable host instead of throwing', async () => {
    const p = await tcpProbe('noexiste.invalid', 80, 1000);
    expect(p.reachable).toBe(false);
    expect(typeof p.reason).toBe('string');
  });
});
