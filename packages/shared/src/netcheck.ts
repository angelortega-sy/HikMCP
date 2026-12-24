import { Socket } from 'node:net';

// Plain TCP connect probe, stdlib only (same zero-dep rule as isapi.ts).
// It answers "is there anything at host:port" from the MCP host's network
// position — no credentials, no protocol handshake, read-only by nature.
// A refused connection still means the host is UP (something answered);
// only a timeout or DNS failure means the host is not answering at all.

export interface TcpProbe {
  host: string;
  port: number;
  reachable: boolean;
  /** ms from connect() to established. Present only when reachable. */
  latencyMs?: number;
  /** ECONNREFUSED | timeout | ENOTFOUND | <errno>. Present only when down. */
  reason?: string;
}

export function tcpProbe(host: string, port: number, timeoutMs = 2000): Promise<TcpProbe> {
  return new Promise((resolve) => {
    const start = Date.now();
    const done = (p: TcpProbe) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {
        /* already gone */
      }
      resolve(p);
    };
    let settled = false;
    const sock = new Socket();
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done({ host, port, reachable: true, latencyMs: Date.now() - start }));
    sock.once('timeout', () => done({ host, port, reachable: false, reason: 'timeout' }));
    sock.once('error', (e: NodeJS.ErrnoException) => done({ host, port, reachable: false, reason: e.code ?? e.message }));
    sock.connect(port, host);
  });
}
