import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_EMBED_MODEL as model, T3MemoryDatabase, buildConversationEmbedText, hashEmbedText,
  isEmbedderLoaded, syncConversationEmbeddings,
} from '../dist/lib.mjs';
import { cleanupTempDir, makeConv, makeTempDir } from './helpers.mjs';

function fixture(t) {
  const dir = makeTempDir();
  const file = path.join(dir, 'test.sqlite');
  const db = new T3MemoryDatabase(file);
  const other = new T3MemoryDatabase(file);
  t.after(() => {
    other.close();
    db.close();
    cleanupTempDir(dir);
  });
  db.upsertConversations([makeConv('codex', 'one'), makeConv('codex', 'two')]);
  return { db, other, file };
}

test('unchanged hashes drain once without loading ONNX and only changed conversations are rebuilt', async t => {
  const { db, other } = fixture(t);
  for (const c of db.listConversations()) {
    db.saveEmbedding(c.id, model, hashEmbedText(buildConversationEmbedText(db, c)), new Float32Array([1]));
  }
  const calls = [];
  const original = db.getConversationOutline.bind(db);
  db.getConversationOutline = (...args) => { calls.push(args[0]); return original(...args); };
  assert.equal((await syncConversationEmbeddings(db)).skipped, 2);
  assert.equal(calls.length, 2);
  assert.equal(other.hasPendingEmbeddings(), false);
  assert.equal(other.hasPendingEmbeddings('another-model'), true);
  calls.length = 0;
  assert.equal((await syncConversationEmbeddings(db)).skipped, 2);
  assert.deepEqual(calls, []);
  other.upsertConversations([makeConv('codex', 'two')]);
  assert.equal((await syncConversationEmbeddings(db)).skipped, 2);
  assert.deepEqual(calls, ['codex:two']);
  assert.equal(isEmbedderLoaded(), false);
});

test('an edit, forget, rollback or expired lease cannot publish stale vectors', t => {
  const { db, other, file } = fixture(t);
  const owner = db.acquireEmbeddingLease();
  assert.ok(owner);
  assert.equal(other.acquireEmbeddingLease(), null);
  db.prepareEmbeddingQueue(owner, model, false);
  const [a, b] = db.nextEmbeddingBatch(owner, model);
  other.setCleanMetadata(a.id, 'changed', 'updated');
  other.forgetConversation(b.id);
  for (const stale of [a, b]) {
    assert.equal(db.commitEmbeddingJob(owner, stale.id, stale.revision, () => assert.fail()), false);
  }
  const [current] = db.nextEmbeddingBatch(owner, model);
  assert.notEqual(current.revision, a.revision);
  assert.throws(() => db.commitEmbeddingJob(owner, a.id, current.revision, () => {
    db.saveEmbedding(a.id, model, 'hash', new Float32Array([1]));
    throw new Error('simulated failure');
  }), /simulated failure/);
  assert.equal(other.getEmbeddingCount(), 0);
  assert.equal(other.hasPendingEmbeddings(), true);
  const raw = new DatabaseSync(file);
  raw.exec('UPDATE embedding_lease SET expires_at = 0');
  raw.close();
  const next = other.acquireEmbeddingLease();
  assert.ok(next);
  assert.equal(db.commitEmbeddingJob(owner, a.id, current.revision, () => assert.fail()), false);
  db.releaseEmbeddingLease(owner);
  assert.equal(other.commitEmbeddingJob(next, a.id, current.revision, () => {
    other.saveEmbedding(a.id, model, 'hash', new Float32Array([1]));
  }), true);
  assert.deepEqual(other.nextEmbeddingBatch(next, model), []);
  assert.equal(db.hasPendingEmbeddings(), false);
  assert.equal(db.getEmbeddingCount(), 1);
});

test('forced rebuild reproduces conversation and chunk bytes after incremental indexing', { timeout: 180_000 }, async t => {
  const { getEmbedderStatus, disposeLocalEmbedder } = await import('../dist/lib.mjs');
  if (!getEmbedderStatus().available) return t.skip('local embedder unavailable');
  const { db, file } = fixture(t);
  t.after(disposeLocalEmbedder);
  const messages = Array.from({ length: 30 }, (_, ordinal) => ({
    ordinal, role: ordinal % 2 ? 'assistant' : 'user', content: 'Discussion of batch ' + ordinal, createdAt: Date.now(),
  }));
  db.upsertConversations([makeConv('codex', 'one', { messages })]);
  const first = await syncConversationEmbeddings(db);
  assert.equal(first.embedded, 2);
  assert.equal(first.chunksEmbedded, 5);
  messages.push({ ordinal: 30, role: 'user', content: 'Another question', createdAt: Date.now() });
  db.upsertConversations([makeConv('codex', 'one', { messages })]);
  assert.equal((await syncConversationEmbeddings(db)).chunksEmbedded, 1);
  const read = new DatabaseSync(file, { readOnly: true });
  const snapshot = () => [
    read.prepare('SELECT conversation_id, model, dim, text_hash, vector FROM embeddings ORDER BY conversation_id').all(),
    read.prepare('SELECT * FROM chunk_embeddings ORDER BY conversation_id, chunk_index').all(),
  ];
  try {
    const expected = snapshot();
    const forced = await syncConversationEmbeddings(db, { force: true });
    assert.equal(forced.embedded, 2);
    assert.equal(forced.chunksEmbedded, 6);
    assert.deepEqual(snapshot(), expected);
  } finally {
    read.close();
  }
});
