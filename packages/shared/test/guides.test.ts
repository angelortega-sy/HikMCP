import { describe, expect, it, vi } from 'vitest';
import {
  explainIsapiResponse,
  getGuide,
  ISAPI_ERROR_ROWS,
  isapiGet,
  listGuides,
  matchGuides,
  type DeviceConfig,
} from '../src/index.js';

const cfg: DeviceConfig = { host: '192.168.10.164', user: 'admin', pass: 'secret' };

describe('tabla ISAPI generada', () => {
  it('trae la tabla completa del manual, no un lote a mano', () => {
    expect(ISAPI_ERROR_ROWS).toBeGreaterThan(2000);
  });

  it('no repite ids de guia', () => {
    const ids = listGuides().map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('toda guia tiene comprobaciones y una fuente', () => {
    for (const g of listGuides()) {
      expect(g.checks.length, g.id).toBeGreaterThan(0);
      expect(g.source.trim(), g.id).not.toBe('');
      expect(g.keywords.length, g.id).toBeGreaterThan(0);
    }
  });
});

describe('explainIsapiResponse', () => {
  it('traduce HTTP + statusCode + subStatusCode sin dejar el crudo solo', () => {
    const text = explainIsapiResponse({ httpStatus: 400, statusCode: 5, subStatusCode: 'badXmlFormat' });
    expect(text).toContain('HTTP 400');
    expect(text).toContain('statusCode 5');
    expect(text).toContain('badXmlFormat');
    expect(text).toContain('XML format error');
    expect(text).toContain('Siguiente paso');
  });

  it('resuelve el subcodigo cuando llega como hex', () => {
    const text = explainIsapiResponse({ statusCode: 2, subStatusCode: '0x20000004' });
    expect(text).toContain('deviceBusy');
    expect(text).toContain('Device is busy');
  });

  it('explica 403 sin culpar a la contrasena', () => {
    const text = explainIsapiResponse({ httpStatus: 403 }) ?? '';
    expect(text).toContain('acepto las credenciales');
    expect(text).not.toMatch(/revisa la contrasena/i);
  });

  it('devuelve null cuando no hay nada que explicar', () => {
    expect(explainIsapiResponse({})).toBeNull();
  });
});

describe('matchGuides', () => {
  it('encuentra el canal offline por sintoma en espanol', () => {
    const hits = matchGuides('la camara del canal 3 esta offline');
    expect(hits[0]?.guide.id).toBe('channel-offline');
  });

  it('encuentra 403 por el codigo', () => {
    const ids = matchGuides('me da 403 al leer la ruta').map((h) => h.guide.id);
    expect(ids).toContain('http-403-route');
  });

  it('no inventa coincidencias', () => {
    expect(matchGuides('zzzz sin sentido')).toEqual([]);
  });

  it('la guia de grabacion trae UI y arreglo gateado', () => {
    const g = getGuide('no-recording');
    expect(g?.ui_path).toMatch(/Storage Schedule/);
    expect(g?.fix?.tool).toBeTruthy();
    expect(g?.isapi?.length).toBeGreaterThan(0);
  });
});

describe('isapi.ts enriquece el error HTTP', () => {
  it('un 400 con statusCode/subStatusCode lleva la explicacion en el mensaje', async () => {
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      if (!headers.Authorization) {
        return new Response(null, {
          status: 401,
          headers: { 'www-authenticate': 'Digest realm="r1", qop="auth", nonce="n1"' },
        });
      }
      return new Response(
        '<ResponseStatus><statusCode>5</statusCode><subStatusCode>badXmlFormat</subStatusCode><statusString>Invalid XML Format</statusString></ResponseStatus>',
        { status: 400 },
      );
    });
    const err = await isapiGet(cfg, '/ContentMgmt/InputProxy/sourceCapability', fetchFn as never).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/statusCode 5/);
    expect((err as Error).message).toMatch(/badXmlFormat/);
    expect((err as Error).message).toMatch(/XML format error/);
    expect((err as Error).message).toMatch(/Siguiente paso/);
  });
});
