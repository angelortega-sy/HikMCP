// Child-server management for the router: which MCP servers to spawn, how, and
// what each one serves. The router is a pure multiplexer — it adds no tools of
// its own; it starts every child over stdio, merges their catalogs, and routes
// each call to the child that owns the tool name.
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Prompt, Resource, ResourceTemplate, Tool } from '@modelcontextprotocol/sdk/types.js';
import { VERSION } from '@hikmcp/shared';

export interface ChildSpec {
  key: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /**
   * True for the Python `hikui` server: its Artemis results arrive in the raw
   * {code,msg,data} envelope, which the router normalizes (see normalize.ts).
   */
  envelope?: boolean;
}

export interface Child {
  key: string;
  client: Client;
  tools: Tool[];
  prompts: Prompt[];
  resources: Resource[];
  templates: ResourceTemplate[];
  envelope: boolean;
}

const CONNECT_TIMEOUT_MS = Number(process.env.HIKROUTER_CONNECT_TIMEOUT_MS ?? 30000);

// Children inherit the router's environment so they read the same .env /
// secrets/ / backend/.env. `env` on a spec only adds/overrides.
function inheritedEnv(extra?: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) base[k] = v;
  return { ...base, ...extra };
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

// Optional-RPC helper: a child that does not implement prompts/resources is
// legal in MCP, so a list/read error there is "none", not a failure.
async function optional<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

/**
 * Resolve which children to spawn. Order matters: it is the tool-ownership
 * priority order (API-first: hikcentral → hikcentral-admin → hikdevice →
 * hikpartnerpro → hikconnect → hikui).
 *
 * - HIKROUTER_CHILDREN: full override, a JSON array of ChildSpec.
 * - HIKROUTER_INCLUDE / HIKROUTER_EXCLUDE: comma-separated keys to keep/drop.
 * - HIKROUTER_HIKUI_PYTHON: enables the Python child (opt-in, needs a venv
 *   python); HIKROUTER_HIKUI_SERVER points at its server.py.
 * The Node children are always available (paths relative to the repo),
 * so a clean clone works with no env at all.
 */
export function resolveChildSpecs(root: string): ChildSpec[] {
  const raw = process.env.HIKROUTER_CHILDREN;
  if (raw && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) return parsed as ChildSpec[];
      console.error('hik-router-mcp: HIKROUTER_CHILDREN is not a non-empty JSON array; using defaults.');
    } catch (e) {
      console.error(`hik-router-mcp: HIKROUTER_CHILDREN is invalid JSON (${(e as Error).message}); using defaults.`);
    }
  }

  const specs: ChildSpec[] = [
    { key: 'hikcentral', command: process.execPath, args: [join(root, 'servers', 'hikcentral-mcp', 'dist', 'index.js')], cwd: root },
    // HikCentral's internal (Bumblebee) API, read-only by construction: it is a
    // different blast radius and a different credential (a web account, not an
    // app key), so it stays a separate child. Exclude it with
    // HIKROUTER_EXCLUDE=hikcentral-admin if the 7 extra tools are not wanted.
    { key: 'hikcentral-admin', command: process.execPath, args: [join(root, 'servers', 'hikcentral-admin-mcp', 'dist', 'index.js')], cwd: root },
    { key: 'hikdevice', command: process.execPath, args: [join(root, 'servers', 'hikdevice-mcp', 'dist', 'index.js')], cwd: root },
    { key: 'hikpartnerpro', command: process.execPath, args: [join(root, 'servers', 'hikpartnerpro-mcp', 'dist', 'index.js')], cwd: root },
    { key: 'hikconnect', command: process.execPath, args: [join(root, 'servers', 'hikconnect-mcp', 'dist', 'index.js')], cwd: root },
  ];

  const py = process.env.HIKROUTER_HIKUI_PYTHON;
  if (py) {
    const srv = process.env.HIKROUTER_HIKUI_SERVER;
    if (!srv) {
      console.error('hik-router-mcp: HIKROUTER_HIKUI_PYTHON is set but HIKROUTER_HIKUI_SERVER is missing; skipping the hikui child.');
    } else {
      specs.push({ key: 'hikui', command: py, args: [srv], cwd: process.env.HIKROUTER_HIKUI_CWD ?? dirname(srv), envelope: true });
    }
  }

  const include = (process.env.HIKROUTER_INCLUDE ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const exclude = new Set((process.env.HIKROUTER_EXCLUDE ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  let out = specs.filter((s) => !exclude.has(s.key));
  if (include.length) out = out.filter((s) => include.includes(s.key));
  return out;
}

export async function connectChild(spec: ChildSpec): Promise<Child> {
  const transport = new StdioClientTransport({
    command: spec.command,
    args: spec.args,
    cwd: spec.cwd,
    env: inheritedEnv(spec.env),
    stderr: 'inherit',
  });
  const client = new Client({ name: `hik-router/${spec.key}`, version: VERSION }, { capabilities: {} });
  await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `connect ${spec.key}`);
  const tools = (await client.listTools({})).tools ?? [];
  const prompts = await optional(() => client.listPrompts({}).then((r) => r.prompts ?? []), [] as Prompt[]);
  const resources = await optional(() => client.listResources({}).then((r) => r.resources ?? []), [] as Resource[]);
  const templates = await optional(() => client.listResourceTemplates({}).then((r) => r.resourceTemplates ?? []), [] as ResourceTemplate[]);
  return { key: spec.key, client, tools, prompts, resources, templates, envelope: spec.envelope === true };
}
