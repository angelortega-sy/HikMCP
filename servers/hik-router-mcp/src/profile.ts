// Tool profile for the umbrella.
//
// The full catalog is ~143 tools and ~29k tokens on every session. A client
// whose model comes from OpenRouter (Hermes, and any other agent that acts
// on its own) cannot use that list well. `HIKROUTER_PROFILE=operator` keeps
// the diagnostic surface: doctors, site health, and the event bus. Anything
// else stays loaded in the child but is neither listed nor callable.
//
// Unset or `full` is the integrator catalog. An unknown value fails toward
// the smaller surface and says so on stderr, so a typo does not silently
// hand an agent the whole stack.

export const OPERATOR_TOOLS = [
  'hik_doctor',
  'hik_knowledge_search',
  'ev_sources',
  'ev_poll',
  'ev_recent',
  'ev_incidents',
  'ev_incident',
  'hc_doctor',
  'hc_site_health',
  'hc_event_search',
  'hd_doctor',
  'hd_device_info',
  'hd_channel_status',
  'hd_site_health',
  'hd_fleet_health',
  'hpp_doctor',
  'hpp_whoami',
  'hpp_site_health',
  'hkc_doctor',
  'hkc_whoami',
  'hkc_device_list',
  'hkc_alarm_log',
] as const;

// Public knowledge-only profile: search the manual corpus without touching any
// device or account. Keep this list in sync with the documentation and tests.
export const KNOWLEDGE_TOOLS = [
  'hik_knowledge_search',
  'hc_knowledge_search',
  'hd_knowledge_search',
  'hpp_knowledge_search',
  'hkc_knowledge_search',
] as const;

export interface ToolProfile {
  name: 'full' | 'operator' | 'knowledge';
  /** null = every tool the children registered. */
  allow: ReadonlySet<string> | null;
  note: string | null;
}

export function resolveToolProfile(env: NodeJS.ProcessEnv): ToolProfile {
  const raw = env.HIKROUTER_PROFILE?.trim() ?? '';
  if (raw === '' || raw === 'full') return { name: 'full', allow: null, note: null };
  if (raw === 'operator') return { name: 'operator', allow: new Set(OPERATOR_TOOLS), note: null };
  if (raw === 'knowledge') return { name: 'knowledge', allow: new Set(KNOWLEDGE_TOOLS), note: null };
  return {
    name: 'operator',
    allow: new Set(OPERATOR_TOOLS),
    note: `hik-router-mcp: unknown HIKROUTER_PROFILE=${raw}; using operator.`,
  };
}

export function profileAllows(profile: ToolProfile, name: string): boolean {
  return profile.allow === null || profile.allow.has(name);
}
