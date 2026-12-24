#!/usr/bin/env node
// Pre-flight for the OAuth demo. It talks to the public issuer (normally the
// Cloudflare tunnel) and checks the parts ChatGPT depends on: metadata,
// resource metadata, the authorize page, the token endpoint and the /mcp gate.
// It never prints a client secret and never exchanges a real authorization code.
import { createHash } from 'node:crypto';

const DEFAULT_PORT = '8790';
const DEFAULT_PATH = '/mcp';
const DEFAULT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';

function argValue(argv, name) {
  const withEq = argv.find((a) => a.startsWith(`${name}=`));
  if (withEq) return withEq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function parseArgs(argv) {
  const json = argv.includes('--json');
  const issuer = (argValue(argv, '--issuer') || process.env.HIKROUTER_OAUTH_ISSUER || '')
    .trim().replace(/\/+$/, '');
  const port = process.env.HIKROUTER_HTTP_PORT || DEFAULT_PORT;
  const mcpPath = (process.env.HIKROUTER_HTTP_PATH || DEFAULT_PATH).trim();
  const clientId = argValue(argv, '--client-id') || process.env.HIKROUTER_OAUTH_CLIENT_ID || '';
  const redirectUri = argValue(argv, '--redirect-uri')
    || (process.env.HIKROUTER_OAUTH_REDIRECT_URIS || '').split(',').map((s) => s.trim()).find((s) => s && s !== '*')
    || DEFAULT_REDIRECT;
  const timeoutMs = Number(argValue(argv, '--timeout') || 10000);
  return {
    json,
    issuer: issuer || `http://127.0.0.1:${port}`,
    mcpPath: mcpPath.startsWith('/') ? mcpPath : `/${mcpPath}`,
    clientId,
    redirectUri,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10000,
  };
}

function pkce(verifier) {
  return createHash('sha256').update(verifier).digest('base64url');
}

async function fetchText(url, options, timeoutMs) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  return { response, text: await response.text() };
}

async function check(name, fn) {
  try {
    const detail = await fn();
    return { name, ok: true, detail };
  } catch (error) {
    return { name, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

function requireValue(value, message) {
  if (!value) throw new Error(message);
  return value;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const base = opts.issuer;
  const checks = [];
  let authMode = 'unknown';

  checks.push(await check('healthz', async () => {
    const { response, text } = await fetchText(`${base}/healthz`, {}, opts.timeoutMs);
    if (!response.ok) throw new Error(`/healthz returned HTTP ${response.status}`);
    const health = JSON.parse(text);
    if (!health.ok) throw new Error('/healthz says ok:false');
    authMode = String(health.auth ?? 'unknown');
    return `auth=${authMode}, tools=${health.tools ?? '?'}, children=${health.children ?? '?'}`;
  }));

  checks.push(await check('protected-resource-metadata', async () => {
    const url = `${base}/.well-known/oauth-protected-resource`;
    const { response, text } = await fetchText(url, {}, opts.timeoutMs);
    if (!response.ok) throw new Error(`metadata returned HTTP ${response.status}`);
    const meta = JSON.parse(text);
    const expected = `${base}${opts.mcpPath}`;
    if (meta.resource !== expected) throw new Error(`resource is ${meta.resource ?? 'missing'}, expected ${expected}`);
    if (!Array.isArray(meta.authorization_servers) || !meta.authorization_servers.includes(base)) {
      throw new Error(`authorization_servers does not include ${base}`);
    }
    return `resource=${meta.resource}`;
  }));

  checks.push(await check('authorization-server-metadata', async () => {
    const url = `${base}/.well-known/oauth-authorization-server`;
    const { response, text } = await fetchText(url, {}, opts.timeoutMs);
    if (!response.ok) throw new Error(`metadata returned HTTP ${response.status}`);
    const meta = JSON.parse(text);
    requireValue(meta.issuer, 'issuer missing');
    if (meta.issuer !== base) throw new Error(`issuer is ${meta.issuer}, expected ${base}`);
    requireValue(meta.authorization_endpoint, 'authorization_endpoint missing');
    requireValue(meta.token_endpoint, 'token_endpoint missing');
    requireValue(meta.registration_endpoint, 'registration_endpoint missing');
    if (!Array.isArray(meta.code_challenge_methods_supported) || !meta.code_challenge_methods_supported.includes('S256')) {
      throw new Error('S256 is not advertised');
    }
    return 'issuer, authorize, token, register and S256 present';
  }));

  if (authMode === 'oauth') {
    checks.push(await check('mcp-requires-bearer', async () => {
      const { response } = await fetchText(`${base}${opts.mcpPath}`, { method: 'GET' }, opts.timeoutMs);
      if (response.status !== 401) throw new Error(`GET ${opts.mcpPath} returned ${response.status}, expected 401`);
      const challenge = response.headers.get('www-authenticate') || '';
      if (!challenge.toLowerCase().includes('resource_metadata')) {
        throw new Error('WWW-Authenticate lacks resource_metadata');
      }
      return '401 with resource_metadata';
    }));
  } else {
    checks.push({ name: 'mcp-requires-bearer', ok: true, detail: 'skipped: auth is not oauth' });
  }

  if (opts.clientId) {
    checks.push(await check('authorize-page', async () => {
      const url = new URL(`${base}/authorize`);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', opts.clientId);
      url.searchParams.set('redirect_uri', opts.redirectUri);
      url.searchParams.set('scope', 'mcp:read');
      url.searchParams.set('state', 'oauth-check');
      url.searchParams.set('code_challenge', pkce('oauth-check-verifier'));
      url.searchParams.set('code_challenge_method', 'S256');
      const { response, text } = await fetchText(url.toString(), {}, opts.timeoutMs);
      if (!response.ok) throw new Error(`/authorize returned HTTP ${response.status}`);
      if (!text.includes('name="request"')) throw new Error('/authorize did not render the password form');
      return `client ${opts.clientId} accepted`;
    }));

    checks.push(await check('token-endpoint', async () => {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: 'oauth-check-invalid-code',
        client_id: opts.clientId,
        redirect_uri: opts.redirectUri,
      });
      const { response, text } = await fetchText(`${base}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      }, opts.timeoutMs);
      if (response.status === 404 || response.status >= 500) {
        throw new Error(`/token returned HTTP ${response.status}`);
      }
      let error = '';
      try { error = JSON.parse(text).error || ''; } catch { /* not json */ }
      if (response.status !== 400 && response.status !== 401) {
        throw new Error(`/token returned ${response.status}, expected 400/401 for a bad code`);
      }
      return `HTTP ${response.status}${error ? ` (${error})` : ''}`;
    }));
  } else {
    checks.push({ name: 'authorize-page', ok: true, detail: 'skipped: no --client-id / HIKROUTER_OAUTH_CLIENT_ID' });
    checks.push({ name: 'token-endpoint', ok: true, detail: 'skipped: no --client-id / HIKROUTER_OAUTH_CLIENT_ID' });
  }

  const ok = checks.every((c) => c.ok);
  if (opts.json) {
    console.log(JSON.stringify({ ok, issuer: base, mcp_path: opts.mcpPath, checks }, null, 2));
  } else {
    console.log(`OAuth preflight: ${base}${opts.mcpPath}`);
    for (const c of checks) console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}`);
    console.log(ok ? 'Resultado: listo para conectar ChatGPT.' : 'Resultado: hay fallos; corrige lo anterior.');
  }
  process.exitCode = ok ? 0 : 1;
}

main().catch((error) => {
  console.error(`oauth-check: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
