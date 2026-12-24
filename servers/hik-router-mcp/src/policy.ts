// Global write policy for the umbrella.
//
// The children already have their own gates (`HIKCENTRAL_READONLY`,
// `HIKDEVICE_READONLY`, `HIKUI_READONLY`, …). This module adds the missing
// layer: ONE switch at the router, so an operator can hand the whole stack to
// an agent in read-only mode without trusting every child to be configured
// correctly.
//
// Deliberately small and local:
//   HIKROUTER_POLICY=readonly|operator|admin
//                                preset; `admin` asks for an explicit
//                                approval on destructive tools
//   HIKROUTER_READONLY=1         deny every write, whatever the child says
//   HIKROUTER_WRITE_ALLOW=a,b    only these write tools may run (read tools pass)
//   HIKROUTER_WRITE_BUDGET=n     at most n writes per process (0 = none)
//   HIKROUTER_OPERATOR=name      who is accountable for the writes
//   HIKROUTER_SESSION=id         optional session id for the audit trail
//
// Classification uses the MCP annotations the Node servers derive from their
// TOOL_DEFS. Hikui also publishes annotations, but the umbrella keeps its own
// list of the mutating tool names as a fallback: if a child ever loses its
// annotations, the name still blocks the write. The raw driver counts as a
// write because a click or a fill can submit a form even when the high-level
// tool is gated.
import { appendFileSync } from 'node:fs';

export type PolicyPreset = 'legacy' | 'readonly' | 'operator' | 'admin';

export interface ToolLike {
  name: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  };
}

export interface ToolWithSchema extends ToolLike {
  inputSchema?: any;
}

export interface Approval {
  by?: string;
  reason?: string;
}

export interface WritePolicyConfig {
  preset: PolicyPreset;
  readonly: boolean;
  /** null = no allow-list (all writes allowed unless readonly/budget says no). */
  allow: Set<string> | null;
  /** Infinity = no budget. */
  budget: number;
  /** Accountable operator, for the audit trail. */
  operator: string;
  session: string | null;
  /** Set only when HIKROUTER_POLICY is not a known preset. */
  note: string | null;
}

export interface PolicyDecision {
  write: boolean;
  allowed: boolean;
  reason?: string;
  approval_required?: boolean;
}

export interface PolicySnapshot {
  preset: PolicyPreset;
  readonly: boolean;
  allow: string[] | null;
  budget: number | null;
  used: number;
  approval_required: 'destructive' | null;
  operator: string;
  session: string | null;
}

// Hikui's mutating tools, kept as a name-based fallback next to the reason it
// exists (see above). Synced with HikUI's _WRITE_TOOLS
// (../HikUI, servers/hikui/server.py): if HikUI adds a write tool, add it here.
const HIKUI_WRITE_TOOLS = new Set([
  'hik_ui_add_device',
  'hik_ui_confirm',
  'hik_ui_recording',
  'hik_ui_upload',
  'hik_ui_drag',
  'hik_api_control_door',
  'hik_vault_set',
  'hik_vault_drop',
  // Raw driver: harmless for navigation, but a fill/click can save a form.
  // In a hard read-only deployment those must be blocked too.
  'hik_ui_click',
  'hik_ui_click_text_visual',
  'hik_ui_fill',
  'hik_ui_select',
  'hik_ui_check',
]);

// Passthrough tools that read or write depending on the route/verb. The
// children already mark them as writes via toolAnnotations (hybrid counts as
// write), so this list is only a safety net: if a child ever loses its
// annotations, the name alone still classifies the tool as a write.
const PASSTHROUGH_WRITE_TOOLS = new Set([
  'hc_api_call',
  'hd_isapi_call',
  'hpp_api_call',
  'hkc_api_call',
  'hca_write',
]);

function truthy(value: string | undefined): boolean {
  return value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function parseBudget(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return Infinity;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return Infinity;
  return Math.floor(n);
}

export function loadWritePolicy(env: NodeJS.ProcessEnv = process.env): WritePolicyConfig {
  const rawAllow = env.HIKROUTER_WRITE_ALLOW?.trim();
  const allow = rawAllow
    ? new Set(rawAllow.split(',').map((s) => s.trim()).filter(Boolean))
    : null;

  const rawPreset = env.HIKROUTER_POLICY?.trim().toLowerCase();
  let preset: PolicyPreset = 'legacy';
  let note: string | null = null;
  if (rawPreset === 'readonly' || rawPreset === 'operator' || rawPreset === 'admin' || rawPreset === 'legacy') {
    preset = rawPreset;
  } else if (rawPreset) {
    preset = 'readonly';
    note = `hik-router-mcp: unknown HIKROUTER_POLICY=${rawPreset}; using readonly.`;
  }

  return {
    preset,
    readonly: preset === 'readonly' || truthy(env.HIKROUTER_READONLY),
    allow,
    budget: parseBudget(env.HIKROUTER_WRITE_BUDGET),
    operator: env.HIKROUTER_OPERATOR?.trim() || env.USERNAME || env.USER || 'desconocido',
    session: env.HIKROUTER_SESSION?.trim() || null,
    note,
  };
}

export function isWriteTool(tool: ToolLike): boolean {
  const ann = tool.annotations;
  if (ann && (ann.destructiveHint === true || ann.readOnlyHint === false)) return true;
  return HIKUI_WRITE_TOOLS.has(tool.name) || PASSTHROUGH_WRITE_TOOLS.has(tool.name);
}

/** Destructive = irreversible or safety-relevant (doors, reboot, format, ...). */
export function isDestructiveTool(tool: ToolLike): boolean {
  if (tool.annotations?.destructiveHint === true) return true;
  // The name-based fallback list is treated as destructive so a tool that
  // loses its annotations cannot slip past the operator preset.
  return HIKUI_WRITE_TOOLS.has(tool.name);
}

const APPROVAL_SCHEMA = {
  type: 'object',
  description: 'Aprobacion explicita para una accion destructiva. Se audita (sin argumentos de la tool).',
  properties: {
    by: { type: 'string', description: 'Quien aprueba; por defecto HIKROUTER_OPERATOR.' },
    reason: { type: 'string', description: 'Motivo de la aprobacion; obligatorio y no vacio.' },
  },
  required: ['reason'],
  additionalProperties: false,
} as const;

/**
 * Adds the `approval` object to a destructive tool's input schema. Keeping it
 * in the catalog is what makes the confirmation visible to the MCP client;
 * the router enforces it again at call time.
 */
export function withApprovalSchema<T extends ToolWithSchema>(tool: T, required: boolean): T {
  if (!required) return tool;
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return tool;
  if (schema.type && schema.type !== 'object') return tool;
  const properties = { ...(schema.properties ?? {}), approval: APPROVAL_SCHEMA };
  const requiredList = Array.isArray(schema.required) ? [...schema.required] : [];
  if (!requiredList.includes('approval')) requiredList.push('approval');
  return { ...tool, inputSchema: { ...schema, properties, required: requiredList } };
}

/** Pulls `approval` out of the arguments so it never reaches a child schema. */
export function extractApproval(args: unknown): { args: unknown; approval: Approval | null } {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { args, approval: null };
  const { approval, ...rest } = args as Record<string, unknown>;
  const obj = approval && typeof approval === 'object' && !Array.isArray(approval)
    ? (approval as Record<string, unknown>)
    : null;
  const by = typeof obj?.by === 'string' ? obj.by.trim() : '';
  const reason = typeof obj?.reason === 'string' ? obj.reason.trim() : '';
  return {
    args: rest,
    approval: by || reason ? { by: by || undefined, reason: reason || undefined } : null,
  };
}

export interface PolicyAuditEntry {
  tool: string;
  decision: 'allow' | 'deny';
  reason?: string;
  operator?: string;
  session?: string;
  approval_by?: string;
  approval_reason?: string;
}

export interface AuditSink {
  (entry: PolicyAuditEntry): void;
}

/** stderr keeps the MCP stream clean; the file is optional and append-only. */
export function policyAuditSink(env: NodeJS.ProcessEnv = process.env): AuditSink {
  return (entry) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), kind: 'router-policy', ...entry });
    process.stderr.write(line + '\n');
    const file = env.HIKROUTER_AUDIT_FILE ?? env.MCP_AUDIT_FILE;
    if (!file) return;
    try {
      appendFileSync(file, line + '\n', { encoding: 'utf8' });
    } catch {
      /* an audit sink failure must never break the tool call */
    }
  };
}

export class WriteGuard {
  private used = 0;

  constructor(
    private readonly config: WritePolicyConfig,
    private readonly audit: AuditSink = policyAuditSink(),
  ) {}

  /** True when the catalog must advertise the approval object. */
  needsApproval(tool: ToolLike): boolean {
    return this.config.preset === 'admin' && isDestructiveTool(tool);
  }

  /** Audit a denial produced outside the write gate (for example, PROFILE_BLOCKED). */
  auditDenied(tool: ToolLike, reason: string): void {
    this.audit({
      tool: tool.name,
      decision: 'deny',
      reason,
      operator: this.config.operator,
      session: this.config.session ?? undefined,
    });
  }

  check(tool: ToolLike, approval: Approval | null = null): PolicyDecision {
    const write = isWriteTool(tool);
    if (!write) return { write: false, allowed: true };

    const deny = (reason: string, approvalRequired = false): PolicyDecision => {
      this.audit({
        tool: tool.name,
        decision: 'deny',
        reason,
        operator: this.config.operator,
        session: this.config.session ?? undefined,
      });
      return { write: true, allowed: false, reason, approval_required: approvalRequired || undefined };
    };

    const destructive = isDestructiveTool(tool);
    if (this.config.readonly) {
      return deny(this.config.preset === 'readonly' ? 'HIKROUTER_POLICY=readonly' : 'HIKROUTER_READONLY=1');
    }
    if (this.config.preset === 'operator' && destructive) {
      return deny('HIKROUTER_POLICY=operator blocks destructive tools');
    }
    if (this.config.allow && !this.config.allow.has(tool.name)) {
      return deny(`not in HIKROUTER_WRITE_ALLOW (${[...this.config.allow].join(', ')})`);
    }
    if (this.used >= this.config.budget) {
      return deny(`HIKROUTER_WRITE_BUDGET=${this.config.budget} exhausted`);
    }
    if (this.config.preset === 'admin' && destructive && !approval?.reason) {
      return deny('destructive actions require an explicit approval.reason', true);
    }

    this.used += 1;
    this.audit({
      tool: tool.name,
      decision: 'allow',
      operator: this.config.operator,
      session: this.config.session ?? undefined,
      approval_by: approval ? (approval.by || this.config.operator) : undefined,
      approval_reason: approval?.reason,
    });
    return { write: true, allowed: true };
  }

  snapshot(): PolicySnapshot {
    return {
      preset: this.config.preset,
      readonly: this.config.readonly,
      allow: this.config.allow ? [...this.config.allow] : null,
      budget: Number.isFinite(this.config.budget) ? this.config.budget : null,
      used: this.used,
      approval_required: this.config.preset === 'admin' ? 'destructive' : null,
      operator: this.config.operator,
      session: this.config.session,
    };
  }
}
