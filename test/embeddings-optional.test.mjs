import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { describeEmbedderStatus, getEmbedderStatus, T3MemoryDatabase, T3MemoryEngine } from '../dist/lib.mjs';
import { cleanupTempDir, hermeticEnv, makeConv, makeTempDir, runCli, startMcp } from './helpers.mjs';

test('embedder status reports disabled flag without loading the ONNX runtime', () => {
  const prev = process.env.T3MEMORY_DISABLE_EMBEDDINGS;
  process.env.T3MEMORY_DISABLE_EMBEDDINGS = '1';
  try {
    const st = getEmbedderStatus();
    assert.equal(st.available, false);
    assert.match(st.reason, /T3MEMORY_DISABLE_EMBEDDINGS/);
    assert.match(describeEmbedderStatus(st), /^semantic search off/);
    assert.equal(describeEmbedderStatus({ available: true, reason: null }), 'semantic search on');
  } finally {
    if (prev === undefined) delete process.env.T3MEMORY_DISABLE_EMBEDDINGS;
    else process.env.T3MEMORY_DISABLE_EMBEDDINGS = prev;
  }
});

test('search, embed, and status keep working when semantic search is off', async () => {
  const tmp = makeTempDir();
  const prev = process.env.T3MEMORY_DISABLE_EMBEDDINGS;
  process.env.T3MEMORY_DISABLE_EMBEDDINGS = '1';
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    db.upsertConversations([makeConv('codex', 'opt-1', { title: 'Kubernetes ingress debugging' })]);
    const engine = new T3MemoryEngine(db);
    const hits = await engine.searchHybrid({ query: 'kubernetes ingress' });
    assert.equal(hits[0]?.conversation.id, 'codex:opt-1');
    const rep = await engine.syncEmbeddings();
    assert.equal(rep.embedded, 0);
    assert.match(rep.error, /disabled/);
    db.close();

    const env = hermeticEnv(tmp);
    const cli = await runCli(['status'], env);
    assert.equal(cli.code, 0, cli.stderr);
    assert.match(cli.stdout, /semantic search off: disabled by T3MEMORY_DISABLE_EMBEDDINGS=1/);

    const mcp = await startMcp(env);
    try {
      assert.match(await mcp.call('memory', { action: 'status' }), /semantic search off/);
      assert.match(await mcp.call('search', { query: 'kubernetes ingress' }), /Kubernetes ingress debugging/);
    } finally {
      await mcp.close();
    }
  } finally {
    if (prev === undefined) delete process.env.T3MEMORY_DISABLE_EMBEDDINGS;
    else process.env.T3MEMORY_DISABLE_EMBEDDINGS = prev;
    cleanupTempDir(tmp);
  }
});
