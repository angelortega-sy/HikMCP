#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createDeviceProfileLoader, loadEnvFile, redact, VERSION, type DeviceProfile } from '@hikmcp/shared';
import { TOOL_DEFS, eventStreamBody, eventSubscribeBody, healthBody, httpHostSetBody, httpHostTestBody, httpHostsBody, knowledgeBody, netCheckBody, rebootBody, runTool, smartBody, visibleTools } from './tools.js';

// MCP clients spawn us with their own environment, which usually lacks operator
// secrets. Fall back to a .env file; real process env always wins.
const envLoad = loadEnvFile(process.env, process.cwd(), process.env.HIKDEVICE_ENV_FILE);
if (envLoad.file) console.error(`hikdevice-mcp: config .env loaded from ${envLoad.file} (${envLoad.loaded.length} vars, values hidden)`);

// One secret file per device (HIKDEVICE_SECRET_DIR, default ./secrets): a leak
// exposes one device, not the fleet. load() re-reads only when a file changes,
// so rotating host/user/password takes effect on the next call, no restart.
const loader = createDeviceProfileLoader(process.env);
// Boot must reach tools/list with zero operator secrets (clients and CI spawn
// us unconfigured). runTool already resolves the loader per call with hot
// reload, so calls fail naming the missing vars until config appears. A CONFIG
// error here is expected and swallowed; anything else still fails fast.
let profiles: DeviceProfile[] = [];
try {
  profiles = loader.load();
} catch (e) {
  if ((e as { code?: string })?.code !== 'CONFIG') throw e;
  console.error('hikdevice-mcp unconfigured (no HIKDEVICE_HOST/USER/PASS, profiles or secret files): serving the full catalog, calls fail naming the missing vars until config is provided.');
}
console.error(`hikdevice-mcp: ${loader.describe()}`);
if (profiles.length > 1) console.error(`hikdevice-mcp devices: ${profiles.map((p) => p.name).join(', ')}`);

const server = new McpServer({ name: 'hikdevice-mcp', version: VERSION });
// `device` selects a named profile (alias only, never credentials). With a
// single device it is accepted and ignored (default).
const dev = { device: z.string().optional() };
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>, description?: string) =>
  server.tool(name, description ?? `${name} (Hikvision device / ISAPI)`, shape, async (args) => {
    profiles = loader.load();
    return { content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, loader)), null, 2) }] };
  });
// Offline manual search needs no device, so it must not resolve a profile:
// registering it through `wrap` would make it fail alongside the device tools
// on an unconfigured install, which defeats its purpose.
const wrapLocal = (name: string, description: string, shape: Record<string, z.ZodTypeAny>) =>
  server.tool(name, description, shape, async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, loader)), null, 2) }],
  }));

// Unconfigured boot serves the whole catalog (call-time loader + call-time
// READONLY refusal in runTool keep the posture exact once config appears).
const visible = new Set(profiles.length ? visibleTools(profiles[0]) : TOOL_DEFS.map((t) => t.name));
if (visible.has('hd_device_info')) wrap('hd_device_info', { ...dev });
if (visible.has('hd_system_info')) wrap('hd_system_info', { ...dev });
if (visible.has('hd_storage_checks')) wrap('hd_storage_checks', { ...dev });
if (visible.has('hd_input_channels')) wrap('hd_input_channels', { ...dev });
if (visible.has('hd_channel_status')) wrap('hd_channel_status', { ...dev });
if (visible.has('hd_network_interfaces')) wrap('hd_network_interfaces', { ...dev });
if (visible.has('hd_net_check')) wrap('hd_net_check', { ...netCheckBody.shape, ...dev });
if (visible.has('hd_knowledge_search')) wrapLocal('hd_knowledge_search', 'hd_knowledge_search (Hikvision device / ISAPI) — offline lexical search over the local ISAPI manual corpus (.knowledge/raw). No device, no credentials. Answers error codes, endpoint names and enums from the official guide.', knowledgeBody.shape);
if (visible.has('hd_storage_mounts')) wrap('hd_storage_mounts', { ...dev });
if (visible.has('hd_record_tracks')) wrap('hd_record_tracks', { ...dev });
if (visible.has('hd_event_capabilities')) wrap('hd_event_capabilities', { ...dev });
if (visible.has('hd_event_stream')) wrap('hd_event_stream', { ...eventStreamBody.shape, ...dev });
if (visible.has('hd_event_http_hosts')) wrap('hd_event_http_hosts', { ...httpHostsBody.shape, ...dev }, 'hd_event_http_hosts (Hikvision device / ISAPI) — Read the recorder\'s "Listening Mode" hosts: the HTTP servers the device pushes alarms to by itself. Read-only. Each host is labelled configured or empty, because an empty slot is not an error and a bare `url: ""` reads like a broken one. Push needs a machine the DEVICE can reach (LAN/VPN, never 127.0.0.1); for polling alarms without that, use hd_event_stream.');
if (visible.has('hd_event_http_test')) wrap('hd_event_http_test', { ...httpHostTestBody.shape, ...dev }, 'hd_event_http_test (Hikvision device / ISAPI) — Ask the recorder to send one test notification to the listening host it is configured with. Changes no device state and is the only end-to-end proof that push works: run the receiver (pnpm listen-events) first, then call this and watch it arrive. A PUT that returned 200 proves nothing about reachability; this does.');
if (visible.has('hd_site_health')) wrap('hd_site_health', { ...healthBody.shape, ...dev });
if (visible.has('hd_event_subscribe')) wrap('hd_event_subscribe', { ...eventSubscribeBody.shape, ...dev });
if (visible.has('hd_event_http_set')) wrap('hd_event_http_set', { ...httpHostSetBody.shape, ...dev }, 'hd_event_http_set (Hikvision device / ISAPI) — WRITE: point the recorder at an HTTP server (Listening Mode) so it pushes alarms instead of being polled. Give exactly one of ipAddress or host, plus port. Replaces the recorder\'s whole list of listening hosts, so it needs confirmed:true and runs as dry_run (prints the exact body) by default. The address must be reachable FROM the device, so never 127.0.0.1: start the receiver with pnpm listen-events, then verify with hd_event_http_test.');
if (visible.has('hd_smart_test')) wrap('hd_smart_test', { ...smartBody.shape, ...dev });
if (visible.has('hd_reboot')) wrap('hd_reboot', { ...rebootBody.shape, ...dev });

if (profiles.length && profiles[0].readOnly) console.error(`hikdevice-mcp in READONLY mode: ${TOOL_DEFS.filter((t) => t.write).map((t) => t.name).join(', ')} disabled.`);

export { TOOL_DEFS };

await server.connect(new StdioServerTransport());
