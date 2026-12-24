// Unified event bus for the umbrella router.
//
// The four child servers expose events in four different shapes:
//   - Hik-Connect:  hkc_alarm_poll   -> MQ batch (consumed + ACKed)
//   - HikPartnerPro:hpp_events_poll  -> MQ batch (consumed + ACKed)
//   - HikCentral:   hc_event_search  -> historical search (explicit window)
//   - HikDevice:    hd_event_stream  -> bounded Arming-Mode capture
//
// This module does not add credentials or a fifth server: it fans out over the
// children the router already started, normalizes what comes back into one
// envelope, deduplicates it, and persists it in a local SQLite database.
//
// SQLite is the source of truth because events are structured time-series data:
// exact filters, ranges, dedupe and retention are what matters. The vector
// layer, when it arrives, is only for similarity over enriched incidents.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { toGatewayTime } from '@hikmcp/shared';

export type EventSource = 'hikconnect' | 'hikpartnerpro' | 'hikcentral' | 'hikdevice';

export interface BusEvent {
  eventId: string;
  source: EventSource;
  sourceEventId: string;
  type: string;
  severity: string;
  deviceSerial: string | null;
  areaId: string | null;
  cameraId: string | null;
  channel: string | null;
  startTime: string | null;
  title: string | null;
  raw?: unknown;
}

export interface EventSourceReport {
  source: EventSource;
  status: 'ok' | 'skipped' | 'error' | 'not_loaded';
  tool: string;
  count: number;
  error?: string;
  reason?: string;
}

export interface EventHistoryInfo {
  size: number;
  capacity: number;
  oldest: string | null;
  newest: string | null;
  backend: 'sqlite' | 'memory';
  retentionDays: number;
}

export interface EventDeps {
  has(key: string): boolean;
  call(key: string, tool: string, args: unknown, timeoutMs: number): Promise<unknown>;
}

const FALLBACK_CAPACITY = 1000;
const memoryHistory: BusEvent[] = [];
const nodeRequire = createRequire(import.meta.url);

let db: DatabaseSync | null = null;
let dbUnavailable = false;

function envInt(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function eventDbPath(): string {
  return process.env.HIKMCP_EVENT_DB || join(process.cwd(), '.cache', 'events', 'events.db');
}

function maxRows(): number {
  return envInt('HIKMCP_EVENT_MAX_ROWS', 100_000, 100, 5_000_000);
}

function retentionDays(): number {
  return envInt('HIKMCP_EVENT_RETENTION_DAYS', 30, 1, 3650);
}

function getDb(): DatabaseSync | null {
  if (db || dbUnavailable) return db;
  try {
    const file = eventDbPath();
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    const sqlite = nodeRequire('node:sqlite') as typeof import('node:sqlite');
    db = new sqlite.DatabaseSync(file);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        source_event_id TEXT NOT NULL,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        device_serial TEXT,
        area_id TEXT,
        camera_id TEXT,
        channel TEXT,
        start_time TEXT,
        start_ms INTEGER NOT NULL,
        title TEXT,
        raw TEXT,
        received_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_start ON events(start_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_events_source ON events(source, start_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_events_device ON events(device_serial, start_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);
      CREATE INDEX IF NOT EXISTS idx_events_severity ON events(severity);
      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        title,
        type,
        device_serial,
        content='events',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_fts(rowid, title, type, device_serial)
        VALUES (new.rowid, new.title, new.type, new.device_serial);
      END;
      CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, title, type, device_serial)
        VALUES ('delete', old.rowid, old.title, old.type, old.device_serial);
      END;
      CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, title, type, device_serial)
        VALUES ('delete', old.rowid, old.title, old.type, old.device_serial);
        INSERT INTO events_fts(rowid, title, type, device_serial)
        VALUES (new.rowid, new.title, new.type, new.device_serial);
      END;
      INSERT INTO events_fts(events_fts) VALUES ('rebuild');
      CREATE TABLE IF NOT EXISTS incidents (        id TEXT PRIMARY KEY,
        incident_key TEXT NOT NULL,
        title TEXT,
        severity TEXT NOT NULL,
        started_at TEXT,
        start_ms INTEGER NOT NULL,
        last_at TEXT,
        last_ms INTEGER NOT NULL,
        event_count INTEGER NOT NULL DEFAULT 0,
        sources TEXT,
        device_serial TEXT,
        area_id TEXT,
        camera_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_incidents_last ON incidents(last_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_incidents_key ON incidents(incident_key, last_ms DESC);
      CREATE TABLE IF NOT EXISTS incident_events (
        incident_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        PRIMARY KEY (incident_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS idx_incident_events_at ON incident_events(incident_id, at_ms);
    `);
    // Migracion: si el historial existe pero aun no hay incidentes (base creada
    // antes de esta funcion), se agrupa una vez hacia atras.
    const counts = db.prepare(
      'SELECT (SELECT COUNT(*) FROM incidents) AS inc, (SELECT COUNT(*) FROM events) AS ev',
    ).get() as unknown as { inc: number; ev: number };
    if (Number(counts.inc) === 0 && Number(counts.ev) > 0) {
      const rows = db.prepare('SELECT * FROM events ORDER BY start_ms ASC')
        .all() as unknown as Array<Record<string, unknown>>;
      db.exec('BEGIN IMMEDIATE');
      try {
        linkIncidents(db, rows.map((row) => rowToEvent(row, false)));
        db.exec('COMMIT');
      } catch {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      }
    }
    return db;
  } catch (e) {
    dbUnavailable = true;
    console.error(`ev bus: SQLite unavailable, falling back to in-memory history (${String((e as Error)?.message ?? e)})`);
    return null;
  }
}

function isoOrNull(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function resetEventHistoryForTests(): void {
  memoryHistory.length = 0;
  const store = getDb();
  if (store) {
    try { store.exec('DELETE FROM events; DELETE FROM incident_events; DELETE FROM incidents;'); } catch { /* test cleanup only */ }
  }
}

/** Close the SQLite handle so a test can delete its temp directory on Windows. */
export function closeEventStoreForTests(): void {
  if (db) {
    try { db.close(); } catch { /* already closed */ }
  }
  db = null;
  dbUnavailable = false;
}

export function eventHistoryInfo(): EventHistoryInfo {
  const store = getDb();
  if (!store) {
    return {
      size: memoryHistory.length,
      capacity: FALLBACK_CAPACITY,
      oldest: memoryHistory[0]?.startTime ?? null,
      newest: memoryHistory[memoryHistory.length - 1]?.startTime ?? null,
      backend: 'memory',
      retentionDays: retentionDays(),
    };
  }
  const row = store.prepare('SELECT COUNT(*) AS size, MIN(start_ms) AS oldest, MAX(start_ms) AS newest FROM events')
    .get() as unknown as { size: number; oldest: number | null; newest: number | null };
  return {
    size: Number(row.size),
    capacity: maxRows(),
    oldest: isoOrNull(row.oldest),
    newest: isoOrNull(row.newest),
    backend: 'sqlite',
    retentionDays: retentionDays(),
  };
}

function pruneEvents(store: DatabaseSync): void {
  const cutoff = Date.now() - retentionDays() * 86_400_000;
  store.prepare('DELETE FROM events WHERE start_ms < ?').run(cutoff);
  store.prepare('DELETE FROM events WHERE rowid NOT IN (SELECT rowid FROM events ORDER BY start_ms DESC, received_at DESC LIMIT ?)')
    .run(maxRows());
}

/** Persist normalized events and report which ones were new. Shared with the webhook receiver. */
export function storeEvents(events: BusEvent[]): { fresh: BusEvent[]; duplicates: number } {
  const store = getDb();
  if (!store) {
    const seen = new Set(memoryHistory.map((e) => e.eventId));
    const fresh: BusEvent[] = [];
    let duplicates = 0;
    for (const event of events) {
      if (seen.has(event.eventId)) { duplicates += 1; continue; }
      seen.add(event.eventId);
      fresh.push(event);
      memoryHistory.push(event);
    }
    if (memoryHistory.length > FALLBACK_CAPACITY) memoryHistory.splice(0, memoryHistory.length - FALLBACK_CAPACITY);
    return { fresh, duplicates };
  }

  const insert = store.prepare(`
    INSERT OR IGNORE INTO events (
      event_id, source, source_event_id, type, severity, device_serial, area_id,
      camera_id, channel, start_time, start_ms, title, raw, received_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const fresh: BusEvent[] = [];
  let duplicates = 0;
  const receivedAt = new Date().toISOString();
  store.exec('BEGIN IMMEDIATE');
  try {
    for (const event of events) {
      const parsed = event.startTime ? new Date(event.startTime).getTime() : Number.NaN;
      const startMs = Number.isNaN(parsed) ? Date.now() : parsed;
      const rawJson = event.raw === undefined ? null : JSON.stringify(event.raw) ?? null;
      const info = insert.run(
        event.eventId, event.source, event.sourceEventId, event.type, event.severity,
        event.deviceSerial, event.areaId, event.cameraId, event.channel,
        event.startTime, startMs, event.title, rawJson, receivedAt,
      );
      if (Number(info.changes) > 0) fresh.push(event);
      else duplicates += 1;
    }
    pruneEvents(store);
    linkIncidents(store, fresh);
    store.exec('COMMIT');
  } catch (e) {
    try { store.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  return { fresh, duplicates };
}

const SOURCE_META: Record<EventSource, {
  tool: string;
  kind: 'queue' | 'search' | 'capture';
  default: boolean;
  requires: string[];
  note: string;
}> = {
  hikconnect: {
    tool: 'hkc_alarm_poll', kind: 'queue', default: true, requires: [],
    note: 'Cola MQ de Hik-Connect. Consume y hace ACK del lote; maximo 100 por llamada y 3 dias de retencion.',
  },
  hikpartnerpro: {
    tool: 'hpp_events_poll', kind: 'queue', default: true, requires: [],
    note: 'Cola MQ de HikPartner Pro. Consume y hace ACK; requiere HPP_APP_KEY/HPP_APP_SECRET.',
  },
  hikcentral: {
    tool: 'hc_event_search', kind: 'search', default: false, requires: ['hcEventTypes', 'hcSrcType'],
    note: 'Busqueda historica de HikCentral. No es cola: exige eventTypes, srcType y una ventana (por defecto las ultimas 24 h).',
  },
  hikdevice: {
    tool: 'hd_event_stream', kind: 'capture', default: false, requires: ['hdDevice'],
    note: 'Captura Arming-Mode de un equipo por ISAPI durante una ventana corta. No hay historial: solo lo que llegue mientras escucha.',
  },
};

const SOURCE_NAMES: EventSource[] = ['hikconnect', 'hikpartnerpro', 'hikcentral', 'hikdevice'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  if (typeof value === 'string') {
    const s = value.trim();
    return s ? s : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  return null;
}

function firstString(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = asString(record[key]);
    if (value) return value;
  }
  return null;
}

function asInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function asBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return /^(1|true|yes|si)$/i.test(value);
  return fallback;
}

function xmlToRecord(xml: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const re = /<([A-Za-z_][\w.:-]*)(?:\s[^>]*)?>([^<]*)<\/\1>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    const key = match[1];
    const value = match[2].trim();
    if (value && out[key] === undefined) out[key] = value;
  }
  return out;
}

/** Turn an XML/JSON string into a record without throwing. */
function coerceRecord(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value !== 'string') return {};
  const raw = value.trim();
  if (!raw) return {};
  if (raw.startsWith('<')) return xmlToRecord(raw);
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function looksLikeEvent(record: Record<string, unknown>): boolean {
  return ['eventType', 'alarmType', 'type', 'eventId', 'alarmId', 'startTime', 'eventTime', 'dateTime']
    .some((key) => record[key] !== undefined);
}

/** Pull the event array out of any of the child response shapes. */
export function extractEventList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return [];
  for (const key of ['events', 'list', 'items', 'rows', 'alarmLogList', 'alarmInfo', 'element', 'records']) {
    const candidate = value[key];
    if (Array.isArray(candidate)) return candidate;
  }
  for (const key of ['data', 'params', 'body', 'payload']) {
    const nestedValue = value[key];
    if (Array.isArray(nestedValue)) return nestedValue;
    if (isRecord(nestedValue)) {
      const nested = extractEventList(nestedValue);
      if (nested.length > 0) return nested;
    }
  }
  return looksLikeEvent(value) ? [value] : [];
}

function normalizeTime(value: string | null): string | null {
  if (!value) return null;
  if (/^\d{10,14}$/.test(value)) {
    const n = Number(value);
    const ms = value.length <= 10 ? n * 1000 : n;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? value : date.toISOString();
  }
  return value;
}

function normalizeSeverity(value: string | null): string {
  if (!value) return 'unknown';
  const v = value.toLowerCase();
  if (['critical', 'critica', 'crítica', 'fatal'].includes(v)) return 'critical';
  if (['high', 'alta', 'major'].includes(v)) return 'high';
  if (['medium', 'media', 'moderate', 'warning', 'warn'].includes(v)) return 'medium';
  if (['low', 'baja', 'minor', 'info', 'informational'].includes(v)) return 'low';
  return v;
}

function stableId(source: EventSource, raw: unknown): string {
  return createHash('sha1').update(source).update(JSON.stringify(raw) ?? String(raw)).digest('hex').slice(0, 24);
}

/**
 * Convert free text into a safe FTS5 MATCH expression. Each word is quoted so
 * operators like AND/OR/NEAR from the caller never reach the parser, then the
 * last token is treated as a prefix so partial words match.
 */
function ftsQuery(value: string): string {
  const tokens = value
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.replace(/[^\p{L}\p{N}_-]+/gu, '').trim())
    .filter(Boolean)
    .slice(0, 12);
  if (tokens.length === 0) throw new Error('query must contain at least one word');
  return tokens.map((token) => `"${token}"*`).join(' AND ');
}

/** Normalize one raw child event into the bus envelope. Never throws. */
export function normalizeEvent(source: EventSource, raw: unknown): BusEvent {
  const record = coerceRecord(raw);
  const type = firstString(record, ['eventType', 'alarmType', 'type', 'eventTypeCode', 'alarmTypeCode', 'eventTypeName']) ?? 'unknown';
  const sourceEventId = firstString(record, ['eventId', 'id', 'alarmId', 'guid', 'eventGuid', 'uuid'])
    ?? stableId(source, raw);
  const startTime = normalizeTime(firstString(record, ['eventTime', 'startTime', 'triggerTime', 'alarmTime', 'occurTime', 'time', 'dateTime', 'happenTime', 'sendTime']));
  const severityRaw = firstString(record, ['severity', 'level', 'alarmLevel', 'eventLevel', 'eventLvl', 'priority']);
  const severity = severityRaw && /^[1-5]$/.test(severityRaw)
    ? ['low', 'low', 'medium', 'high', 'critical'][Number(severityRaw) - 1]!
    : normalizeSeverity(severityRaw);
  const typeLabel = HC_EVENT_LABELS[type] ?? null;
  const srcName = firstString(record, ['srcName', 'cameraName', 'deviceName']);
  const title = firstString(record, ['name', 'title', 'eventName', 'alarmName', 'ruleName', 'eventDescription', 'description'])
    ?? (srcName ? (typeLabel ? `${typeLabel} - ${srcName}` : srcName) : typeLabel);
  const srcType = firstString(record, ['srcType']);
  const cameraId = firstString(record, ['cameraId', 'resourceId', 'channelId', 'channelIndexCode'])
    ?? (srcType === 'camera' ? firstString(record, ['srcIndex']) : null);
  return {
    eventId: `${source}:${sourceEventId}`,
    source,
    sourceEventId,
    type,
    severity,
    deviceSerial: firstString(record, ['deviceSerialNo', 'deviceSerial', 'serialNo', 'devSerial', 'deviceSn']),
    areaId: firstString(record, ['areaId', 'areaID', 'regionIndexCode', 'areaIndexCode', 'regionID']),
    cameraId,
    channel: firstString(record, ['channelNo', 'channel', 'channelID']),
    startTime,
    title,
    raw,
  };
}

type HikCentralCameraMeta = {
  cameraName: string | null;
  encodeDevIndexCode: string | null;
  regionIndexCode: string | null;
};
type HikCentralDeviceMeta = {
  encodeDevCode: string | null;
  encodeDevName: string | null;
  encodeDevIp: string | null;
};
type HikCentralEventMeta = {
  cameras: Map<string, HikCentralCameraMeta>;
  devices: Map<string, HikCentralDeviceMeta>;
};

const HC_EVENT_LABELS: Record<string, string> = {
  '131329': 'Video Loss',
  '131330': 'Video Tampering Detection',
  '131331': 'Motion Detection',
  '131585': 'Line Crossing',
  '131586': 'Region Entrance',
  '131587': 'Region Exiting',
  '131588': 'Intrusion',
};

function listRecords(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  const record = isRecord(value) ? value : {};
  for (const key of ['list', 'data', 'cameras', 'devices', 'encodeDevices', 'items', 'rows']) {
    const candidate = record[key];
    if (Array.isArray(candidate)) return candidate.filter(isRecord);
    if (isRecord(candidate) && Array.isArray(candidate.list)) return candidate.list.filter(isRecord);
  }
  return [];
}

/** Fetch HikCentral camera/device metadata once per poll. Best effort: a
 *  metadata failure must never invalidate the alarm search itself. */
async function loadHikCentralEventMeta(deps: EventDeps, timeoutMs: number): Promise<HikCentralEventMeta> {
  const [cameraResult, deviceResult] = await Promise.allSettled([
    deps.call('hikcentral', 'hc_camera_list', { pageNo: 1, pageSize: 500 }, timeoutMs),
    deps.call('hikcentral', 'hc_device_list', { pageNo: 1, pageSize: 500 }, timeoutMs),
  ]);
  const cameras = new Map<string, HikCentralCameraMeta>();
  const devices = new Map<string, HikCentralDeviceMeta>();
  if (cameraResult.status === 'fulfilled') {
    for (const row of listRecords(cameraResult.value)) {
      const index = firstString(row, ['cameraIndexCode', 'cameraId', 'id']);
      if (!index) continue;
      cameras.set(index, {
        cameraName: firstString(row, ['cameraName', 'name']),
        encodeDevIndexCode: firstString(row, ['encodeDevIndexCode', 'deviceIndexCode']),
        regionIndexCode: firstString(row, ['regionIndexCode', 'areaIndexCode']),
      });
    }
  }
  if (deviceResult.status === 'fulfilled') {
    for (const row of listRecords(deviceResult.value)) {
      const index = firstString(row, ['encodeDevIndexCode', 'deviceIndexCode', 'id']);
      if (!index) continue;
      devices.set(index, {
        encodeDevCode: firstString(row, ['encodeDevCode', 'serialNo', 'deviceSerial']),
        encodeDevName: firstString(row, ['encodeDevName', 'name']),
        encodeDevIp: firstString(row, ['encodeDevIp', 'ip']),
      });
    }
  }
  return { cameras, devices };
}

/** Enrich a normalized HikCentral event with names, serial and area. It only
 *  fills empty fields, so values already present in the raw event win. */
export function enrichHikCentralEvent(event: BusEvent, meta: HikCentralEventMeta): BusEvent {
  const record = coerceRecord(event.raw);
  const srcType = firstString(record, ['srcType', 'sourceType'])?.toLowerCase() ?? '';
  const srcIndex = firstString(record, ['srcIndex', 'sourceIndex', 'srcIndexCode']);
  const typeLabel = HC_EVENT_LABELS[event.type] ?? null;
  let deviceSerial = event.deviceSerial;
  let areaId = event.areaId;
  let cameraId = event.cameraId;
  let title = event.title;

  if (srcIndex && (srcType === 'camera' || srcType === 'encodecamera' || srcType === 'videocamera')) {
    cameraId ??= srcIndex;
    const camera = meta.cameras.get(srcIndex);
    if (camera) {
      const cameraLabel = camera.cameraName ?? srcIndex;
      if (!title) title = typeLabel ? `${typeLabel} - ${cameraLabel}` : cameraLabel;
      else if (camera.cameraName && !title.includes(camera.cameraName)) title = `${title} - ${camera.cameraName}`;
      areaId ??= camera.regionIndexCode;
      if (camera.encodeDevIndexCode) {
        const device = meta.devices.get(camera.encodeDevIndexCode);
        deviceSerial ??= device?.encodeDevCode ?? null;
      }
    } else {
      title ??= typeLabel;
    }
  } else if (srcIndex && (srcType === 'encodedevice' || srcType === 'encode' || srcType === 'device')) {
    const device = meta.devices.get(srcIndex);
    deviceSerial ??= device?.encodeDevCode ?? null;
    title ??= typeLabel ? `${typeLabel} - ${device?.encodeDevName ?? srcIndex}` : (device?.encodeDevName ?? null);
  } else if (srcIndex && (srcType === 'region' || srcType === 'area')) {
    areaId ??= srcIndex;
    title ??= typeLabel;
  } else {
    title ??= typeLabel;
  }

  return { ...event, deviceSerial, areaId, cameraId, title };
}

function parseSources(value: unknown): EventSource[] {
  if (value === undefined) return SOURCE_NAMES.filter((s) => SOURCE_META[s].default);
  if (!Array.isArray(value) || value.length === 0) throw new Error('sources must be a non-empty array');
  const out: EventSource[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !SOURCE_NAMES.includes(item as EventSource)) {
      throw new Error(`unknown event source: ${String(item)}`);
    }
    if (!out.includes(item as EventSource)) out.push(item as EventSource);
  }
  return out;
}

function parseTime(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === '') return fallback;
  const raw = String(value);
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new Error(`invalid time: ${raw}`);
  // HikCentral wants its strict format; the bus keeps the same instant.
  return toGatewayTime(parsed);
}

export const evSourcesTool = {
  name: 'ev_sources',
  description: 'ev_sources (bus de eventos) — que fuentes de eventos hay, si su servidor hijo esta cargado, que tool usa cada una y el estado del historial SQLite local del router.',
  inputSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
} as const;

export const evPollTool = {
  name: 'ev_poll',
  description: 'ev_poll (bus de eventos) — drena fuentes de eventos y las normaliza a un solo sobre. Por defecto consume las colas de Hik-Connect y HikPartner Pro; HikCentral y HikDevice son opt-in. Cada fuente falla por separado: una caida no tumba la llamada. Deduplica por eventId y persiste en SQLite local (hasta HIKMCP_EVENT_MAX_ROWS, retencion HIKMCP_EVENT_RETENTION_DAYS).',
  inputSchema: {
    type: 'object',
    properties: {
      sources: {
        type: 'array',
        items: { type: 'string', enum: ['hikconnect', 'hikpartnerpro', 'hikcentral', 'hikdevice'] },
        description: 'Fuentes a drenar. Por defecto hikconnect y hikpartnerpro.',
      },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 100, description: 'Maximo de eventos por fuente.' },
      timeoutMs: { type: 'integer', minimum: 1000, maximum: 60000, default: 30000, description: 'Timeout por fuente. HikPartner Pro usa long polling (~20 s si la cola esta vacia), por eso el default es 30 s.' },
      includeRaw: { type: 'boolean', default: false, description: 'Incluir el evento original en cada resultado.' },
      hcEventTypes: { type: 'string', description: 'HikCentral: CSV de event type ids (obligatorio si se incluye hikcentral).' },
      hcSrcType: { type: 'string', enum: ['region', 'acsDevice', 'door', 'encodeDevice', 'camera'], description: 'HikCentral: tipo de fuente.' },
      hcSrcIndexs: { type: 'string', description: 'HikCentral: indices de origen, separados por coma.' },
      hcStartTime: { type: 'string', description: 'HikCentral: inicio ISO 8601. Por defecto hace 24 h.' },
      hcEndTime: { type: 'string', description: 'HikCentral: fin ISO 8601. Por defecto ahora.' },
      hdDevice: { type: 'string', description: 'Perfil de hikdevice-mcp para capturar eventos Arming-Mode (obligatorio si se incluye hikdevice).' },
      hdBudgetMs: { type: 'integer', minimum: 500, maximum: 30000, default: 12000, description: 'HikDevice: ventana de captura en ms.' },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
} as const;

export const evRecentTool = {
  name: 'ev_recent',
  description: 'ev_recent (bus de eventos) — eventos recientes del historial SQLite persistente, con filtros estructurados (fuente, fecha, equipo, severidad, tipo) y busqueda de texto FTS5 en titulo, tipo y serial (argumento query). Orden: mas nuevo primero.',
  inputSchema: {
    type: 'object',
    properties: {
      source: { type: 'string', enum: ['hikconnect', 'hikpartnerpro', 'hikcentral', 'hikdevice'] },
      since: { type: 'string', description: 'Solo eventos con startTime >= esta fecha ISO 8601.' },
      deviceSerial: { type: 'string' },
      severity: { type: 'string' },
      type: { type: 'string', description: 'Coincidencia parcial, sin distinguir mayusculas.' },
      query: { type: 'string', description: 'Busqueda FTS5 libre sobre titulo, tipo y serial. Varias palabras = todas deben aparecer.' },
      limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
      includeRaw: { type: 'boolean', default: false },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
} as const;

// Same enrichment ev_poll applies, reusable by the webhook door: one
// camera/device lookup per batch instead of one per event. Never throws and
// never drops events: if the metadata cannot be loaded the batch comes back
// untouched, exactly as it was before.
export async function enrichEventsForSource(
  source: EventSource,
  events: BusEvent[],
  deps: EventDeps | null,
  timeoutMs = 8000,
): Promise<BusEvent[]> {
  if (source !== 'hikcentral' || events.length === 0 || !deps) return events;
  try {
    if (!deps.has('hikcentral')) return events;
    const meta = await loadHikCentralEventMeta(deps, timeoutMs);
    return events.map((event) => enrichHikCentralEvent(event, meta));
  } catch {
    return events;
  }
}

export function runEvSources(deps: EventDeps): Record<string, unknown> {
  return {
    sources: SOURCE_NAMES.map((source) => {
      const meta = SOURCE_META[source];
      return {
        source,
        loaded: deps.has(source),
        tool: meta.tool,
        kind: meta.kind,
        default: meta.default,
        requires: meta.requires,
        note: meta.note,
      };
    }),
    history: eventHistoryInfo(),
    note: 'Historial persistente en SQLite local con indice FTS5: sobrevive al reinicio. Las colas de Hik-Connect y HikPartner Pro se consumen y se ACKean al drenarlas.',
  };
}

export async function runEvPoll(args: unknown, deps: EventDeps): Promise<Record<string, unknown>> {
  const a = isRecord(args) ? args : {};
  const sources = parseSources(a.sources);
  const limit = asInt(a.limit, 100, 1, 100);
  const timeoutMs = asInt(a.timeoutMs, 30000, 1000, 60000);
  const includeRaw = asBool(a.includeRaw, false);
  const now = new Date();
  const hcStart = parseTime(a.hcStartTime, toGatewayTime(new Date(now.getTime() - 86_400_000)));
  const hcEnd = parseTime(a.hcEndTime, toGatewayTime(now));
  const hdBudgetMs = asInt(a.hdBudgetMs, 12000, 500, 30000);

  const runOne = async (source: EventSource): Promise<{ report: EventSourceReport; events: BusEvent[] }> => {
    const meta = SOURCE_META[source];
    if (!deps.has(source)) {
      return { report: { source, status: 'not_loaded', tool: meta.tool, count: 0, reason: `child ${source} is not loaded` }, events: [] };
    }
    try {
      let callArgs: unknown = {};
      if (source === 'hikcentral') {
        const eventTypes = asString(a.hcEventTypes);
        const srcType = asString(a.hcSrcType);
        if (!eventTypes || !srcType) {
          return { report: { source, status: 'skipped', tool: meta.tool, count: 0, reason: 'hcEventTypes and hcSrcType are required' }, events: [] };
        }
        callArgs = {
          eventTypes,
          srcType,
          ...(asString(a.hcSrcIndexs) ? { srcIndexs: asString(a.hcSrcIndexs) } : {}),
          startTime: hcStart,
          endTime: hcEnd,
          pageNo: 1,
          pageSize: Math.min(limit, 500),
          sortField: 'TriggeringTime',
          orderType: 1,
        };
      } else if (source === 'hikdevice') {
        const device = asString(a.hdDevice);
        if (!device) {
          return { report: { source, status: 'skipped', tool: meta.tool, count: 0, reason: 'hdDevice is required' }, events: [] };
        }
        callArgs = { device, budgetMs: hdBudgetMs, maxParts: 100 };
      }

      // The capture window is the child's own budget: give it room to finish
      // and answer, otherwise the router aborts the call before the stream ends.
      const callTimeout =
        source === 'hikpartnerpro'
          ? Math.max(timeoutMs, 35_000)
          : source === 'hikdevice'
            ? Math.max(timeoutMs, hdBudgetMs + 2000)
            : timeoutMs;
      const response = await deps.call(source, meta.tool, callArgs, callTimeout);
      const rawList = extractEventList(response);
      let normalized = rawList.slice(0, limit).map((raw) => normalizeEvent(source, raw));
      if (source === 'hikcentral' && normalized.length > 0) {
        // One camera/device lookup per poll gives every alarm a name, serial
        // and area without changing the SQLite schema.
        const eventMeta = await loadHikCentralEventMeta(deps, Math.min(callTimeout, 10_000));
        normalized = normalized.map((event) => enrichHikCentralEvent(event, eventMeta));
      }
      return {
        report: { source, status: 'ok', tool: meta.tool, count: normalized.length },
        events: normalized,
      };
    } catch (e) {
      return {
        report: { source, status: 'error', tool: meta.tool, count: 0, error: String((e as Error)?.message ?? e) },
        events: [],
      };
    }
  };

  const settled = await Promise.all(sources.map(runOne));
  const { fresh, duplicates } = storeEvents(settled.flatMap((result) => result.events));
  const outputEvents = includeRaw ? fresh : fresh.map(({ raw: _raw, ...event }) => event);
  return {
    polledAt: now.toISOString(),
    sources: settled.map((r) => r.report),
    newEvents: fresh.length,
    duplicates,
    events: outputEvents,
    history: eventHistoryInfo(),
    note: 'Cada fuente se drena por separado; status "error" o "skipped" no invalida los eventos de las demas. El historial se guarda en SQLite local (HIKMCP_EVENT_DB) y sobrevive al reinicio.',
  };
}

function rowToEvent(row: Record<string, unknown>, includeRaw: boolean): BusEvent {
  const event: BusEvent = {
    eventId: String(row.event_id),
    source: String(row.source) as EventSource,
    sourceEventId: String(row.source_event_id),
    type: String(row.type),
    severity: String(row.severity),
    deviceSerial: row.device_serial === null ? null : String(row.device_serial),
    areaId: row.area_id === null ? null : String(row.area_id),
    cameraId: row.camera_id === null ? null : String(row.camera_id),
    channel: row.channel === null ? null : String(row.channel),
    startTime: row.start_time === null ? null : String(row.start_time),
    title: row.title === null ? null : String(row.title),
  };
  if (includeRaw && typeof row.raw === 'string') {
    try { event.raw = JSON.parse(row.raw); } catch { event.raw = row.raw; }
  }
  return event;
}

export function runEvRecent(args: unknown): Record<string, unknown> {
  const a = isRecord(args) ? args : {};
  const limit = asInt(a.limit, 50, 1, 500);
  const includeRaw = asBool(a.includeRaw, false);
  const source = asString(a.source);
  if (source && !SOURCE_NAMES.includes(source as EventSource)) throw new Error(`unknown event source: ${source}`);
  const sinceRaw = asString(a.since);
  const since = sinceRaw ? new Date(sinceRaw).getTime() : null;
  if (since !== null && Number.isNaN(since)) throw new Error(`invalid since: ${sinceRaw}`);
  const deviceSerial = asString(a.deviceSerial)?.toLowerCase() ?? null;
  const severity = asString(a.severity)?.toLowerCase() ?? null;
  const type = asString(a.type)?.toLowerCase() ?? null;
  const query = asString(a.query);
  if (query && query.length > 200) throw new Error('query is too long (max 200)');
  const queryTokens = query ? query.toLowerCase().split(/\s+/).filter(Boolean) : null;

  const store = getDb();
  if (store) {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (source) { where.push('events.source = ?'); params.push(source); }
    if (deviceSerial) { where.push('lower(events.device_serial) = ?'); params.push(deviceSerial); }
    if (severity) { where.push('lower(events.severity) = ?'); params.push(severity); }
    if (type) { where.push('lower(events.type) LIKE ?'); params.push(`%${type}%`); }
    if (since !== null) { where.push('events.start_ms >= ?'); params.push(since); }
    const join = query ? 'JOIN events_fts ON events_fts.rowid = events.rowid' : '';
    if (query) { where.push('events_fts MATCH ?'); params.push(ftsQuery(query)); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = store.prepare(`SELECT COUNT(*) AS total FROM events ${join} ${whereSql}`)
      .get(...params) as unknown as { total: number };
    const rows = store.prepare(`
      SELECT events.event_id, events.source, events.source_event_id, events.type, events.severity,
             events.device_serial, events.area_id, events.camera_id, events.channel,
             events.start_time, events.title, events.raw
      FROM events ${join} ${whereSql}
      ORDER BY events.start_ms DESC, events.received_at DESC
      LIMIT ?
    `).all(...params, limit) as unknown as Array<Record<string, unknown>>;
    return {
      total: Number(totalRow.total),
      count: rows.length,
      ...(query ? { query } : {}),
      events: rows.map((row) => rowToEvent(row, includeRaw)),
      history: eventHistoryInfo(),
      note: 'Historial persistente en SQLite con indice FTS5 (HIKMCP_EVENT_DB). Los filtros estructurados se aplican antes del texto. Si no hay eventos, ejecuta ev_poll primero.',
    };
  }

  const matches = memoryHistory.filter((event) => {
    if (source && event.source !== source) return false;
    if (deviceSerial && (event.deviceSerial ?? '').toLowerCase() !== deviceSerial) return false;
    if (severity && event.severity.toLowerCase() !== severity) return false;
    if (type && !event.type.toLowerCase().includes(type)) return false;
    if (queryTokens) {
      const haystack = [event.title, event.type, event.deviceSerial].filter(Boolean).join(' ').toLowerCase();
      if (!queryTokens.every((token) => haystack.includes(token))) return false;
    }
    if (since !== null) {
      if (!event.startTime) return false;
      const at = new Date(event.startTime).getTime();
      if (Number.isNaN(at) || at < since) return false;
    }
    return true;
  });

  const selected = matches.slice(-limit).reverse();
  return {
    total: matches.length,
    count: selected.length,
    ...(query ? { query } : {}),
    events: includeRaw ? selected : selected.map(({ raw: _raw, ...event }) => event),
    history: eventHistoryInfo(),
    note: 'SQLite no esta disponible: historial en memoria del proceso, busqueda FTS5 aproximada. Si no hay eventos, ejecuta ev_poll primero.',
  };
}

// ---------------------------------------------------------------------------
// Incidentes: agrupan eventos del mismo sujeto y familia dentro de una ventana.
// Un evento suelto no es un incidente; varias detecciones del mismo equipo en
// pocos minutos si lo son. Se calcula al ingerir, no al consultar.
// ---------------------------------------------------------------------------

const SEVERITY_RANK: Record<string, number> = {
  unknown: 0, info: 1, low: 2, medium: 3, high: 4, critical: 5,
};

const TYPE_GROUP_RULES: Array<[RegExp, string]> = [
  [/motion|vmd|fielddetect|movimiento/i, 'motion'],
  [/intrusion|regionentrance|regionexiting|linecrossing|perimeter|10103|131588|131585|131586|131587/i, 'intrusion'],
  [/videoloss|video_loss|131329/i, 'videoloss'],
  [/tamper|shelteralarm|131330/i, 'tamper'],
  [/door|access|swipe|card/i, 'access'],
  [/alarm|alarma/i, 'alarm'],
];

const GROUP_ALIASES: Record<string, string[]> = {
  motion: ['motion', 'vmd', 'movimiento', 'fielddetection'],
  intrusion: ['intrusion', 'intruso', 'regionentrance', 'linecrossing'],
  videoloss: ['video loss', 'videoloss', 'perdida de video'],
  tamper: ['tamper', 'sabotaje'],
  access: ['access', 'acceso', 'door'],
  alarm: ['alarm', 'alarma'],
};

function normalizedText(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

const GROUP_LABELS: Record<string, string> = {
  motion: 'Movimiento',
  intrusion: 'Intrusión',
  videoloss: 'Pérdida de vídeo',
  tamper: 'Sabotaje',
  access: 'Acceso',
  alarm: 'Alarma',
};

function incidentWindowSeconds(): number {
  return asInt(process.env.HIKMCP_INCIDENT_WINDOW_SECONDS, 300, 30, 86_400);
}

function incidentCloseMinutes(): number {
  return asInt(process.env.HIKMCP_INCIDENT_CLOSE_MINUTES, 30, 1, 10_080);
}

export function incidentTypeGroup(type: string): string {
  const value = (type ?? '').toLowerCase();
  for (const [pattern, group] of TYPE_GROUP_RULES) {
    if (pattern.test(value)) return group;
  }
  return value || 'unknown';
}

function severityRank(severity: string | null | undefined): number {
  return SEVERITY_RANK[(severity ?? 'unknown').toLowerCase()] ?? 0;
}

function maxSeverity(left: string | null | undefined, right: string | null | undefined): string {
  return severityRank(right) > severityRank(left) ? String(right).toLowerCase() : String(left ?? 'unknown').toLowerCase();
}

function eventTimeMs(event: BusEvent): number {
  const parsed = event.startTime ? new Date(event.startTime).getTime() : Number.NaN;
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

function linkIncidents(store: DatabaseSync, events: BusEvent[]): void {
  if (events.length === 0) return;
  const windowMs = incidentWindowSeconds() * 1000;
  const find = store.prepare(`
    SELECT id, severity, sources FROM incidents
    WHERE incident_key = ? AND last_ms >= ?
    ORDER BY last_ms DESC LIMIT 1
  `);
  const bump = store.prepare(`
    UPDATE incidents
    SET last_at = ?, last_ms = ?, event_count = event_count + 1, severity = ?, sources = ?,
        title = COALESCE(title, ?)
    WHERE id = ?
  `);
  const create = store.prepare(`
    INSERT INTO incidents (
      id, incident_key, title, severity, started_at, start_ms, last_at, last_ms,
      event_count, sources, device_serial, area_id, camera_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const attach = store.prepare('INSERT OR IGNORE INTO incident_events (incident_id, event_id, at_ms) VALUES (?, ?, ?)');

  const ordered = [...events].sort((a, b) => eventTimeMs(a) - eventTimeMs(b));
  for (const event of ordered) {
    const at = eventTimeMs(event);
    const atIso = new Date(at).toISOString();
    const group = incidentTypeGroup(event.type);
    const subject = event.deviceSerial ?? event.cameraId ?? event.areaId ?? 'global';
    const key = `${subject}|${group}`;
    const row = find.get(key, at - windowMs) as unknown as
      | { id: string; severity: string; sources: string | null }
      | undefined;
    if (row) {
      const sources = new Set(String(row.sources ?? '').split(',').filter(Boolean));
      sources.add(event.source);
      bump.run(atIso, at, maxSeverity(row.severity, event.severity), [...sources].join(','), event.title ?? null, row.id);
      attach.run(row.id, event.eventId, at);
    } else {
      const id = `inc_${createHash('sha1').update(`${key}|${event.eventId}`).digest('hex').slice(0, 16)}`;
      const label = GROUP_LABELS[group] ?? 'Evento';
      const base = event.title?.trim();
      // Algunas fuentes ya traen el tipo como prefijo ("Intrusion - camara").
      const prefixed = base
        ? [label, ...(GROUP_ALIASES[group] ?? [])].some(
          (alias) => normalizedText(base).startsWith(normalizedText(alias)),
        )
        : false;
      const title = !base ? label : prefixed ? base : `${label} - ${base}`;
      create.run(
        id, key, title, (event.severity ?? 'unknown').toLowerCase(), atIso, at, atIso, at,
        1, event.source, event.deviceSerial, event.areaId, event.cameraId,
      );
      attach.run(id, event.eventId, at);
    }
  }
}

function pruneIncidents(store: DatabaseSync): void {
  const cutoff = Date.now() - retentionDays() * 86_400_000;
  store.prepare('DELETE FROM incidents WHERE last_ms < ?').run(cutoff);
  store.prepare('DELETE FROM incident_events WHERE incident_id NOT IN (SELECT id FROM incidents)').run();
}

interface IncidentRow {
  id: string;
  incident_key: string;
  title: string | null;
  severity: string;
  started_at: string | null;
  start_ms: number;
  last_at: string | null;
  last_ms: number;
  event_count: number;
  sources: string | null;
  device_serial: string | null;
  area_id: string | null;
  camera_id: string | null;
}

function incidentStatus(row: IncidentRow, now = Date.now()): 'open' | 'closed' {
  return now - Number(row.last_ms) > incidentCloseMinutes() * 60_000 ? 'closed' : 'open';
}

function toIncident(row: IncidentRow): Record<string, unknown> {
  const lastMs = Number(row.last_ms);
  const startMs = Number(row.start_ms);
  return {
    id: row.id,
    key: row.incident_key,
    title: row.title,
    severity: row.severity,
    status: incidentStatus(row),
    startedAt: row.started_at,
    lastAt: row.last_at,
    durationSeconds: Math.max(0, Math.round((lastMs - startMs) / 1000)),
    eventCount: Number(row.event_count),
    sources: String(row.sources ?? '').split(',').filter(Boolean),
    deviceSerial: row.device_serial,
    areaId: row.area_id,
    cameraId: row.camera_id,
  };
}

export const evIncidentsTool = {
  name: 'ev_incidents',
  description: 'ev_incidents (bus de eventos) — incidentes agrupados a partir del historial SQLite: mismo sujeto (serial/camara/area) y misma familia de evento dentro de una ventana (HIKMCP_INCIDENT_WINDOW_SECONDS, 300 s por defecto). Devuelve severidad maxima, duracion, numero de eventos y fuentes. Un incidente se marca cerrado si no recibe eventos en HIKMCP_INCIDENT_CLOSE_MINUTES (30 min).',
  inputSchema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['open', 'closed', 'all'], default: 'open' },
      severity: { type: 'string', description: 'Severidad minima: low, medium, high o critical.' },
      deviceSerial: { type: 'string' },
      since: { type: 'string', description: 'Solo incidentes con ultimo evento >= esta fecha ISO 8601.' },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 20 },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
} as const;

export const evIncidentTool = {
  name: 'ev_incident',
  description: 'ev_incident (bus de eventos) — detalle de un incidente por id: metadatos (severidad, estado, duracion, fuentes) y la lista de eventos que lo componen, en orden cronologico.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      includeRaw: { type: 'boolean', default: false },
    },
    required: ['id'],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
} as const;

export function runEvIncidents(args: unknown): Record<string, unknown> {
  const a = isRecord(args) ? args : {};
  const status = (asString(a.status) ?? 'open').toLowerCase();
  if (!['open', 'closed', 'all'].includes(status)) {
    throw new Error('status must be one of open, closed, all');
  }
  const minSeverity = (asString(a.severity) ?? 'unknown').toLowerCase();
  const deviceSerial = asString(a.deviceSerial)?.toLowerCase() ?? null;
  const since = parseTime(a.since, '');
  const sinceMs = since ? new Date(since).getTime() : null;
  const limit = asInt(a.limit, 20, 1, 200);

  const store = getDb();
  if (!store) throw new Error('SQLite event history is unavailable');
  pruneIncidents(store);

  const rows = store.prepare('SELECT * FROM incidents ORDER BY last_ms DESC LIMIT ?')
    .all(1000) as unknown as IncidentRow[];
  const now = Date.now();
  const minRank = severityRank(minSeverity);
  const selected = rows
    .filter((row) => {
      if (status !== 'all' && incidentStatus(row, now) !== status) return false;
      if (severityRank(row.severity) < minRank) return false;
      if (deviceSerial && (row.device_serial ?? '').toLowerCase() !== deviceSerial) return false;
      if (sinceMs !== null && Number(row.last_ms) < sinceMs) return false;
      return true;
    })
    .slice(0, limit)
    .map(toIncident);

  return {
    total: selected.length,
    count: selected.length,
    incidents: selected,
    note: 'Agrupacion determinista por sujeto + familia de evento y ventana temporal. Se calcula al ingerir eventos; no usa modelos ni heuristicas opacas.',
  };
}

export function runEvIncident(args: unknown): Record<string, unknown> {
  const a = isRecord(args) ? args : {};
  const id = asString(a.id);
  if (!id) throw new Error('id is required');
  const includeRaw = asBool(a.includeRaw, false);
  const store = getDb();
  if (!store) throw new Error('SQLite event history is unavailable');
  const row = store.prepare('SELECT * FROM incidents WHERE id = ?').get(id) as unknown as IncidentRow | undefined;
  if (!row) throw new Error(`incident ${id} not found`);
  const rows = store.prepare(`
    SELECT events.* FROM incident_events
    JOIN events ON events.event_id = incident_events.event_id
    WHERE incident_events.incident_id = ?
    ORDER BY incident_events.at_ms ASC
  `).all(id) as unknown as Array<Record<string, unknown>>;
  return {
    incident: toIncident(row),
    events: rows.map((event) => rowToEvent(event, includeRaw)),
    note: 'Eventos en orden cronologico. Los eventos crudos solo se incluyen con includeRaw=true.',
  };
}
