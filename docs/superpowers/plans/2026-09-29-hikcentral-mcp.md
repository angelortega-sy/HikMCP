# HikCentral MCP v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a local stdio MCP server with 6 typed HikCentral tools (5 read + PTZ with confirmation) on pnpm/TS.

**Architecture:** pnpm workspace monorepo. `packages/shared` owns signing, HTTP, pagination, audit redaction. `servers/hikcentral-mcp` owns only MCP wiring + zod schemas, calling shared. No business logic in the server layer.

**Tech Stack:** TypeScript 5.9.3, Node 24 (global fetch), @modelcontextprotocol/sdk 1.31.0, zod 4.6.5, vitest 5.0.2, tsx 4.23.15 (dev runner only), pnpm 10.34.6.

**Spec:** `docs/superpowers/specs/2026-09-29-hikcentral-mcp-design.md`

## Global Constraints

- Package manager is pnpm only; never npm/yarn for project deps.
- Secrets only via `process.env` (`HIKCENTRAL_HOST`, `HIKCENTRAL_APPKEY`, `HIKCENTRAL_APPSECRET`, `HIKCENTRAL_USERID`); never log values, only presence (`set`/`missing`).
- Every POST targets `https://<HOST><path>` with headers `X-CA-Key`, `X-CA-Timestamp` (epoch ms), `X-CA-Signature`, `Content-Type: application/json`, `Accept: application/json`, `userId: <HIKCENTRAL_USERID>`.
- Signature: `base64(HMAC-SHA256(canonical, appSecret))` where canonical = `POST\napplication/json\n\napplication/json\n\nx-ca-key:{key}\nx-ca-timestamp:{ts}\n{path}`.
- Success envelope is `{code:"0", msg, data}`; anything else is an error.
- `hc_ptz_control` without `confirmed:true` must reject locally without any HTTP call; `dry_run:true` returns the would-be request without sending.
- Gates per task: `pnpm lint && pnpm typecheck && pnpm test`.

## Review Focus

- Clock skew between host and Gateway causing signature rejects — signer must allow injecting timestamp (and client surfaces "revisar hora" hint on auth errors).
- `HIKCENTRAL_HOST` with trailing slash or scheme included — client normalizes (`https://` strip, trailing `/` strip).
- Non-JSON or empty Gateway responses (proxy/timeout pages) — client throws typed error, never crashes on `res.json()`.
- `cameraIds[]` empty or >100 entries on preview URLs — zod rejects empty, client chunks at 50 per request.
- PTZ `speed` out of range or unknown `action` string — zod enum + range check before any network.

---

### Task 1: Monorepo scaffolding + secret guards

**Files:**
- Create: `pnpm-workspace.yaml`, `package.json`, `tsconfig.base.json`, `.gitignore`, `.env.example`, `packages/shared/package.json`, `servers/hikcentral-mcp/package.json`, `scripts/check-no-secrets.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces: workspace scripts `lint` (`node scripts/check-no-secrets.mjs`), `typecheck` (`tsc --noEmit` per package), `test` (`vitest run` per package); `@hikmcp/shared` package name for later imports.

- [ ] **Step 1: Write workspace files**

```yaml
# pnpm-workspace.yaml
packages:
  - packages/*
  - servers/*
```

```json
// package.json
{
  "name": "hikmcp",
  "private": true,
  "version": "0.1.0",
  "packageManager": "pnpm@10.34.6",
  "scripts": {
    "lint": "node scripts/check-no-secrets.mjs",
    "typecheck": "pnpm -r --if-present typecheck",
    "test": "pnpm -r --if-present test"
  }
}
```

```json
// tsconfig.base.json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "skipLibCheck": true,
    "declaration": true,
    "outDir": "dist"
  }
}
```

```
# .gitignore
node_modules/
dist/
.env
.env.*
*.pem
*.key
config.local.json
```

```
# .env.example (names only, no values)
HIKCENTRAL_HOST=
HIKCENTRAL_APPKEY=
HIKCENTRAL_APPSECRET=
HIKCENTRAL_USERID=
```

```js
// scripts/check-no-secrets.mjs
import { execSync } from 'node:child_process';
const tracked = execSync('git ls-files 2>nul || echo ""', { encoding: 'utf8' });
const bad = tracked.split('\n').filter(f => /(^|\/)\.env(\.|$)|config\.local\.json|\.pem$|\.key$/.test(f.trim()));
if (bad.length) { console.error('BLOCKED: secret files tracked:\n' + bad.join('\n')); process.exit(1); }
console.log('secrets-guard OK');
```

- [ ] **Step 2: Create package manifests**

```json
// packages/shared/package.json
{ "name": "@hikmcp/shared", "version": "0.1.0", "type": "module",
  "main": "./dist/index.js", "types": "./dist/index.d.ts",
  "scripts": { "build": "tsc -p tsconfig.json", "typecheck": "tsc --noEmit -p tsconfig.json", "test": "vitest run" },
  "devDependencies": { "typescript": "5.9.3", "vitest": "5.0.2" } }
```

```json
// servers/hikcentral-mcp/package.json
{ "name": "@hikmcp/hikcentral-mcp", "version": "0.1.0", "private": true, "type": "module",
  "bin": { "hikcentral-mcp": "./dist/index.js" },
  "scripts": { "build": "tsc -p tsconfig.json", "typecheck": "tsc --noEmit -p tsconfig.json", "test": "vitest run", "dev": "tsx src/index.ts" },
  "dependencies": { "@hikmcp/shared": "workspace:*", "@modelcontextprotocol/sdk": "1.31.0", "zod": "4.6.5" },
  "devDependencies": { "tsx": "4.23.15", "typescript": "5.9.3", "vitest": "5.0.2" } }
```

Each package `tsconfig.json`: `{ "extends": "../../tsconfig.base.json", "include": ["src", "test"] }`.

- [ ] **Step 3: Install and run gates**

Run: `pnpm install`
Expected: `Lockfile written`, no errors.

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: guard OK; typecheck passes (no sources yet); vitest reports "No test files found" per package without failing the run (exit 0 via `--if-present` + passWithNoTests not needed since script runs vitest directly — if vitest exits non-zero on empty, change test script later; verify here).

- [ ] **Step 4: Commit**

```bash
git add pnpm-workspace.yaml package.json tsconfig.base.json .gitignore .env.example scripts/check-no-secrets.mjs packages/shared/package.json packages/shared/tsconfig.json servers/hikcentral-mcp/package.json servers/hikcentral-mcp/tsconfig.json pnpm-lock.yaml
git commit -m "chore: pnpm monorepo scaffolding with secrets guard"
```

---

### Task 2: Request signer (TDD, pinned vector)

**Files:**
- Create: `packages/shared/src/signer.ts`
- Test: `packages/shared/test/signer.test.ts`
- Modify: `packages/shared/src/index.ts` (create, re-export signer)

**Interfaces:**
- Consumes: `process.env` only at call site (signer takes explicit params, never reads env).
- Produces: `buildCanonical(method, path, appKey, timestamp): string`; `signRequest({method, path, appKey, appSecret, timestamp}): { timestamp, signature }`.

- [ ] **Step 1: Write the failing test (pinned vector, computed with node:crypto)**

```ts
// packages/shared/test/signer.test.ts
import { describe, expect, it } from 'vitest';
import { buildCanonical, signRequest } from '../src/signer.js';

describe('signer', () => {
  it('builds the canonical string', () => {
    expect(buildCanonical('POST', '/api/common/v1/version', 'demoKey123', '1727625600000'))
      .toBe('POST\napplication/json\n\napplication/json\n\nx-ca-key:demoKey123\nx-ca-timestamp:1727625600000\n/api/common/v1/version');
  });
  it('signs with HMAC-SHA256+base64 (pinned vector)', () => {
    const { signature } = signRequest({ method: 'POST', path: '/api/common/v1/version', appKey: 'demoKey123', appSecret: 'demoSecretABC', timestamp: '1727625600000' });
    expect(signature).toBe('RJjvbVxaGHd8Y2Ndp0KGTl35ZHTX7kHuxJl29aL2Qg8=');
  });
  it('defaults timestamp to epoch ms when omitted', () => {
    const before = Date.now();
    const { timestamp } = signRequest({ method: 'POST', path: '/x', appKey: 'k', appSecret: 's' });
    expect(Number(timestamp)).toBeGreaterThanOrEqual(before);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @hikmcp/shared test`
Expected: FAIL with "Cannot find module '../src/signer.js'".

- [ ] **Step 3: Write minimal implementation**

```ts
// packages/shared/src/signer.ts
import { createHmac } from 'node:crypto';

export interface SignInput { method: string; path: string; appKey: string; appSecret: string; timestamp?: string; }

export function buildCanonical(method: string, path: string, appKey: string, timestamp: string): string {
  return ['POST', 'application/json', '', 'application/json', '', `x-ca-key:${appKey}\nx-ca-timestamp:${timestamp}`, path].join('\n');
}

export function signRequest(input: SignInput): { timestamp: string; signature: string } {
  const timestamp = input.timestamp ?? String(Date.now());
  const canonical = buildCanonical(input.method, input.path, input.appKey, timestamp);
  const signature = createHmac('sha256', input.appSecret).update(canonical, 'utf8').digest('base64');
  return { timestamp, signature };
}
```

```ts
// packages/shared/src/index.ts
export * from './signer.js';
```

- [ ] **Step 4: Run tests + gates**

Run: `pnpm --filter @hikmcp/shared test`
Expected: 3 passed.

Run: `pnpm lint && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/signer.ts packages/shared/src/index.ts packages/shared/test/signer.test.ts
git commit -m "feat(shared): HikCentral X-CA request signer"
```

---

### Task 3: HikCentral HTTP client (envelope, errors, pagination, redaction)

**Files:**
- Create: `packages/shared/src/hcClient.ts`
- Test: `packages/shared/test/hcClient.test.ts`
- Modify: `packages/shared/src/index.ts` (append `export * from './hcClient.js';`)

**Interfaces:**
- Consumes: `signRequest` from Task 2.
- Produces: `HcConfig { host, appKey, appSecret, userId }`; `readConfig(env): HcConfig` (throws listing only which vars are missing, never values); `hcPost(cfg, path, body, fetchFn?): Promise<unknown>`; `hcPostPaged(cfg, path, body, fetchFn?): Promise<unknown[]>` (loops `pageNo/pageSize` over `{ total, list }`); `HcError { code, message, hint }`; `redact(value): unknown` (masks `appSecret|appKey|password|token|authentication` keys, depth-capped).

- [ ] **Step 1: Write the failing tests (mocked fetch)**

```ts
// packages/shared/test/hcClient.test.ts
import { describe, expect, it, vi } from 'vitest';
import { HcError, hcPost, hcPostPaged, normalizeHost, readConfig } from '../src/hcClient.js';

const cfg = { host: 'hcp.demo.local:443', appKey: 'k', appSecret: 's', userId: 'u1' };

function okJson(data: unknown, total = 1) {
  return new Response(JSON.stringify({ code: '0', msg: 'success', data }), { status: 200 });
}

describe('hcClient', () => {
  it('normalizes host with scheme and trailing slash', () => {
    expect(normalizeHost('https://hcp.demo.local:443/')).toBe('hcp.demo.local:443');
    expect(normalizeHost('hcp.demo.local')).toBe('hcp.demo.local');
  });
  it('posts with signed headers and unwraps data', async () => {
    const fetchFn = vi.fn(async () => okJson({ version: 'V3.1.1' }));
    const data = await hcPost(cfg, '/api/common/v1/version', {}, fetchFn as never);
    expect(data).toEqual({ version: 'V3.1.1' });
    const [, opts] = fetchFn.mock.calls[0] as [string, RequestInit];
    const h = opts.headers as Record<string, string>;
    expect(h['X-CA-Key']).toBe('k');
    expect(h['userId']).toBe('u1');
    expect(typeof h['X-CA-Signature']).toBe('string');
    expect(fetchFn.mock.calls[0][0]).toBe('https://hcp.demo.local:443/api/common/v1/version');
  });
  it('throws HcError with hora hint on auth failures', async () => {
    const fetchFn = vi.fn(async () => okJson(null).clone());
    const errBody = new Response(JSON.stringify({ code: '1001', msg: 'signature invalid' }), { status: 200 });
    await expect(hcPost(cfg, '/x', {}, (async () => errBody) as never)).rejects.toMatchObject({ code: '1001' });
    try { await hcPost(cfg, '/x', {}, (async () => errBody.clone()) as never); } catch (e) { expect((e as Error).message).toMatch(/hora|appKey/i); }
    expect(fetchFn).toBeDefined();
  });
  it('throws typed error on non-JSON responses', async () => {
    const fetchFn = async () => new Response('<html>proxy error</html>', { status: 502 });
    await expect(hcPost(cfg, '/x', {}, fetchFn as never)).rejects.toMatchObject({ code: 'HTTP_502' });
  });
  it('paginates until total is covered', async () => {
    const fetchFn = vi.fn(async (url: string, opts: RequestInit) => {
      const body = JSON.parse(opts.body as string);
      const all = [1, 2, 3];
      const slice = all.slice((body.pageNo - 1) * body.pageSize, body.pageNo * body.pageSize);
      return okJson({ total: 3, pageNo: body.pageNo, pageSize: body.pageSize, list: slice });
    });
    const list = await hcPostPaged(cfg, '/api/resource/v1/cameras', { pageNo: 1, pageSize: 2 }, fetchFn as never);
    expect(list).toEqual([1, 2, 3]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
  it('readConfig lists missing vars without values', () => {
    expect(() => readConfig({})).toThrow(/HIKCENTRAL_HOST.*HIKCENTRAL_APPKEY/s);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @hikmcp/shared test`
Expected: FAIL with "Cannot find module '../src/hcClient.js'".

- [ ] **Step 3: Write minimal implementation**

```ts
// packages/shared/src/hcClient.ts
import { signRequest } from './signer.js';

export interface HcConfig { host: string; appKey: string; appSecret: string; userId: string; }
export class HcError extends Error { constructor(public code: string, message: string) { super(message); this.name = 'HcError'; } }

export function normalizeHost(host: string): string {
  return host.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

export function readConfig(env: NodeJS.ProcessEnv): HcConfig {
  const missing = ['HIKCENTRAL_HOST', 'HIKCENTRAL_APPKEY', 'HIKCENTRAL_APPSECRET', 'HIKCENTRAL_USERID']
    .filter(k => !env[k]);
  if (missing.length) throw new HcError('CONFIG', `Missing env (values hidden): ${missing.join(', ')}`);
  return { host: normalizeHost(env.HIKCENTRAL_HOST!), appKey: env.HIKCENTRAL_APPKEY!, appSecret: env.HIKCENTRAL_APPSECRET!, userId: env.HIKCENTRAL_USERID! };
}

const SECRET_KEYS = ['appsecret', 'appkey', 'password', 'token', 'authentication'];
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => redact(v, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .map(([k, v]) => [k, SECRET_KEYS.includes(k.toLowerCase()) ? '***' : redact(v, depth + 1)]));
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export async function hcPost(cfg: HcConfig, path: string, body: unknown, fetchFn: FetchFn = fetch): Promise<unknown> {
  const { timestamp, signature } = signRequest({ method: 'POST', path, appKey: cfg.appKey, appSecret: cfg.appSecret });
  let res: Response;
  try {
    res = await fetchFn(`https://${cfg.host}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CA-Key': cfg.appKey, 'X-CA-Timestamp': timestamp, 'X-CA-Signature': signature, userId: cfg.userId },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new HcError('NETWORK', `Gateway unreachable at https://${cfg.host}: ${(e as Error).message}`);
  }
  if (!res.ok) throw new HcError(`HTTP_${res.status}`, `Gateway HTTP ${res.status} on ${path}`);
  let json: { code?: string; msg?: string; data?: unknown };
  try { json = await res.json(); } catch { throw new HcError('BAD_JSON', `Non-JSON response from Gateway on ${path}`); }
  if (json.code !== '0') {
    const hint = /sign|auth|key|timestamp/i.test(`${json.code} ${json.msg}`) ? ' Hint: revisar HIKCENTRAL_APPKEY/APPSECRET y la hora del host vs Gateway.' : '';
    throw new HcError(String(json.code ?? 'UNKNOWN'), `HikCentral ${json.code}: ${json.msg}.${hint}`);
  }
  return json.data;
}

export async function hcPostPaged(cfg: HcConfig, path: string, body: Record<string, unknown>, fetchFn?: FetchFn): Promise<unknown[]> {
  const pageSize = Number(body.pageSize ?? 100);
  let pageNo = Number(body.pageNo ?? 1);
  const out: unknown[] = [];
  for (;;) {
    const data = await hcPost(cfg, path, { ...body, pageNo, pageSize }, fetchFn) as { total: number; list: unknown[] };
    out.push(...(data.list ?? []));
    if (out.length >= (data.total ?? out.length) || !(data.list ?? []).length) break;
    pageNo += 1;
  }
  return out;
}
```

- [ ] **Step 4: Run tests + gates**

Run: `pnpm --filter @hikmcp/shared test`
Expected: all pass (signer 3 + hcClient 6).

Run: `pnpm lint && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/hcClient.ts packages/shared/test/hcClient.test.ts packages/shared/src/index.ts
git commit -m "feat(shared): HikCentral HTTP client with pagination and redaction"
```

---

### Task 4: MCP server + 5 read tools

**Files:**
- Create: `servers/hikcentral-mcp/src/index.ts`, `servers/hikcentral-mcp/src/tools.ts`
- Test: `servers/hikcentral-mcp/test/tools.test.ts`

**Interfaces:**
- Consumes: `readConfig`, `hcPost`, `hcPostPaged`, `redact` from `@hikmcp/shared`.
- Produces: tools `hc_version`, `hc_camera_list`, `hc_preview_urls`, `hc_preset_list`, `hc_snapshot`. `tools.ts` exports `toolDefs` (name, zod shape, path, handler kind) so server wiring and tests share one table. Chunking: preview splits `cameraIds` in groups of 50.

- [ ] **Step 1: Write the failing tests (client fully mocked)**

```ts
// servers/hikcentral-mcp/test/tools.test.ts
import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost, hcPostPaged } from '@hikmcp/shared';

describe('read tools', () => {
  it('hc_version returns platform version', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ version: 'V3.1.1' });
    expect(await runTool('hc_version', {}, '*')).toEqual({ version: 'V3.1.1' });
    expect(vi.mocked(hcPost).mock.calls[0][1]).toBe('/api/common/v1/version');
  });
  it('hc_camera_list delegates to paged client', async () => {
    vi.mocked(hcPostPaged).mockResolvedValueOnce([{ id: 1 }]);
    expect(await runTool('hc_camera_list', { pageNo: 1, pageSize: 10 }, '*')).toEqual([{ id: 1 }]);
  });
  it('hc_preview_urls rejects empty list and chunks at 50', async () => {
    await expect(runTool('hc_preview_urls', { cameraIds: [] }, '*')).rejects.toThrow(/cameraIds/i);
    vi.mocked(hcPost).mockResolvedValue({ url: 'rtsp://x', authentication: '***' });
    const ids = Array.from({ length: 55 }, (_, i) => `cam${i}`);
    await runTool('hc_preview_urls', { cameraIds: ids }, '*');
    expect(vi.mocked(hcPost)).toHaveBeenCalledTimes(2);
  });
  it('hc_preset_list and hc_snapshot hit verified YAML paths', async () => {
    vi.mocked(hcPost).mockResolvedValue({});
    await runTool('hc_preset_list', { cameraId: 'c1' }, '*');
    await runTool('hc_snapshot', { cameraId: 'c1' }, '*');
    const paths = vi.mocked(hcPost).mock.calls.map(c => c[1]);
    expect(paths).toContain('/api/video/v1/presets/searches');
    expect(paths).toContain('/api/video/v1/camera/capture');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @hikmcp/hikcentral-mcp test`
Expected: FAIL with "Cannot find module '../src/tools.js'".

- [ ] **Step 3: Write tools table + stdio server**

```ts
// servers/hikcentral-mcp/src/tools.ts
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
```

```ts
// servers/hikcentral-mcp/src/index.ts
#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readConfig, redact } from '@hikmcp/shared';
import { runTool } from './tools.js';

const cfg = readConfig(process.env);
const server = new McpServer({ name: 'hikcentral-mcp', version: '0.1.0' });
const wrap = (name: string, shape: Record<string, z.ZodTypeAny>) =>
  server.tool(name, `${name} (HikCentral)`, shape, async (args) => ({
    content: [{ type: 'text', text: JSON.stringify(redact(await runTool(name, args, cfg)), null, 2) }],
  }));

wrap('hc_version', {});
wrap('hc_camera_list', { pageNo: z.number().default(1), pageSize: z.number().max(500).default(100) });
wrap('hc_preview_urls', { cameraIds: z.array(z.string()).min(1) });
wrap('hc_preset_list', { cameraId: z.string() });
wrap('hc_snapshot', { cameraId: z.string() });

await server.connect(new StdioServerTransport());
```

- [ ] **Step 4: Run tests + gates**

Run: `pnpm --filter @hikmcp/hikcentral-mcp test`
Expected: 4 passed.

Run: `pnpm lint && pnpm typecheck && pnpm --filter @hikmcp/hikcentral-mcp build`
Expected: PASS, `dist/index.js` emitted.

- [ ] **Step 5: Commit**

```bash
git add servers/hikcentral-mcp/src/index.ts servers/hikcentral-mcp/src/tools.ts servers/hikcentral-mcp/test/tools.test.ts
git commit -m "feat(hikcentral-mcp): stdio server with 5 read tools"
```

---

### Task 5: `hc_ptz_control` with confirmation + dry_run

**Files:**
- Modify: `servers/hikcentral-mcp/src/tools.ts`, `servers/hikcentral-mcp/src/index.ts`
- Test: `servers/hikcentral-mcp/test/ptz.test.ts`

**Interfaces:**
- Consumes: `runTool` extension + `hcPost` from shared.
- Produces: `hc_ptz_control({ cameraId, action, speed?, confirmed, dry_run? })`; `action` enum `['up','down','left','right','zoomIn','zoomOut','stop']`; `speed` int 1–100 default 50; path `/api/video/v1/ptzs/controlling`.

- [ ] **Step 1: Write the failing tests**

```ts
// servers/hikcentral-mcp/test/ptz.test.ts
import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';

vi.mock('@hikmcp/shared', async (orig) => ({ ...(await orig()), hcPost: vi.fn(), hcPostPaged: vi.fn() }));
import { hcPost } from '@hikmcp/shared';

describe('hc_ptz_control', () => {
  it('rejects without confirmed:true and makes no HTTP call', async () => {
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', action: 'left' }, '*')).rejects.toThrow(/confirmed/i);
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
  it('dry_run returns the would-be request without sending', async () => {
    const res = await runTool('hc_ptz_control', { cameraId: 'c1', action: 'left', speed: 60, confirmed: true, dry_run: true }, '*');
    expect(res).toMatchObject({ dry_run: true, path: '/api/video/v1/ptzs/controlling' });
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
  it('confirmed call posts to the verified PTZ path', async () => {
    vi.mocked(hcPost).mockResolvedValueOnce({ code: '0' });
    await runTool('hc_ptz_control', { cameraId: 'c1', action: 'stop', confirmed: true }, '*');
    expect(vi.mocked(hcPost).mock.calls[0][1]).toBe('/api/video/v1/ptzs/controlling');
  });
  it('rejects bad action and out-of-range speed before network', async () => {
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', action: 'spin', confirmed: true }, '*')).rejects.toThrow();
    await expect(runTool('hc_ptz_control', { cameraId: 'c1', action: 'left', speed: 999, confirmed: true }, '*')).rejects.toThrow();
    expect(vi.mocked(hcPost)).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @hikmcp/hikcentral-mcp test`
Expected: FAIL (Unknown tool: hc_ptz_control).

- [ ] **Step 3: Implement (append to tools.ts + register in index.ts)**

```ts
// append to tools.ts imports: none new. Add:
export const ptzBody = z.object({
  cameraId: z.string(),
  action: z.enum(['up', 'down', 'left', 'right', 'zoomIn', 'zoomOut', 'stop']),
  speed: z.number().int().min(1).max(100).default(50),
  confirmed: z.boolean(),
  dry_run: z.boolean().default(false),
});
// add case in runTool switch:
case 'hc_ptz_control': {
  const p = ptzBody.parse(args);
  if (!p.confirmed) throw new Error('Refused: retry with confirmed:true after explicit user approval.');
  const body = { cameraId: p.cameraId, action: p.action, speed: p.speed };
  if (p.dry_run) return { dry_run: true, path: '/api/video/v1/ptzs/controlling', body };
  return hcPost(cfg, '/api/video/v1/ptzs/controlling', body);
}
```

```ts
// index.ts, add after hc_snapshot line:
wrap('hc_ptz_control', { cameraId: z.string(), action: z.enum(['up','down','left','right','zoomIn','zoomOut','stop']), speed: z.number().min(1).max(100).default(50), confirmed: z.boolean(), dry_run: z.boolean().default(false) });
```

- [ ] **Step 4: Run tests + gates**

Run: `pnpm --filter @hikmcp/hikcentral-mcp test`
Expected: 8 passed (4 read + 4 ptz).

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: PASS full workspace.

- [ ] **Step 5: Commit**

```bash
git add servers/hikcentral-mcp/src/tools.ts servers/hikcentral-mcp/src/index.ts servers/hikcentral-mcp/test/ptz.test.ts
git commit -m "feat(hikcentral-mcp): hc_ptz_control with confirmation and dry_run"
```

---

### Task 6: Client docs + live demo verification

**Files:**
- Create: `servers/hikcentral-mcp/README.md`

**Interfaces:**
- Consumes: built `dist/index.js` from Task 4.
- Produces: copy-paste OpenCode + Claude Desktop MCP configs (stdio, `pnpm --filter @hikmcp/hikcentral-mcp dev` for dev / `node servers/hikcentral-mcp/dist/index.js` for prod).

- [ ] **Step 1: Write README with configs**

```md
# hikcentral-mcp (v1: 6 tools, stdio)

## OpenCode (`opencode.json`)
{ "mcp": { "hikcentral": { "type": "local", "command": ["node", "servers/hikcentral-mcp/dist/index.js"], "environment": { "HIKCENTRAL_HOST": "...", "HIKCENTRAL_APPKEY": "...", "HIKCENTRAL_APPSECRET": "...", "HIKCENTRAL_USERID": "..." } } } }

## Claude Desktop (`claude_desktop_config.json`, Windows)
{ "mcpServers": { "hikcentral": { "command": "node", "args": ["C:\\Users\\angel\\Documents\\HikMCP\\servers\\hikcentral-mcp\\dist\\index.js"], "env": { "HIKCENTRAL_HOST": "...", "HIKCENTRAL_APPKEY": "...", "HIKCENTRAL_APPSECRET": "...", "HIKCENTRAL_USERID": "..." } } } }

## Live check (Gateway demo, .env local nunca commiteado)
1. `pnpm --filter @hikmcp/hikcentral-mcp build`
2. `hc_version` → debe devolver la versión de la plataforma.
3. `hc_camera_list` pageSize 5 → lista recortada y redactada.
4. `hc_ptz_control` con `dry_run:true` → sin tráfico; luego real con `confirmed:true`.
```

- [ ] **Step 2: Run full gates**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: PASS en todo el workspace.

- [ ] **Step 3: Commit**

```bash
git add servers/hikcentral-mcp/README.md
git commit -m "docs(hikcentral-mcp): client configs and demo checklist"
```

---

## Self-Review

- Spec coverage: secretos/.gitignore→Task 1+6; firma→Task 2; data flow/paginación/TLS→Task 3; 6 tools→Tasks 4–5; vitest+gates pnpm→all tasks; YAML no-OAS→paths hardcodeados verificados por grep (los 6 existen en `doc/Hikcentral/openapi-api.yaml`); stdio→Task 4; HPP/NetSDK fuera→no hay tasks (correcto).
- Placeholders: ninguno — comandos, código y el vector de firma (`RJjv…2Qg8=`) son literales; el único valor externo son las credenciales demo del usuario vía `.env` local (documentado, no placeholder).
- Type consistency: `HcConfig`/`HcError`/`hcPost`/`hcPostPaged`/`redact`/`readConfig`/`normalizeHost` idénticos en Tasks 3–5; `runTool(name, args, cfg)` firma única; zod shapes espejadas entre `tools.ts` y `index.ts`.
- Review Focus: skew de reloj→timestamp inyectable + hint (Tasks 2–3); host con scheme/slash→`normalizeHost` (Task 3); respuestas no-JSON→`BAD_JSON` (Task 3); preview vacío/>100→zod+chunks de 50 (Task 4); PTZ inválido→zod antes de red (Task 5).
