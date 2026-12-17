import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { T3MemoryDatabase } from '../dist/lib.mjs';
import { cleanupTempDir, hermeticEnv, makeConv, makeTempDir, startMcp } from './helpers.mjs';

test('MCP resources expose memory, recent chats, workspace briefings, and conversations', async () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    db.upsertConversations([
      makeConv('codex', 'r1', { title: 'Kafka consumer lag alerting', workspace: 'C:/Repos/streams' }),
      makeConv('claude-code', 'r2', { title: 'Terraform module refactor', workspace: 'C:/Repos/infra' }),
    ]);
    db.saveMemory({ key: 'project/streams', title: 'Streams project', content: 'Kafka pipelines, owned by me.', category: 'project', workspace: 'C:/Repos/streams' });
    db.close();

    const mcp = await startMcp(hermeticEnv(tmp));
    try {
      assert.ok(mcp.init.result.capabilities.resources, 'server advertises resources');
      const list = await mcp.rpc('resources/list');
      const uris = list.result.resources.map((r) => r.uri);
      assert.ok(uris.includes('t3memory://memory.md'));
      assert.ok(uris.includes('t3memory://recent'));
      assert.ok(uris.includes(`t3memory://workspace/${encodeURIComponent('C:/Repos/streams')}`));
      assert.ok(uris.some((u) => u.startsWith('t3memory://conversation/')));

      const templates = await mcp.rpc('resources/templates/list');
      assert.deepEqual(
        templates.result.resourceTemplates.map((t) => t.uriTemplate).sort(),
        ['t3memory://conversation/{id}', 't3memory://workspace/{workspace}'],
      );

      const read = async (uri) => (await mcp.rpc('resources/read', { uri })).result.contents[0].text;
      assert.match(await read('t3memory://memory.md'), /Streams project/);
      assert.match(await read('t3memory://recent'), /Kafka consumer lag alerting[\s\S]*Terraform module refactor/);
      const ws = await read(`t3memory://workspace/${encodeURIComponent('C:/Repos/streams')}`);
      assert.match(ws, /Streams project/);
      assert.match(ws, /Kafka consumer lag alerting/);
      assert.doesNotMatch(ws, /Terraform/);
      assert.match(await read('t3memory://conversation/c%3Ar1'), /Kafka consumer lag alerting[\s\S]*USER/);
      assert.match(await read('t3memory://conversation/nope'), /not found/);
    } finally {
      await mcp.close();
    }
  } finally {
    cleanupTempDir(tmp);
  }
});
