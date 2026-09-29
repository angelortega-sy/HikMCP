#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readConfig, redact } from '@hikmcp/shared';
import { runTool } from './tools.js';

const cfg = readConfig(process.env);
const server = new McpServer({ name: 'hikcentral-mcp', version: '0.1.0' });
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>) =>
  server.tool(name, `${name} (HikCentral)`, shape, async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, cfg)), null, 2) }],
  }));

wrap('hc_version', {});
wrap('hc_camera_list', { pageNo: z.number().default(1), pageSize: z.number().max(500).default(100) });
wrap('hc_preview_urls', { cameraIds: z.array(z.string()).min(1) });
wrap('hc_preset_list', { cameraId: z.string() });
wrap('hc_snapshot', { cameraId: z.string() });
wrap('hc_ptz_control', { cameraId: z.string(), action: z.enum(['up','down','left','right','zoomIn','zoomOut','stop']), speed: z.number().min(1).max(100).default(50), confirmed: z.boolean(), dry_run: z.boolean().default(false) });

await server.connect(new StdioServerTransport());
