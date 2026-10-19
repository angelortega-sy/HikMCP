// The Python `hikui` server speaks the Artemis envelope verbatim
// ({code,msg,data} on success, {error,code} on failure) while the Node servers
// unwrap `data` and throw a typed error. The router owns the unified contract
// (docs/CONTRATO-TOOLS.md §2): it normalizes the hikui output here so a client
// sees ONE shape no matter which runtime answered. The backend Python is
// deliberately NOT modified — normalization is the router's job.
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

export function normalizeHikuiResult(result: CallToolResult): CallToolResult {
  const first = result.content?.[0];
  if (!first || first.type !== 'text') return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text);
  } catch {
    return result; // not JSON: pass through untouched
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
  const obj = parsed as Record<string, unknown>;

  // Failure envelope: {'error': msg, 'code': code} (the Python client never
  // throws, it returns this dict). A bare {'error':'readonly'} also lands here.
  if ('error' in obj) {
    const code = obj.code ?? 'ERROR';
    const message = obj.message ?? obj.error;
    return fail(String(code), String(message));
  }

  // Success envelope: {'code':'0', 'msg':..., 'data':...}. Only touch objects
  // that carry BOTH keys, so ordinary hikui tool results (hik_ui_*, the
  // confirmation_required gate, …) are never rewritten by accident.
  if ('code' in obj && 'data' in obj) {
    if (String(obj.code) === '0') {
      if (obj.data === undefined) return result;
      return { ...result, content: [{ type: 'text', text: JSON.stringify(obj.data, null, 2) }] };
    }
    return fail(String(obj.code), String(obj.msg ?? ''));
  }

  return result;
}

function fail(error: string, message: string): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ error, message }) }], isError: true };
}
