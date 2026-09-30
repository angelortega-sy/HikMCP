import { z } from 'zod';
import { auditLog, HcError, isapiGet, isapiPut, isapiStream, resolveDeviceProfile, type DeviceConfig, type DeviceProfile, type DeviceProfileLoader } from '@hikmcp/shared';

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
  { name: 'hd_channel_status', write: false },
  { name: 'hd_network_interfaces', write: false },
  { name: 'hd_storage_mounts', write: false },
  { name: 'hd_record_tracks', write: false },
  { name: 'hd_event_capabilities', write: false },
  { name: 'hd_event_stream', write: false },
  { name: 'hd_event_subscribe', write: true },
  { name: 'hd_smart_test', write: true },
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

export const hddBody = z.object({ hddId: z.coerce.number().int().min(0) });

// Chapter 12 Arming Mode. The stream is long-lived, so the caller always sets a
// budget: the tool aborts and returns whatever arrived inside that window.
// Bounds are ceilings on purpose — an MCP call must not hang the client.
export const eventStreamBody = z.object({
  budgetMs: z.number().int().min(500).max(30_000).default(5000),
  maxParts: z.number().int().min(1).max(100).default(20),
});

export const eventSubscribeBody = z.object({
  eventTypes: z.array(z.string().min(1)).min(1).max(64),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(true),
});

// ISAPI chapter 11: /ContentMgmt/Storage/hdd/<ID>/SMARTTest/{start,status}.
// Starting a self-test spins a disk up hard, so it is a write with the same
// double gate as reboot.
export const smartBody = z.object({
  hddId: z.coerce.number().int().min(0),
  action: z.enum(['status', 'start']).default('status'),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

/**
 * Accepts the loader so credentials hot-reload per call: a rotated secret file
 * is picked up by the next tool call without restarting the MCP client.
 */
export async function runTool(name: string, args: Record<string, unknown>, source: DeviceConfig | DeviceProfile[] | DeviceProfileLoader): Promise<unknown> {
  const start = Date.now();
  try {
    const profiles = 'load' in source ? source.load() : source;
    const target = Array.isArray(profiles) ? resolveDeviceProfile(profiles, args.device as string | undefined) : { ...profiles, name: 'default' };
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
      // Verified live on V4.90.310: this path answers 403 even for an admin
      // account, while /System/deviceInfo works. Fall back so the tool returns
      // the runtime facts instead of failing outright.
      infoBody.parse(args);
      try {
        return await isapiGet(cfg, '/System/SystemInfo');
      } catch (e) {
        if ((e as HcError).code !== 'FORBIDDEN') throw e;
        const [info, time] = await Promise.all([
          isapiGet(cfg, '/System/deviceInfo'),
          isapiGet(cfg, '/System/time').catch(() => null),
        ]);
        return { _fallback: 'SystemInfo is 403 on this firmware; composed from other endpoints.', deviceInfo: info, ...(time ? { time } : {}) };
      }
    }
    // The reason this server exists. Chapter 11 of the official ISAPI guide
    // ("Intelligent Security API (General Application) Developer Guide") puts
    // per-disk capacity, free space and health under /ContentMgmt/Storage/*.
    // The gateway's OpenAPI cannot do this for a locally-attached NVR disk
    // (recordServerList only covers centralised record servers), so integrators
    // could not alert on "NVR at 90% full". Verified live on V4.90.310.
    //
    // Careful: /ISAPI/Storage/checks (no ContentMgmt) is NOT the documented
    // path and answers 403 for an admin account on this firmware. Do not
    // "fix" this back to that URL.
    case 'hd_storage_checks': {
      infoBody.parse(args);
      // capacity/freeSpace arrive in MB. Keep them as reported but also expose
      // the derived GB so the agent does not have to guess the unit.
      const disks = (await isapiGet(cfg, '/ContentMgmt/Storage/hdd')) as
        { hdd?: Record<string, unknown> | Record<string, unknown>[] } | null;
      const list = disks?.hdd == null ? [] : Array.isArray(disks.hdd) ? disks.hdd : [disks.hdd];
      if (!list.length) {
        throw new HcError('BAD_BODY', 'Device reported no HDD entries. Confirm the unit actually has a disk installed and is not diskless/RAID-only.');
      }
      return {
        disks: list.map((d) => {
          const mb = (k: string): number | undefined => (typeof d[k] === 'number' ? (d[k] as number) : undefined);
          const cap = mb('capacity');
          const free = mb('freeSpace');
          return {
            ...d,
            ...(cap !== undefined ? { capacityMB: cap, capacityGB: Math.round(cap / 1024) } : {}),
            ...(free !== undefined ? { freeMB: free, freeGB: Math.round(free / 1024) } : {}),
            ...(cap !== undefined && free !== undefined
              ? { usedPercent: Math.round(((cap - free) / cap) * 100) }
              : {}),
          };
        }),
        total: list.length,
      };
    }
    // The device's own view of its cameras: channel id, online status, and the
    // protocol in use. Complements hc_camera_list (platform view) rather than
    // replacing it: the two disagree often, and the difference is diagnostic.
    case 'hd_input_channels': {
      // The real IP, management port, model and serial of every attached camera.
      // HikCentral's OpenAPI does not expose these: it only reports the logical
      // camera index, all of them sharing the recorder's own index code.
      infoBody.parse(args);
      return isapiGet(cfg, '/ContentMgmt/InputProxy/channels');
    }
    case 'hd_channel_status': {
      // `online` lives here, not in /channels (verified live). Also carries
      // chanDetectResult and SecurityStatus.
      infoBody.parse(args);
      return isapiGet(cfg, '/ContentMgmt/InputProxy/channels/status');
    }
    case 'hd_network_interfaces': {
      infoBody.parse(args);
      return isapiGet(cfg, '/System/Network/interfaces');
    }
    // Where recordings live: storage mounts and record paths. This is the piece
    // that answers "is the NVR actually writing video, and where".
    case 'hd_storage_mounts': {
      infoBody.parse(args);
      return isapiGet(cfg, '/ContentMgmt/record/storageMounts');
    }
    // Record tracks (chunks/paths used for continuous + event recording).
    case 'hd_record_tracks': {
      infoBody.parse(args);
      return isapiGet(cfg, '/ContentMgmt/record/tracks?format=json');
    }
    // ISAPI chapter 12, "Receive Alarm/Event in Arming Mode": the platform asks
    // the device for the alarm stream with a plain GET and the device answers
    // with a never-ending multipart stream. That is what makes LAN integrations
    // viable: the device is polled, so the integrator never has to expose a
    // public endpoint (unlike the gateway's eventDest, which is push).
    case 'hd_event_capabilities': {
      infoBody.parse(args);
      return isapiGet(cfg, '/Event/notification/subscribeEventCap');
    }
    case 'hd_event_stream': {
      // Read-only: this is a subscription/GET, it does not reconfigure the
      // device. The budget is a hard cap so the tool always returns.
      const p = eventStreamBody.parse(args);
      const res = await isapiStream(cfg, '/Event/notification/alertStream', {
        budgetMs: p.budgetMs,
        maxParts: p.maxParts,
      });
      const events = res.parts.filter((x) => x.xml !== undefined).map((x) => x.xml);
      return {
        events,
        returned: events.length,
        parts: res.parts.length,
        elapsedMs: res.elapsedMs,
        // The stream has no natural end, so "truncated" is the expected result
        // and must not be read as an error.
        truncated: res.truncated,
        hint: 'Arming Mode is a poll: this tool reads a short window. For continuous monitoring run it on an interval.',
      };
    }
    // Configuring which event types the device pushes/serves changes device
    // state, so subscribe and unsubscribe are writes with the double gate.
    case 'hd_event_subscribe': {
      const p = eventSubscribeBody.parse(args);
      const path = '/Event/notification/subscribeEvent';
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Subscribing changes how the device reports alarms.');
      if (p.dry_run) return { dry_run: true, path, method: 'PUT', body: { eventList: { event: p.eventTypes.map((type) => ({ type })) } } };
      return isapiPut(cfg, path, { eventList: { event: p.eventTypes.map((type) => ({ type })) } });
    }
    // ISAPI chapter 11 disk health. `start` is a write (destructive to
    // performance) so it needs the double gate, same as reboot.
    case 'hd_smart_test': {
      const p = smartBody.parse(args);
      const path = `/ContentMgmt/Storage/hdd/${p.hddId}/SMARTTest/${p.action}`;
      if (p.action === 'start') {
        if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval. Starting a SMART self-test spins the disk at full speed and degrades recording on that disk while it runs.');
        if (p.dry_run) return { dry_run: true, path, method: 'PUT' };
        return isapiPut(cfg, path, {});
      }
      return isapiGet(cfg, path);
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
