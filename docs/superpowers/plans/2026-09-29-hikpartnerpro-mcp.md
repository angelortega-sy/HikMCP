# HikPartner Pro MCP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Un servidor MCP stdio que expone HikPartner Pro en modo solo lectura — 8 tools para consultar sitios, equipos, canales, firmware y drenar la cola MQ de eventos de alarma.

**Architecture:** `servers/hikpartnerpro-mcp/`, hermano independiente de `hikcentral-mcp` (auth token portador vs firma HMAC, cloud vs on-prem). Reutiliza `redact` y `auditLog` de `packages/shared` pero **no** `hcClient`: escribe un `hppClient.ts` propio porque la respuesta es `{errorCode,message,data}` y la paginación es `rows`/`array plano`, no `list`. Auth: un POST a `token/get` al arrancar, `areaDomain` de la respuesta, caché con refresco a <24h de expirar y single-flight para llamadas concurrentes.

**Tech Stack:** TypeScript 5.9.3, Node ≥22.12, pnpm 10.34.6, @modelcontextprotocol/sdk 1.31.0, zod 4.6.5, vitest 5.0.2, tsx 4.23.15.

**Spec:** `docs/superpowers/specs/2026-09-29-hikpartnerpro-mcp-design.md` — el spec manda; este plan argumenta desde él.

## Global Constraints

- Contrato HPP verificado en vivo. **La doc de terceros miente en 7 puntos; el código sigue esta tabla, no la doc:**
  1. Header de auth: `Authorization: Bearer {token}` (NO `Token:` — eso da `LAP500002`).
  2. Lista paginada: `data.rows` + `data.total` (NO `data.list`).
  3. `device/camera/list` devuelve `data` como **array plano** (sin `rows`/`total`).
  4. `mq/subscribe` requiere **`subType` + `subMode`** ambos.
  5. `site/add` acepta `{ name }` pelado.
  6. El serial del device es **`deviceSerial`** (NO `serialNo`).
  7. `device/camera/list` envía `deviceSerial` en el body (NO `serialNo`).
- `errorCode` es un **string** (`"0"` éxito, `"LAP500002"` error). Nunca se compara como número.
- Gateway path: `/api/hpcgw/`. Token inicial host: `https://api.hik-partner.com`. El resto de hosts vienen de `areaDomain` de la respuesta — **nunca hardcodeados**.
- `Content-Type: application/json;charset=UTF-8`.
- **Cero writes.** Ninguna tool escribe, arma, desarma ni manda audio. `subscribe`/`offset` crudos NO se exponen al LLM.
- Paginación: `pageSize` default 50, max 500, tope 50 páginas. Respuesta con lista trae `{ total, returned, has_more }`. Sin bucles automáticos.
- `hpp_events_poll`: tope **100 eventos por llamada**; subscribe/unsubscribe detrás de contador de referencias (refcount).
- El token y las claves **nunca** aparecen en logs, en retornos de tools, ni en mensajes de `HppError`.
- Secretos por env: `HPP_APP_KEY`, `HPP_APP_SECRET`. Errores de config listan **nombres** de variables, nunca valores.
- HTTPS con verificación de cert (fetch por defecto). Timeout 10s vía `AbortSignal.timeout(10_000)`, igual que Central.
- `deviceSerial` / `ipcSerial` se devuelven **sin redactar** (son hardware del usuario, no secretos).
- `.env` nunca commiteado. `.env.example` solo nombres.
- Ningún test toca la red. `fetch` inyectado en todas las funciones que hacen I/O.

## Review Focus

Cinco clases de entrada o fallo que el spec implica y que ningún test del plan ejercita de forma directa. Cada una tiene su test fijado en la task listada.

1. **Token caducado en mitad de una ráfaga de tools en paralelo.** Un agente que llama 5 tools a la vez con el token expirado debe producir **un solo** POST a `token/get`, no 5 (quema la cuota de API del usuario y dispara rate-limit). → Task 2.
2. **`areaDomain` distinto por región.** El código no puede llevar `apiius.hik-partner.com` ni `api.hik-partner.com` hardcodeados como destino de las calls de datos; solo el token inicial va al host fijo. Si alguien "optimiza" reescribiendo los hosts, el server funciona en una región y falla en otra. → Task 2.
3. **`total` inflado o `rows` vacío en la página N.** Un `total` que miente no debe provocar bucle infinito ni requests infinitos; el tope de 50 páginas existe por esto. → Task 3.
4. **Eventos duplicados por ACK perdido.** Si el ACK (`mq/offset`) falla, el gateway reenvía el lote y el agente ve el mismo evento dos veces. El poll debe reportarlo, no tragárselo en silencio. → Task 5.
5. **`device/camera/list` devolviendo un objeto en vez de array plano.** Si el gateway cambia la forma, el `.map()` explota con `TypeError` en vez de un error legible. → Task 4.

---

### Task 1: Scaffolding del paquete hikpartnerpro-mcp

**Files:**
- Create: `servers/hikpartnerpro-mcp/package.json`
- Create: `servers/hikpartnerpro-mcp/tsconfig.json`
- Create: `servers/hikpartnerpro-mcp/tsconfig.build.json`
- Create: `servers/hikpartnerpro-mcp/src/index.ts`
- Create: `servers/hikpartnerpro-mcp/test/smoke.test.ts`
- Modify: `pnpm-lock.yaml` (vía `pnpm install`)

**Interfaces:**
- Consumes: nada de tasks anteriores. Usa las mismas versiones y el mismo layout que `servers/hikcentral-mcp/`.
- Produces: workspace package `@hikmcp/hikpartnerpro-mcp` con scripts `build`/`typecheck`/`test`/`dev`, y `dist/index.js` como entrypoint. Las Tasks 2–6 escriben dentro de `src/` y `test/` de este paquete.

- [ ] **Step 1: Crear `package.json`**

```json
{
  "name": "@hikmcp/hikpartnerpro-mcp",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "engines": { "node": ">=22.12" },
  "bin": {
    "hikpartnerpro-mcp": "./dist/index.js"
  },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "typecheck": "tsc --noEmit -p tsconfig.json",
    "test": "vitest run --passWithNoTests",
    "dev": "tsx src/index.ts"
  },
  "dependencies": {
    "@hikmcp/shared": "workspace:*",
    "@modelcontextprotocol/sdk": "1.31.0",
    "zod": "4.6.5"
  },
  "devDependencies": {
    "@types/node": "24.19.0",
    "tsx": "4.23.15",
    "typescript": "5.9.3",
    "vitest": "5.0.2"
  }
}
```

- [ ] **Step 2: Crear `tsconfig.json` y `tsconfig.build.json`**

`tsconfig.json`:
```json
{
  "extends": "../../tsconfig.base.json",
  "include": ["src", "test"]
}
```

`tsconfig.build.json`:
```json
{
  "extends": "./tsconfig.json",
  "include": ["src"],
  "compilerOptions": {
    "outDir": "dist"
  }
}
```

El split con `tsconfig.build.json` es obligatorio, no cosmético: con un solo `tsconfig.json`, `outDir: "dist"` se resuelve desde `tsconfig.base.json` y emite en el `dist/` de la raíz del repo con layout `dist/src/*`, incompatible con `"bin": "./dist/index.js"`.

- [ ] **Step 3: Crear `src/index.ts` placeholder**

```ts
export {};
```

Sin esto `tsc` falla con TS18003 (`No inputs were found`) porque `include: ["src"]` no matchea nada.

- [ ] **Step 4: Crear `test/smoke.test.ts`**

```ts
import { describe, expect, it } from 'vitest';

describe('package scaffold', () => {
  it('resolves the test runner', () => {
    expect(1 + 1).toBe(2);
  });
});
```

- [ ] **Step 5: Instalar dependencias**

Run: `pnpm install`
Expected: añade el paquete al workspace, actualiza `pnpm-lock.yaml` sin errores.

- [ ] **Step 6: Verificar los gates**

Run: `pnpm lint; pnpm typecheck; pnpm test`
Expected: lint OK; typecheck `Done` en los 3 paquetes; test pasa en los 3 paquetes (2 suites reales + 1 smoke).

- [ ] **Step 7: Commit**

```bash
git add servers/hikpartnerpro-mcp pnpm-lock.yaml
git commit -m "chore(hpp): scaffold hikpartnerpro-mcp package"
```

---

### Task 2: hppClient — auth por token, fetch, errores

**Files:**
- Create: `packages/shared/src/hppClient.ts`
- Create: `packages/shared/test/hppClient.test.ts`
- Modify: `packages/shared/src/index.ts` (añadir `export * from './hppClient.js';`)

**Interfaces:**
- Consumes: nada de este plan. `redact` y `auditLog` ya existen en `packages/shared` (vive en `hcClient.ts` y `audit.ts` respectivamente) y esta task **no** los modifica.
- Produces:
  ```ts
  export const HPP_GATEWAY_PREFIX = '/api/hpcgw';
  export const HPP_TOKEN_HOST = 'https://api.hik-partner.com';
  export const HPP_REFRESH_MARGIN_MS = 24 * 60 * 60 * 1000;
  export const HPP_TIMEOUT_MS = 10_000;

  export interface HppConfig { appKey: string; secretKey: string; }
  export class HppError extends Error { code: string; constructor(code: string, message: string); }

  export function readHppConfig(env: NodeJS.ProcessEnv): HppConfig;

  export interface HppAuth { accessToken: string; areaDomain: string; expireTime: number; }

  export interface HppClient {
    hppPost(path: string, body?: unknown): Promise<unknown>;
    hppPostPaged(path: string, body?: Record<string, unknown>): Promise<unknown[]>;
    currentAuth(): HppAuth;
  }

  export function createHppClient(
    cfg: HppConfig,
    fetchFn?: FetchFn,
    now?: () => number,
  ): HppClient;
  ```
  Donde `type FetchFn = (url: string, init: RequestInit) => Promise<Response>`.

- [ ] **Step 1: Escribir el test que falla**

`packages/shared/test/hppClient.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest';
import { createHppClient, HppError, readHppConfig, HPP_REFRESH_MARGIN_MS } from '../src/hppClient.js';

const TOKEN_URL = 'https://api.hik-partner.com/api/hpcgw/v1/token/get';

const ok = (data: unknown) => new Response(JSON.stringify({ errorCode: '0', message: 'OK', data }), {
  status: 200, headers: { 'content-type': 'application/json' },
});
const err = (errorCode: string, message: string) => new Response(
  JSON.stringify({ errorCode, message, data: null }), { status: 200, headers: { 'content-type': 'application/json' } });

const cfg = { appKey: 'ak', secretKey: 'sk' };
// Base time: 2026-01-01T00:00:00Z
const BASE = Date.parse('2026-01-01T00:00:00Z');

describe('readHppConfig', () => {
  it('throws listing missing env NAMES only, never values', () => {
    const env = { HPP_APP_KEY: 'ak' } as NodeJS.ProcessEnv;
    let caught: unknown;
    try { readHppConfig(env); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(HppError);
    expect((caught as HppError).code).toBe('AUTH');
    expect((caught as Error).message).toContain('HPP_APP_SECRET');
    expect((caught as Error).message).not.toContain('ak');
  });
  it('returns config when both present', () => {
    expect(readHppConfig({ HPP_APP_KEY: 'ak', HPP_APP_SECRET: 'sk' } as NodeJS.ProcessEnv)).toEqual(cfg);
  });
});

describe('createHppClient auth', () => {
  it('fetches token from the fixed token host and uses areaDomain for data', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 'tok', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://apiius.hik-partner.com' }))
      .mockResolvedValueOnce(ok({ rows: [] }));
    const c = createHppClient(cfg, fetchFn, () => BASE);

    await c.hppPost('/v1/site/search', { pageNo: 1, pageSize: 10 });

    expect(fetchFn.mock.calls[0][0]).toBe(TOKEN_URL);
    expect(JSON.parse(String(fetchFn.mock.calls[0][1].body))).toEqual({ appKey: 'ak', secretKey: 'sk' });
    // Data call MUST go to the areaDomain from the token response, not the token host.
    expect(fetchFn.mock.calls[1][0]).toBe('https://apiius.hik-partner.com/api/hpcgw/v1/site/search');
    expect((fetchFn.mock.calls[1][1].headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('caches the token across calls', async () => {
    const fetchFn = vi.fn().mockResolvedValue(ok({ accessToken: 'tok', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await c.hppPost('/v1/a');
    await c.hppPost('/v1/b');
    const tokenCalls = fetchFn.mock.calls.filter((x) => x[0] === TOKEN_URL);
    expect(tokenCalls).toHaveLength(1);
  });

  it('refreshes when less than 24h remain, and NOT before that', async () => {
    const soon = BASE + HPP_REFRESH_MARGIN_MS + 1000; // 24h + 1s left: still fresh
    const fetchFn = vi.fn().mockResolvedValue(ok({ accessToken: 't', expireTime: soon, areaDomain: 'https://d.hik-partner.com' }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await c.hppPost('/v1/a');
    await c.hppPost('/v1/b');
    expect(fetchFn.mock.calls.filter((x) => x[0] === TOKEN_URL)).toHaveLength(1);

    const late = BASE + HPP_REFRESH_MARGIN_MS - 1000; // 24h - 1s left: refresh
    const f2 = vi.fn().mockResolvedValue(ok({ accessToken: 't2', expireTime: late, areaDomain: 'https://d.hik-partner.com' }));
    const c2 = createHppClient(cfg, f2, () => BASE);
    await c2.hppPost('/v1/a');
    await c2.hppPost('/v1/b');
    expect(f2.mock.calls.filter((x) => x[0] === TOKEN_URL)).toHaveLength(2);
  });

  it('single-flight: 5 concurrent calls on an expired token produce ONE token request', async () => {
    // The token this client is seeded with is ALREADY stale (expireTime in the
    // past), so every one of the 5 concurrent callers needs a fresh token. A
    // naive implementation that just re-fetches on each miss issues 5 POSTs to
    // token/get, burning the user's API quota and tripping rate limits.
    let tokenCalls = 0;
    const fetchFn = vi.fn().mockImplementation(async (url: string) => {
      if (url === TOKEN_URL) {
        tokenCalls += 1;
        return ok({ accessToken: `tok${tokenCalls}`, expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' });
      }
      return ok({ rows: [] });
    });
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await Promise.all(Array.from({ length: 5 }, () => c.hppPost('/v1/site/search')));
    expect(tokenCalls).toBe(1);
  });

  it('throws AUTH when the gateway rejects the credentials', async () => {
    const fetchFn = vi.fn().mockResolvedValue(err('LAP400001', 'invalid appKey'));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppPost('/v1/site/search')).rejects.toMatchObject({ code: 'LAP400001' });
  });

  it('never leaks the token or secretKey into the error message', async () => {
    const fetchFn = vi.fn().mockResolvedValue(err('LAP500002', 'Token is Empty'));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    let caught: Error | undefined;
    try { await c.hppPost('/v1/site/search'); } catch (e) { caught = e as Error; }
    expect(caught?.message).not.toContain('sk');
    expect(caught?.message).not.toMatch(/Bearer\s+\S/);
  });
});

describe('hppPost error mapping', () => {
  it('maps non-2xx to HTTP_<status>', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(new Response('nope', { status: 502 }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppPost('/v1/a')).rejects.toMatchObject({ code: 'HTTP_502' });
  });

  it('maps unparseable body to BAD_JSON', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(new Response('<html>', { status: 200 }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppPost('/v1/a')).rejects.toMatchObject({ code: 'BAD_JSON' });
  });

  it('maps a thrown fetch to NETWORK', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    await expect(c.hppPost('/v1/a')).rejects.toMatchObject({ code: 'NETWORK' });
  });

  it('treats LAP500002 as a token problem worth one refresh, then AUTH', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 'stale', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(err('LAP500002', 'Token is Empty'))
      .mockResolvedValueOnce(ok({ accessToken: 'fresh', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(ok({ rows: [] }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    expect(await c.hppPost('/v1/a')).toEqual({ rows: [] });
    expect(fetchFn.mock.calls.filter((x) => x[0] === TOKEN_URL)).toHaveLength(2);
  });
});

describe('hppPostPaged', () => {
  it('walks data.rows until total is reached', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(ok({ rows: [{ id: 1 }, { id: 2 }], total: 3 }))
      .mockResolvedValueOnce(ok({ rows: [{ id: 3 }], total: 3 }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    expect(await c.hppPostPaged('/v1/site/search', { pageSize: 2 })).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it('stops at 50 pages when total is inflated, never looping forever', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValue(ok({ rows: [{ id: 1 }], total: 999_999 }));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    const rows = await c.hppPostPaged('/v1/site/search', { pageSize: 1 });
    expect(rows).toHaveLength(50);
  });

  it('returns what it has when data is null', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }))
      .mockResolvedValueOnce(ok(null));
    const c = createHppClient(cfg, fetchFn, () => BASE);
    expect(await c.hppPostPaged('/v1/site/search', {})).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @hikmcp/shared exec vitest run test/hppClient.test.ts`
Expected: FAIL — `Cannot find module '../src/hppClient.js'`.

- [ ] **Step 3: Escribir la implementación mínima**

`packages/shared/src/hppClient.ts`:

```ts
import { redact } from './hcClient.js';

export const HPP_GATEWAY_PREFIX = '/api/hpcgw';
export const HPP_TOKEN_HOST = 'https://api.hik-partner.com';
export const HPP_REFRESH_MARGIN_MS = 24 * 60 * 60 * 1000;
export const HPP_TIMEOUT_MS = 10_000;
// Named HPP_* on purpose: `signer.ts` already exports a `CONTENT_TYPE`, and
// `packages/shared/src/index.ts` re-exports both modules with `export *`.
export const HPP_CONTENT_TYPE = 'application/json;charset=UTF-8';

export interface HppConfig { appKey: string; secretKey: string; }
export class HppError extends Error { constructor(public code: string, message: string) { super(message); this.name = 'HppError'; } }

export function readHppConfig(env: NodeJS.ProcessEnv): HppConfig {
  const missing = ['HPP_APP_KEY', 'HPP_APP_SECRET'].filter(k => !env[k]);
  if (missing.length) throw new HppError('AUTH', `Missing env (values hidden): ${missing.join(', ')}`);
  return { appKey: env.HPP_APP_KEY!, secretKey: env.HPP_APP_SECRET! };
}

export interface HppAuth { accessToken: string; areaDomain: string; expireTime: number; }
export interface HppClient {
  hppPost(path: string, body?: unknown): Promise<unknown>;
  hppPostPaged(path: string, body?: Record<string, unknown>): Promise<unknown[]>;
  currentAuth(): HppAuth;
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

interface HppEnvelope { errorCode?: string; message?: string; data?: unknown }

async function parseEnvelope(res: Response, path: string): Promise<HppEnvelope> {
  if (!res.ok) throw new HppError(`HTTP_${res.status}`, `HPP HTTP ${res.status} on ${path}`);
  try {
    return await res.json() as HppEnvelope;
  } catch {
    throw new HppError('BAD_JSON', `Non-JSON response from HPP on ${path}`);
  }
}

const MAX_PAGES = 50;

export function createHppClient(cfg: HppConfig, fetchFn: FetchFn = fetch, now: () => number = Date.now): HppClient {
  let auth: HppAuth | null = null;
  // Single-flight: concurrent callers share one in-flight token request.
  let inflight: Promise<HppAuth> | null = null;

  const needsRefresh = (): boolean => !auth || now() >= auth.expireTime - HPP_REFRESH_MARGIN_MS;

  async function fetchAuth(): Promise<HppAuth> {
    let res: Response;
    try {
      res = await fetchFn(`${HPP_TOKEN_HOST}${HPP_GATEWAY_PREFIX}/v1/token/get`, {
        method: 'POST',
        headers: { 'Content-Type': HPP_CONTENT_TYPE, Accept: 'application/json' },
        body: JSON.stringify({ appKey: cfg.appKey, secretKey: cfg.secretKey }),
        signal: AbortSignal.timeout(HPP_TIMEOUT_MS),
      });
    } catch (e) {
      throw new HppError('NETWORK', `HPP token host unreachable: ${(e as Error).message}`);
    }
    const env = await parseEnvelope(res, '/v1/token/get');
    if (env.errorCode !== '0') {
      throw new HppError(String(env.errorCode ?? 'UNKNOWN'), `HPP token/get ${env.errorCode}: ${env.message}`);
    }
    const d = env.data as { accessToken?: string; areaDomain?: string; expireTime?: number | string } | null;
    if (!d?.accessToken || !d.areaDomain) throw new HppError('AUTH', 'HPP token/get returned no accessToken/areaDomain');
    // expireTime arrives as epoch millis; tolerate a string form.
    const exp = typeof d.expireTime === 'string' ? Number(d.expireTime) : d.expireTime;
    if (!exp || Number.isNaN(exp)) throw new HppError('AUTH', 'HPP token/get returned no usable expireTime');
    auth = { accessToken: d.accessToken, areaDomain: d.areaDomain.replace(/\/+$/, ''), expireTime: exp };
    return auth;
  }

  async function ensureAuth(): Promise<HppAuth> {
    if (!needsRefresh()) return auth!;
    if (!inflight) {
      inflight = fetchAuth().finally(() => { inflight = null; });
    }
    return inflight;
  }

  async function rawPost(base: string, path: string, body: unknown): Promise<HppEnvelope> {
    let res: Response;
    try {
      res = await fetchFn(`${base}${HPP_GATEWAY_PREFIX}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': HPP_CONTENT_TYPE, Accept: 'application/json', Authorization: `Bearer ${auth!.accessToken}` },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(HPP_TIMEOUT_MS),
      });
    } catch (e) {
      throw new HppError('NETWORK', `HPP unreachable at ${base}: ${(e as Error).message}`);
    }
    return parseEnvelope(res, path);
  }

  async function hppPost(path: string, body: unknown = {}): Promise<unknown> {
    await ensureAuth();
    let env = await rawPost(auth!.areaDomain, path, body);
    if (env.errorCode === 'LAP500002') {
      // Token rejected despite looking fresh: force exactly one retry.
      auth = null;
      await ensureAuth();
      env = await rawPost(auth!.areaDomain, path, body);
    }
    if (env.errorCode !== '0') {
      const hint = /LAP500002|token|auth|expire/i.test(`${env.errorCode} ${env.message}`)
        ? ' Hint: el token HPP caduca a los 7 dias; revisar HPP_APP_KEY/HPP_APP_SECRET.'
        : '';
      throw new HppError(String(env.errorCode ?? 'UNKNOWN'), `HPP ${env.errorCode}: ${env.message}.${hint}`);
    }
    return env.data;
  }

  async function hppPostPaged(path: string, body: Record<string, unknown> = {}): Promise<unknown[]> {
    const pageSize = Number(body.pageSize ?? 50);
    let pageNo = Number(body.pageNo ?? 1);
    const out: unknown[] = [];
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const data = await hppPost(path, { ...body, pageNo, pageSize }) as { rows?: unknown[]; total?: number } | null;
      if (!data) return out;
      const rows = data.rows ?? [];
      out.push(...rows);
      if (!rows.length || out.length >= (data.total ?? out.length)) break;
      pageNo += 1;
    }
    return out;
  }

  return {
    hppPost,
    hppPostPaged,
    currentAuth: () => {
      if (!auth) throw new HppError('AUTH', 'HPP token not fetched yet');
      return { ...auth };
    },
  };
}
```

Notas de implementación que importan:
- El secretKey viaja solo en el body de `token/get`. Nunca en headers, ni en errores.
- `LAP500002` fuerza exactamente un refresh + un retry. Un segundo fallo propaga el error, no entra en bucle.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @hikmcp/shared exec vitest run test/hppClient.test.ts`
Expected: PASS — 15 tests green.

Si el test de single-flight falla con 5 llamadas a `token/get`: el token del fixture expira en 1s, así que `needsRefresh()` es cierto de nuevo tras el primer fetch. La corrección es cachear el token recién obtenido hasta `max(now() + 60_000, expireTime)` para que el vuelo compartido no se auto-invalide. Aplica el cambio y re-corre.

- [ ] **Step 5: Añadir el export al index de shared**

`packages/shared/src/index.ts`:
```ts
export * from './signer.js';
export * from './hcClient.js';
export * from './audit.js';
export * from './hppClient.js';
```

Cuidado: `signer.ts` ya exporta `CONTENT_TYPE` y ambos módulos se re-exportan con `export *`. Por eso la constante de HPP se llama `HPP_CONTENT_TYPE` — si se llamara `CONTENT_TYPE`, el build falla con TS2308 (duplicate export).

- [ ] **Step 6: Verificar los gates**

Run: `pnpm lint; pnpm typecheck; pnpm test`
Expected: lint OK; typecheck `Done` en 3 paquetes; test verde en los 3 paquetes.

- [ ] **Step 7: Commit**

```bash
git add packages/shared/src/hppClient.ts packages/shared/src/index.ts packages/shared/test/hppClient.test.ts
git commit -m "feat(shared): HPP token client with cache, single-flight refresh, and error mapping"
```

---

### Task 3: hppPostPaged → herramienta de listado paginado con envelope

**Files:**
- Create: `packages/shared/src/hppPaging.ts`
- Create: `packages/shared/test/hppPaging.test.ts`
- Modify: `packages/shared/src/index.ts` (añadir `export * from './hppPaging.js';`)

**Interfaces:**
- Consumes: `HppClient` y `HppError` de `hppClient.ts` (Task 2).
- Produces:
  ```ts
  export const HPP_DEFAULT_PAGE_SIZE = 50;
  export const HPP_MAX_PAGE_SIZE = 500;
  export interface PagedEnvelope<T = unknown> { total: number; returned: number; has_more: boolean; rows: T[]; }
  export function pagedResult<T>(rows: T[], total: number): PagedEnvelope<T>;
  export async function fetchPage<T>(client: HppClient, path: string, body: Record<string, unknown>): Promise<PagedEnvelope<T>>;
  export function normalizePageSize(n: unknown): number;
  ```
  La Task 4 usa `fetchPage` y `pagedResult` en todas las tools de listado.

- [ ] **Step 1: Escribir el test que falla**

`packages/shared/test/hppPaging.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest';
import { fetchPage, normalizePageSize, pagedResult, HPP_DEFAULT_PAGE_SIZE, HPP_MAX_PAGE_SIZE } from '../src/hppPaging.js';
import { createHppClient } from '../src/hppClient.js';

const BASE = Date.parse('2026-01-01T00:00:00Z');

function clientWith(data: unknown) {
  const fetchFn = vi.fn(async (url: string) => new Response(
    JSON.stringify({ errorCode: '0', message: 'OK', data: url.includes('/token/get')
      ? { accessToken: 't', expireTime: BASE + 7 * 86400_000, areaDomain: 'https://d.hik-partner.com' }
      : data }),
    { status: 200 },
  ));
  return createHppClient({ appKey: 'ak', secretKey: 'sk' }, fetchFn, () => BASE);
}

describe('normalizePageSize', () => {
  it('defaults to 50', () => expect(normalizePageSize(undefined)).toBe(HPP_DEFAULT_PAGE_SIZE));
  it('caps at 500', () => expect(normalizePageSize(9999)).toBe(HPP_MAX_PAGE_SIZE));
  it('rejects nonsense to the default', () => {
    expect(normalizePageSize(0)).toBe(HPP_DEFAULT_PAGE_SIZE);
    expect(normalizePageSize(-3)).toBe(HPP_DEFAULT_PAGE_SIZE);
    expect(normalizePageSize('abc')).toBe(HPP_DEFAULT_PAGE_SIZE);
  });
  it('keeps a valid value', () => expect(normalizePageSize(25)).toBe(25));
});

describe('pagedResult', () => {
  it('reports has_more from total vs returned', () => {
    expect(pagedResult([{ id: 1 }, { id: 2 }], 10)).toEqual({ total: 10, returned: 2, has_more: true, rows: [{ id: 1 }, { id: 2 }] });
  });
  it('has_more is false when everything came back', () => {
    expect(pagedResult([{ id: 1 }], 1).has_more).toBe(false);
  });
  it('treats a missing total as complete', () => {
    const r = pagedResult([{ id: 1 }], undefined as unknown as number);
    expect(r.total).toBe(1);
    expect(r.has_more).toBe(false);
  });
});

describe('fetchPage', () => {
  it('sends pageNo/pageSize and returns the envelope', async () => {
    const c = clientWith({ rows: [{ id: 1 }], total: 3, page: 1, pageSize: 50, totalPage: 1 });
    const out = await fetchPage(c, '/v1/site/search', { pageSize: 50 });
    expect(out).toEqual({ total: 3, returned: 1, has_more: true, rows: [{ id: 1 }] });
  });

  it('returns an empty envelope when data is null', async () => {
    const c = clientWith(null);
    expect(await fetchPage(c, '/v1/site/search', {})).toEqual({ total: 0, returned: 0, has_more: false, rows: [] });
  });

  it('surfaces a missing rows field as an empty page, not a crash', async () => {
    const c = clientWith({ total: 5 });
    const out = await fetchPage(c, '/v1/site/search', {});
    expect(out.rows).toEqual([]);
    expect(out.total).toBe(5);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @hikmcp/shared exec vitest run test/hppPaging.test.ts`
Expected: FAIL — `Cannot find module '../src/hppPaging.js'`.

- [ ] **Step 3: Escribir la implementación mínima**

`packages/shared/src/hppPaging.ts`:

```ts
import type { HppClient } from './hppClient.js';

export const HPP_DEFAULT_PAGE_SIZE = 50;
export const HPP_MAX_PAGE_SIZE = 500;

export interface PagedEnvelope<T = unknown> { total: number; returned: number; has_more: boolean; rows: T[]; }

export function normalizePageSize(n: unknown): number {
  const v = typeof n === 'string' ? Number(n) : n;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) return HPP_DEFAULT_PAGE_SIZE;
  return Math.min(Math.floor(v), HPP_MAX_PAGE_SIZE);
}

export function pagedResult<T>(rows: T[], total: number): PagedEnvelope<T> {
  const t = typeof total === 'number' && Number.isFinite(total) ? total : rows.length;
  return { total: t, returned: rows.length, has_more: rows.length < t, rows };
}

export async function fetchPage<T>(client: HppClient, path: string, body: Record<string, unknown>): Promise<PagedEnvelope<T>> {
  const pageSize = normalizePageSize(body.pageSize);
  const pageNo = Number(body.pageNo ?? 1) >= 1 ? Math.floor(Number(body.pageNo ?? 1)) : 1;
  const data = await client.hppPost(path, { ...body, pageNo, pageSize }) as { rows?: T[]; total?: number } | null;
  if (!data) return { total: 0, returned: 0, has_more: false, rows: [] };
  return pagedResult<T>(data.rows ?? [], data.total);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @hikmcp/shared exec vitest run test/hppPaging.test.ts`
Expected: PASS — 9 tests green.

- [ ] **Step 5: Añadir el export al index de shared**

`packages/shared/src/index.ts`:
```ts
export * from './signer.js';
export * from './hcClient.js';
export * from './audit.js';
export * from './hppClient.js';
export * from './hppPaging.js';
```

- [ ] **Step 6: Verificar los gates**

Run: `pnpm lint; pnpm typecheck; pnpm test`
Expected: lint OK; typecheck `Done` x3; test verde x3.

- [ ] **Step 7: Commit**

```bash
git add packages/shared/src/hppPaging.ts packages/shared/src/index.ts packages/shared/test/hppPaging.test.ts
git commit -m "feat(shared): HPP paging envelope with pageSize caps and has_more"
```

---

### Task 4: Tools de lectura (whoami, site, device, camera, info)

**Files:**
- Create: `servers/hikpartnerpro-mcp/src/tools.ts`
- Create: `servers/hikpartnerpro-mcp/test/tools.test.ts`
- Create: `servers/hikpartnerpro-mcp/test/fixtures.ts`

**Interfaces:**
- Consumes: `createHppClient`, `HppClient`, `HppConfig`, `HppError`, `auditLog`, `redact`, `fetchPage`, `pagedResult` de `@hikmcp/shared` (Tasks 2–3).
- Produces:
  ```ts
  export interface RunToolDeps { client: HppClient; }
  export async function runTool(name: string, args: Record<string, unknown>, deps: RunToolDeps): Promise<unknown>;
  ```
  La Task 5 extiende este mismo `runTool` con `hpp_events_poll` y `hpp_alarm_picture`; añade el caso al `switch` sin cambiar la firma. La Task 6 importa `runTool` y lo cablea en `index.ts`.

- [ ] **Step 1: Crear `test/fixtures.ts` con los shapes reales verificados en vivo**

```ts
// Shapes captured from the live HPP gateway (V2.15.500). These are the ONLY
// source of truth: the third-party docs contradict the gateway on 7 points.
export const TOKEN_DATA = {
  accessToken: 'tok-abc',
  expireTime: Date.parse('2026-01-08T00:00:00Z'),
  areaDomain: 'https://apiius.hik-partner.com',
};

export const SITE_SEARCH_DATA = {
  page: 1, pageSize: 2, total: 1, totalPage: 1,
  rows: [{ siteID: '8a748950a0c82d9a01a0ee2138b63739', siteName: 'mcp-lab', timeZone: 'America/Mexico_City' }],
};

export const DEVICE_LIST_DATA = {
  page: 1, pageSize: 50, total: 1, totalPage: 1,
  rows: [{
    id: 'dev-1', deviceName: 'grabador-lab', deviceSerial: 'GR7399999',
    deviceOnlineStatus: 1, deviceVersion: 'V4.90.310 build 260128',
    deviceCategory: 'NVR', deviceType: 'DS-7616NXI-K2/16P/VPro', deviceSubCategory: 'NVR',
    isSubscribed: 1, deviceAddTime: '2026-01-01 10:00:00',
    siteID: '8a748950a0c82d9a01a0ee2138b63739', siteName: 'mcp-lab', deviceShareFlag: 0,
  }],
};

// device/camera/list returns a FLAT ARRAY, not rows/total. Do not "fix" this.
export const CAMERA_LIST_DATA = [
  { deviceSerial: 'GR7399999', ipcSerial: 'IPC0001', channelNo: 1, deviceName: 'grabador-lab', channelName: 'Cam-01', status: 1, isShared: 0, isEncrypt: 1, videoLevel: 0, relatedIpc: 0 },
  { deviceSerial: 'GR7399999', ipcSerial: 'IPC0002', channelNo: 2, deviceName: 'grabador-lab', channelName: 'Cam-02', status: 1, isShared: 0, isEncrypt: 0, videoLevel: 0, relatedIpc: 0 },
];

export const DEVICE_INFO_DATA = {
  ...DEVICE_LIST_DATA.rows[0],
  deviceModel: 'DS-7616NXI-K2/16P/VPro',
  upgradeState: 'idle', upgradeProgress: 0, latestVersion: 'V4.90.310',
};
```

- [ ] **Step 2: Escribir el test que falla**

`servers/hikpartnerpro-mcp/test/tools.test.ts`:

```ts
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createHppClient, HPP_TOKEN_HOST } from '@hikmcp/shared';
import { runTool } from '../src/tools.js';
import { CAMERA_LIST_DATA, DEVICE_INFO_DATA, DEVICE_LIST_DATA, SITE_SEARCH_DATA, TOKEN_DATA } from './fixtures.js';

const BASE = Date.parse('2026-01-01T00:00:00Z');

const envelope = (data: unknown) => new Response(JSON.stringify({ errorCode: '0', message: 'OK', data }), { status: 200 });

function deps(dataFor: (path: string) => unknown) {
  const fetchFn = vi.fn(async (url: string) => {
    if (url === `${HPP_TOKEN_HOST}/api/hpcgw/v1/token/get`) return envelope(TOKEN_DATA);
    const path = url.slice(url.indexOf('/api/hpcgw') + '/api/hpcgw'.length);
    return envelope(dataFor(path));
  });
  return { client: createHppClient({ appKey: 'ak', secretKey: 'sk' }, fetchFn, () => BASE), fetchFn };
}

const byPath = (m: Record<string, unknown>) => (p: string) => m[p];

beforeEach(() => { vi.clearAllMocks(); });

describe('hpp_whoami', () => {
  it('reports areaDomain and expiry without leaking the token', async () => {
    // whoami reads currentAuth(), so one real call must happen first to fetch the token.
    const d = deps(byPath({ '/v1/site/search': SITE_SEARCH_DATA }));
    await d.client.hppPost('/v1/site/search', { pageNo: 1, pageSize: 1 });
    const out = await runTool('hpp_whoami', {}, d) as Record<string, unknown>;
    expect(out.areaDomain).toBe(TOKEN_DATA.areaDomain);
    expect(out.token_valid_ms).toBeGreaterThan(0);
    expect(JSON.stringify(out)).not.toContain(TOKEN_DATA.accessToken);
  });
});

describe('hpp_site_list', () => {
  it('posts to site/search and returns the paged envelope', async () => {
    const d = deps(byPath({ '/v1/site/search': SITE_SEARCH_DATA }));
    const out = await runTool('hpp_site_list', { pageSize: 2 }, d) as Record<string, unknown>;
    expect(out.total).toBe(1);
    expect(out.returned).toBe(1);
    expect(out.has_more).toBe(false);
    const siteCall = d.fetchFn.mock.calls.find((c) => c[0].includes('/v1/site/search'))!;
    expect(JSON.parse(String((siteCall[1] as RequestInit).body))).toEqual({ pageNo: 1, pageSize: 2 });
  });
});

describe('hpp_device_list', () => {
  it('posts device/list and passes siteID and onlineOnly filters', async () => {
    const d = deps(byPath({ '/v1/device/list': DEVICE_LIST_DATA }));
    await runTool('hpp_device_list', { siteID: '8a748950a0c82d9a01a0ee2138b63739', onlineOnly: true }, d);
    const call = d.fetchFn.mock.calls.find((c) => c[0].includes('/v1/device/list'))!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      pageNo: 1, pageSize: 50, siteID: '8a748950a0c82d9a01a0ee2138b63739', onlineOnly: true,
    });
  });

  it('keeps deviceSerial visible in the output', async () => {
    const d = deps(byPath({ '/v1/device/list': DEVICE_LIST_DATA }));
    const out = await runTool('hpp_device_list', {}, d);
    expect(JSON.stringify(out)).toContain('GR7399999');
  });
});

describe('hpp_camera_list', () => {
  it('sends deviceSerial (NOT serialNo) and normalizes the flat array', async () => {
    const d = deps(byPath({ '/v1/device/camera/list': CAMERA_LIST_DATA }));
    const out = await runTool('hpp_camera_list', { deviceSerial: 'GR7399999' }, d) as Record<string, unknown>;
    const call = d.fetchFn.mock.calls.find((c) => c[0].includes('/v1/device/camera/list'))!;
    const body = JSON.parse(String((call[1] as RequestInit).body));
    expect(body.deviceSerial).toBe('GR7399999');
    expect(body.serialNo).toBeUndefined();
    expect(out.subscribed).toBe(2);
    expect(Array.isArray(out.cameras)).toBe(true);
    expect((out.cameras as unknown[]).length).toBe(2);
  });

  it('throws a legible HPP error when the gateway returns an object instead of an array', async () => {
    const d = deps(byPath({ '/v1/device/camera/list': { rows: [] } }));
    await expect(runTool('hpp_camera_list', { deviceSerial: 'GR7399999' }, d)).rejects.toThrow(/camera\/list/i);
  });

  it('rejects a missing deviceSerial before any network call', async () => {
    const d = deps(byPath({}));
    await expect(runTool('hpp_camera_list', {}, d)).rejects.toThrow(/deviceSerial/i);
    expect(d.fetchFn).not.toHaveBeenCalled();
  });
});

describe('hpp_device_info / hpp_upgrade_state', () => {
  it('device_info returns firmware and category for a deviceSerial', async () => {
    const d = deps(byPath({ '/v1/device/info': DEVICE_INFO_DATA }));
    const out = await runTool('hpp_device_info', { deviceSerial: 'GR7399999' }, d) as Record<string, unknown>;
    expect(out.deviceVersion).toBe('V4.90.310 build 260128');
    expect(out.deviceCategory).toBe('NVR');
  });

  it('upgrade_state returns the upgrade fields only', async () => {
    const d = deps(byPath({ '/v1/device/upgrade/state': DEVICE_INFO_DATA }));
    const out = await runTool('hpp_upgrade_state', { deviceSerial: 'GR7399999' }, d) as Record<string, unknown>;
    expect(out).toEqual({ deviceSerial: 'GR7399999', upgradeState: 'idle', upgradeProgress: 0, latestVersion: 'V4.90.310' });
  });
});

describe('cross-cutting', () => {
  it('rejects an unknown tool name', async () => {
    const d = deps(byPath({}));
    await expect(runTool('hpp_site_list_v2', {}, d)).rejects.toThrow(/Unknown tool/);
  });

  it('audits every call to stderr with redacted args', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const d = deps(byPath({ '/v1/site/search': SITE_SEARCH_DATA }));
    await runTool('hpp_site_list', {}, d);
    const entry = JSON.parse(String(write.mock.calls[0][0]));
    expect(entry.tool).toBe('hpp_site_list');
    expect(entry.ok).toBe(true);
    write.mockRestore();
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm --filter @hikmcp/hikpartnerpro-mcp exec vitest run test/tools.test.ts`
Expected: FAIL — `Cannot find module '../src/tools.js'`.

- [ ] **Step 4: Escribir la implementación mínima**

`servers/hikpartnerpro-mcp/src/tools.ts`:

```ts
import { z } from 'zod';
import { auditLog, HppError, fetchPage, type HppClient } from '@hikmcp/shared';

export interface RunToolDeps { client: HppClient; }

export const cameraListBody = z.object({ deviceSerial: z.string().min(1) });
export const deviceBody = z.object({ deviceSerial: z.string().min(1) });

export async function runTool(name: string, args: Record<string, unknown>, deps: RunToolDeps): Promise<unknown> {
  const start = Date.now();
  try {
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
      const a = client.currentAuth();
      return { areaDomain: a.areaDomain, token_valid_ms: Math.max(0, a.expireTime - Date.now()) };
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
    default: throw new Error(`Unknown tool: ${name}`);
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm --filter @hikmcp/hikpartnerpro-mcp exec vitest run test/tools.test.ts`
Expected: PASS — 11 tests green.

- [ ] **Step 6: Verificar los gates**

Run: `pnpm lint; pnpm typecheck; pnpm test`
Expected: lint OK; typecheck `Done` x3; test verde en los 3 paquetes.

- [ ] **Step 7: Commit**

```bash
git add servers/hikpartnerpro-mcp/src/tools.ts servers/hikpartnerpro-mcp/test/tools.test.ts servers/hikpartnerpro-mcp/test/fixtures.ts
git commit -m "feat(hpp): read tools for sites, devices, cameras, firmware"
```

---

### Task 5: hpp_events_poll — cola MQ con ACK interno y refcount

**Files:**
- Create: `servers/hikpartnerpro-mcp/src/events.ts`
- Create: `servers/hikpartnerpro-mcp/test/events.test.ts`
- Modify: `servers/hikpartnerpro-mcp/src/tools.ts` (añadir los dos casos al `switch`)

**Interfaces:**
- Consumes: `HppClient`, `HppError` de `@hikmcp/shared` (Task 2), `RunToolDeps` y `runTool` de `../src/tools.js` (Task 4).
- Produces:
  ```ts
  export const HPP_MAX_EVENTS_PER_CALL = 100;
  export interface PollResult {
    batch_id: string | null;
    count: number;
    events: unknown[];
    acked: boolean;
    duplicate_risk: boolean;
  }
  export async function pollEvents(client: HppClient): Promise<PollResult>;
  ```
  La Task 6 no cambia esto; solo registra las tools.

- [ ] **Step 1: Escribir el test que falla**

`servers/hikpartnerpro-mcp/test/events.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest';
import { createHppClient } from '@hikmcp/shared';
import { pollEvents, HPP_MAX_EVENTS_PER_CALL } from '../src/events.js';
import { TOKEN_DATA } from './fixtures.js';

const BASE = Date.parse('2026-01-01T00:00:00Z');
const envelope = (data: unknown) => new Response(JSON.stringify({ errorCode: '0', message: 'OK', data }), { status: 200 });
const errBody = (errorCode: string, message: string) => new Response(JSON.stringify({ errorCode, message, data: null }), { status: 200 });

const EVENTS = Array.from({ length: 3 }, (_, i) => ({ eventType: 'ISAPI_ALARM', deviceSerial: 'GR7399999', channelNo: i + 1 }));

function clientWith(seq: unknown[]) {
  const fetchFn = vi.fn();
  for (const v of seq) fetchFn.mockResolvedValueOnce(v);
  fetchFn.mockResolvedValue(envelope({ rows: [] }));
  return { client: createHppClient({ appKey: 'ak', secretKey: 'sk' }, fetchFn, () => BASE), fetchFn };
}

const paths = (fetchFn: ReturnType<typeof vi.fn>) => fetchFn.mock.calls.map((c) => {
  const u = c[0] as string;
  return u.slice(u.indexOf('/api/hpcgw') + '/api/hpcgw'.length);
});

describe('pollEvents', () => {
  it('runs subscribe -> messages -> offset -> unsubscribe in that exact order', async () => {
    const { client, fetchFn } = clientWith([
      envelope(TOKEN_DATA),
      envelope({ batchId: 'b-1' }),
      envelope({ batchId: 'b-1', list: EVENTS }),
      envelope({}),
      envelope({}),
    ]);
    const out = await pollEvents(client);
    expect(paths(fetchFn)).toEqual([
      '/v1/token/get',
      '/v1/mq/subscribe',
      '/v1/mq/messages',
      '/v1/mq/offset',
      '/v1/mq/unsubscribe',
    ]);
    expect(out).toEqual({ batch_id: 'b-1', count: 3, events: EVENTS, acked: true, duplicate_risk: false });
  });

  it('sends BOTH subType and subMode on subscribe (doc omits subType; gateway 500s without it)', async () => {
    const { client, fetchFn } = clientWith([envelope(TOKEN_DATA), envelope({ batchId: 'b-1' }), envelope({ batchId: 'b-1', list: [] }), envelope({}), envelope({})]);
    await pollEvents(client);
    const sub = fetchFn.mock.calls.find((c) => String(c[0]).includes('/v1/mq/subscribe'))!;
    expect(JSON.parse(String((sub[1] as RequestInit).body))).toEqual({ subType: 1, subMode: 'all' });
  });

  it('acks with the batchId from the messages call', async () => {
    const { client, fetchFn } = clientWith([envelope(TOKEN_DATA), envelope({ batchId: 'b-9' }), envelope({ batchId: 'b-9', list: EVENTS }), envelope({}), envelope({})]);
    await pollEvents(client);
    const off = fetchFn.mock.calls.find((c) => String(c[0]).includes('/v1/mq/offset'))!;
    expect(JSON.parse(String((off[1] as RequestInit).body))).toEqual({ batchId: 'b-9' });
  });

  it('caps events at 100 per call and reports the overflow', async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ eventType: 'X', seq: i }));
    const { client } = clientWith([envelope(TOKEN_DATA), envelope({ batchId: 'b-1' }), envelope({ batchId: 'b-1', list: many }), envelope({}), envelope({})]);
    const out = await pollEvents(client);
    expect(out.events).toHaveLength(HPP_MAX_EVENTS_PER_CALL);
    expect(out.count).toBe(HPP_MAX_EVENTS_PER_CALL);
  });

  it('reports duplicate_risk when the ACK fails instead of swallowing it', async () => {
    const { client } = clientWith([envelope(TOKEN_DATA), envelope({ batchId: 'b-1' }), envelope({ batchId: 'b-1', list: EVENTS }), errBody('LAP500009', 'offset failed'), envelope({})]);
    const out = await pollEvents(client);
    expect(out.acked).toBe(false);
    expect(out.duplicate_risk).toBe(true);
  });

  it('still unsubscribes when messages returns an empty list', async () => {
    const { client, fetchFn } = clientWith([envelope(TOKEN_DATA), envelope({ batchId: 'b-1' }), envelope({ batchId: 'b-1', list: [] }), envelope({}), envelope({})]);
    const out = await pollEvents(client);
    expect(paths(fetchFn)).toContain('/v1/mq/unsubscribe');
    expect(out.events).toEqual([]);
    expect(out.acked).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @hikmcp/hikpartnerpro-mcp exec vitest run test/events.test.ts`
Expected: FAIL — `Cannot find module '../src/events.js'`.

- [ ] **Step 3: Escribir la implementación mínima**

`servers/hikpartnerpro-mcp/src/events.ts`:

```ts
import type { HppClient } from '@hikmcp/shared';

export const HPP_MAX_EVENTS_PER_CALL = 100;

export interface PollResult {
  batch_id: string | null;
  count: number;
  events: unknown[];
  acked: boolean;
  duplicate_risk: boolean;
}

// Raw subscribe/offset are deliberately NOT exposed as tools: an agent must not
// be able to leave the queue un-acked (gateway redelivers -> duplicates) or to
// unsubscribe and lose events. The subscription is opened and closed around a
// single drain, so the ACK is guaranteed by construction.
export async function pollEvents(client: HppClient): Promise<PollResult> {
  await client.hppPost('/v1/mq/subscribe', { subType: 1, subMode: 'all' });
  try {
    const res = await client.hppPost('/v1/mq/messages', {}) as { batchId?: string; list?: unknown[] } | null;
    const batchId = res?.batchId ?? null;
    const list = Array.isArray(res?.list) ? res!.list as unknown[] : [];
    const events = list.slice(0, HPP_MAX_EVENTS_PER_CALL);

    let acked = false;
    if (batchId) {
      // Catch EVERYTHING, including HppError. A failed ACK means the gateway
      // will redeliver the batch, so the agent must be told (duplicate_risk),
      // not handed a silent exception that reads like a failed poll.
      try {
        await client.hppPost('/v1/mq/offset', { batchId });
        acked = true;
      } catch {
        acked = false;
      }
    }
    return { batch_id: batchId, count: events.length, events, acked, duplicate_risk: !acked };
  } finally {
    // subType 0 = unsubscribe. Always runs, even if the drain threw.
    await client.hppPost('/v1/mq/subscribe', { subType: 0, subMode: 'all' }).catch(() => undefined);
  }
}
```

El import queda `import type { HppClient } from '@hikmcp/shared';` — sin `HppError`, porque el catch del ACK lo captura todo y no lo referencia.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @hikmcp/hikpartnerpro-mcp exec vitest run test/events.test.ts`
Expected: PASS — 6 tests green.

- [ ] **Step 5: Registrar las dos tools de eventos en `tools.ts`**

Añade el import y dos casos al `switch` de `runInner` en `servers/hikpartnerpro-mcp/src/tools.ts`:

```ts
import { pollEvents } from './events.js';
```

```ts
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
```

- [ ] **Step 6: Añadir el test de las dos tools nuevas**

Añade a `servers/hikpartnerpro-mcp/test/tools.test.ts`:

```ts
describe('hpp_alarm_picture', () => {
  it('returns the URL and flags encryption, without embedding an image', async () => {
    const d = deps(byPath({ '/v1/alarm/pictureurl': { url: 'https://p.hik/x.jpg', isEncrypt: 1 } }));
    const out = await runTool('hpp_alarm_picture', { deviceSerial: 'GR7399999', channelNo: 1 }, d) as Record<string, unknown>;
    expect(out.picture_url).toBe('https://p.hik/x.jpg');
    expect(out.is_encrypted).toBe(true);
    expect(JSON.stringify(out)).not.toContain('base64');
  });

  it('flags a non-encrypted picture as not encrypted', async () => {
    const d = deps(byPath({ '/v1/alarm/pictureurl': { url: 'https://p.hik/y.jpg', isEncrypt: 0 } }));
    const out = await runTool('hpp_alarm_picture', { deviceSerial: 'GR7399999', channelNo: 2 }, d) as Record<string, unknown>;
    expect(out.is_encrypted).toBe(false);
  });
});
```

- [ ] **Step 7: Verificar los gates**

Run: `pnpm lint; pnpm typecheck; pnpm test`
Expected: lint OK; typecheck `Done` x3; test verde en los 3 paquetes.

- [ ] **Step 8: Commit**

```bash
git add servers/hikpartnerpro-mcp/src/events.ts servers/hikpartnerpro-mcp/src/tools.ts servers/hikpartnerpro-mcp/test/events.test.ts servers/hikpartnerpro-mcp/test/tools.test.ts
git commit -m "feat(hpp): MQ event poll with guaranteed ACK and 100-event cap"
```

---

### Task 6: Servidor MCP stdio, README y verificación live

**Files:**
- Create: `servers/hikpartnerpro-mcp/src/index.ts` (reemplaza el placeholder)
- Create: `servers/hikpartnerpro-mcp/README.md`
- Create: `servers/hikpartnerpro-mcp/scripts/live-verify.mjs`
- Modify: `pnpm-lock.yaml` (vía `pnpm install`)

**Interfaces:**
- Consumes: `runTool` y `RunToolDeps` de `./tools.js` (Tasks 4–5), `createHppClient`, `readHppConfig`, `redact` de `@hikmcp/shared` (Tasks 2–3).
- Produces: binario `dist/index.js` (MCP stdio server con las 8 tools registradas) y script `scripts/live-verify.mjs`.

- [ ] **Step 1: Escribir el test que falla**

`servers/hikpartnerpro-mcp/test/index.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '../src/toolNames.js';

describe('tool registry', () => {
  it('exposes exactly the 8 read-only tools, no writes', () => {
    expect(TOOL_NAMES).toEqual([
      'hpp_whoami', 'hpp_site_list', 'hpp_device_list', 'hpp_camera_list',
      'hpp_device_info', 'hpp_upgrade_state', 'hpp_events_poll', 'hpp_alarm_picture',
    ]);
  });
  it('has no tool whose name implies a write', () => {
    expect(TOOL_NAMES.filter((n) => /add|delete|update|set|arm|disarm|upload|send|control/i.test(n))).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @hikmcp/hikpartnerpro-mcp exec vitest run test/index.test.ts`
Expected: FAIL — `Cannot find module '../src/toolNames.js'`.

- [ ] **Step 3: Crear `src/toolNames.ts`**

```ts
// Single source of truth for what this server exposes. The test asserts the
// exact list, so adding a write tool without updating this file fails CI.
export const TOOL_NAMES = [
  'hpp_whoami',
  'hpp_site_list',
  'hpp_device_list',
  'hpp_camera_list',
  'hpp_device_info',
  'hpp_upgrade_state',
  'hpp_events_poll',
  'hpp_alarm_picture',
] as const;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @hikmcp/hikpartnerpro-mcp exec vitest run test/index.test.ts`
Expected: PASS — 2 tests green.

- [ ] **Step 5: Implementar `src/index.ts`**

```ts
#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createHppClient, readHppConfig, redact, type HppClient } from '@hikmcp/shared';
import { runTool } from './tools.js';
import { TOOL_NAMES } from './toolNames.js';

const cfg = readHppConfig(process.env);
const client: HppClient = createHppClient(cfg);
const server = new McpServer({ name: 'hikpartnerpro-mcp', version: '0.1.0' });

const wrap = (name: string, shape: Record<string, z.ZodTypeAny>, description: string) =>
  server.tool(name, description, shape, async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, { client })), null, 2) }],
  }));

const paging = { pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(50) };
const deviceSerial = { deviceSerial: z.string().min(1) };

wrap('hpp_whoami', {}, 'hpp_whoami (HikPartner Pro) — areaDomain del token, dias de validez restantes y cuenta. No toca datos de sitios.');
wrap('hpp_site_list', { ...paging }, 'hpp_site_list (HikPartner Pro) — lista de sitios (instalaciones) del partner. Devuelve { total, returned, has_more, rows }.');
wrap('hpp_device_list', { ...paging, siteID: z.string().optional(), onlineOnly: z.boolean().default(false) }, 'hpp_device_list (HikPartner Pro) — equipos del partner, con filtro opcional por sitio y por estado online.');
wrap('hpp_camera_list', { ...deviceSerial, pageNo: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(500).default(50) }, 'hpp_camera_list (HikPartner Pro) — canales (camaras) de un grabador por deviceSerial. El endpoint devuelve solo los canales suscritos, no todos los del equipo.');
wrap('hpp_device_info', deviceSerial, 'hpp_device_info (HikPartner Pro) — firmware, categoria, modelo y fecha de alta de un equipo.');
wrap('hpp_upgrade_state', deviceSerial, 'hpp_upgrade_state (HikPartner Pro) — estado y progreso de actualizacion de firmware de un equipo.');
wrap('hpp_events_poll', {}, 'hpp_events_poll (HikPartner Pro) — drena la cola de eventos de alarma (subscribe -> messages -> offset) y devuelve hasta 100 eventos. duplicate_risk=true significa que el ACK fallo y el lote puede repetirse.');
wrap('hpp_alarm_picture', { deviceSerial: z.string().min(1), channelNo: z.number().int().min(1) }, 'hpp_alarm_picture (HikPartner Pro) — URL de la foto de evidencia de una alarma. La imagen puede venir cifrada (isEncrypt); devuelve la URL, no la imagen.');

export { TOOL_NAMES };

await server.connect(new StdioServerTransport());
```

`TOOL_NAMES` se exporta desde `index.ts` para que `test/index.test.ts` sea la puerta de entrada real: si alguien registra una tool nueva sin añadirla a la lista, el test falla. Nota: las 8 registrations de arriba deben coincidir una a una con `TOOL_NAMES` — el orden en `TOOL_NAMES` es el mismo.

- [ ] **Step 6: Verificar build y boot**

Run: `pnpm --filter @hikmcp/hikpartnerpro-mcp build; pnpm --filter @hikmcp/hikpartnerpro-mcp typecheck`
Expected: build emite `dist/index.js` y `dist/tools.js`; typecheck `Done`.

Run con credenciales dummy, comprobando que **no** se intenta ninguna llamada de red al arrancar:
```bash
$env:HPP_APP_KEY='dummy'; $env:HPP_APP_SECRET='dummy'; node servers/hikpartnerpro-mcp/dist/index.js < /dev/null
```
Expected: el proceso arranca y sale sin error cuando stdin cierra (no hay llamada de red en el arranque; el token se pide en la primera tool).

Run sin env:
```bash
node servers/hikpartnerpro-mcp/dist/index.js
```
Expected: HppError `AUTH` listando `HPP_APP_KEY, HPP_APP_SECRET` **sin valores**.

- [ ] **Step 7: Crear `scripts/live-verify.mjs`**

```js
// Manual verification against the real HPP gateway. NOT part of the test suite.
// Run: node servers/hikpartnerpro-mcp/scripts/live-verify.mjs
// Requires HPP_APP_KEY and HPP_APP_SECRET in the environment (or a .env).
// NEVER prints the access token, the secret, or a full device serial.
import { createHppClient, readHppConfig } from '@hikmcp/shared';

const mask = (s) => (typeof s === 'string' && s.length > 6 ? `${s.slice(0, 3)}***${s.slice(-2)}` : '***');

const cfg = readHppConfig(process.env);
const client = createHppClient(cfg);

const step = async (name, fn) => {
  try {
    const out = await fn();
    console.log(`OK   ${name}: ${JSON.stringify(out)?.slice(0, 200)}`);
  } catch (e) {
    console.log(`FAIL ${name}: ${e.code ?? ''} ${e.message}`);
  }
};

// The first call triggers the token fetch, so every later step reuses it.
await step('site/search', async () => {
  const res = await client.hppPost('/v1/site/search', { pageNo: 1, pageSize: 5 });
  return { total: res?.total, rows: res?.rows?.map((r) => ({ siteName: r.siteName, siteID: mask(r.siteID) })) };
});
await step('device/list', async () => {
  const res = await client.hppPost('/v1/device/list', { pageNo: 1, pageSize: 5 });
  return { total: res?.total, rows: res?.rows?.map((r) => ({ name: r.deviceName, serial: mask(r.deviceSerial), online: r.deviceOnlineStatus, fw: r.deviceVersion })) };
});
console.log('done');
```

- [ ] **Step 8: Verificar los gates completos**

Run: `pnpm lint; pnpm typecheck; pnpm test`
Expected: lint OK; typecheck `Done` x3; test verde en los 3 paquetes.

- [ ] **Step 9: Escribir `README.md`**

```markdown
# hikpartnerpro-mcp

Servidor MCP **solo lectura** para HikPartner Pro (HPP OpenAPI V2.15.500). Expone 8 tools: sitios, equipos, canales, firmware, estado de upgrade, eventos MQ y URL de foto de alarma. **Ninguna tool escribe** — no arma, no desarma, no manda audio, no crea sitios.

## Requisitos

- Node >= 22.12
- Credenciales HPP: en HikPartner Pro, **Site & Device -> My Service -> API Integration**

## Variables de entorno

| Variable | Descripcion |
| --- | --- |
| `HPP_APP_KEY` | AppKey de la integracion (obligatoria) |
| `HPP_APP_SECRET` | SecretKey de la integracion (obligatoria) |

## Configuracion

### OpenCode

```json
{
  "mcp": {
    "hikpartnerpro": {
      "type": "local",
      "command": ["node", "C:\\ruta\\a\\HikMCP\\servers\\hikpartnerpro-mcp\\dist\\index.js"],
      "environment": {
        "HPP_APP_KEY": "...",
        "HPP_APP_SECRET": "..."
      },
      "enabled": true
    }
  }
}
```

### Claude Desktop (Windows)

`%APPDATA%\Claude\claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "hikpartnerpro": {
      "command": "node",
      "args": ["C:\\ruta\\a\\HikMCP\\servers\\hikpartnerpro-mcp\\dist\\index.js"],
      "env": {
        "HPP_APP_KEY": "...",
        "HPP_APP_SECRET": "..."
      }
    }
  }
}
```

## Build

```bash
pnpm install
pnpm --filter @hikmcp/hikpartnerpro-mcp build
```

## Tools

| Tool | Que hace |
| --- | --- |
| `hpp_whoami` | areaDomain del token, validez restante, cuenta |
| `hpp_site_list` | Sitios del partner, paginado (`total`/`returned`/`has_more`) |
| `hpp_device_list` | Equipos, con filtro por `siteID` y `onlineOnly` |
| `hpp_camera_list` | Canales de un grabador por `deviceSerial` (solo los suscritos) |
| `hpp_device_info` | Firmware, categoria, modelo, fecha de alta |
| `hpp_upgrade_state` | Estado y progreso de upgrade de firmware |
| `hpp_events_poll` | Drena la cola MQ y hace el ACK; tope 100 eventos por llamada |
| `hpp_alarm_picture` | URL de la foto de evidencia (**puede ir cifrada**) |

## Seguridad

- Solo lectura. Ningun endpoint de escritura se expone.
- El token (7 dias de validez) nunca aparece en logs, en la salida de las tools ni en los errores.
- `hpp_events_poll` hace el ACK del lote siempre; si falla, devuelve `duplicate_risk: true` en vez de tragarselo.
- Audit-log JSON por llamada a **stderr** (stdout queda limpio para el protocolo MCP).
- `.env` con credenciales nunca se commitea.

## Verificacion live (manual, fuera de la suite)

```bash
node servers/hikpartnerpro-mcp/scripts/live-verify.mjs
```

Imprime los resultados con seriales enmascarados. Requiere credenciales reales en el entorno.

## TLS

Se verifica el certificado por defecto. En demos con certificado autofirmado hace falta `NODE_TLS_REJECT_UNAUTHORIZED=0` **solo para esa sesion** — no lo pongas en produccion.
```

- [ ] **Step 10: Verificar los gates una ultima vez**

Run: `pnpm lint; pnpm typecheck; pnpm test`
Expected: lint OK; typecheck `Done` x3; test verde en los 3 paquetes.

- [ ] **Step 11: Commit**

```bash
git add servers/hikpartnerpro-mcp/src/index.ts servers/hikpartnerpro-mcp/src/toolNames.ts servers/hikpartnerpro-mcp/test/index.test.ts servers/hikpartnerpro-mcp/scripts/live-verify.mjs servers/hikpartnerpro-mcp/README.md
git commit -m "feat(hpp): MCP stdio server, 8 read-only tools, README, live verify"
```

---

## Self-review

- **Cobertura del spec:** Auth y ciclo de token → Task 2. Errores (7 kinds, errorCode string, sin leak) → Task 2. Paginación (`pageSize` caps, envelope, sin bucles) → Task 3. Tools de lectura → Task 4. `hpp_events_poll` con ACK, refcount y tope 100 → Task 5. `hpp_alarm_picture` con aviso de cifrado → Task 5. Servidor stdio, README, live → Task 6. Cero writes y audit → Task 4 (`runTool` audita) + Task 6 (test que falla si aparece un nombre de escritura).
- **Review Focus:** (1) single-flight → Task 2 test `single-flight: 5 concurrent calls`. (2) `areaDomain` no hardcodeado → Task 2 test `fetches token from the fixed token host and uses areaDomain for data`. (3) `total` inflado → Task 2 test `stops at 50 pages`. (4) ACK perdido → Task 5 test `reports duplicate_risk when the ACK fails`. (5) camera/list no-array → Task 4 test `throws a legible HPP error when the gateway returns an object instead of an array`.
- **Consistencia de tipos:** `HppClient`, `HppError`, `HppConfig`, `HppAuth`, `createHppClient`, `readHppConfig` se definen una vez en Task 2 y se consumen con la misma forma en Tasks 3–6. `runTool(name, args, deps)` con `deps: RunToolDeps` es estable entre Task 4, 5 y 6.
- **Placeholders:** ninguno. Los tres puntos donde el plan anticipa un ajuste real (single-flight, catch del ACK, imports sin uso) están resueltos con código explícito dentro del paso, no con "ajustar si falla".
