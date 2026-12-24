import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import {
  closeEventStoreForTests,
  resetEventHistoryForTests,
  runEvIncident,
  runEvIncidents,
  storeEvents,
  type BusEvent,
} from '../src/events.js';

const DIR = mkdtempSync(join(tmpdir(), 'hikmcp-incidents-'));
process.env.HIKMCP_EVENT_DB = join(DIR, 'events.db');

let counter = 0;

function ev(overrides: Partial<BusEvent> = {}): BusEvent {
  counter += 1;
  return {
    eventId: overrides.eventId ?? `hikdevice:test-${counter}`,
    source: overrides.source ?? 'hikdevice',
    sourceEventId: overrides.sourceEventId ?? `test-${counter}`,
    type: overrides.type ?? 'VMD',
    severity: overrides.severity ?? 'unknown',
    deviceSerial: overrides.deviceSerial ?? 'GR7399999',
    areaId: overrides.areaId ?? null,
    cameraId: overrides.cameraId ?? null,
    channel: overrides.channel ?? null,
    startTime: overrides.startTime ?? new Date().toISOString(),
    title: overrides.title ?? 'Motion alarm',
  };
}

function incidents(args: Record<string, unknown> = {}) {
  return runEvIncidents(args) as { total: number; incidents: Array<Record<string, unknown>> };
}

describe('incidentes unificados', () => {
  beforeEach(() => {
    resetEventHistoryForTests();
    delete process.env.HIKMCP_INCIDENT_WINDOW_SECONDS;
    delete process.env.HIKMCP_INCIDENT_CLOSE_MINUTES;
  });

  afterAll(() => {
    closeEventStoreForTests();
    delete process.env.HIKMCP_EVENT_DB;
    rmSync(DIR, { recursive: true, force: true });
  });

  it('agrupa eventos del mismo equipo y familia dentro de la ventana', () => {
    const base = Date.now() - 60_000;
    storeEvents([
      ev({ startTime: new Date(base).toISOString(), severity: 'low' }),
      ev({ startTime: new Date(base + 30_000).toISOString(), severity: 'high' }),
    ]);

    const out = incidents();
    expect(out.total).toBe(1);
    const incident = out.incidents[0]!;
    expect(incident.eventCount).toBe(2);
    expect(incident.severity).toBe('high');
    expect(incident.status).toBe('open');
    expect(incident.durationSeconds).toBe(30);
  });

  it('abre un incidente nuevo si el evento cae fuera de la ventana', () => {
    process.env.HIKMCP_INCIDENT_WINDOW_SECONDS = '60';
    const base = Date.now() - 10 * 60_000;
    storeEvents([
      ev({ startTime: new Date(base).toISOString() }),
      ev({ startTime: new Date(base + 10 * 60_000).toISOString() }),
    ]);
    expect(incidents().total).toBe(2);
  });

  it('separa familias de evento distintas del mismo equipo', () => {
    storeEvents([
      ev({ type: 'VMD' }),
      ev({ type: 'videoloss' }),
    ]);
    const out = incidents();
    expect(out.total).toBe(2);
    const keys = out.incidents.map((i) => i.key);
    expect(keys.some((k) => String(k).endsWith('|motion'))).toBe(true);
    expect(keys.some((k) => String(k).endsWith('|videoloss'))).toBe(true);
  });

  it('une fuentes distintas en el mismo incidente', () => {
    const at = new Date(Date.now() - 20_000).toISOString();
    storeEvents([
      ev({ source: 'hikconnect', type: 'intrusion', startTime: at }),
      ev({ source: 'hikcentral', type: '131588', startTime: at }),
    ]);
    const incident = incidents().incidents[0]!;
    expect(incident.eventCount).toBe(2);
    expect(incident.sources).toEqual(['hikconnect', 'hikcentral']);
  });

  it('marca cerrado un incidente sin eventos recientes', () => {
    process.env.HIKMCP_INCIDENT_CLOSE_MINUTES = '1';
    storeEvents([ev({ startTime: new Date(Date.now() - 2 * 3_600_000).toISOString() })]);
    expect(incidents({ status: 'open' }).total).toBe(0);
    const closed = incidents({ status: 'closed' });
    expect(closed.total).toBe(1);
    expect(closed.incidents[0]!.status).toBe('closed');
  });

  it('filtra por severidad minima y serial', () => {
    storeEvents([
      ev({ severity: 'low', type: 'VMD' }),
      ev({ severity: 'critical', type: 'videoloss', deviceSerial: 'OTRO' }),
    ]);
    expect(incidents({ severity: 'high' }).total).toBe(1);
    expect(incidents({ deviceSerial: 'otro' }).total).toBe(1);
    expect(incidents({ deviceSerial: 'nadie' }).total).toBe(0);
  });

  it('devuelve el detalle con eventos en orden cronologico', () => {
    const base = Date.now() - 120_000;
    storeEvents([
      ev({ startTime: new Date(base + 20_000).toISOString(), title: 'segundo' }),
      ev({ startTime: new Date(base).toISOString(), title: 'primero' }),
    ]);
    const id = String(incidents().incidents[0]!.id);
    const detail = runEvIncident({ id }) as { incident: Record<string, unknown>; events: Array<Record<string, unknown>> };
    expect(detail.events.map((e) => e.title)).toEqual(['primero', 'segundo']);
    expect(detail.events[0]).not.toHaveProperty('raw');
  });

  it('no duplica el prefijo del tipo en el titulo', () => {
    storeEvents([ev({ type: 'intrusion', title: 'Intrusion - camara 1' })]);
    expect(String(incidents().incidents[0]!.title)).toBe('Intrusion - camara 1');
  });

  it('valida argumentos', () => {
    expect(() => runEvIncidents({ status: 'raro' })).toThrow(/open, closed, all/);
    expect(() => runEvIncident({})).toThrow(/id is required/);
    expect(() => runEvIncident({ id: 'inc_nope' })).toThrow(/not found/);
  });
});
