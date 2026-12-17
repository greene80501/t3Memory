import assert from 'node:assert/strict';
import test from 'node:test';
import { rerankDocText, rerankHits } from '../dist/lib.mjs';

const hit = (id, score, title) => ({
  conversation: { id, title, cleanTitle: null, summary: `summary ${id}`, cleanSummary: null },
  score,
  snippets: [{ role: 'user', ordinal: 0, snippet: `snippet ${id}`, createdAt: 0 }],
});

test('rerankHits reorders only the top K by blending fused and cross-encoder scores', async () => {
  const hits = [hit('a', 10, 'Alpha'), hit('b', 9.8, 'Beta'), hit('c', 9.7, 'Gamma'), hit('d', 1, 'Delta')];
  const seen = [];
  const scorer = async (q, docs) => {
    seen.push(...docs);
    return docs.map((d) => (d.startsWith('Gamma') ? 6 : -6));
  };
  const out = await rerankHits('find gamma', hits, { topK: 3, scorer });
  assert.deepEqual(out.map((h) => h.conversation.id), ['c', 'a', 'b', 'd']);
  assert.equal(seen.length, 3, 'only top K are scored');
  assert.match(seen[0], /^Alpha\. summary a\. snippet a$/);
});

test('rerankHits is a no-op for tiny lists, empty queries, or unavailable models', async () => {
  const hits = [hit('a', 2, 'A'), hit('b', 1, 'B')];
  const never = async () => assert.fail('should not score');
  assert.deepEqual(await rerankHits('', hits, { scorer: never }), hits);
  assert.deepEqual(await rerankHits('q', hits.slice(0, 1), { scorer: never }), hits.slice(0, 1));
  assert.equal(rerankDocText(hits[0]).length <= 700, true);
});
