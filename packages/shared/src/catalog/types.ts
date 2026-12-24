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

export interface BbEndpoint {
  /** Relative to /ISAPI/Bumblebee, e.g. `Platform/V1/ControlItem`. May hold `${id}` placeholders. */
  path: string;
  /** First segment: the plugin that owns the route (Platform, DeviceResource, ...). */
  module: string;
  /** Bundles referencing the route (rough weight, not a usage count). */
  refs: number;
}

export interface HkcEndpoint {
  /** Full documented path, e.g. /api/hccgw/resource/v1/devices/get. */
  path: string;
  /** Verb as published in the guide (Hik-Connect states it in the heading). */
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  name: string;
  description: string;
  group: string;
  read: boolean;
}
