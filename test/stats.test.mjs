import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { T3MemoryDatabase, computeUsageStats, formatUsageStats } from '../dist/lib.mjs';
import { cleanupTempDir, hermeticEnv, makeConv, makeTempDir, runCli } from './helpers.mjs';

test('computeUsageStats aggregates tokens, active time, projects, agents, and files', async () => {
  const tmp = makeTempDir();
  const env = hermeticEnv(tmp);
  try {
    const now = Date.now();
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    db.upsertConversations([
      makeConv('codex', 'st1', {
        workspace: 'C:/Repos/alpha',
        model: 'gpt-5',
        filesTouched: ['src/auth.ts', 'src/db.ts'],
        createdAt: now - 30 * 60_000,
        updatedAt: now,
        messages: [
          { ordinal: 0, role: 'user', content: 'a'.repeat(400), createdAt: now - 30 * 60_000 },
          { ordinal: 1, role: 'assistant', content: 'b'.repeat(1600), createdAt: now },
        ],
      }),
      makeConv('claude-code', 'st2', {
        workspace: 'C:/Repos/alpha',
        model: 'claude-opus',
        filesTouched: ['src/auth.ts'],
        createdAt: now - 20 * 60_000,
        updatedAt: now - 5 * 60_000,
        messages: [
          { ordinal: 0, role: 'user', content: 'c'.repeat(200), createdAt: now - 20 * 60_000 },
          { ordinal: 1, role: 'assistant', content: 'd'.repeat(600), createdAt: now - 5 * 60_000 },
        ],
      }),
      makeConv('t3code', 'st3', {
        workspace: 'C:/Repos/beta',
        model: 'gemini-4',
        filesTouched: ['README.md'],
        createdAt: now - 10 * 60_000,
        updatedAt: now - 2 * 60_000,
      }),
    ]);

    const rep = computeUsageStats(db);
    assert.equal(rep.totals.conversations, 3);
    assert.equal(rep.totals.messages, 6);
    assert.equal(rep.byAgent.length, 3);
    assert.equal(rep.byProject[0].key, 'C:/Repos/alpha');
    assert.deepEqual(rep.byProject[0].agents, ['claude-code', 'codex']);
    assert.equal(rep.topFiles[0].file, 'src/auth.ts');
    assert.equal(rep.topFiles[0].conversations, 2);
    assert.match(formatUsageStats(rep), /By Agent:/);
    db.close();

    const cliJson = await runCli(['stats', '--json'], env);
    assert.equal(cliJson.code, 0, cliJson.stderr);
    assert.equal(JSON.parse(cliJson.stdout).totals.conversations, 3);

    const cliText = await runCli(['stats'], env);
    assert.equal(cliText.code, 0, cliText.stderr);
    assert.match(cliText.stdout, /Top Projects:/);
  } finally {
    cleanupTempDir(tmp);
  }
});
