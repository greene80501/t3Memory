import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { makeShortId, T3MemoryDatabase } from '../dist/lib.mjs';
import { cleanupTempDir, makeConv, makeTempDir } from './helpers.mjs';

// Two Codex UUIDv7 threads created in the same moment share their first 8 hex chars.
const A = '01a25313-12ce-7b42-af72-728770ec6e73';
const B = '01a25313-b210-7b62-a5f4-c8e2db8b4cc7';

test('makeShortId keeps the compact form and offers a disambiguated form', () => {
  assert.equal(makeShortId('codex', A), 'c:01a25313');
  assert.equal(makeShortId('codex', A, true), 'c:01a253136e73');
  assert.equal(makeShortId('codex', B, true), 'c:01a253134cc7');
});

test('colliding threads get unique short ids, and each resolves to the right conversation', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    db.upsertConversations([
      makeConv('codex', A, { title: 'First thread', createdAt: 1000 }),
      makeConv('codex', B, { title: 'Second thread', createdAt: 2000 }),
    ]);
    const a = db.getConversation(`codex:${A}`);
    const b = db.getConversation(`codex:${B}`);
    assert.notEqual(a.shortId, b.shortId);
    assert.equal(db.getConversation(a.shortId).id, a.id);
    assert.equal(db.getConversation(b.shortId).id, b.id);
    // Stable across re-syncs.
    db.upsertConversations([makeConv('codex', B, { title: 'Second thread v2', createdAt: 2000 })]);
    assert.equal(db.getConversation(`codex:${B}`).shortId, b.shortId);
    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('existing databases with collisions are repaired once, oldest keeps the short form', () => {
  const tmp = makeTempDir();
  try {
    const file = path.join(tmp, 'memory.sqlite');
    const db = new T3MemoryDatabase(file);
    db.upsertConversations([
      makeConv('codex', A, { createdAt: 1000 }),
      makeConv('codex', B, { createdAt: 2000 }),
    ]);
    db.close();
    const raw = new DatabaseSync(file);
    raw.exec("UPDATE conversations SET short_id = 'c:01a25313'; DELETE FROM meta_kv WHERE key = 'short_id_collisions_fixed';");
    raw.close();
    const reopened = new T3MemoryDatabase(file);
    assert.equal(reopened.getConversation(`codex:${A}`).shortId, 'c:01a25313');
    assert.equal(reopened.getConversation(`codex:${B}`).shortId, 'c:01a253134cc7');
    reopened.close();
  } finally {
    cleanupTempDir(tmp);
  }
});
