export interface HcEndpoint {
  path: string;
  name: string;
  description: string;
  group: string;
  minVersion: string;
  /** Example body from the vendor YAML (compact JSON), empty when it has none. */
  bodyDemo: string;
  /** false = changes state: the passthrough demands confirmed + dry_run and READONLY hides it. */
  read: boolean;
}

export interface HppEndpoint {
  /** Relative to /api/hpcgw, may hold `{id}` placeholders. */
  path: string;
  name: string;
  description: string;
  group: string;
  read: boolean;
}
