import { describe, expect, it } from 'vitest';
import { toolAnnotations } from '@hikmcp/shared';
import { isWriteTool } from '../src/policy.js';
// Real child catalogs: if a child drops the write/hybrid flag on its
// passthrough, this test fails even though the router's name-based safety net
// (PASSTHROUGH_WRITE_TOOLS) would still block it. That is the point: the test
// pins the child side, the name list pins the router side.
import { TOOL_DEFS as HC_TOOL_DEFS } from '../../hikcentral-mcp/src/tools.js';
import { TOOL_DEFS as HD_TOOL_DEFS } from '../../hikdevice-mcp/src/tools.js';
import { isHppAnnotationWriteTool } from '../../hikpartnerpro-mcp/src/tools.js';
import { isHkcAnnotationWriteTool } from '../../hikconnect-mcp/src/tools.js';
import { TOOL_DEFS as HCA_TOOL_DEFS } from '../../hikcentral-admin-mcp/src/tools.js';

describe('passthrough write classification over the real child catalogs', () => {
  it('hc_api_call is a hybrid write in the HikCentral catalog', () => {
    const def = HC_TOOL_DEFS.find((t) => t.name === 'hc_api_call');
    expect(def).toBeDefined();
    expect(def!.write || (def as { hybrid?: boolean }).hybrid).toBe(true);
    expect(isWriteTool({ name: 'hc_api_call', annotations: toolAnnotations('hc_api_call', { write: def!.write, hybrid: (def as { hybrid?: boolean }).hybrid }) })).toBe(true);
  });

  it('hd_isapi_call is a hybrid write in the hikdevice catalog', () => {
    const def = HD_TOOL_DEFS.find((t) => t.name === 'hd_isapi_call');
    expect(def).toBeDefined();
    expect(def!.write || (def as { hybrid?: boolean }).hybrid).toBe(true);
    expect(isWriteTool({ name: 'hd_isapi_call', annotations: toolAnnotations('hd_isapi_call', { write: def!.write, hybrid: (def as { hybrid?: boolean }).hybrid }) })).toBe(true);
  });

  it('hpp_api_call counts as a write in the hikpartnerpro catalog', () => {
    expect(isHppAnnotationWriteTool('hpp_api_call')).toBe(true);
    expect(isWriteTool({ name: 'hpp_api_call', annotations: toolAnnotations('hpp_api_call', { write: isHppAnnotationWriteTool('hpp_api_call') }) })).toBe(true);
  });

  it('hkc_api_call counts as a write in the hikconnect catalog', () => {
    expect(isHkcAnnotationWriteTool('hkc_api_call')).toBe(true);
    expect(isWriteTool({ name: 'hkc_api_call', annotations: toolAnnotations('hkc_api_call', { write: isHkcAnnotationWriteTool('hkc_api_call') }) })).toBe(true);
  });

  it('hca_write is a write in the hikcentral-admin catalog', () => {
    const def = HCA_TOOL_DEFS.find((t) => t.name === 'hca_write');
    expect(def).toBeDefined();
    expect(def!.write).toBe(true);
    expect(isWriteTool({ name: 'hca_write', annotations: toolAnnotations('hca_write', { write: def!.write }) })).toBe(true);
  });
});
