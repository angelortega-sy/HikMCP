/** True when an env flag opts into read-only (or any on/off) mode. */
export function envFlag(value: string | undefined): boolean {
  return new Set(['1', 'true', 'yes', 'on']).has((value ?? '').trim().toLowerCase());
}
