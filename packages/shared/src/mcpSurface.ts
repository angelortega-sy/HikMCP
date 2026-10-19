// Shared MCP-surface helpers.
//
// Both lived copy-pasted in the three servers' `index.ts` / `tools.ts` and had
// already drifted: hpp hardcoded its write list in `index.ts` instead of
// deriving it, so a tool added to one place could get the wrong annotation (or
// the wrong READONLY behavior) in the other. One definition here fixes both.

export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/**
 * MCP tool annotations (spec hints clients use for UX: read-only badge,
 * destructive warning). Derived, never hand-maintained.
 *
 * A tool that can write must NOT advertise `readOnlyHint`: clients use that
 * hint to skip the approval prompt. A `hybrid` tool (reads or writes depending
 * on the route/verb, e.g. a passthrough) therefore counts as a write here even
 * when its default path is a read.
 *
 * `openWorldHint` is false only for the offline manual search (`*_knowledge_search`),
 * which never leaves the machine.
 */
export function toolAnnotations(
  name: string,
  opts: { write?: boolean; hybrid?: boolean } = {},
): ToolAnnotations {
  const isWrite = (opts.write ?? false) || (opts.hybrid ?? false);
  const isLocal = name.endsWith('_knowledge_search');
  return {
    title: name,
    readOnlyHint: !isWrite,
    destructiveHint: isWrite,
    idempotentHint: !isWrite,
    openWorldHint: !isLocal,
  };
}

/**
 * Standard note every doctor report carries. Worded once so the promise
 * ("never a secret value, safe to paste into a ticket") cannot drift between
 * servers; only the subject (gateway / cloud / device) changes.
 */
export const doctorNote = (subject: string): string =>
  `This tool never contacts the ${subject} unless probe:true, and never prints a secret value. Its output is safe to paste into a ticket.`;
