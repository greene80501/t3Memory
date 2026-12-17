import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { T3MemoryDatabase, T3MemoryEngine, startWebUiServer } from '../dist/lib.mjs';
import { cleanupTempDir, makeConv, makeTempDir } from './helpers.mjs';

test('local web UI serves HTML and JSON APIs for search, read, forget, and memories', async () => {
  const tmp = makeTempDir();
  const prevHome = process.env.T3MEMORY_HOME;
  const prevEmb = process.env.T3MEMORY_DISABLE_EMBEDDINGS;
  process.env.T3MEMORY_HOME = tmp;
  process.env.T3MEMORY_DISABLE_EMBEDDINGS = '1';

  const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
  db.upsertConversations([
    makeConv('codex', 'ui-1', {
      title: 'Docker Compose Postgres Healthcheck',
      workspace: 'C:/Repos/infra',
      messages: [
        { ordinal: 0, role: 'user', content: 'Add pg_isready healthcheck to docker-compose.yml', createdAt: Date.now() },
        { ordinal: 1, role: 'assistant', content: 'Configured pg_isready with 5s interval.', createdAt: Date.now() + 1 },
      ],
    }),
  ]);
  const engine = new T3MemoryEngine(db, { backgroundEmbed: false });
  const ui = await startWebUiServer(engine, { host: '127.0.0.1', port: 0 });

  try {
    const htmlRes = await fetch(`${ui.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /t3Memory — Local History & Memory Browser/);

    const status = await (await fetch(`${ui.url}/api/status`)).json();
    assert.equal(status.withBody, 1);

    const search = await (await fetch(`${ui.url}/api/conversations?q=pg_isready`)).json();
    assert.equal(search.items.length, 1);
    assert.equal(search.items[0].id, 'codex:ui-1');

    const detail = await (await fetch(`${ui.url}/api/conversations/${encodeURIComponent('codex:ui-1')}`)).json();
    assert.equal(detail.messages.length, 2);

    // Save + list + delete memory via API
    const saveRes = await fetch(`${ui.url}/api/memories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'pref/ui', title: 'UI Test', content: 'Dark theme preferred', category: 'preference' }),
    });
    assert.equal(saveRes.status, 200);

    const mems = await (await fetch(`${ui.url}/api/memories`)).json();
    assert.equal(mems.memories.length, 1);
    assert.equal(mems.memories[0].key, 'pref/ui');

    const delMem = await (await fetch(`${ui.url}/api/memories/${encodeURIComponent('pref/ui')}`, { method: 'DELETE' })).json();
    assert.equal(delMem.deleted, true);

    // Forget chat via DELETE API
    const delChat = await (await fetch(`${ui.url}/api/conversations/${encodeURIComponent('codex:ui-1')}`, { method: 'DELETE' })).json();
    assert.equal(delChat.deleted, true);

    const after = await (await fetch(`${ui.url}/api/conversations`)).json();
    assert.equal(after.items.length, 0);
  } finally {
    await ui.close();
    db.close();
    if (prevHome === undefined) delete process.env.T3MEMORY_HOME;
    else process.env.T3MEMORY_HOME = prevHome;
    if (prevEmb === undefined) delete process.env.T3MEMORY_DISABLE_EMBEDDINGS;
    else process.env.T3MEMORY_DISABLE_EMBEDDINGS = prevEmb;
    cleanupTempDir(tmp);
  }
});
