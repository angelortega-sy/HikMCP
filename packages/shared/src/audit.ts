import { redact } from './hcClient.js';

export interface AuditEntry { tool: string; ok: boolean; ms: number; args?: unknown; error?: string; }

// Audit trail for every tool call (spec §2, AGENTS.md). stderr keeps
// MCP stdio (stdout) clean; args pass through redact().
export function auditLog(entry: AuditEntry): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), tool: entry.tool, ok: entry.ok, ms: entry.ms, ...(entry.args !== undefined ? { args: redact(entry.args) } : {}), ...(entry.error !== undefined ? { error: entry.error } : {}) });
  process.stderr.write(line + '\n');
}
