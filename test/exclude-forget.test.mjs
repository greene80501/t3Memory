import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { T3MemoryDatabase, matchesExcludePattern } from '../dist/lib.mjs';
import { cleanupTempDir, hermeticEnv, makeConv, makeTempDir, runCli, startMcp } from './helpers.mjs';

test('matchesExcludePattern handles ~ expansion, globs, directory prefixes, and exact IDs', () => {
  assert.equal(matchesExcludePattern('C:/Work/client-x/api', ['C:/Work/client-x/**']), true);
  assert.equal(matchesExcludePattern('C:/Work/client-x', ['C:/Work/client-x/**']), true);
  assert.equal(matchesExcludePattern('C:/Work/client-x/sub/deep', ['C:/Work/client-x']), true);
  assert.equal(matchesExcludePattern('C:/Work/client-y/api', ['C:/Work/client-x/**']), false);
  assert.equal(matchesExcludePattern('codex:secret-123', ['codex:secret-*']), true);
  assert.equal(matchesExcludePattern('codex:public-456', ['codex:secret-*']), false);
});

test('forget removes conversation from DB + FTS and blocks re-import until undone', () => {
  const tmp = makeTempDir();
  const prevHome = process.env.T3MEMORY_HOME;
  process.env.T3MEMORY_HOME = tmp;
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const c1 = makeConv('codex', 'aaaa1111', {
      title: 'Confidential NDA Merger Notes',
      messages: [
        { ordinal: 0, role: 'user', content: 'Review confidential zebra-omega NDA merger terms', createdAt: Date.now() },
        { ordinal: 1, role: 'assistant', content: 'Summarized zebra-omega terms.', createdAt: Date.now() + 1 },
      ],
    });
    const c2 = makeConv('codex', 'bbbb2222', {
      title: 'Public OSS Feature',
      messages: [
        { ordinal: 0, role: 'user', content: 'Build open source CLI parser', createdAt: Date.now() },
        { ordinal: 1, role: 'assistant', content: 'Done.', createdAt: Date.now() + 1 },
      ],
    });
    db.upsertConversations([c1, c2]);
    assert.equal(db.searchConversations({ query: 'zebra-omega' }).length, 1);

    // Forget by short ID
    const res = db.forgetConversation('c:aaaa1111');
    assert.equal(res.deleted, true);
    assert.equal(res.id, 'codex:aaaa1111');
    assert.equal(db.searchConversations({ query: 'zebra-omega' }).length, 0);
    assert.equal(db.verifyFtsIntegrity(), true);

    // Subsequent sync/upsert must NOT re-import the forgotten chat
    const readded = db.upsertConversations([c1]);
    assert.equal(readded, 0);
    assert.equal(db.searchConversations({ query: 'zebra-omega' }).length, 0);

    // Undo tombstone allows re-import
    assert.equal(db.unforgetConversation('codex:aaaa1111'), true);
    assert.equal(db.upsertConversations([c1]), 1);
    assert.equal(db.searchConversations({ query: 'zebra-omega' }).length, 1);

    db.close();
  } finally {
    if (prevHome === undefined) delete process.env.T3MEMORY_HOME;
    else process.env.T3MEMORY_HOME = prevHome;
    cleanupTempDir(tmp);
  }
});

test('CLI exclude + MCP memory(forget) prune existing matches and stay clean', async () => {
  const tmp = makeTempDir();
  const env = hermeticEnv(tmp);
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    db.upsertConversations([
      makeConv('claude-code', 'priv1111', { workspace: 'C:/Work/client-x/backend', title: 'Client X billing' }),
      makeConv('claude-code', 'keep2222', { workspace: 'C:/Work/personal/app', title: 'Personal app' }),
      makeConv('codex', 'drop3333', { workspace: 'C:/Work/personal/app', title: 'Scratch secret test' }),
    ]);
    db.close();

    // Exclude folder via CLI — should immediately purge client-x
    const exAdd = await runCli(['exclude', 'add', 'C:/Work/client-x/**'], env);
    assert.equal(exAdd.code, 0, exAdd.stderr);
    assert.match(exAdd.stdout, /purged 1/);

    // Forget via MCP tool
    const mcp = await startMcp(env);
    try {
      const fText = await mcp.call('memory', { action: 'forget', id: 'c:drop3333' });
      assert.match(fText, /Forgot codex:drop3333/);

      const listText = await mcp.call('list', {});
      assert.match(listText, /Personal app/);
      assert.ok(!listText.includes('Client X billing'));
      assert.ok(!listText.includes('Scratch secret test'));
    } finally {
      await mcp.close();
    }
  } finally {
    cleanupTempDir(tmp);
  }
});
