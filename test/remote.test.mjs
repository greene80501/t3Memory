import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { pullRemoteHost, remoteCacheDir, sanitizeLabel, T3MemoryDatabase, T3MemoryEngine } from '../dist/lib.mjs';
import { cleanupTempDir, makeTempDir } from './helpers.mjs';

/** Build a minimal remote T3 Code statev2.sqlite fixture. */
function makeT3State(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
  `);
  db.close();
}

test('pullRemoteHost registers host-labelled sources and remembers the host; missing agents fail soft', async () => {
  const tmp = makeTempDir();
  const prev = process.env.T3MEMORY_HOME;
  process.env.T3MEMORY_HOME = tmp;
  try {
    const calls = [];
    const fakeExec = (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'scp') {
        const src = args[args.length - 2];
        const dest = args[args.length - 1];
        if (src.endsWith('session_index.jsonl')) {
          fs.writeFileSync(dest, '');
          return { status: 0, stdout: '', stderr: '' };
        }
        return { status: 1, stdout: '', stderr: 'No such file' };
      }
      if (cmd === 'ssh') return { status: 1, stdout: '', stderr: 'cd: no such directory' };
      return { status: 1, stdout: '', stderr: 'unexpected' };
    };
    const rep = await pullRemoteHost({ host: 'my-box.tailnet', label: 'My Box' }, fakeExec);
    assert.equal(rep.label, 'my-box');
    assert.equal(rep.agents.codex.pulled, 1);
    assert.equal(rep.agents.t3code.pulled, 0);
    assert.match(rep.agents['claude-code'].error, /POSIX shell/);
    assert.ok(calls.some((c) => c.includes('my-box.tailnet:.codex/thread_history_1.sqlite')));

    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
    assert.deepEqual(cfg.remotes.map((r) => r.label), ['my-box']);
    assert.deepEqual(cfg.extraSources.map((s) => s.id), ['codex-dir-my-box']);
    assert.equal(cfg.extraSources[0].path, path.join(remoteCacheDir('my-box'), 'codex'));

    // Re-pulling the same host replaces, not duplicates, its config entries.
    await pullRemoteHost({ host: 'my-box.tailnet', label: 'my-box' }, fakeExec);
    const cfg2 = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
    assert.equal(cfg2.remotes.length, 1);
    assert.equal(cfg2.extraSources.length, 1);
    assert.equal(sanitizeLabel('Home PC #2'), 'home-pc-2');
  } finally {
    if (prev === undefined) delete process.env.T3MEMORY_HOME;
    else process.env.T3MEMORY_HOME = prev;
    cleanupTempDir(tmp);
  }
});

test('remote T3 Code threads are imported with the host label as a t3-dir source', () => {
  const tmp = makeTempDir();
  const prevHome = process.env.T3MEMORY_HOME;
  process.env.T3MEMORY_HOME = tmp;
  try {
    const t3 = path.join(tmp, 'remotes', 'box', 't3');
    fs.mkdirSync(path.join(t3, 'userdata'), { recursive: true });
    makeT3State(path.join(t3, 'userdata', 'statev2.sqlite'));
    const raw = new DatabaseSync(path.join(t3, 'userdata', 'statev2.sqlite'));
    raw.exec(`INSERT INTO projection_projects VALUES ('p1', '/home/me/repo');
      INSERT INTO orchestration_v2_projection_threads VALUES ('th-1', 'p1', 'Remote GPU driver fix', 'codex', '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z', NULL, '{"branch":"main"}');
      INSERT INTO orchestration_v2_projection_messages VALUES ('th-1', 'user', '2026-12-01T00:00:00Z', '{"text":"Fix the nvidia driver"}');
      INSERT INTO orchestration_v2_projection_messages VALUES ('th-1', 'assistant', '2026-12-01T00:01:00Z', '{"text":"Reinstalled driver 580"}');`);
    raw.close();
    fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ extraSources: [{ id: 't3-dir-box', kind: 't3-dir', path: t3, label: 'box' }] }));
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const engine = new T3MemoryEngine(db, { backgroundEmbed: false });
    const rep = engine.syncAll({ sources: ['custom'], includeExtras: true });
    assert.equal(rep.sources['extra:t3-dir-box'].imported, 1, JSON.stringify(rep.sources));
    const c = db.getConversation('t3code:box:th-1');
    assert.equal(c.hostId, 'box');
    assert.equal(c.title, 'Remote GPU driver fix');
    db.close();
  } finally {
    if (prevHome === undefined) delete process.env.T3MEMORY_HOME;
    else process.env.T3MEMORY_HOME = prevHome;
    cleanupTempDir(tmp);
  }
});
