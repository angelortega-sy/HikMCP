#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readConfig, redact } from '@hikmcp/shared';
import { TOOL_DEFS, formatSnapshot, runTool, visibleTools } from './tools.js';

const cfg = readConfig(process.env);

// Private-CA gateways: the CA bundle must be visible to Node at process boot,
// so it travels via NODE_EXTRA_CA_CERTS (set in the MCP client env). Fail fast
// here if the operator declared HIKCENTRAL_CA_FILE but forgot the wiring.
if (cfg.caFile) {
  if (!existsSync(cfg.caFile)) {
    console.error(`HIKCENTRAL_CA_FILE points to a missing file: ${cfg.caFile}`);
    process.exit(1);
  }
  if (!process.env.NODE_EXTRA_CA_CERTS) {
    console.error('HIKCENTRAL_CA_FILE is set but NODE_EXTRA_CA_CERTS is empty: TLS verification will fail. Set NODE_EXTRA_CA_CERTS to the same PEM file in the MCP client env.');
    process.exit(1);
  }
}

const server = new McpServer({ name: 'hikcentral-mcp', version: '0.1.0' });
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>) =>
  server.tool(name, `${name} (HikCentral)`, shape, async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, cfg)), null, 2) }],
  }));

const visible = new Set(visibleTools(cfg));
if (visible.has('hc_version')) wrap('hc_version', {});
if (visible.has('hc_camera_list')) wrap('hc_camera_list', { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(100) });
if (visible.has('hc_preview_urls')) wrap('hc_preview_urls', { cameraIds: z.array(z.string()).min(1).max(500) });
if (visible.has('hc_preset_list')) wrap('hc_preset_list', { cameraId: z.string() });
if (visible.has('hc_snapshot')) {
  server.tool('hc_snapshot', 'hc_snapshot (HikCentral)', { cameraId: z.string() }, async (args) =>
    formatSnapshot(await runTool('hc_snapshot', args, cfg)));
}
if (visible.has('hc_ptz_control')) wrap('hc_ptz_control', { cameraId: z.string(), direction: z.enum(['up', 'down', 'left', 'right', 'zoomIn', 'zoomOut']), stop: z.boolean().default(false), speed: z.number().int().min(20).max(60).default(40), confirmed: z.boolean(), dry_run: z.boolean().default(false) });

if (cfg.readOnly) console.error(`hikcentral-mcp in READONLY mode: ${TOOL_DEFS.filter((t) => t.write).map((t) => t.name).join(', ')} disabled.`);

export { TOOL_DEFS };

await server.connect(new StdioServerTransport());
