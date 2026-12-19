import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { closeSourceMonitor, computeSourceFingerprint, sourceMonitor, T3MemoryDatabase } from '../dist/lib.mjs';
import { cleanupTempDir, hermeticEnv, makeTempDir } from './helpers.mjs';

function setup(t) {
  const tmp = makeTempDir();
  const saved = { ...process.env };
  Object.assign(process.env, hermeticEnv(tmp, { T3MEMORY_MCP_SERVER: '1' }));
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    cleanupTempDir(tmp);
  });
  return tmp;
}

test('clients share periodic sync times only for identical sources and a valid time interval', (t) => {
  const tmp = setup(t);
  const filename = path.join(tmp, 'db.sqlite');
  const first = new T3MemoryDatabase(filename);
  const second = new T3MemoryDatabase(filename);
  try {
    const a = sourceMonitor(first);
    const b = sourceMonitor(second);
    assert.equal(b.recentFullSync(1000, 8000), false);
    assert.equal(a.claimFullSync(1000, 8000), true);
    assert.equal(b.claimFullSync(1001, 8000), false);
    assert.equal(b.claimFullSync(121001, 8000), true);
    a.releaseFullSync();
    assert.equal(a.claimFullSync(121002, 8000), false, 'a stale owner cannot release a newer lease');
    b.releaseFullSync();
    a.recordFullSync(1000);
    assert.equal(b.claimFullSync(1001, 8000), false);
    assert.equal(b.recentFullSync(1001, 8000), true);
    assert.equal(b.recentFullSync(9000, 8000), false);
    assert.equal(b.recentFullSync(999, 8000), false);
    process.env.CODEX_HOME = path.join(tmp, 'other');
    assert.equal(b.recentFullSync(1001, 8000), false);
  } finally {
    for (const db of [first, second]) {
      closeSourceMonitor(db);
      db.close();
    }
  }
});

test('watch events request early checks and fingerprints still detect changes without events', async (t) => {
  const tmp = setup(t);
  const projects = path.join(tmp, '.claude', 'projects');
  const dir = path.join(projects, 'demo');
  fs.mkdirSync(projects, { recursive: true });
  const db = {};
  const monitor = sourceMonitor(db);
  try {
    assert.equal(monitor.changed(), false);
    fs.mkdirSync(dir);
    let changed = false;
    for (let i = 0; i < 100 && !changed; i++) {
      await delay(10);
      changed = monitor.changed();
    }
    assert.equal(changed, true);
    assert.equal(monitor.changed(), false);
  } finally {
    closeSourceMonitor(db);
  }
  const file = path.join(dir, 'session.jsonl');
  const before = computeSourceFingerprint('claude-code');
  fs.writeFileSync(file, '{}');
  const after = computeSourceFingerprint('claude-code');
  assert.notEqual(before, after);
  fs.appendFileSync(file, '\n{}');
  assert.notEqual(after, computeSourceFingerprint('claude-code'));
});
