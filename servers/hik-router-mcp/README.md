# hik-router-mcp

The **umbrella MCP** for the Hikvision stack. It starts the API servers
(`hikcentral`, `hikdevice`, `hikpartnerpro`) and — when configured — the UI
server (`hikui`, Python/Playwright), merges their catalogs, and routes each
call to the server that owns the tool name.

It is a **multiplexer with eight local tools**: `hik_knowledge_search` (one
offline search over the whole corpus), `hik_doctor` (one diagnosis across every
loaded child) and the event bus (`ev_sources`, `ev_poll`, `ev_recent`,
`ev_incidents`, `ev_incident`, `ev_webhook`). Install
just this one and the client sees the whole product (`hc_*` + `hd_*` + `hpp_*`
+ `hkc_*` + `ev_*` + `hik_*`), instead of having to wire each server by hand.

## Event bus

The children expose events in four different shapes: Hik-Connect and
HikPartner Pro have MQ queues, HikCentral has a historical search, and ISAPI has
a bounded Arming-Mode capture. The router fans out over them and normalizes
everything into one envelope:

```json
{"eventId":"hikconnect:e1","source":"hikconnect","sourceEventId":"e1",
 "type":"VMD","severity":"high","deviceSerial":"GR7399999","areaId":"...",
 "cameraId":null,"channel":"2","startTime":"2026-10-30T19:10:33Z",
 "title":"Intrusion"}
```

- `ev_sources` — loaded sources, the child tool behind each one, and history state.
- `ev_poll` — drains Hik-Connect and HikPartner Pro by default; HikCentral
  (`hcEventTypes` + `hcSrcType`) and HikDevice (`hdDevice`) are opt-in. Each
  source reports `ok`/`skipped`/`error`/`not_loaded` independently. HikCentral
  events are enriched with camera id/name, area and device serial from the
  gateway camera/device catalog; a metadata failure leaves the raw event intact.
- `ev_recent` — filters the persistent SQLite history (`.cache/events/events.db`,
  overridable with `HIKMCP_EVENT_DB`) by source, `since`, `deviceSerial`,
  `severity` and `type`. `query` adds FTS5 full-text search over title, type and
  device serial, combined with the structured filters.
- `ev_incidents` — groups stored events into incidents: same subject (device
  serial, else camera, else area) and same event family within
  `HIKMCP_INCIDENT_WINDOW_SECONDS` (300 s). Returns the highest severity, duration,
  event count and sources. An incident is reported `closed` after
  `HIKMCP_INCIDENT_CLOSE_MINUTES` (30) without new events. Grouping is computed on
  ingest, not on read.
- `ev_incident` — one incident by `id`, with its events in chronological order.
- `ev_webhook` — `status`/`start`/`stop` for a local HTTP callback receiver.
  `POST /webhooks/:source` accepts a single event or a batch and stores it in
  the same SQLite/FTS5 history. It binds `127.0.0.1:8787` by default; a
  non-loopback bind requires `HIKMCP_WEBHOOK_TOKEN` or an HMAC signature
  (`HIKMCP_WEBHOOK_SECRET`, headers `x-hikmcp-timestamp` and
  `x-hikmcp-signature: sha256=<hex>` over `<timestamp>.<raw body>`). Per-IP rate
  limit `HIKMCP_WEBHOOK_RATE_LIMIT` (120/min, `0` disables) and batch cap
  `HIKMCP_WEBHOOK_MAX_EVENTS` (500). Auto-start with `HIKMCP_WEBHOOK_PORT`
  (+ optional `HIKMCP_WEBHOOK_HOST`). Put it behind an HTTPS reverse proxy when
  the platform needs a public callback URL.

The event queues are consumed and ACKed when polled. Severity is only
normalized when the source sends one; otherwise it stays `unknown`.

History is SQLite (WAL), not a vector database: events are structured
time-series data. Retention defaults to 30 days
(`HIKMCP_EVENT_RETENTION_DAYS`) and 100,000 rows (`HIKMCP_EVENT_MAX_ROWS`).
A vector layer, when it arrives, belongs on enriched incidents for similarity
search, not on every raw event.

## Why
HikMCP (Node, the Artemis/ISAPI API path) and Hikui-mcp (Python, the web-UI
playwright path) used to be two disconnected pieces. The router is the single
entry point that decides **API-first → UI-fallback** by ownership order.

## Run
```
node servers/hik-router-mcp/dist/index.js
```
Build first: `pnpm -r --if-present build` (the router spawns the other servers'
`dist/`).

## Configuration (all optional)
| env | meaning |
|---|---|
| `HIKROUTER_CHILDREN` | full override: JSON array of `{key,command,args,cwd,env,envelope}` |
| `HIKROUTER_INCLUDE` / `HIKROUTER_EXCLUDE` | comma-separated child keys to keep / drop |
| `HIKROUTER_HIKUI_PYTHON` | path to the Hikui venv python — **enables** the Python child |
| `HIKROUTER_HIKUI_SERVER` | path to `servers/hikui/server.py` |
| `HIKROUTER_HIKUI_CWD` | cwd for the Python child (default: dir of server.py) |
| `HIKROUTER_CONNECT_TIMEOUT_MS` | per-child connect timeout (default 30000) |

With no env at all, the three Node children start from the repo layout. The
Python child is **opt-in** (it needs a venv), so a clean clone works without it.

Example enabling everything:
```
HIKROUTER_HIKUI_PYTHON=C:\path\to\Hikui-mcp\backend\venv\Scripts\python.exe
HIKROUTER_HIKUI_SERVER=C:\path\to\Hikui-mcp\servers\hikui\server.py
```

## Behaviour
- Children start in parallel; one that fails is reported on **stderr** and
  simply contributes no tools (a broken optional piece never takes the umbrella
  down).
- Ownership order (API-first): `hikcentral` → `hikdevice` → `hikpartnerpro` →
  `hikui`. Tool names are globally unique, so routing is a name lookup.
- The Python `hikui` Artemis envelope (`{code,msg,data}`) is normalized to the
  unified contract (`docs/archive/CONTRATO-TOOLS.md`); the backend Python is unchanged.
- stdout stays clean (it is the JSON-RPC channel); all logs go to stderr.
