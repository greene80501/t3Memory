import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { REDACTOR_VERSION, T3MemoryDatabase } from '../dist/lib.mjs';
import { cleanupTempDir, hermeticEnv, makeConv, makeTempDir, runCli } from './helpers.mjs';

test('rescrubSecrets purges legacy unredacted secrets from SQLite + FTS5 and auto-runs on version upgrade', async () => {
  const tmp = makeTempDir();
  const dbPath = path.join(tmp, 'memory.sqlite');
  try {
    const db1 = new T3MemoryDatabase(dbPath);
    db1.upsertConversations([makeConv('codex', 'leg-1', { title: 'DB Setup' })]);
    db1.saveMemory({ key: 'db/url', title: 'DB URL', content: 'Safe value', category: 'fact' });
    db1.close();

    // Simulate a legacy DB that was indexed before new redaction rules existed
    const raw = new DatabaseSync(dbPath);
    const secretText = 'Connect via postgres://admin:LegacyP4ssword99@prod.db:5432/app';
    const msgRow = raw.prepare('SELECT id, content FROM messages WHERE conversation_id = ? LIMIT 1').get('codex:leg-1');
    raw.prepare("INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', ?, ?)").run(msgRow.id, msgRow.content);
    raw.prepare('UPDATE messages SET content = ? WHERE id = ?').run(secretText, msgRow.id);
    raw.prepare('INSERT INTO messages_fts(rowid, content) VALUES(?, ?)').run(msgRow.id, secretText);
    raw.prepare('UPDATE memories SET content = ? WHERE mem_key = ?').run('Cookie: sid=legacy_cookie_val_999', 'db/url');
    raw.prepare("INSERT OR REPLACE INTO meta_kv (key, value) VALUES ('redactor_version', '1')").run();
    raw.close();

    // Opening T3MemoryDatabase automatically detects redactor_version < REDACTOR_VERSION and rescrubs!
    const db2 = new T3MemoryDatabase(dbPath);
    assert.equal(Number(db2.getMeta('redactor_version')), REDACTOR_VERSION);
    assert.equal(db2.verifyFtsIntegrity(), true);
    // Secret must no longer match FTS search
    assert.equal(db2.searchConversations({ query: 'LegacyP4ssword99' }).length, 0);
    db2.close();

    // Verify raw SQLite rows on disk are scrubbed too
    const verify = new DatabaseSync(dbPath, { readOnly: true });
    const storedMsg = verify.prepare('SELECT content FROM messages WHERE id = ?').get(msgRow.id).content;
    const storedMem = verify.prepare('SELECT content FROM memories WHERE mem_key = ?').get('db/url').content;
    verify.close();
    assert.ok(!storedMsg.includes('LegacyP4ssword99'));
    assert.match(storedMsg, /\[REDACTED:connection-password\]/);
    assert.ok(!storedMem.includes('legacy_cookie_val_999'));
    assert.match(storedMem, /\[REDACTED:cookie\]/);

    // Explicit CLI rescrub succeeds cleanly
    const cliRes = await runCli(['rescrub'], hermeticEnv(tmp));
    assert.equal(cliRes.code, 0, cliRes.stderr);
    assert.match(cliRes.stdout, /FTS5 integrity: ok/);
  } finally {
    cleanupTempDir(tmp);
  }
});
