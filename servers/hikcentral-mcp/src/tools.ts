import { z } from 'zod';
import { hcPost, hcPostPaged, redact, type HcConfig } from '@hikmcp/shared';

export const previewUrlsBody = z.object({ cameraIds: z.array(z.string()).min(1).max(500) });

export async function runTool(name: string, args: Record<string, unknown>, _cfg: HcConfig | '*'): Promise<unknown> {
  const cfg = _cfg as HcConfig; // '*' only used in tests with mocked client
  switch (name) {
    case 'hc_version': return hcPost(cfg, '/api/common/v1/version', {});
    case 'hc_camera_list': {
      const { pageNo = 1, pageSize = 100 } = args as { pageNo?: number; pageSize?: number };
      return hcPostPaged(cfg, '/api/resource/v1/cameras', { pageNo, pageSize });
    }
    case 'hc_preview_urls': {
      const { cameraIds } = previewUrlsBody.parse(args);
      const out: unknown[] = [];
      for (let i = 0; i < cameraIds.length; i += 50) {
        const data = await hcPost(cfg, '/api/video/v1/cameras/previewURLs', { cameraList: cameraIds.slice(i, i + 50) });
        out.push(data);
      }
      return redact(out);
    }
    case 'hc_preset_list': return hcPost(cfg, '/api/video/v1/presets/searches', { cameraId: args.cameraId });
    case 'hc_snapshot': return redact(await hcPost(cfg, '/api/video/v1/camera/capture', { cameraId: args.cameraId }));
    default: throw new Error(`Unknown tool: ${name}`);
  }
}
