# hik-router-mcp

The **umbrella MCP** for the Hikvision stack. It starts the API servers
(`hikcentral`, `hikdevice`, `hikpartnerpro`) and — when configured — the UI
server (`hikui`, Python/Playwright), merges their catalogs, and routes each
call to the server that owns the tool name.

It is a **pure multiplexer**: it adds no tools of its own. Install just this
one and the client sees the whole product (`hc_*` + `hd_*` + `hpp_*` + `hik_*`
+ `hik_*`), instead of having to wire each server by hand.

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
  unified contract (`docs/CONTRATO-TOOLS.md`); the backend Python is unchanged.
- stdout stays clean (it is the JSON-RPC channel); all logs go to stderr.
