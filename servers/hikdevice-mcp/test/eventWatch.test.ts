import { describe, expect, it } from 'vitest';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { eventWatchBody } from '../src/tools.js';
import { receiveEvents, type EventReceiverOptions } from '../src/eventReceiver.js';

describe('eventWatchBody', () => {
  it('por defecto no relaja la fuente', () => {
    expect(eventWatchBody.parse({}).any_source).toBe(false);
  });
});

function post(port: number, body: Buffer, opts: { method?: string; contentType?: string } = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: '/', method: opts.method ?? 'POST', headers: { 'content-type': opts.contentType ?? 'application/json', 'content-length': body.length } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const EVENT = Buffer.from(JSON.stringify({ eventType: 'VMD', eventState: 'active' }));

function base(over: Partial<EventReceiverOptions> = {}): EventReceiverOptions {
  return {
    port: 0,
    budgetMs: 1500,
    maxEvents: 5,
    allowedSources: ['127.0.0.1'],
    maxBodyBytes: 1024 * 1024,
    totalBytesCap: 10 * 1024 * 1024,
    perMinute: 30,
    requestTimeoutMs: 10_000,
    drainMs: 2000,
    ...over,
  };
}

async function listen(opts: EventReceiverOptions) {
  let livePort = 0;
  const done = receiveEvents({ ...opts, onListening: (info) => { livePort = info.port; } });
  await new Promise((ok) => setTimeout(ok, 100));
  return { done, port: () => livePort };
}

describe('receiveEvents', () => {
  it('acepta un POST de una fuente permitida', async () => {
    const { done, port } = await listen(base());
    const res = await post(port(), EVENT);
    const r = await done;
    expect(res.status).toBe(200);
    expect(r.events.length).toBe(1);
    expect(r.rejected.source).toBe(0);
  });

  it('rechaza con 403 una fuente no permitida', async () => {
    const { done, port } = await listen(base({ allowedSources: ['192.0.2.1'] }));
    const res = await post(port(), EVENT);
    const r = await done;
    expect(res.status).toBe(403);
    expect(r.rejected.source).toBe(1);
    expect(r.events.length).toBe(0);
  });

  it('con allowedSources null acepta cualquier fuente', async () => {
    const { done, port } = await listen(base({ allowedSources: null }));
    const res = await post(port(), EVENT);
    const r = await done;
    expect(res.status).toBe(200);
    expect(r.events.length).toBe(1);
  });

  it('rechaza con 413 un cuerpo mayor de 1 MiB y no lo contabiliza', async () => {
    const { done, port } = await listen(base({ budgetMs: 1200 }));
    const big = Buffer.alloc(1024 * 1024 + 1, 'x');
    const res = await post(port(), big);
    const r = await done;
    expect(res.status).toBe(413);
    expect(r.rejected.body).toBe(1);
    expect(r.bytes).toBe(0);
  });

  it('a la petición que supera el tope por minuto responde 429', async () => {
    const { done, port } = await listen(base({ perMinute: 2 }));
    const p = port();
    expect((await post(p, EVENT)).status).toBe(200);
    expect((await post(p, EVENT)).status).toBe(200);
    const third = await post(p, EVENT);
    const r = await done;
    expect(third.status).toBe(429);
    expect(r.rejected.rate).toBe(1);
  });

  it('un POST que llega a ~600 ms con budgetMs 1500 se recibe', async () => {
    const { done, port } = await listen(base({ budgetMs: 1500 }));
    const p = port();
    await new Promise((ok) => setTimeout(ok, 600));
    const res = await post(p, EVENT);
    const r = await done;
    expect(res.status).toBe(200);
    expect(r.listenedMs).toBeGreaterThanOrEqual(600);
    expect(r.events.length).toBe(1);
  });

  it('sin ningún POST cierra por budget y listenedMs es real', async () => {
    const t0 = Date.now();
    const r = await receiveEvents(base({ budgetMs: 1500 }));
    expect(r.stoppedReason).toBe('budget');
    expect(r.listenedMs).toBeGreaterThanOrEqual(1400);
    expect(r.listenedMs).toBeLessThan(2500);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
  });

  it('para al llegar a maxEvents', async () => {
    const { done, port } = await listen(base({ maxEvents: 2, budgetMs: 5000 }));
    const p = port();
    await post(p, Buffer.from(JSON.stringify({ eventType: 'VMD', eventState: 'active', dateTime: '2026-12-15T10:00:01' })));
    await post(p, Buffer.from(JSON.stringify({ eventType: 'VMD', eventState: 'active', dateTime: '2026-12-15T10:00:02' })));
    const r = await done;
    expect(r.stoppedReason).toBe('max_events');
    expect(r.events.length).toBe(2);
  });

  it('destruye una petición lenta', async () => {
    let livePort = 0;
    const done = receiveEvents({ ...base({ budgetMs: 3000, requestTimeoutMs: 200 }), onListening: (info) => { livePort = info.port; } });
    await new Promise((ok) => setTimeout(ok, 100));
    const closed = await new Promise<boolean>((resolve) => {
      const sock = connect(livePort, '127.0.0.1', () => {
        // Cabecera incompleta: anuncia cuerpo pero nunca lo envía.
        sock.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n');
      });
      sock.on('close', () => resolve(true));
      sock.on('error', () => resolve(true));
      setTimeout(() => resolve(false), 3000);
    });
    const r = await done;
    expect(closed).toBe(true);
    expect(r.events.length).toBe(0);
  });

  it('para al llegar al tope de bytes', async () => {
    const { done, port } = await listen(base({ totalBytesCap: 2048, budgetMs: 5000 }));
    const p = port();
    const body = Buffer.alloc(1500, 'y');
    expect((await post(p, body)).status).toBe(200);
    expect((await post(p, body)).status).toBe(200);
    const r = await done;
    expect(r.stoppedReason).toBe('byte_cap');
  });
});
