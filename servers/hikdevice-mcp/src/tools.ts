import { z } from 'zod';
import { auditLog, isapiGet, isapiPut, resolveDeviceProfile, type DeviceConfig, type DeviceProfile } from '@hikmcp/shared';

// ISAPI (Hikvision's native REST API on the device itself) is a different API
// from the HikCentral artemis gateway, and it is deliberately a different MCP
// server: different auth (HTTP Digest, not HMAC), different blast radius (a
// device-level user can wipe disks, reconfigure the network or reboot), and
// a different network position (the NVR, not the management platform).
//
// Single source of truth for what this server exposes. `write:true` tools
// change device state and require confirmed:true + dry_run; with
// HIKDEVICE_READONLY=1 they are not registered at all.
export const TOOL_DEFS = [
  { name: 'hd_device_info', write: false },
  { name: 'hd_system_info', write: false },
  { name: 'hd_storage_checks', write: false },
  { name: 'hd_input_channels', write: false },
  { name: 'hd_network_interfaces', write: false },
  { name: 'hd_reboot', write: true },
] as const;

export type ToolName = (typeof TOOL_DEFS)[number]['name'];
export const WRITE_TOOL_NAMES = TOOL_DEFS.filter((t) => t.write).map((t) => t.name);

export function visibleTools(cfg: DeviceConfig): ToolName[] {
  const names = TOOL_DEFS.map((t) => t.name);
  return (cfg.readOnly ? names.filter((n) => !(WRITE_TOOL_NAMES as readonly string[]).includes(n)) : names) as ToolName[];
}

// ISAPI takes no body for these. Kept as a zod object so the MCP layer
// validates input before anything is sent to the device.
export const infoBody = z.object({});

export const rebootBody = z.object({
  confirmed: z.boolean(),
  dry_run: z.boolean().default(false),
});

export async function runTool(name: string, args: Record<string, unknown>, cfg: DeviceConfig | DeviceProfile[]): Promise<unknown> {
  const start = Date.now();
  try {
    const target = Array.isArray(cfg) ? resolveDeviceProfile(cfg, args.device as string | undefined) : { ...cfg, name: 'default' };
    if (target.readOnly && (WRITE_TOOL_NAMES as readonly string[]).includes(name)) {
      throw new Error(`Refused: server runs with HIKDEVICE_READONLY=1, write tool '${name}' is disabled.`);
    }
    const data = await runInner(name, args, target);
    auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
    return data;
  } catch (e) {
    auditLog({ tool: name, ok: false, ms: Date.now() - start, args, error: (e as Error).message });
    throw e;
  }
}

async function runInner(name: string, args: Record<string, unknown>, cfg: DeviceConfig): Promise<unknown> {
  switch (name) {
    // Model, serial, firmware, MAC, boot time. The only endpoint whose
    // existence was verified live before credentials were available (it answers
    // the 401 Digest challenge).
    case 'hd_device_info': {
      infoBody.parse(args);
      return isapiGet(cfg, '/System/deviceInfo');
    }
    // Uptime, CPU and memory load: the health numbers HikCentral's OpenAPI
    // does not expose.
    case 'hd_system_info': {
      infoBody.parse(args);
      return isapiGet(cfg, '/System/SystemInfo');
    }
    // The reason this server exists. /ISAPI/Storage/checks reports per-disk
    // capacity, free space and health, which the OpenAPI gateway cannot do for
    // a locally-attached NVR disk (recordServerList only covers centralised
    // record servers). Integrators can finally alert on "NVR at 90% full".
    case 'hd_storage_checks': {
      infoBody.parse(args);
      return isapiGet(cfg, '/Storage/checks');
    }
    // The device's own view of its cameras: channel id, online status, and the
    // protocol in use. Complements hc_camera_list (platform view) rather than
    // replacing it: the two disagree often, and the difference is diagnostic.
    case 'hd_input_channels': {
      infoBody.parse(args);
      return isapiGet(cfg, '/ContentMgmt/InputProxy/channels');
    }
    case 'hd_network_interfaces': {
      infoBody.parse(args);
      return isapiGet(cfg, '/System/Network/interfaces');
    }
    // Destructive enough to interrupt a site: gated twice (readonly flag +
    // confirmed), and dry_run prints exactly what would be sent.
    case 'hd_reboot': {
      const p = rebootBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. This reboots the recorder and interrupts all live video and recording.');
      if (p.dry_run) return { dry_run: true, path: '/System/reboot', method: 'PUT' };
      return isapiPut(cfg, '/System/reboot', {});
    }
    default: {
      const known = TOOL_DEFS.map((t) => t.name);
      throw new Error(`Unknown tool: ${name}. Available: ${known.join(', ')}`);
    }
  }
}
