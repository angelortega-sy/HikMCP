#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadEnvFile, readDeviceProfiles, redact } from '@hikmcp/shared';
import { TOOL_DEFS, rebootBody, runTool, visibleTools } from './tools.js';

// MCP clients spawn us with their own environment, which usually lacks operator
// secrets. Fall back to a .env file; real process env always wins.
const envLoad = loadEnvFile(process.env, process.cwd(), process.env.HIKDEVICE_ENV_FILE);
if (envLoad.file) console.error(`hikdevice-mcp: config .env loaded from ${envLoad.file} (${envLoad.loaded.length} vars, values hidden)`);

const profiles = readDeviceProfiles(process.env);
const cfg = profiles[0];

const server = new McpServer({ name: 'hikdevice-mcp', version: '0.1.0' });
// `device` selects a named profile from HIKDEVICE_PROFILES (alias only, never
// credentials). With a single device it is accepted and ignored (default).
const dev = { device: z.string().optional() };
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>) =>
  server.tool(name, `${name} (Hikvision device / ISAPI)`, shape, async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, profiles)), null, 2) }],
  }));

const visible = new Set(visibleTools(cfg));
if (visible.has('hd_device_info')) wrap('hd_device_info', { ...dev });
if (visible.has('hd_system_info')) wrap('hd_system_info', { ...dev });
if (visible.has('hd_storage_checks')) wrap('hd_storage_checks', { ...dev });
if (visible.has('hd_input_channels')) wrap('hd_input_channels', { ...dev });
if (visible.has('hd_network_interfaces')) wrap('hd_network_interfaces', { ...dev });
if (visible.has('hd_reboot')) wrap('hd_reboot', { ...rebootBody.shape, ...dev });

if (profiles.length > 1) console.error(`hikdevice-mcp devices: ${profiles.map((p) => p.name).join(', ')}`);
if (cfg.readOnly) console.error(`hikdevice-mcp in READONLY mode: ${TOOL_DEFS.filter((t) => t.write).map((t) => t.name).join(', ')} disabled.`);

export { TOOL_DEFS };

await server.connect(new StdioServerTransport());
