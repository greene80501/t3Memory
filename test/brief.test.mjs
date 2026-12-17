import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { buildWorkspaceBriefing, T3MemoryDatabase } from '../dist/lib.mjs';
import { BIN_PATH, cleanupTempDir, hermeticEnv, makeConv, makeTempDir, runCli, startMcp } from './helpers.mjs';

function seed(tmp) {
  const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
  db.upsertConversations([
    makeConv('codex', 'b1', { title: 'Payments webhook retries', workspace: 'C:/Repos/payments', summary: 'Added idempotency keys.' }),
    makeConv('codex', 'b2', { title: 'Unrelated blog post', workspace: 'C:/Repos/blog' }),
  ]);
  db.saveMemory({ key: 'decision/payments-queue', title: 'Payments queue', content: 'Use SQS FIFO for webhooks.', category: 'decision', workspace: 'C:/Repos/payments' });
  db.saveMemory({ key: 'preference/tests', title: 'Testing', content: 'Always run tests before pushing.', category: 'preference' });
  return db;
}

test('workspace briefing includes scoped memories, preferences, and recent chats only for that workspace', () => {
  const tmp = makeTempDir();
  try {
    const db = seed(tmp);
    const text = buildWorkspaceBriefing(db, 'C:\\Repos\\payments');
    assert.match(text, /Use SQS FIFO/);
    assert.match(text, /Always run tests/);
    assert.match(text, /c:b1 \[codex\].*Payments webhook retries/);
    assert.doesNotMatch(text, /blog/i);
    assert.ok(text.length <= 1800);
    const elsewhere = buildWorkspaceBriefing(db, 'C:/Repos/unknown');
    assert.doesNotMatch(elsewhere, /SQS/);
    db.close();
    const empty = new T3MemoryDatabase(path.join(tmp, 'empty.sqlite'));
    assert.equal(buildWorkspaceBriefing(empty, 'C:/Repos/x'), '', 'nothing relevant -> no output');
    empty.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('brief --hook reads cwd from SessionStart stdin and never fails the session', () => {
  const tmp = makeTempDir();
  try {
    seed(tmp).close();
    const env = hermeticEnv(tmp);
    const res = spawnSync(process.execPath, [BIN_PATH, 'brief', '--hook'], {
      env,
      input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: 'C:/Repos/payments' }),
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Payments webhook retries/);
    const bad = spawnSync(process.execPath, [BIN_PATH, 'brief', '--hook'], { env, input: 'not json', encoding: 'utf8' });
    assert.equal(bad.status, 0);
  } finally {
    cleanupTempDir(tmp);
  }
});

test('setup-hooks merges a SessionStart hook idempotently and --remove restores other settings', async () => {
  const tmp = makeTempDir();
  try {
    const env = hermeticEnv(tmp);
    const settingsPath = path.join(tmp, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const original = { theme: 'dark', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(original, null, 2) + '\n');

    assert.equal((await runCli(['setup-hooks'], env)).code, 0);
    let s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(s.theme, 'dark');
    const cmds = s.hooks.SessionStart.flatMap((g) => g.hooks.map((h) => h.command));
    assert.equal(cmds.length, 2);
    assert.ok(cmds.some((c) => c.includes('brief --hook')));
    assert.match((await runCli(['setup-hooks'], env)).stdout, /unchanged/);

    assert.match((await runCli(['setup-hooks', '--remove'], env)).stdout, /removed/);
    s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(s, original);
  } finally {
    cleanupTempDir(tmp);
  }
});

test('MCP brief prompt returns the workspace briefing', async () => {
  const tmp = makeTempDir();
  try {
    seed(tmp).close();
    const mcp = await startMcp(hermeticEnv(tmp));
    try {
      const res = await mcp.rpc('prompts/get', { name: 'brief', arguments: { workspace: 'C:/Repos/payments' } });
      assert.match(res.result.messages[0].content.text, /Use SQS FIFO/);
    } finally {
      await mcp.close();
    }
  } finally {
    cleanupTempDir(tmp);
  }
});
