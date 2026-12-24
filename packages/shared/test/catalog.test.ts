import { describe, expect, it } from 'vitest';
import { capPayload, checkIsapiRoute, findHcEndpoint, findHppEndpoint, HC_ENDPOINTS, HPP_ENDPOINTS, nearestPaths } from '../src/catalog/index.js';

describe('endpoint catalogues', () => {
  it('carries every documented HikCentral route, once', () => {
    expect(HC_ENDPOINTS.length).toBe(234);
    expect(new Set(HC_ENDPOINTS.map((e) => e.path)).size).toBe(234);
  });
  it('classifies the routes the curated tools already treat as writes as writes', () => {
    for (const p of ['/api/video/v1/ptzs/controlling', '/api/acs/v1/door/doControl', '/api/eventService/v1/generalEventRule/triggerAlarm', '/api/video/v1/download', '/api/resource/v1/person/single/delete']) {
      expect(findHcEndpoint(p)?.read, p).toBe(false);
    }
  });
  it('lets a write-sounding name win over a read-looking segment', () => {
    expect(findHcEndpoint('/api/visitor/v1/visitorapprovalflow/status')?.read).toBe(false);
  });
  it('classifies plain listings as reads', () => {
    expect(findHcEndpoint('/api/resource/v1/cameras')?.read).toBe(true);
    expect(findHcEndpoint('/api/common/v1/version')?.read).toBe(true);
  });
  it('accepts the /artemis prefix and a trailing slash, rejects an undocumented route', () => {
    expect(findHcEndpoint('/artemis/api/common/v1/version/')?.path).toBe('/api/common/v1/version');
    expect(findHcEndpoint('/api/common/v1/nope')).toBeUndefined();
    expect(nearestPaths('/api/common/v1/nope', HC_ENDPOINTS)).toContain('/api/common/v1/version');
    expect(nearestPaths('/api/resource/v1/cameraz', HC_ENDPOINTS)[0]).toBe('/api/resource/v1/cameras');
  });
  it('matches HPP templates with a concrete id and keeps transparent/token out', () => {
    expect(findHppEndpoint('/v1/site/abc123/delete')?.path).toBe('/v1/site/{id}/delete');
    expect(findHppEndpoint('/api/hpcgw/v1/device/list')?.read).toBe(true);
    expect(findHppEndpoint('/v1/site/a/b/delete')).toBeUndefined();
    expect(HPP_ENDPOINTS.some((e) => /transparent|token\/get/.test(e.path))).toBe(false);
  });
});

describe('checkIsapiRoute', () => {
  it('maps the uri to the path isapiRequest expects and calls GET a read', () => {
    expect(checkIsapiRoute('GET', 'ISAPI/System/deviceInfo')).toEqual({ path: '/System/deviceInfo', read: true, known: true, suggest: [] });
    expect(checkIsapiRoute('GET', '/ISAPI/System/time?format=json').path).toBe('/System/time?format=json');
  });
  it('treats only allow-listed POSTs as reads', () => {
    expect(checkIsapiRoute('POST', 'ISAPI/ContentMgmt/search').read).toBe(true);
    expect(checkIsapiRoute('POST', 'ISAPI/ContentMgmt/InputProxy/channels').read).toBe(false);
    expect(checkIsapiRoute('PUT', 'ISAPI/System/time').read).toBe(false);

    // The generated ISAPI catalogue augments the heuristic without replacing the
    // denylist: it marks documented routes and suggests near misses.
    const documented = checkIsapiRoute('GET', 'ISAPI/System/deviceInfo');
    expect(documented.known).toBe(true);
    expect(documented.suggest).toEqual([]);
    const unknown = checkIsapiRoute('GET', 'ISAPI/System/deviceInfoXyzzy');
    expect(unknown.known).toBe(false);
    expect(Array.isArray(unknown.suggest)).toBe(true);
  });
  it('blocks what can brick or wipe the unit, in any case', () => {
    for (const [m, u] of [['PUT', 'ISAPI/System/factoryReset?mode=full'], ['PUT', 'ISAPI/system/updateFirmware'], ['PUT', 'ISAPI/ContentMgmt/Storage/hdd/1/format'], ['GET', 'ISAPI/System/configurationData'], ['PUT', 'ISAPI/System/reboot'], ['PUT', 'ISAPI/Security/users/1'], ['GET', 'ISAPI/Event/notification/alertStream']] as const) {
      expect(() => checkIsapiRoute(m, u), u).toThrow(/Refused/);
    }
  });
  it('rejects traversal and anything that is not a plain ISAPI path', () => {
    for (const u of ['System/deviceInfo', 'ISAPI/../etc', 'ISAPI/System%2fdeviceInfo', 'ISAPI/a b', 'http://x/ISAPI/System']) {
      expect(() => checkIsapiRoute('GET', u), u).toThrow();
    }
  });
  it('decodifica en bucle y rechaza sobre la ruta decodificada', () => {
    for (const u of ['ISAPI/System%252e%252e/etc', 'ISAPI/System%5cdeviceInfo', 'ISAPI/System/deviceInfo%00', 'ISAPI/System/deviceInfo;rm', 'ISAPI/System/dev%u0069ceInfo']) {
      expect(() => checkIsapiRoute('GET', u), u).toThrow();
    }
    // Rutas reales del catalogo siguen pasando.
    expect(checkIsapiRoute('GET', 'ISAPI/System/deviceInfo').read).toBe(true);
    expect(() => checkIsapiRoute('PUT', 'ISAPI/System%252ffactoryReset'), 'doble codificado hacia denylist').toThrow(/Refused/);
  });
});

describe('capPayload', () => {
  it('passes small answers through and truncates big ones with a hint', () => {
    expect(capPayload({ a: 1 })).toEqual({ a: 1 });
    const big = capPayload('x'.repeat(100), 10) as { truncated: boolean; total_chars: number; preview: string };
    expect(big.truncated).toBe(true);
    expect(big.total_chars).toBe(100);
    expect(big.preview).toHaveLength(10);
  });
});
