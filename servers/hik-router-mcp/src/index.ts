#!/usr/bin/env node
// hik-router-mcp — the umbrella MCP for the Hikvision stack.
//
// Why it exists: HikMCP (3 Node servers, the API path) and Hikui-mcp (the
// Python/Playwright UI path) were two disconnected pieces. Installing only one
// left the user without half the product, and the model had to guess the jump
// between them. This router starts ALL of them, exposes every tool under one
// MCP endpoint, and decides nothing by magic: names are globally unique
// (hc_/hd_/hpp_/hikui_/hik_) so routing is a prefix lookup, and the ownership
// order is API-first (see children.resolveChildSpecs).
//
// It multiplexes the children and adds six tools of its own: hik_knowledge_search,
// a read-only search over the whole local corpus; hik_doctor, one diagnosis
// across every loaded child; and the event bus (ev_sources, ev_poll, ev_recent,
// ev_webhook), which fans out over the children's event tools, normalizes them
// into one envelope and can also receive HTTP callbacks. Every other tool still
// belongs to a child. Names stay globally unique (hc_/hd_/hpp_/ev_/hik_/hikui_).
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, GetPromptResult, ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';
import { listKnowledgeDocs, VERSION } from '@hikmcp/shared';
import { connectChild, resolveChildSpecs, type Child } from './children.js';
import { hikDoctorTool, runHikDoctor, callChildJson, defaultHealthDir } from './doctor.js';
import {
  evIncidentTool, evIncidentsTool, evPollTool, evRecentTool, evSourcesTool,
  runEvIncident, runEvIncidents, runEvPoll, runEvRecent, runEvSources,
} from './events.js';
import { hikKnowledgeTool, runHikKnowledgeSearch } from './knowledge.js';
import { evWebhookTool, runEvWebhook, setWebhookDeps, startWebhookFromEnv, stopWebhook } from './webhook.js';
import { normalizeHikuiResult } from './normalize.js';
import { WriteGuard, extractApproval, isWriteTool, loadWritePolicy, withApprovalSchema } from './policy.js';
import { profileAllows, resolveToolProfile } from './profile.js';
import { resolveHttpConfig, startMcpHttp, type HttpHandle } from './http.js';
import { OAuthServer, isExplicitHttpAuth, resolveOAuthConfig } from './oauth.js';

// dist/index.js -> servers/hik-router-mcp/dist -> repo root (three levels up).
// Also correct from src/ under tsx, so `pnpm dev` works the same.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const children: Child[] = [];
const toolOwner = new Map<string, Child>();
const promptOwner = new Map<string, Child>();
const resourceOwner = new Map<string, Child>();
// One gate for the whole stack. It sits in front of every child, so a
// misconfigured child cannot bypass HIKROUTER_READONLY or the policy preset.
const writePolicy = loadWritePolicy();
const writeGuard = new WriteGuard(writePolicy);
if (writePolicy.note) console.error(writePolicy.note);
// Boot-time, same as the write policy. A typo fails toward the smaller set.
const toolProfile = resolveToolProfile(process.env);
if (toolProfile.note) console.error(toolProfile.note);
let profileAnnounced = false;

// The router's own tools. They are not owned by a child, so ListTools and
// CallTool must reserve their names before child routing.
const LOCAL_TOOL_NAMES = new Set<string>([
  hikKnowledgeTool.name,
  hikDoctorTool.name,
  evSourcesTool.name,
  evPollTool.name,
  evRecentTool.name,
  evWebhookTool.name,
  evIncidentsTool.name,
  evIncidentTool.name,
]);

// Shared fan-out used by the event bus: one child call, JSON result, timeout.
const eventDeps = () => ({
  has: (key: string) => children.some((c) => c.key === key),
  call: (key: string, tool: string, callArgs: unknown, timeoutMs: number) => {
    const child = children.find((c) => c.key === key);
    if (!child) throw new Error(`child ${key} is not loaded`);
    return callChildJson(child, tool, callArgs, timeoutMs);
  },
});

// The router's own resource (not a child's): the unified knowledge corpus, so a
// client can discover which documents the offline RAG has indexed. `search`
// itself stays where it is (the *_knowledge_search tools of each API server).
const KNOWLEDGE_URI = 'hikmcp://knowledge';
const KNOWLEDGE_RESOURCE = {
  uri: KNOWLEDGE_URI,
  name: 'HikMCP knowledge index',
  description: 'Documents indexed for the offline knowledge search (PDFs + ingested docs), grouped by prefix.',
  mimeType: 'application/json',
} as const;

function profileBlockError(name: string): Record<string, unknown> {
  return {
    error: 'PROFILE_BLOCKED',
    message: `Blocked by HIKROUTER_PROFILE=${toolProfile.name}. ${name} is not in that profile.`,
    profile: toolProfile.name,
  };
}

// Start every child in parallel; a child that fails to start is reported on
// stderr and simply contributes no tools (lazy-config philosophy: a broken
// optional piece must not take the whole umbrella down).
const ready = (async () => {
  const specs = resolveChildSpecs(root);
  const settled = await Promise.allSettled(specs.map((s) => connectChild(s)));
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      const c = r.value;
      children.push(c);
      for (const t of c.tools) {
        if (toolOwner.has(t.name)) console.error(`hik-router-mcp: duplicate tool ${t.name} from ${c.key}; keeping the first owner`);
        else toolOwner.set(t.name, c);
      }
      for (const p of c.prompts) if (!promptOwner.has(p.name)) promptOwner.set(p.name, c);
      for (const res of c.resources) if (!resourceOwner.has(res.uri)) resourceOwner.set(res.uri, c);
      console.error(`hik-router-mcp: ${c.key} up (${c.tools.length} tools, ${c.prompts.length} prompts, ${c.resources.length} resources)`);
    } else {
      console.error(`hik-router-mcp: child ${specs[i].key} failed to start: ${(r.reason as Error)?.message ?? r.reason}`);
    }
  });
  console.error(`hik-router-mcp: ${children.length}/${specs.length} children up, ${toolOwner.size} tools exposed`);
  // Optional: a deployment can expose the callback listener without calling
  // ev_webhook first. Loopback + no token is still the default.
  await startWebhookFromEnv();
  // Hand the child caller to the callback listener (lazily: a push can arrive
  // long after boot) so HikCentral events get the same camera/area/device
  // enrichment as ev_poll. A lookup failure must never drop the event.
  setWebhookDeps(() => { try { return eventDeps(); } catch { return null; } });
})();

function createRouterServer(): Server {
const server = new Server(
  { name: 'hik-router-mcp', version: VERSION },
  { capabilities: { tools: {}, prompts: {}, resources: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  await ready;
  const localNames = LOCAL_TOOL_NAMES;
  const childTools = children.flatMap((c) => c.tools).filter((tool) => !localNames.has(tool.name));
  const all = [hikKnowledgeTool, hikDoctorTool, evSourcesTool, evPollTool, evRecentTool, evIncidentsTool, evIncidentTool, evWebhookTool, ...childTools];
  const listed = toolProfile.allow ? all.filter((tool) => toolProfile.allow!.has(tool.name)) : all;
  // Under `admin`, destructive tools advertise the approval object so the MCP
  // client can show and collect the confirmation. The router enforces it again.
  const tools = listed.map((tool) => withApprovalSchema(tool, writeGuard.needsApproval(tool)));
  if (toolProfile.allow && !profileAnnounced) {
    profileAnnounced = true;
    console.error(`hik-router-mcp: profile ${toolProfile.name} exposes ${tools.length} tools`);
  }
  return { tools };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  await ready;
  const { name, arguments: args } = req.params;

  // Resolve the tool metadata first: a denied write must be audited even when
  // the profile cut, not the write policy, is what blocked it.
  const meta = LOCAL_TOOL_NAMES.has(name)
    ? { name }
    : toolOwner.get(name)?.tools.find((t) => t.name === name);

  // The profile is a catalog cut, not a hint. A model that remembers a name
  // from a previous session must not reach a tool this process did not list.
  if (!profileAllows(toolProfile, name)) {
    if (meta && isWriteTool(meta)) {
      writeGuard.auditDenied(meta, `HIKROUTER_PROFILE=${toolProfile.name}`);
    }
    return {
      content: [{
        type: 'text',
        text: JSON.stringify(profileBlockError(name)),
      }],
      isError: true,
    };
  }

  // `approval` is router metadata, not a child argument. Pull it out before
  // the policy check so the child never sees an unknown field.
  const { args: callArgs, approval } = extractApproval(args);

  // The router's own gate. It applies to child tools too, before the call
  // leaves the process; a child that forgot its *_READONLY flag cannot bypass
  // it. Local tools are read-only and not in the child map.
  if (meta) {
    const decision = writeGuard.check(meta, approval);
    if (!decision.allowed) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            error: 'ROUTER_WRITE_BLOCKED',
            message: `Blocked by the router write policy: ${decision.reason}.`,
            reason: decision.reason,
            ...(decision.approval_required ? { approval_required: true } : {}),
          }),
        }],
        isError: true,
      };
    }
  }

  if (name === hikKnowledgeTool.name) {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await runHikKnowledgeSearch(callArgs)) }] };
    } catch (e) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'BAD_ARGS', message: String((e as Error)?.message ?? e) }) }],
        isError: true,
      };
    }
  }
  if (name === hikDoctorTool.name) {
    try {
      const deps = {
        has: (key: string) => children.some((c) => c.key === key),
        call: (key: string, tool: string, callArgs: unknown, timeoutMs: number) => {
          const child = children.find((c) => c.key === key);
          if (!child) throw new Error(`child ${key} is not loaded`);
          return callChildJson(child, tool, callArgs, timeoutMs);
        },
        healthDir: defaultHealthDir(root),
      };
      return { content: [{ type: 'text', text: JSON.stringify({ ...(await runHikDoctor(deps, callArgs)), policy: writeGuard.snapshot() }) }] };
    } catch (e) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'DOCTOR_FAILED', message: String((e as Error)?.message ?? e) }) }],
        isError: true,
      };
    }
  }
  if (name === evSourcesTool.name) {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(runEvSources(eventDeps())) }] };
    } catch (e) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'EVENTS_FAILED', message: String((e as Error)?.message ?? e) }) }],
        isError: true,
      };
    }
  }
  if (name === evPollTool.name) {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await runEvPoll(callArgs, eventDeps())) }] };
    } catch (e) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'BAD_ARGS', message: String((e as Error)?.message ?? e) }) }],
        isError: true,
      };
    }
  }
  if (name === evRecentTool.name) {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(runEvRecent(callArgs)) }] };
    } catch (e) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'BAD_ARGS', message: String((e as Error)?.message ?? e) }) }],
        isError: true,
      };
    }
  }
  if (name === evIncidentsTool.name) {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(runEvIncidents(callArgs)) }] };
    } catch (e) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'BAD_ARGS', message: String((e as Error)?.message ?? e) }) }],
        isError: true,
      };
    }
  }
  if (name === evIncidentTool.name) {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(runEvIncident(callArgs)) }] };
    } catch (e) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'BAD_ARGS', message: String((e as Error)?.message ?? e) }) }],
        isError: true,
      };
    }
  }
  if (name === evWebhookTool.name) {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await runEvWebhook(callArgs)) }] };
    } catch (e) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'BAD_ARGS', message: String((e as Error)?.message ?? e) }) }],
        isError: true,
      };
    }
  }
  const owner = toolOwner.get(name);
  if (!owner) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: 'UNKNOWN_TOOL', message: `No server in the router exposes ${name}.` }) }],
      isError: true,
    };
  }
  try {
    const res = (await owner.client.callTool({ name, arguments: callArgs as Record<string, unknown> })) as CallToolResult;
    return owner.envelope ? normalizeHikuiResult(res) : res;
  } catch (e) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: 'ROUTER_CALL_FAILED', message: String((e as Error)?.message ?? e) }) }],
      isError: true,
    };
  }
});

server.setRequestHandler(ListPromptsRequestSchema, async () => {
  await ready;
  if (toolProfile.name === 'knowledge') return { prompts: [] };
  return { prompts: children.flatMap((c) => c.prompts) };
});

server.setRequestHandler(GetPromptRequestSchema, async (req) => {
  await ready;
  if (toolProfile.name === 'knowledge') {
    throw new Error(JSON.stringify(profileBlockError(req.params.name)));
  }
  const owner = promptOwner.get(req.params.name);
  if (!owner) throw new Error(`Unknown prompt: ${req.params.name}`);
  return (await owner.client.getPrompt(req.params)) as GetPromptResult;
});

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  await ready;
  if (toolProfile.name === 'knowledge') return { resources: [KNOWLEDGE_RESOURCE] };
  return { resources: [KNOWLEDGE_RESOURCE, ...children.flatMap((c) => c.resources)] };
});

server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
  await ready;
  if (toolProfile.name === 'knowledge') return { resourceTemplates: [] };
  return { resourceTemplates: children.flatMap((c) => c.templates) };
});

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  await ready;
  if (req.params.uri === KNOWLEDGE_URI) {
    return {
      contents: [{ uri: KNOWLEDGE_URI, mimeType: 'application/json', text: JSON.stringify(listKnowledgeDocs(), null, 2) }],
    } as ReadResourceResult;
  }
  if (toolProfile.name === 'knowledge') {
    throw new Error(JSON.stringify(profileBlockError(req.params.uri)));
  }
  const owner = resourceOwner.get(req.params.uri);
  if (!owner) throw new Error(`Unknown resource: ${req.params.uri}`);
  return (await owner.client.readResource(req.params)) as ReadResourceResult;
});

return server;
}

const server = createRouterServer();

async function shutdown(): Promise<void> {
  if (httpHandle) await httpHandle.close().catch(() => undefined);
  await stopWebhook();
  await Promise.allSettled(children.map((c) => c.client.close()));
}

let httpHandle: HttpHandle | null = null;

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void shutdown().finally(() => process.exit(0));
  });
}

let httpConfig: ReturnType<typeof resolveHttpConfig>;
try {
  httpConfig = resolveHttpConfig();
} catch (e) {
  console.error(`hik-router-mcp: ${(e as Error).message}`);
  process.exit(1);
}

if (httpConfig.enabled) {
  // A remote connector cannot spawn stdio, so the umbrella itself speaks
  // Streamable HTTP. TLS and the public hostname are the reverse proxy's job.
  // HTTP without authentication is never implicit: the operator must set
  // HIKROUTER_AUTH=oauth (or the legacy HIKROUTER_OAUTH flag) or explicitly
  // opt out with HIKROUTER_AUTH=none.
  if (!isExplicitHttpAuth(process.env)) {
    console.error('hik-router-mcp: HIKROUTER_AUTH is not set; refusing to serve HTTP without authentication. Set HIKROUTER_AUTH=oauth (with HIKROUTER_OAUTH_PASSWORD and HIKROUTER_OAUTH_ISSUER) or, only for a local demo behind a tunnel, HIKROUTER_AUTH=none.');
    process.exit(1);
  }
  let oauth: OAuthServer | null = null;
  let oauthIssuer: string | null = null;
  try {
    const base = resolveOAuthConfig(process.env, httpConfig.path);
    const oauthConfig = base.enabled && !base.clientsFile
      ? { ...base, clientsFile: join(root, '.cache', 'oauth', 'clients.json') }
      : base;
    oauthIssuer = oauthConfig.issuer;
    oauth = oauthConfig.enabled ? new OAuthServer(oauthConfig) : null;
  } catch (e) {
    console.error(`hik-router-mcp: ${(e as Error).message}`);
    process.exit(1);
  }
  try {
    // The Host/Origin allowlists default to the OAuth issuer, which is only
    // known once the OAuth config above resolves. Re-resolve (pure) so the
    // public tunnel hostname is accepted without extra variables.
    httpConfig = resolveHttpConfig(process.env, process.argv.slice(2), oauthIssuer);
  } catch (e) {
    console.error(`hik-router-mcp: ${(e as Error).message}`);
    process.exit(1);
  }
  await ready;
  httpHandle = await startMcpHttp(createRouterServer, httpConfig, () => ({
    children: children.length,
    tools: toolOwner.size,
    readonly: writePolicy.readonly,
    profile: toolProfile.name,
  }), console.error, oauth);
  if (oauth) {
    console.error('hik-router-mcp: OAuth 2.1 enabled; tokens live in memory and die with this process.');
  } else {
    console.error('hik-router-mcp: HTTP mode running WITHOUT authentication (HIKROUTER_AUTH=none was set explicitly); use it only behind a tunnel and close the tunnel after the demo.');
  }
} else {
  await server.connect(new StdioServerTransport());
}
