import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Minimal .env loader: MCP clients spawn our server with whatever environment
 * they happen to have, and those environments rarely carry operator secrets.
 * Real process env always wins, so a launcher-provided value is never
 * overridden. Values are never logged; only variable names are ever surfaced.
 */
export interface EnvLoadResult { file?: string; loaded: string[]; }

/** Resolve a candidate .env path: absolute as-is, relative to cwd. */
export function envFileCandidates(cwd: string, override?: string): string[] {
  if (override) return [resolve(cwd, override)];
  return [resolve(cwd, '.env'), resolve(cwd, '../.env'), resolve(cwd, '../../.env')];
}

/** Parse dotenv text into a plain object. Supports `export ` prefixes, quotes and `#` comments. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    const quoted = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
    if (quoted) value = quoted[1];
    else value = value.replace(/\s+#.*$/, '').trim();
    out[m[1]] = value;
  }
  return out;
}

/**
 * Merge .env values into `env` for keys that are missing or empty. Returns the
 * names of the variables it supplied (never their values).
 */
export function loadEnvFile(env: NodeJS.ProcessEnv, cwd = process.cwd(), override?: string): EnvLoadResult {
  const file = envFileCandidates(cwd, override).find((p) => existsSync(p));
  if (!file) return { loaded: [] };
  const loaded: string[] = [];
  for (const [key, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
    if (env[key]) continue; // a real process value always wins
    env[key] = value;
    loaded.push(key);
  }
  return { file, loaded };
}

/**
 * Per-product secret files: `secrets/<product>.env` (hikcentral,
 * hikpartnerpro, hikconnect), searched upward like the root .env. Loaded
 * AFTER loadEnvFile, filling only keys that are still missing: real process
 * env and the root/explicit .env always win. Devices do not use this; they
 * live one file per alias under `secrets/devices/` (see isapi.ts).
 */
export const PRODUCT_ENV_FILES: Record<string, string> = {
  hikcentral: 'hikcentral.env',
  hikpartnerpro: 'hikpartnerpro.env',
  hikconnect: 'hikconnect.env',
};

export function productEnvCandidates(cwd: string, product: string): string[] {
  const base = PRODUCT_ENV_FILES[product];
  if (!base) return [];
  return [resolve(cwd, 'secrets', base), resolve(cwd, '../secrets', base), resolve(cwd, '../../secrets', base)];
}

export function loadProductEnv(env: NodeJS.ProcessEnv, product: string, cwd = process.cwd()): EnvLoadResult {
  const file = productEnvCandidates(cwd, product).find((p) => existsSync(p));
  if (!file) return { loaded: [] };
  const loaded: string[] = [];
  for (const [key, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
    if (env[key]) continue;
    env[key] = value;
    loaded.push(key);
  }
  return { file, loaded };
}
