import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { T3MemoryDatabase } from '../dist/lib.mjs';
import { cleanupTempDir, makeConv, makeTempDir } from './helpers.mjs';

function openPair(t) {
  const tmp = makeTempDir();
  const file = path.join(tmp, 'memory.sqlite');
  const a = new T3MemoryDatabase(file);
  const b = new T3MemoryDatabase(file);
  t.after(() => {
    b.close();
    a.close();
    cleanupTempDir(tmp);
  });
  return [a, b];
}

test('hybrid reranking reuses lexical channels until either connection writes', (t) => {
  const [db, writer] = openPair(t);
  const v = new Float32Array(384).fill(1, 0, 1);
  const first = makeConv('codex', 'tulips');
  db.upsertConversations([first]);
  db.saveEmbedding(first.id, 'test', 'a', v);
  let calls = 0;
  const rank = db.rankLexical.bind(db);
  db.rankLexical = (...args) => { calls++; return rank(...args); };
  for (const query of ['tulips', 'tullips', 'remote terminal', '...']) {
    const expected = db.searchConversations({ query, queryVector: v });
    const prepared = db.prepareHybridSearch({ query });
    const before = calls;
    assert.deepEqual(prepared.finish(v), expected);
    if (query !== '...') assert.equal(calls, before);
    assert.deepEqual(prepared.hits, db.searchConversations({ query }));
  }
  for (const [i, conn] of [writer, db].entries()) {
    const prepared = db.prepareHybridSearch({ query: 'tulips' });
    conn.upsertConversations([makeConv('codex', 'tulips' + i, { title: 'tulips' })]);
    const before = calls;
    assert.deepEqual(prepared.finish(v), db.searchConversations({ query: 'tulips', queryVector: v }));
    assert.equal(calls, before + 2);
  }
});

test('another connection can update cached vectors, vocabulary and chunk matches', (t) => {
  const [db, writer] = openPair(t);
  const v = new Float32Array(384).fill(1, 0, 1);
  const find = () => db.searchConversations({ query: 'unrelated', queryVector: v });
  assert.deepEqual(find(), []);
  assert.equal(db.getMetaVocabulary().has('tulips'), false);
  const c = makeConv('codex', 'tulips');
  writer.upsertConversations([c]);
  writer.saveEmbedding(c.id, 'test', 'a', v);
  writer.saveChunkEmbeddings(c.id, 'test', [{ startOrdinal: 0, endOrdinal: 1, textHash: 'a', vector: v }]);
  assert.equal(db.getMetaVocabulary().has('tulips'), true);
  assert.equal(find()[0].conversation.id, c.id);
  assert.equal(db.bestChunkMatches(v).get(c.id).startOrdinal, 0);
  writer.forgetConversation(c.id);
  assert.equal(db.bestChunkMatches(v).size, 0);
  assert.deepEqual(find(), []);
});

test('outline samples the same user turns before formatting adjacent replies', (t) => {
  const [db] = openPair(t);
  const messages = Array.from({ length: 90 }, (_, ordinal) => ({
    ordinal, role: ordinal % 3 === 2 ? 'assistant' : 'user', content: 'message ' + ordinal, createdAt: ordinal,
  }));
  const c = makeConv('codex', 'outline', { messages });
  db.upsertConversations([c]);
  const all = db.getConversationOutline(c.id, 100);
  assert.equal(all.length, 60);
  assert.equal(all[0].replyPreview, '');
  assert.equal(all[1].replyPreview, 'message 2');
  assert.deepEqual(db.getConversationOutline(c.id, 6), [0, 1, 2, 30, 58, 59].map(i => all[i]));
});
