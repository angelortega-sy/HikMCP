import { describe, expect, it } from 'vitest';
import { KNOWLEDGE_TOOLS, OPERATOR_TOOLS, profileAllows, resolveToolProfile } from '../src/profile.js';

describe('resolveToolProfile', () => {
  it('leaves the catalog alone when the variable is absent or full', () => {
    expect(resolveToolProfile({}).allow).toBeNull();
    expect(resolveToolProfile({ HIKROUTER_PROFILE: 'full' }).name).toBe('full');
    expect(resolveToolProfile({ HIKROUTER_PROFILE: '  ' }).allow).toBeNull();
  });

  it('keeps only the diagnostic tools for operator', () => {
    const profile = resolveToolProfile({ HIKROUTER_PROFILE: 'operator' });
    expect(profile.name).toBe('operator');
    expect(profile.note).toBeNull();
    expect(profile.allow?.has('hik_doctor')).toBe(true);
    expect(profile.allow?.has('hc_site_health')).toBe(true);
    expect(profile.allow?.has('hc_door_control')).toBe(false);
    expect(profile.allow?.size).toBe(OPERATOR_TOOLS.length);
    expect(new Set(OPERATOR_TOOLS).size).toBe(OPERATOR_TOOLS.length);
  });

  it('keeps only the five knowledge search tools for knowledge', () => {
    const profile = resolveToolProfile({ HIKROUTER_PROFILE: 'knowledge' });
    expect(profile.name).toBe('knowledge');
    expect(profile.note).toBeNull();
    expect(profile.allow?.size).toBe(KNOWLEDGE_TOOLS.length);
    expect([...KNOWLEDGE_TOOLS].sort()).toEqual([
      'hc_knowledge_search',
      'hd_knowledge_search',
      'hik_knowledge_search',
      'hkc_knowledge_search',
      'hpp_knowledge_search',
    ]);
    for (const name of KNOWLEDGE_TOOLS) expect(profileAllows(profile, name)).toBe(true);
    expect(profileAllows(profile, 'hik_doctor')).toBe(false);
    expect(profileAllows(profile, 'ev_sources')).toBe(false);
    expect(profileAllows(profile, 'hc_doctor')).toBe(false);
    expect(profileAllows(profile, 'hc_site_health')).toBe(false);
    expect(profileAllows(profile, 'hd_site_health')).toBe(false);
  });

  it('fails toward the smaller surface when the name is unknown', () => {
    const profile = resolveToolProfile({ HIKROUTER_PROFILE: 'operador' });
    expect(profile.name).toBe('operator');
    expect(profile.note).toContain('operador');
    expect(profileAllows(profile, 'hd_channel_add')).toBe(false);
    expect(profileAllows(profile, 'hd_doctor')).toBe(true);
  });
});
