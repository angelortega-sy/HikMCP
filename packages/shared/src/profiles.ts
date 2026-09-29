import { HcConfig, HcError, normalizeHost, readConfig } from './hcClient.js';

// A named gateway profile: same shape as HcConfig plus the alias operators
// use in the per-call `gateway` selector. readOnly/timeout stay global
// (security posture must not vary per profile and be bypassable by switching).
export interface HcProfile extends HcConfig { name: string; }

// HIKCENTRAL_HOST/APPKEY/APPSECRET always define the `default` profile.
// Extra gateways come from HIKCENTRAL_PROFILES="lab,edificio-a" plus
// HIKCENTRAL_PROFILE_<ALIAS>_HOST/_APPKEY/_APPSECRET (alias uppercased,
// non-alphanumeric mapped to _; optional _USERID per profile).
export function readProfiles(env: NodeJS.ProcessEnv): HcProfile[] {
  const base = readConfig(env);
  const profiles: HcProfile[] = [{ ...base, name: 'default' }];
  const aliases = (env.HIKCENTRAL_PROFILES ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const alias of aliases) {
    if (alias === 'default') throw new HcError('CONFIG', `Profile alias 'default' is reserved.`);
    const key = alias.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const hostK = `HIKCENTRAL_PROFILE_${key}_HOST`;
    const appKeyK = `HIKCENTRAL_PROFILE_${key}_APPKEY`;
    const appSecretK = `HIKCENTRAL_PROFILE_${key}_APPSECRET`;
    const missing = [hostK, appKeyK, appSecretK].filter((k) => !env[k]);
    if (missing.length) throw new HcError('CONFIG', `Missing env (values hidden): ${missing.join(', ')}`);
    profiles.push({
      ...base,
      name: alias,
      host: normalizeHost(env[hostK]!),
      appKey: env[appKeyK]!,
      appSecret: env[appSecretK]!,
      userId: env[`HIKCENTRAL_PROFILE_${key}_USERID`] ?? base.userId,
    });
  }
  return profiles;
}

// Resolve the per-call `gateway` selector. Errors name AVAILABLE aliases only
// (aliases are not secrets; hosts/keys never leak into messages).
export function resolveProfile(profiles: HcProfile[], name?: string): HcProfile {
  if (!name) return profiles[0];
  const found = profiles.find((p) => p.name === name.toLowerCase());
  if (!found) throw new HcError('GATEWAY', `Unknown gateway '${name}'. Available: ${profiles.map((p) => p.name).join(', ')}`);
  return found;
}
