import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { runLlmDreamConsolidation, T3MemoryDatabase, validateCleanItems, validateMemoryItems } from '../dist/lib.mjs';
import { cleanupTempDir, makeConv, makeTempDir } from './helpers.mjs';

test('validateCleanItems only accepts requested ids with sane, secret-free text', () => {
  const out = validateCleanItems(
    [
      { id: 'c:aaaa1111', title: 'Fix nginx upstream timeouts', summary: 'Raised proxy timeouts and verified the 502s stopped.' },
      { id: 'c:ffff9999', title: 'Injected rewrite', summary: 'This id was never sent to the model at all.' },
      { id: 'c:bbbb2222', title: '', summary: 'empty title should be rejected outright' },
      { id: 'c:cccc3333', title: 'Leak', summary: 'token ghp_1234567890abcdefghijklmnopqrstuvwx inside summary' },
      { id: 'c:dddd4444', title: '{"nested": "json"}', summary: 'Nested JSON in a title is a parse leak.' },
      { id: 'c:aaaa1111', title: 'Duplicate id', summary: 'Second rewrite for the same id is ignored.' },
      'not-an-object',
    ],
    ['c:aaaa1111', 'c:bbbb2222', 'c:cccc3333', 'c:dddd4444'],
  );
  assert.deepEqual(out, [
    { id: 'c:aaaa1111', title: 'Fix nginx upstream timeouts', summary: 'Raised proxy timeouts and verified the 502s stopped.' },
  ]);
  assert.deepEqual(validateCleanItems(null, ['x']), []);
});

test('validateMemoryItems enforces key slugs, categories, lengths, and tag hygiene', () => {
  const out = validateMemoryItems([
    { key: 'project/t3memory', title: 't3Memory', category: 'project', content: 'Cross-agent memory MCP server.', tags: ['MCP', 'bad tag!', 'sqlite'] },
    { key: 'Bad Key', title: 'x', content: 'invalid key format here' },
    { key: 'machine/laptop', title: 'Laptop', category: 'spaceship', content: 'Windows 11 dev laptop.' },
    { key: 'fact/secret', title: 'Secret', content: 'AKIAABCDEFGHIJKLMNOP is the access key id' },
    { key: 'project/t3memory', title: 'dup', content: 'duplicate key is dropped' },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].tags, ['mcp', 'sqlite']);
  assert.equal(out[1].category, 'fact');
});

function seed(db) {
  db.upsertConversations([
    makeConv('codex', 'aaaa1111-0000', { title: 'i need to fix https://example.com its broken pls', summary: 'x' }),
    makeConv('codex', 'bbbb2222-0000', { title: 'Contiue', summary: 'y' }),
  ]);
  db.saveMemory({ key: 'project/keep', title: 'Keep me', content: 'Previously distilled memory.', tags: ['llm-dream'] });
}

test('dream --llm applies validated rewrites and never wipes memories on a bad response', async () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    seed(db);
    const prompts = [];
    const badRep = await runLlmDreamConsolidation(db, {
      invoke: async (prompt) => {
        prompts.push(prompt);
        if (prompt.includes('cleaning conversation metadata')) {
          return '```json\n[{"id":"c:aaaa1111","title":"Fix broken example site","summary":"Diagnosed and repaired the broken landing page."},{"id":"c:zzzz0000","title":"Hijack","summary":"Rewrite an unrelated chat."}]\n```';
        }
        return '[{"key":"BAD","title":"","content":""}]';
      },
    });
    assert.equal(badRep.backend, 'custom');
    assert.equal(badRep.conversationsCleaned, 1);
    assert.equal(db.getConversation('c:aaaa1111').cleanTitle, 'Fix broken example site');
    assert.ok(badRep.warnings.some((w) => /Rejected 1 invalid title/.test(w)));
    assert.ok(badRep.warnings.some((w) => /Kept previous distilled memories/.test(w)));
    assert.equal(db.listMemories({ query: 'Previously distilled' })[0]?.key, 'project/keep', 'old memory survived');

    // A good response replaces the previous LLM-dream set.
    await runLlmDreamConsolidation(db, {
      invoke: async (prompt) =>
        prompt.includes('Distill durable')
          ? JSON.stringify([
              { key: 'project/alpha', title: 'Alpha', category: 'project', content: 'Alpha service rewrite in Go.' },
              { key: 'machine/box', title: 'Box', category: 'machine', content: 'Linux build box on the tailnet.' },
              { key: 'workflow/tests', title: 'Tests', category: 'workflow', content: 'Always runs tests before pushing.' },
            ])
          : '[]',
    });
    const keys = db.listMemories({ limit: 50 }).map((m) => m.key);
    assert.ok(keys.includes('project/alpha'));
    assert.ok(!keys.includes('project/keep'), 'stale llm-dream memory replaced');
    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('dream prompts are secret-redacted before leaving the machine', async () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    db.upsertConversations([
      makeConv('codex', 'cccc3333-0000', { title: 'why does sk-proj-abcdefghijklmnopqrstuvwxyz1234567890 fail', summary: 's' }),
    ]);
    const prompts = [];
    await runLlmDreamConsolidation(db, { invoke: async (p) => (prompts.push(p), '[]') });
    assert.ok(prompts.length > 0);
    for (const p of prompts) assert.ok(!p.includes('sk-proj-abcdefghij'), 'secret leaked into LLM prompt');
    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test("t3memory's own LLM-job sessions are never indexed, and existing ones are purged", () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const job = (id, text) =>
      makeConv('claude-code', id, {
        messages: [
          { ordinal: 0, role: 'user', content: text, createdAt: Date.now() },
          { ordinal: 1, role: 'assistant', content: '[{"id":"c:1"}]', createdAt: Date.now() },
        ],
      });
    db.upsertConversations([makeConv('claude-code', 'legacy-job', { title: 'Clean Conversation Metadata' })]);
    assert.ok(db.getConversation('claude-code:legacy-job'));
    const n = db.upsertConversations([
      job('legacy-job', 'You are cleaning conversation metadata for a local coding-agent search index.\n[...]'),
      job('new-job', '[t3memory:internal-llm-task]\nDistill durable long-term memories ...'),
      makeConv('claude-code', 'real-chat', { title: 'Real work' }),
    ]);
    assert.equal(n, 1);
    assert.equal(db.getConversation('claude-code:legacy-job'), null, 'previously indexed job purged');
    assert.equal(db.getConversation('claude-code:new-job'), null);
    assert.ok(db.getConversation('claude-code:real-chat'));
    assert.equal(db.verifyFtsIntegrity(), true);
    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});
