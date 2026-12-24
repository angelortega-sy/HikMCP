#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { z } from 'zod';
import { VERSION, envFlag, loadEnvFile, loadProductEnv, readBbConfig, redact, toolAnnotations, type BbConfig } from '@hikmcp/shared';
import {
  TOOL_DEFS,
  alarmsBody,
  bbCallBody,
  doctorBody,
  healthBody,
  inventoryBody,
  platformMapBody,
  runTool,
  systemBody,
} from './tools.js';
import { writeBody } from './write.js';
import { tourBody } from './tour.js';

// Same env strategy as hikcentral-mcp: MCP clients spawn us with their own
// environment, which usually lacks operator secrets, so the root .env and the
// product secrets file fill what is missing and the real process env always wins.
const envLoad = loadEnvFile(process.env, process.cwd(), process.env.HIKCENTRAL_ENV_FILE);
if (envLoad.file) console.error(`hikcentral-admin-mcp: config .env loaded from ${envLoad.file} (${envLoad.loaded.length} vars, values hidden)`);
const productLoad = loadProductEnv(process.env, 'hikcentral', process.cwd());
if (productLoad?.file) console.error(`hikcentral-admin-mcp: product secrets loaded from ${productLoad.file} (${productLoad.loaded.length} vars, values hidden)`);

const configured = Boolean(process.env.HIKCENTRAL_WEB_USER && process.env.HIKCENTRAL_WEB_PASS);
if (!configured) {
  console.error('hikcentral-admin-mcp unconfigured (no HIKCENTRAL_WEB_USER/HIKCENTRAL_WEB_PASS): serving the full catalog, calls fail naming the missing vars until env is provided.');
}

// Private-CA portals: Node only reads NODE_EXTRA_CA_CERTS at process boot, so a
// declared CA that never reaches Node fails later as a TLS error that looks like
// a network problem. Fail fast when we would otherwise serve broken calls.
const caFile = process.env.HIKCENTRAL_CA_FILE;
if (configured && caFile) {
  if (!existsSync(caFile)) {
    console.error(`HIKCENTRAL_CA_FILE points to a missing file: ${caFile}`);
    process.exit(1);
  }
  if (!process.env.NODE_EXTRA_CA_CERTS) {
    console.error('HIKCENTRAL_CA_FILE is set but NODE_EXTRA_CA_CERTS is empty: TLS verification will fail. Set NODE_EXTRA_CA_CERTS to the same PEM file in the MCP client env.');
    process.exit(1);
  }
}

// Config resolves per call, so a .env written after the client started works
// without restarting anything (same contract as the other servers).
const resolveCfg = (): BbConfig => readBbConfig(process.env);

const server = new McpServer({ name: 'hikcentral-admin-mcp', version: VERSION });

// Annotations come from TOOL_DEFS so they cannot drift: the seven read tools
// are write:false (the umbrella's write policy lets them through under
// HIKROUTER_READONLY=1) and hca_write is write:true, so the same policy holds
// it back unless it is explicitly allowed.
const annFor = (name: string) => {
  const def = TOOL_DEFS.find((t) => t.name === name);
  return toolAnnotations(name, { write: def?.write });
};

const ctx = { env: process.env, cfg: resolveCfg };

const wrap = (name: string, shape: Record<string, z.ZodTypeAny>) =>
  server.tool(
    name,
    TOOL_DEFS.find((t) => t.name === name)?.description ?? `${name} (HikCentral administration, read-only)`,
    shape,
    annFor(name),
    async (args) => ({
      content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args as Record<string, unknown>, ctx)), null, 2) }],
    }),
  );

// hca_doctor must answer on an unconfigured install (that is exactly when it is
// needed), so it never resolves credentials.
const wrapLocal = (name: string, shape: Record<string, z.ZodTypeAny>) =>
  server.tool(
    name,
    TOOL_DEFS.find((t) => t.name === name)?.description ?? name,
    shape,
    annFor(name),
    async (args) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            redact(await runTool(name, args as Record<string, unknown>, { env: process.env, cfg: () => readBbConfig(process.env) })),
            null,
            2,
          ),
        },
      ],
    }),
  );

wrap('hca_platform_map', platformMapBody.shape);
wrap('hca_alarms', alarmsBody.shape);
wrap('hca_inventory', inventoryBody.shape);
wrap('hca_health', healthBody.shape);
wrap('hca_system', systemBody.shape);
wrap('hca_bb_call', bbCallBody.shape);
wrapLocal('hca_doctor', doctorBody.shape);
wrap('hca_tour', tourBody.shape);

// The write tool is opt-out: HIKCENTRAL_ADMIN_READONLY=1 unregisters it (same
// convention as the other servers), so the umbrella cannot even see it.
if (envFlag(process.env.HIKCENTRAL_ADMIN_READONLY)) {
  console.error('hikcentral-admin-mcp: HIKCENTRAL_ADMIN_READONLY=1, hca_write not registered (read-only install).');
} else {
  wrap('hca_write', writeBody.shape);
}

export { TOOL_DEFS };

await server.connect(new StdioServerTransport());
