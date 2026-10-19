// The one tool the umbrella adds. The three API servers keep their own
// prefix search; this one reads the whole local corpus and labels each hit
// with the product, so Hik-Connect cannot be mistaken for HikCentral.
import { searchAllKnowledge } from '@hikmcp/shared';

export const hikKnowledgeTool = {
  name: 'hik_knowledge_search',
  description: 'hik_knowledge_search — offline search across the whole local corpus (vendor manuals and SYSCOM guides). Each hit has product, authority (official or guide), and specialized_tool. Hik-Connect for Teams has no tools here: do not send its routes to hc_api_call. For a route, use the specialized tool of that product. No network and no credentials.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 2, maxLength: 300 },
      topK: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
    },
    required: ['query'],
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
} as const;

export function parseKnowledgeQuery(args: unknown): { query: string; topK: number } {
  const body = (args ?? {}) as { query?: unknown; topK?: unknown };
  if (typeof body.query !== 'string' || body.query.trim().length < 2 || body.query.length > 300) {
    throw new Error('query must be a string of 2 to 300 characters');
  }
  const topK = body.topK === undefined ? 5 : body.topK;
  if (typeof topK !== 'number' || !Number.isInteger(topK) || topK < 1 || topK > 20) {
    throw new Error('topK must be an integer from 1 to 20');
  }
  return { query: body.query, topK };
}

export async function runHikKnowledgeSearch(args: unknown) {
  const parsed = parseKnowledgeQuery(args);
  return searchAllKnowledge(parsed.query, { topK: parsed.topK });
}
