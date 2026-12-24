// The umbrella's second local tool: one diagnosis across every loaded child.
//
// The alternative is asking the model to know which doctor to call (hc_doctor,
// hca_doctor, hd_doctor, hpp_doctor, hkc_doctor) and to merge the reports by
// hand. This tool does the fan-out, keeps the per-product findings, and
// returns ONE prioritized verdict with the fixes already deduplicated.
//
// It is read-only and, by default, offline: child doctors only probe the
// network when `probe:true`. Hikui's `hik_diagnose_all` is opt-in with `ui:true`
// because it drives Playwright and can take much longer.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Child } from './children.js';

export interface DoctorDeps {
  /** True when the child was loaded by the router. */
  has: (childKey: string) => boolean;
  /** Call a child tool and return its parsed JSON. */
  call: (childKey: string, tool: string, args: unknown, timeoutMs: number) => Promise<unknown>;
  /** Directory with the `pnpm health --save` snapshots. Omit to skip the history block. */
  healthDir?: string;
}

export interface LastVisit {
  at: string;
  age_hours: number;
  site: string | null;
  fleet: string | null;
  cameras: { online: number; total: number; offline: number } | null;
  devices: { ok: number; warning: number; critical: number; unreachable: number } | null;
  channels: { total: number; online: number; offline: number; expected_offline: number; unexpected_offline: number } | null;
}

/** Latest redacted health snapshot, if `pnpm health --save` has run. */
export function readLastVisit(healthDir: string): LastVisit | null {
  if (!existsSync(healthDir)) return null;
  const files = readdirSync(healthDir)
    .filter((f) => /^health-.*\.json$/.test(f))
    .sort();
  if (!files.length) return null;
  try {
    const snap = JSON.parse(readFileSync(join(healthDir, files[files.length - 1]), 'utf8')) as Record<string, unknown>;
    const site = (snap.site as { data?: Record<string, unknown> } | undefined)?.data;
    const fleet = (snap.fleet as { data?: Record<string, unknown> } | undefined)?.data;
    const generated = String(snap.generated_at ?? '');
    const at = generated || files[files.length - 1].slice(7, -5);
    const ms = Date.parse(at);
    const cams = site?.cameras as Record<string, unknown> | undefined;
    const devs = fleet as Record<string, unknown> | undefined;
    const chans = snap.channels_summary as Record<string, unknown> | undefined;
    return {
      at,
      age_hours: Number.isFinite(ms) ? Math.max(0, Math.round((Date.now() - ms) / 3_600_000)) : 0,
      site: typeof site?.status === 'string' ? site.status : null,
      fleet: typeof fleet?.fleet === 'string' ? fleet.fleet : null,
      cameras: cams
        ? { online: Number(cams.online ?? 0), total: Number(cams.total ?? 0), offline: Number(cams.offline ?? 0) }
        : null,
      devices: devs
        ? {
            ok: Number(devs.ok ?? 0),
            warning: Number(devs.warning ?? 0),
            critical: Number(devs.critical ?? 0),
            unreachable: Number(devs.unreachable ?? 0),
          }
        : null,
      channels: chans
        ? {
            total: Number(chans.total ?? 0),
            online: Number(chans.online ?? 0),
            offline: Number(chans.offline ?? 0),
            expected_offline: Number(chans.expected_offline ?? 0),
            unexpected_offline: Number(chans.unexpected_offline ?? 0),
          }
        : null,
    };
  } catch {
    return null;
  }
}

/** `.cache/health` (or HIKMCP_HEALTH_DIR) for a repo root. */
export function defaultHealthDir(root: string, env = process.env): string {
  return env.HIKMCP_HEALTH_DIR ? resolve(root, env.HIKMCP_HEALTH_DIR) : join(root, '.cache', 'health');
}

interface DoctorSpec {
  key: string;
  tool: string;
  label: string;
}

const DOCTORS: DoctorSpec[] = [
  { key: 'hikcentral', tool: 'hc_doctor', label: 'HikCentral' },
  { key: 'hikcentral-admin', tool: 'hca_doctor', label: 'HikCentral Admin / Bumblebee' },
  { key: 'hikdevice', tool: 'hd_doctor', label: 'HikDevice / ISAPI' },
  { key: 'hikpartnerpro', tool: 'hpp_doctor', label: 'Hik-Partner Pro' },
  { key: 'hikconnect', tool: 'hkc_doctor', label: 'Hik-Connect Teams' },
];

export const hikDoctorTool = {
  name: 'hik_doctor',
  description:
    'hik_doctor (umbrella) — un solo diagnostico de todo el stack. Ejecuta hc_doctor, hca_doctor, hd_doctor, hpp_doctor y hkc_doctor de los hijos cargados, conserva los findings de cada producto y devuelve un resumen priorizado con los fixes deduplicados. No necesita credenciales y no toca la red salvo probe:true. Con ui:true ademas ejecuta hik_diagnose_all (Playwright; lento y opt-in). Nunca imprime secretos.',
  inputSchema: {
    type: 'object',
    properties: {
      probe: {
        type: 'boolean',
        default: false,
        description: 'Probar una vez la conexion de cada producto (firma/token). Solo lectura, pero sale a la red.',
      },
      ui: {
        type: 'boolean',
        default: false,
        description: 'Incluir hik_diagnose_all de Hikui. Requiere el hijo Python y puede tardar.',
      },
      timeout_ms: {
        type: 'integer',
        minimum: 1000,
        maximum: 120000,
        default: 15000,
        description: 'Presupuesto por doctor. Hikui usa al menos 60000 cuando ui:true.',
      },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
} as const;

type Severity = 'error' | 'warn' | 'info' | 'ok';

interface Finding {
  severity: Severity;
  code: string;
  message: string;
  fix?: string;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function normalizeSeverity(value: unknown): Severity {
  return value === 'error' || value === 'warn' || value === 'info' || value === 'ok' ? value : 'info';
}

function findingsOf(value: unknown): Finding[] {
  const raw = asObject(value).findings;
  if (!Array.isArray(raw)) return [];
  return raw.map((f) => {
    const o = asObject(f);
    return {
      severity: normalizeSeverity(o.severity),
      code: String(o.code ?? 'UNKNOWN'),
      message: String(o.message ?? ''),
      ...(o.fix ? { fix: String(o.fix) } : {}),
    };
  });
}

function parseArgs(args: unknown): { probe: boolean; ui: boolean; timeoutMs: number } {
  const body = asObject(args);
  const probe = body.probe === true;
  const ui = body.ui === true;
  const raw = Number(body.timeout_ms ?? 15000);
  const timeoutMs = Number.isFinite(raw) ? Math.min(120000, Math.max(1000, Math.trunc(raw))) : 15000;
  return { probe, ui, timeoutMs };
}

/**
 * Fan-out + merge. Dependency-injected so the merge rules are testable
 * without spawning four MCP servers.
 */
export async function runHikDoctor(deps: DoctorDeps, args: unknown) {
  const { probe, ui, timeoutMs } = parseArgs(args);
  const products: Array<{
    key: string;
    label: string;
    status: 'ok' | 'error' | 'not_loaded';
    findings: Finding[];
    summary: Record<Severity, number>;
    error?: string;
  }> = [];

  await Promise.all(
    DOCTORS.map(async (spec) => {
      if (!deps.has(spec.key)) {
        products.push({
          key: spec.key,
          label: spec.label,
          status: 'not_loaded',
          findings: [],
          summary: { error: 0, warn: 0, info: 0, ok: 0 },
        });
        return;
      }
      try {
        const report = await deps.call(spec.key, spec.tool, { probe }, timeoutMs);
        const findings = findingsOf(report);
        const summary: Record<Severity, number> = { error: 0, warn: 0, info: 0, ok: 0 };
        for (const f of findings) summary[f.severity] += 1;
        products.push({ key: spec.key, label: spec.label, status: 'ok', findings, summary });
      } catch (e) {
        products.push({
          key: spec.key,
          label: spec.label,
          status: 'error',
          findings: [],
          summary: { error: 0, warn: 0, info: 0, ok: 0 },
          error: String((e as Error)?.message ?? e),
        });
      }
    }),
  );

  products.sort((a, b) => DOCTORS.findIndex((d) => d.key === a.key) - DOCTORS.findIndex((d) => d.key === b.key));

  const summary = { errors: 0, warnings: 0, infos: 0, oks: 0 };
  for (const p of products) {
    summary.errors += p.summary.error + (p.status === 'error' ? 1 : 0);
    summary.warnings += p.summary.warn;
    summary.infos += p.summary.info;
    summary.oks += p.summary.ok;
  }

  const lastVisit = deps.healthDir ? readLastVisit(deps.healthDir) : null;
  const actions = [
    ...new Set([
      ...products.filter((p) => p.status === 'error').map((p) => `Revisa ${p.label}: ${p.error ?? 'el doctor no respondio'}`),
      ...products.flatMap((p) => p.findings.filter((f) => f.severity === 'error' && f.fix).map((f) => f.fix as string)),
      ...products.flatMap((p) => p.findings.filter((f) => f.severity === 'warn' && f.fix).map((f) => f.fix as string)),
      ...(lastVisit?.site === 'critical' || lastVisit?.fleet === 'critical'
        ? ['La última foto de salud quedó en critical: ejecuta `pnpm health --diff` para ver qué cambió.']
        : []),
      ...(lastVisit?.channels && lastVisit.channels.unexpected_offline > 0
        ? [`Hay ${lastVisit.channels.unexpected_offline} canal(es) offline sin marcar como esperados: revisa \`pnpm health --diff\` o marca el baseline.`]
        : []),
    ]),
  ].slice(0, 12);

  let uiReport: { status: 'ok' | 'error' | 'not_loaded'; report?: unknown; error?: string } = { status: 'not_loaded' };
  if (ui) {
    if (!deps.has('hikui')) {
      uiReport = { status: 'not_loaded' };
    } else {
      try {
        uiReport = { status: 'ok', report: await deps.call('hikui', 'hik_diagnose_all', {}, Math.max(60000, timeoutMs)) };
      } catch (e) {
        uiReport = { status: 'error', error: String((e as Error)?.message ?? e) };
      }
    }
  }

  const ok = summary.errors === 0 && uiReport.status !== 'error';
  return {
    ok,
    generated_at: new Date().toISOString(),
    probe,
    ui: ui ? uiReport : { status: 'skipped' },
    summary,
    products,
    actions,
    health_since_last_visit: lastVisit,
    note: 'Sin secretos: los doctores nombran variables, nunca valores. probe:true sale a la red; el resto es local.',
  };
}

/** Parse a child's MCP tool result as JSON, keeping a readable error on failure. */
export async function callChildJson(
  child: Child,
  tool: string,
  args: unknown,
  timeoutMs: number,
): Promise<unknown> {
  const res = (await withTimeout(
    child.client.callTool({ name: tool, arguments: (args ?? {}) as Record<string, unknown> }),
    timeoutMs,
    tool,
  )) as CallToolResult;
  const text = res.content?.find((c) => c.type === 'text');
  if (res.isError) throw new Error(text && text.type === 'text' ? text.text : `${tool} returned isError`);
  if (!text || text.type !== 'text') return {};
  try {
    return JSON.parse(text.text);
  } catch {
    return { raw: text.text };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}
