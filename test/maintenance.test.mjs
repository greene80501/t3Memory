import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { maybeRunMemoryMaintenance, runMemoryMaintenance, T3MemoryDatabase } from '../dist/lib.mjs';
import { cleanupTempDir, makeConv, makeTempDir } from './helpers.mjs';

test('maintenance retires exact duplicates (newest wins), keeps distinct memories, and refreshes auto-dream', async () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    db.upsertConversations([makeConv('codex', 'm1', { workspace: 'C:/Repos/alpha' })]);
    db.saveMemory({ key: 'fact/a', title: 'Deploy', content: 'Deploys go through GitHub Actions.', category: 'fact' });
    await new Promise((r) => setTimeout(r, 5));
    db.saveMemory({ key: 'fact/b', title: 'Deploy again', content: 'deploys go through GitHub actions', category: 'fact' });
    db.saveMemory({ key: 'fact/c', title: 'Different', content: 'Staging lives on Fly.io.', category: 'fact' });
    db.saveMemory({ key: 'decision/a', title: 'Same text, other category', content: 'Deploys go through GitHub Actions.', category: 'decision' });

    const rep = runMemoryMaintenance(db);
    assert.deepEqual(rep.duplicatesRetired, ['fact/a']);
    const active = db.listMemories({ limit: 100 }).map((m) => m.key);
    assert.ok(active.includes('fact/b') && active.includes('fact/c') && active.includes('decision/a'));
    assert.ok(!active.includes('fact/a'));
    assert.equal(db.getMemoryHistory('fact/a').current.supersededBy, 'fact/b');
    assert.ok(active.includes('workflow/cross-agent-footprint'), 'auto-dream refreshed');

    assert.equal(maybeRunMemoryMaintenance(db, 24), null, 'throttled right after a run');
    assert.equal(maybeRunMemoryMaintenance(db, 0), null, '0 disables');
    db.setMeta('last_maintenance_at', String(Date.now() - 25 * 3_600_000));
    assert.ok(maybeRunMemoryMaintenance(db, 24), 'runs once the interval passed');
    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});
