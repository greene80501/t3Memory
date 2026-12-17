import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { T3MemoryDatabase } from '../dist/lib.mjs';
import { cleanupTempDir, hermeticEnv, makeConv, makeTempDir, startMcp } from './helpers.mjs';

function seed(db) {
  db.upsertConversations([
    makeConv('codex', 'f1', { title: 'Session refresh bug', gitBranch: 'feature/auth', filesTouched: ['C:/Repos/app/src/auth.ts', 'src/db.ts'] }),
    makeConv('claude-code', 'f2', { title: 'Login rate limiting', gitBranch: 'main', filesTouched: ['C:\\Repos\\app\\src\\Auth.ts'] }),
    makeConv('t3code', 'f3', { title: 'Unrelated docs pass', gitBranch: 'main', filesTouched: ['README.md', 'lib/oauth.ts'] }),
  ]);
}

test('list/search filter by touched file (basename or path suffix, case-insensitive) and branch', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    seed(db);
    const ids = (rows) => rows.map((r) => r.id).sort();
    assert.deepEqual(ids(db.listConversations({ file: 'auth.ts' })), ['claude-code:f2', 'codex:f1']);
    assert.deepEqual(ids(db.listConversations({ file: 'src/AUTH.ts' })), ['claude-code:f2', 'codex:f1']);
    assert.deepEqual(ids(db.listConversations({ file: 'app/src/auth.ts' })), ['claude-code:f2', 'codex:f1']);
    assert.deepEqual(ids(db.listConversations({ file: 'oauth' })), [], 'no partial-name matches');
    assert.deepEqual(ids(db.listConversations({ file: 'missing.ts' })), []);
    assert.deepEqual(ids(db.listConversations({ branch: 'MAIN' })), ['claude-code:f2', 't3code:f3']);
    assert.deepEqual(ids(db.listConversations({ file: 'auth.ts', branch: 'main' })), ['claude-code:f2']);

    const hits = db.searchConversations({ query: 'login rate limiting session refresh', file: 'auth.ts' });
    assert.ok(hits.length > 0 && hits.every((h) => ['codex:f1', 'claude-code:f2'].includes(h.conversation.id)));
    assert.deepEqual(db.searchConversations({ query: 'docs', file: 'auth.ts' }).map((h) => h.conversation.id), []);

    // Re-sync replaces the file list.
    db.upsertConversations([makeConv('codex', 'f1', { title: 'Session refresh bug', filesTouched: ['src/session.ts'] })]);
    assert.deepEqual(ids(db.listConversations({ file: 'auth.ts' })), ['claude-code:f2']);
    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('older databases are backfilled into conversation_files on open', () => {
  const tmp = makeTempDir();
  try {
    const file = path.join(tmp, 'memory.sqlite');
    const db = new T3MemoryDatabase(file);
    seed(db);
    db.close();
    const raw = new DatabaseSync(file);
    raw.exec("DELETE FROM conversation_files; DELETE FROM meta_kv WHERE key = 'conversation_files_backfilled';");
    raw.close();
    const reopened = new T3MemoryDatabase(file);
    assert.equal(reopened.listConversations({ file: 'auth.ts' }).length, 2);
    reopened.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('MCP list accepts file and branch filters', async () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    seed(db);
    db.close();
    const mcp = await startMcp(hermeticEnv(tmp));
    try {
      const out = await mcp.call('list', { file: 'auth.ts', branch: 'feature/auth' });
      assert.match(out, /Session refresh bug/);
      assert.doesNotMatch(out, /Login rate limiting/);
    } finally {
      await mcp.close();
    }
  } finally {
    cleanupTempDir(tmp);
  }
});

test('SQLite schema drops duplicate idx_msg_conv_ord, uses contentless conversations_fts, and B-tree seeks file suffixes', () => {
  const tmp = makeTempDir();
  try {
    const dbPath = path.join(tmp, 'memory.sqlite');
    const db = new T3MemoryDatabase(dbPath);
    seed(db);
    assert.equal(db.verifyFtsIntegrity(), true);
    db.close();

    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const dupIdx = raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_msg_conv_ord'").get();
      assert.equal(dupIdx, undefined, 'duplicate idx_msg_conv_ord must be absent');

      const ftsDef = raw.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='conversations_fts'").get();
      assert.match(String(ftsDef?.sql || ''), /contentless_delete\s*=\s*1/i);

      const rev = 'src/auth.ts'.split('').reverse().join('');
      const plan = raw
        .prepare(
          'EXPLAIN QUERY PLAN SELECT DISTINCT conversation_id FROM conversation_files WHERE reverse_path_lc = ? OR (reverse_path_lc >= ? AND reverse_path_lc < ?)',
        )
        .all(rev, `${rev}/`, `${rev}0`)
        .map((r) => String(r.detail))
        .join(' | ');
      assert.match(plan, /SEARCH conversation_files USING INDEX idx_conv_files_rev/i);
    } finally {
      raw.close();
    }
  } finally {
    cleanupTempDir(tmp);
  }
});
