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
// It multiplexes the children and adds one tool of its own: hik_knowledge_search,
// a read-only search over the whole local corpus. Every other tool still
// belongs to a child. Names stay globally unique (hc_/hd_/hpp_/hik_/hikui_).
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
import { hikKnowledgeTool, runHikKnowledgeSearch } from './knowledge.js';
import { normalizeHikuiResult } from './normalize.js';

// dist/index.js -> servers/hik-router-mcp/dist -> repo root (three levels up).
// Also correct from src/ under tsx, so `pnpm dev` works the same.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const children: Child[] = [];
const toolOwner = new Map<string, Child>();
const promptOwner = new Map<string, Child>();
const resourceOwner = new Map<string, Child>();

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
})();

const server = new Server(
  { name: 'hik-router-mcp', version: VERSION },
  { capabilities: { tools: {}, prompts: {}, resources: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  await ready;
  const localNames = new Set<string>([hikKnowledgeTool.name]);
  const childTools = children.flatMap((c) => c.tools).filter((tool) => !localNames.has(tool.name));
  return { tools: [hikKnowledgeTool, ...childTools] };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  await ready;
  const { name, arguments: args } = req.params;
  if (name === hikKnowledgeTool.name) {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await runHikKnowledgeSearch(args)) }] };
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
    const res = (await owner.client.callTool({ name, arguments: args })) as CallToolResult;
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
  return { prompts: children.flatMap((c) => c.prompts) };
});

server.setRequestHandler(GetPromptRequestSchema, async (req) => {
  await ready;
  const owner = promptOwner.get(req.params.name);
  if (!owner) throw new Error(`Unknown prompt: ${req.params.name}`);
  return (await owner.client.getPrompt(req.params)) as GetPromptResult;
});

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  await ready;
  return { resources: [KNOWLEDGE_RESOURCE, ...children.flatMap((c) => c.resources)] };
});

server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
  await ready;
  return { resourceTemplates: children.flatMap((c) => c.templates) };
});

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  await ready;
  if (req.params.uri === KNOWLEDGE_URI) {
    return {
      contents: [{ uri: KNOWLEDGE_URI, mimeType: 'application/json', text: JSON.stringify(listKnowledgeDocs(), null, 2) }],
    } as ReadResourceResult;
  }
  const owner = resourceOwner.get(req.params.uri);
  if (!owner) throw new Error(`Unknown resource: ${req.params.uri}`);
  return (await owner.client.readResource(req.params)) as ReadResourceResult;
});

async function shutdown(): Promise<void> {
  await Promise.allSettled(children.map((c) => c.client.close()));
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void shutdown().finally(() => process.exit(0));
  });
}

await server.connect(new StdioServerTransport());
