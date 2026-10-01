import { z } from 'zod';
import { auditLog, HppError, fetchPage, searchManuals, type HppClient } from '@hikmcp/shared';
import { pollEvents } from './events.js';

export interface RunToolDeps { client: HppClient | null; }

export const cameraListBody = z.object({ deviceSerial: z.string().min(1) });
export const deviceBody = z.object({ deviceSerial: z.string().min(1) });

// Registering a device in the partner cloud is a real write against the account:
// the pair (serial, validate code) comes from the label on the unit itself, and
// the device lands in one site. Limits (1-9 / 1-18 / 1-48) are the ones the
// OpenAPI guide states for device/add, so a bad length stops here with a clear
// message instead of costing a cloud round-trip.
export const deviceAddBody = z.object({
  siteId: z.string().min(1).max(48),
  deviceSerial: z.string().min(1).max(9),
  validateCode: z.string().min(1).max(18),
  confirmed: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});

// Offline lexical search over the local HPP manual corpus (.knowledge/raw,
// built by scripts/extract-manuals.py). No cloud call, no credentials, scoped
// to the HPP docs so the agent gets HPP answers (error codes, endpoints).
export const knowledgeBody = z.object({
  query: z.string().min(2).max(300),
  topK: z.number().int().min(1).max(20).default(5),
});

export async function runTool(name: string, args: Record<string, unknown>, deps: RunToolDeps): Promise<unknown> {
  const start = Date.now();
  try {
    // Knowledge search answers from the local corpus, not the cloud: it must
    // work with zero credentials, so it never needs a client.
    if (name === 'hpp_knowledge_search') {
      const p = knowledgeBody.parse(args);
      const data = searchManuals(p.query, { docPrefix: 'HikPartnerPro', topK: p.topK });
      auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
      return data;
    }
    if (!deps.client) throw new HppError('AUTH', 'HPP client not configured (set HPP_APP_KEY and HPP_APP_SECRET).');
    const data = await runInner(name, args, deps.client);
    auditLog({ tool: name, ok: true, ms: Date.now() - start, args });
    return data;
  } catch (e) {
    auditLog({ tool: name, ok: false, ms: Date.now() - start, args, error: (e as Error).message });
    throw e;
  }
}

async function runInner(name: string, args: Record<string, unknown>, client: HppClient): Promise<unknown> {
  switch (name) {
    case 'hpp_whoami': {
      // ensureAuth, not currentAuth: this is the first tool anyone calls, so it
      // must be the one that goes and gets a token instead of complaining.
      const a = await client.ensureAuth();
      // Key names matter: redact() masks ANY key containing 'token', so a
      // `token_valid_ms` here would reach the agent as ***. A remaining
      // validity is not a secret; `validity_*` keeps it visible. Days included
      // because "6.8 days left" is what an operator asks, not millis.
      const validityMs = Math.max(0, a.expireTime - Date.now());
      return { areaDomain: a.areaDomain, validity_ms: validityMs, validity_days: Math.round(validityMs / 8640000) / 10 };
    }
    case 'hpp_site_list':
      return fetchPage(client, '/v1/site/search', { pageNo: args.pageNo ?? 1, pageSize: args.pageSize });
    case 'hpp_device_list':
      return fetchPage(client, '/v1/device/list', {
        pageNo: args.pageNo ?? 1,
        pageSize: args.pageSize,
        ...(args.siteID ? { siteID: args.siteID } : {}),
        ...(args.onlineOnly ? { onlineOnly: true } : {}),
      });
    case 'hpp_camera_list': {
      const { deviceSerial } = cameraListBody.parse(args);
      const data = await client.hppPost('/v1/device/camera/list', { deviceSerial, pageNo: args.pageNo ?? 1, pageSize: args.pageSize ?? 50 });
      // Live contract: this endpoint returns a FLAT ARRAY, not { rows, total }.
      if (!Array.isArray(data)) {
        throw new HppError('BAD_SHAPE', 'HPP device/camera/list did not return an array; the endpoint contract may have changed.');
      }
      return { total_channels: data.length, subscribed: data.length, cameras: data };
    }
    case 'hpp_device_info': {
      const { deviceSerial } = deviceBody.parse(args);
      return client.hppPost('/v1/device/info', { deviceSerial });
    }
    case 'hpp_upgrade_state': {
      const { deviceSerial } = deviceBody.parse(args);
      const info = await client.hppPost('/v1/device/upgrade/state', { deviceSerial }) as Record<string, unknown> | null;
      return {
        deviceSerial,
        upgradeState: info?.upgradeState ?? 'unknown',
        upgradeProgress: info?.upgradeProgress ?? 0,
        latestVersion: info?.latestVersion ?? null,
      };
    }
    case 'hpp_device_add': {
      const p = deviceAddBody.parse(args);
      const path = '/v2/device/add';
      // The guide calls this field `siteId` (not `siteID` like the list
      // endpoints) and wraps the unit in `deviceList`, because the endpoint
      // was designed to take several at once.
      const body = { siteId: p.siteId, deviceList: [{ deviceSerial: p.deviceSerial, validateCode: p.validateCode }] };
      if (!p.confirmed) {
        throw new Error(
          'Refused: retry with confirmed:true after explicit user approval. This registers a device in the partner cloud account.',
        );
      }
      if (p.dry_run) {
        return {
          dry_run: true,
          path,
          method: 'POST',
          body,
          note: 'Nothing was sent. The validate code is the one printed on the device label; dry_run is the safe way to check the shape first.',
        };
      }
      // The result is split by outcome, so report both halves instead of only
      // the happy one: addFailedList carries the reason a unit was rejected.
      const data = await client.hppPost(path, body) as Record<string, unknown> | null;
      const added = Array.isArray(data?.addSuccessList) ? data.addSuccessList : [];
      const failed = Array.isArray(data?.addFailedList) ? data.addFailedList : [];
      return {
        siteId: p.siteId,
        added,
        failed,
        added_count: added.length,
        failed_count: failed.length,
        // Never echo validateCode back: it is a per-device secret.
        note: failed.length ? 'The cloud rejected some devices; see failed[] for the reason.' : 'Registered in the cloud account.',
      };
    }
    case 'hpp_events_poll':
      return pollEvents(client);
    case 'hpp_alarm_picture': {
      const { deviceSerial, channelNo } = z.object({ deviceSerial: z.string().min(1), channelNo: z.number().int().min(1) }).parse(args);
      const data = await client.hppPost('/v1/alarm/pictureurl', { deviceSerial, channelNo }) as Record<string, unknown> | null;
      return {
        deviceSerial,
        channelNo,
        picture_url: data?.url ?? data?.pictureUrl ?? null,
        // Live truth: subscribed devices on this account encrypt alarm stills.
        is_encrypted: data?.isEncrypt === 1 || data?.isEncrypted === true,
        note: 'Las fotos de alarma pueden venir cifradas (isEncrypt). Esta tool devuelve la URL, no una imagen.',
      };
    }
    default: throw new Error(`Unknown tool: ${name}`);
  }
}
