import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { T3MemoryDatabase } from '../dist/lib.mjs';
import { cleanupTempDir, hermeticEnv, makeTempDir, startMcp } from './helpers.mjs';

test('superseding retires old decisions from reads, search, and MEMORY.md but keeps history', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    db.saveMemory({ key: 'decision/db', title: 'Database choice', content: 'Use MongoDB for the app.', category: 'decision' });
    const saved = db.saveMemory({
      key: 'decision/db-v2',
      title: 'Database choice revisited',
      content: 'Use Postgres; MongoDB dropped.',
      category: 'decision',
      supersedes: ['decision/db'],
    });
    assert.deepEqual(saved.superseded, ['decision/db']);
    assert.deepEqual(saved.possibleConflicts, []);

    const active = db.listMemories().map((m) => m.key);
    assert.deepEqual(active, ['decision/db-v2']);
    assert.deepEqual(db.listMemories({ query: 'MongoDB app' }).map((m) => m.key), ['decision/db-v2']);
    assert.equal(db.listMemories({ includeSuperseded: true }).length, 2);
    const md = fs.readFileSync(path.join(tmp, 'MEMORY.md'), 'utf8');
    assert.match(md, /Use Postgres/);
    assert.doesNotMatch(md, /Use MongoDB for the app/);

    const h = db.getMemoryHistory('decision/db');
    assert.equal(h.current.supersededBy, 'decision/db-v2');
    assert.equal(h.versions[0].reason, 'superseded');
    assert.equal(h.versions[0].content, 'Use MongoDB for the app.');

    // Updating a key archives the previous text; re-saving a retired key reactivates it.
    db.saveMemory({ key: 'decision/db-v2', title: 'Database choice revisited', content: 'Use Postgres 17.', category: 'decision' });
    assert.equal(db.getMemoryHistory('decision/db-v2').versions[0].content, 'Use Postgres; MongoDB dropped.');
    db.saveMemory({ key: 'decision/db', title: 'Database choice', content: 'Back to MongoDB.', category: 'decision' });
    assert.equal(db.getMemoryHistory('decision/db').current.supersededBy, null);
    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('saving a look-alike memory without supersedes reports a possible conflict', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    db.saveMemory({ key: 'preference/editor', title: 'Preferred code editor', content: 'VS Code', category: 'preference' });
    db.saveMemory({ key: 'preference/shell', title: 'Preferred shell', content: 'PowerShell', category: 'preference' });
    const r = db.saveMemory({ key: 'preference/editor-2026', title: 'Preferred code editor now', content: 'Zed', category: 'preference' });
    assert.deepEqual(r.possibleConflicts.map((m) => m.key), ['preference/editor']);
    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('MCP memory save accepts supersedes and history shows versions', async () => {
  const tmp = makeTempDir();
  const mcp = await startMcp(hermeticEnv(tmp));
  try {
    await mcp.call('memory', { action: 'save', key: 'machine/build', title: 'Build box', content: 'Ubuntu 24.04 build server.', category: 'machine' });
    const out = await mcp.call('memory', {
      action: 'save',
      key: 'machine/build-new',
      title: 'Build box replaced',
      content: 'Fedora 43 build server.',
      category: 'machine',
      supersedes: 'machine/build',
    });
    assert.match(out, /Retired \(superseded\): machine\/build/);
    assert.doesNotMatch(await mcp.call('memory', { action: 'get' }), /Ubuntu 24\.04/);
    assert.match(await mcp.call('memory', { action: 'history', key: 'machine/build' }), /superseded by machine\/build-new[\s\S]*Ubuntu 24\.04/);
  } finally {
    await mcp.close();
    cleanupTempDir(tmp);
  }
});
