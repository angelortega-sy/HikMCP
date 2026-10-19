import { describe, expect, it } from 'vitest';
import { parseKnowledgeQuery } from '../src/knowledge.js';

describe('hik_knowledge_search args', () => {
  it('defaults topK and rejects a query that is too short', () => {
    expect(parseKnowledgeQuery({ query: 'door' })).toEqual({ query: 'door', topK: 5 });
    expect(() => parseKnowledgeQuery({ query: 'a' })).toThrow(/2 to 300/);
    expect(() => parseKnowledgeQuery({ query: 'door', topK: 0 })).toThrow(/topK/);
  });
});
