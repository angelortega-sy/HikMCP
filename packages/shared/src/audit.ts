import { appendFileSync } from 'node:fs';
import { redactForAudit } from './hcClient.js';

export interface AuditEntry { tool: string; ok: boolean; ms: number; args?: unknown; error?: string; }

// Audit trail for every tool call (spec §2, AGENTS.md). stderr keeps
// MCP stdio (stdout) clean; args pass through redact().
// HIKCENTRAL_AUDIT_FILE (or MCP_AUDIT_FILE): also append each line to that
// file (created if missing). Sync write: audit entries must survive crashes.
export function auditLog(entry: AuditEntry): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), tool: entry.tool, ok: entry.ok, ms: entry.ms, ...(entry.args !== undefined ? { args: redactForAudit(entry.args) } : {}), ...(entry.error !== undefined ? { error: entry.error } : {}) });
  process.stderr.write(line + '\n');
  const file = process.env.HIKCENTRAL_AUDIT_FILE ?? process.env.MCP_AUDIT_FILE;
  if (file) {
    try { appendFileSync(file, line + '\n', { encoding: 'utf8' }); }
    catch { /* audit sink failure must never break the tool call */ }
  }
}
