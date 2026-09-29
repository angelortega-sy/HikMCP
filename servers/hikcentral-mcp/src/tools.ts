import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { auditLog, hcPost, hcPostPaged, resolveProfile, type HcConfig, type HcProfile } from '@hikmcp/shared';

// Single source of truth for what this server exposes. `write:true` tools move
// physical state (PTZ, doors, alarms...) and require confirmed:true + dry_run
// support; with HIKCENTRAL_READONLY=1 they are not registered at all.
export const TOOL_DEFS = [
  { name: 'hc_version', write: false },
  { name: 'hc_camera_list', write: false },
  { name: 'hc_preview_urls', write: false },
  { name: 'hc_preset_list', write: false },
  { name: 'hc_snapshot', write: false },
  { name: 'hc_door_list', write: false },
  { name: 'hc_ptz_control', write: true },
  { name: 'hc_door_control', write: true },
  { name: 'hc_alarm_trigger', write: true },
] as const;

export type ToolName = (typeof TOOL_DEFS)[number]['name'];

export const WRITE_TOOL_NAMES = TOOL_DEFS.filter((t) => t.write).map((t) => t.name);

export function visibleTools(cfg: HcConfig): ToolName[] {
  const names = TOOL_DEFS.map((t) => t.name);
  return ((cfg.readOnly ? names.filter((n) => !(WRITE_TOOL_NAMES as readonly string[]).includes(n)) : names)) as ToolName[];
}

export const previewUrlsBody = z.object({ cameraIds: z.array(z.string()).min(1).max(500) });

const DIRECTIONS = ['up', 'down', 'left', 'right', 'zoomIn', 'zoomOut'] as const;
const COMMANDS: Record<(typeof DIRECTIONS)[number], string> = {
  up: 'UP', down: 'DOWN', left: 'LEFT', right: 'RIGHT', zoomIn: 'ZOOM_IN', zoomOut: 'ZOOM_OUT',
};

export const ptzBody = z.object({
  cameraId: z.string(),
  direction: z.enum(DIRECTIONS),
  stop: z.boolean().default(false),
  speed: z.number().int().min(20).max(60).default(40),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(false),
});

// YAML /api/acs/v1/door/doControl: up to 10 doors per call.
// controlType: 0-remain open, 1-close, 2-open, 3-remain closed.
// controlDirection: 0-entry, 1-exit (regular doors: 0 only).
export const doorBody = z.object({
  doorIndexCodes: z.array(z.string()).min(1).max(10),
  controlType: z.number().int().min(0).max(3),
  controlDirection: z.number().int().min(0).max(1).default(0),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(false),
});

// YAML /api/eventService/v1/generalEventRule/triggerAlarm (minVersion V2.0.0).
// Fires a configured generic event rule: use for tests/drills, never silently.
export const alarmBody = z.object({
  ruleIndexCodes: z.string().min(1).max(32),
  description: z.string().min(1).max(128),
  alarmPriority: z.number().int().min(1).max(3),
  triggerPopupWindows: z.number().int().min(0).max(1).default(0),
  linkCameraList: z.array(z.object({ cameraIndexCode: z.string(), recordType: z.number().int().optional() })).default([]),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(false),
});

// Snapshot captures come back as data-uri JPEGs (YAML resDemo). Return them
// as MCP image blocks instead of JSON text so they don't blow up the context.
export function formatSnapshot(data: unknown): CallToolResult {
  if (typeof data === 'string') {
    const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(data.trim());
    if (m) return { content: [{ type: 'image', data: m[2], mimeType: `image/${m[1]}` }] };
  }
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export async function runTool(name: string, args: Record<string, unknown>, cfg: HcConfig | HcProfile[]): Promise<unknown> {
  const start = Date.now();
  try {
    const target = Array.isArray(cfg) ? resolveProfile(cfg, args.gateway as string | undefined) : { ...cfg, name: 'default' };
    if (target.readOnly && (WRITE_TOOL_NAMES as readonly string[]).includes(name)) {
      throw new Error(`Refused: server runs with HIKCENTRAL_READONLY=1, write tool '${name}' is disabled.`);
    }
    const data = await runInner(name, args, target);
    auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
    return data;
  } catch (e) {
    auditLog({ tool: name, ok: false, ms: Date.now() - start, args, error: (e as Error).message });
    throw e;
  }
}

async function runInner(name: string, args: Record<string, unknown>, cfg: HcConfig): Promise<unknown> {
  switch (name) {
    case 'hc_version': return hcPost(cfg, '/api/common/v1/version', {});
    case 'hc_camera_list': {
      const { pageNo = 1, pageSize = 100 } = args as { pageNo?: number; pageSize?: number };
      return hcPostPaged(cfg, '/api/resource/v1/cameras', { pageNo, pageSize });
    }
    case 'hc_preview_urls': {
      // YAML contract is single-camera per request: fan out client-side.
      const { cameraIds } = previewUrlsBody.parse(args);
      const out: unknown[] = [];
      for (const cameraIndexCode of cameraIds) {
        out.push(await hcPost(cfg, '/api/video/v1/cameras/previewURLs', { cameraIndexCode, streamType: 0, protocol: 'rtsp', transmode: 1 }));
      }
      return out;
    }
    case 'hc_preset_list': return hcPost(cfg, '/api/video/v1/presets/searches', { cameraIndexCode: args.cameraId });
    case 'hc_snapshot': return hcPost(cfg, '/api/video/v1/camera/capture', { cameraIndexCode: args.cameraId });
    case 'hc_ptz_control': {
      const p = ptzBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval.');
      const body = { cameraIndexCode: p.cameraId, command: COMMANDS[p.direction], action: p.stop ? 1 : 0, speed: p.speed };
      if (p.dry_run) return { dry_run: true, path: '/api/video/v1/ptzs/controlling', body };
      return hcPost(cfg, '/api/video/v1/ptzs/controlling', body);
    }
    case 'hc_door_list': {
      const { pageNo = 1, pageSize = 100 } = args as { pageNo?: number; pageSize?: number };
      return hcPostPaged(cfg, '/api/resource/v1/acsDoor/acsDoorList', { pageNo, pageSize });
    }
    case 'hc_door_control': {
      const p = doorBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval.');
      const body = { doorIndexCodes: p.doorIndexCodes, controlType: p.controlType, controlDirection: p.controlDirection };
      if (p.dry_run) return { dry_run: true, path: '/api/acs/v1/door/doControl', body };
      return hcPost(cfg, '/api/acs/v1/door/doControl', body);
    }
    case 'hc_alarm_trigger': {
      const p = alarmBody.parse(args);
      if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval.');
      const body = {
        generalEventRuleIndexCodes: p.ruleIndexCodes,
        description: p.description,
        alarmPriority: p.alarmPriority,
        triggerPopupWindows: p.triggerPopupWindows,
        ...(p.linkCameraList.length ? { linkCameraList: p.linkCameraList } : {}),
      };
      if (p.dry_run) return { dry_run: true, path: '/api/eventService/v1/generalEventRule/triggerAlarm', body };
      return hcPost(cfg, '/api/eventService/v1/generalEventRule/triggerAlarm', body);
    }
    default: throw new Error(`Unknown tool: ${name}`);
  }
}
