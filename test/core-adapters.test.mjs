import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  T3MemoryDatabase,
  syncAntigravityRoots,
  syncClaudeDir,
  syncCodexDir,
  syncOpenCodeDb,
  syncT3Code,
} from '../dist/lib.mjs';
import { cleanupTempDir, makeTempDir } from './helpers.mjs';

test('Codex fixture: state_5.sqlite + plain .jsonl + .jsonl.zst + forked rollout cwd + subagent skip', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const codexDir = path.join(tmp, '.codex');
    const sessDir = path.join(codexDir, 'sessions', '2026', '12', '17');
    fs.mkdirSync(sessDir, { recursive: true });

    const idPlain = '019a0000-0000-7000-8000-000000000001';
    const idZstd = '019a0000-0000-7000-8000-000000000002';
    const idParent = '019a0000-0000-7000-8000-000000000003';
    const idForked = '019a0000-0000-7000-8000-000000000004';
    const idSub = '019a0000-0000-7000-8000-000000000005';

    // 1. state_5.sqlite with threads + thread_spawn_edges
    const sdb = new DatabaseSync(path.join(codexDir, 'state_5.sqlite'));
    sdb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, title TEXT, cwd TEXT, git_branch TEXT, model TEXT,
        preview TEXT, first_user_message TEXT, created_at INTEGER, updated_at INTEGER,
        rollout_path TEXT, agent_role TEXT
      );
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
    `);
    const nowSec = Math.floor(Date.now() / 1000);
    sdb
      .prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(idPlain, 'Build Rust CLI Parser', 'C:/Repos/rust-cli', 'feat/clap', 'gpt-5', null, null, nowSec - 60, nowSec, null, null);
    sdb
      .prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(idSub, 'Subagent Task', 'C:/Repos/rust-cli', 'feat/clap', 'gpt-5', null, null, nowSec - 50, nowSec, null, 'worker');
    sdb.prepare('INSERT INTO thread_spawn_edges VALUES (?, ?)').run(idPlain, idSub);
    sdb.close();

    const msgLine = (role, text) =>
      JSON.stringify({
        type: 'response_item',
        timestamp: new Date().toISOString(),
        payload: {
          type: 'message',
          role,
          content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
        },
      });

    // 2. Plain .jsonl rollout
    const plainLines = [
      JSON.stringify({ type: 'session_meta', payload: { id: idPlain, cwd: 'C:/Repos/rust-cli', model: 'gpt-5' } }),
      msgLine('user', 'Parse subcommands with clap derive in src/cli.rs'),
      msgLine('assistant', 'Added Clap Parser derive struct in src/cli.rs.'),
    ].join('\n');
    fs.writeFileSync(path.join(sessDir, `rollout-2026-12-17_${idPlain}.jsonl`), plainLines);

    // 3. Zstd-compressed .jsonl.zst rollout
    const zstdLines = [
      JSON.stringify({ type: 'session_meta', payload: { id: idZstd, cwd: 'C:/Repos/ml-pipe', model: 'gpt-5' } }),
      msgLine('user', 'Compress dataset shards with zstandard level 6'),
      msgLine('assistant', 'Configured zstd streaming compressor in scripts/pack.py.'),
    ].join('\n');
    fs.writeFileSync(
      path.join(sessDir, `rollout-2026-12-17_${idZstd}.jsonl.zst`),
      zlib.zstdCompressSync(Buffer.from(zstdLines, 'utf8')),
    );

    // 4. Forked rollout filename (<parentUuid>_<childUuid>.jsonl) must use LAST UUID and recover cwd from session_meta
    const forkedLines = [
      JSON.stringify({ type: 'session_meta', payload: { id: idForked, cwd: 'C:/Repos/forked-app' } }),
      msgLine('user', 'Forked experiment for WebGPU compute shader'),
      msgLine('assistant', 'Implemented WGSL matmul kernel in shaders/gemm.wgsl.'),
    ].join('\n');
    fs.writeFileSync(path.join(sessDir, `rollout-${idParent}_${idForked}.jsonl`), forkedLines);

    // 5. Subagent rollout (must be skipped when includeSubagents is false)
    fs.writeFileSync(
      path.join(sessDir, `rollout-2026-12-17_${idSub}.jsonl`),
      msgLine('user', 'hidden subagent chatter') + '\n',
    );

    const r1 = syncCodexDir(db, codexDir);
    assert.equal(r1.errors.length, 0);
    assert.equal(r1.imported, 3);

    const hPlain = db.searchConversations({ query: 'clap derive src/cli.rs' });
    assert.equal(hPlain[0].conversation.id, `codex:${idPlain}`);
    assert.equal(hPlain[0].conversation.gitBranch, 'feat/clap');

    const hZstd = db.searchConversations({ query: 'zstandard level 6' });
    assert.equal(hZstd[0].conversation.id, `codex:${idZstd}`);

    const hForked = db.searchConversations({ query: 'WGSL matmul kernel' });
    assert.equal(hForked[0].conversation.id, `codex:${idForked}`);
    assert.equal(hForked[0].conversation.workspace, 'C:/Repos/forked-app');

    // Subagent excluded
    assert.equal(db.searchConversations({ query: 'hidden subagent chatter' }).length, 0);

    // Incremental re-sync is a no-op
    const r2 = syncCodexDir(db, codexDir);
    assert.equal(r2.imported, 0);

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('Claude Code fixture: multi-turn JSONL, tool_use summaries, isSidechain skip, and incremental skip', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const claudeDir = path.join(tmp, '.claude');
    const projDir = path.join(claudeDir, 'projects', '-repos-web');
    fs.mkdirSync(projDir, { recursive: true });

    const lines = [
      JSON.stringify({
        type: 'user',
        sessionId: 'cc-main-1',
        cwd: 'C:/Repos/web',
        gitBranch: 'fix/hydration',
        timestamp: '2026-12-15T10:00:00Z',
        message: { role: 'user', content: 'Fix React hydration mismatch in src/components/Clock.tsx' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'cc-main-1',
        timestamp: '2026-12-15T10:00:05Z',
        message: {
          role: 'assistant',
          model: 'claude-opus-4-6',
          content: [
            { type: 'tool_use', name: 'Edit', input: { file_path: 'src/components/Clock.tsx' } },
            { type: 'text', text: 'Deferred local time rendering to useEffect in src/components/Clock.tsx.' },
          ],
        },
      }),
    ].join('\n');
    fs.writeFileSync(path.join(projDir, 'cc-main-1.jsonl'), lines);

    // Sidechain/subagent session
    fs.writeFileSync(
      path.join(projDir, 'cc-side-2.jsonl'),
      JSON.stringify({
        type: 'user',
        isSidechain: true,
        sessionId: 'cc-side-2',
        timestamp: '2026-12-15T10:01:00Z',
        message: { role: 'user', content: 'sidechain-only internal prompt' },
      }) + '\n',
    );

    const r1 = syncClaudeDir(db, claudeDir);
    assert.equal(r1.imported, 1);
    const hits = db.searchConversations({ query: 'hydration mismatch Clock.tsx' });
    assert.equal(hits[0].conversation.id, 'claude-code:cc-main-1');
    assert.equal(hits[0].conversation.gitBranch, 'fix/hydration');
    assert.equal(db.searchConversations({ query: 'sidechain-only internal prompt' }).length, 0);

    // Second run skips unchanged
    const r2 = syncClaudeDir(db, claudeDir);
    assert.equal(r2.imported, 0);

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('T3 Code + Antigravity fixtures: statev2.sqlite, transcript.jsonl, and T3 mirror deduplication', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const t3Dir = path.join(tmp, '.t3');
    const userData = path.join(t3Dir, 'userdata');
    fs.mkdirSync(userData, { recursive: true });

    const ts = '2026-12-16T12:00:00Z';
    const tdb = new DatabaseSync(path.join(userData, 'statev2.sqlite'));
    tdb.exec(`
      CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT);
      CREATE TABLE orchestration_v2_projection_subagents (child_thread_id TEXT);
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT,
        created_at TEXT, updated_at TEXT, deleted_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_messages (
        thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT
      );
    `);
    tdb.prepare('INSERT INTO projection_projects VALUES (?, ?)').run('proj-1', 'C:/Repos/t3-app');
    tdb
      .prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('t3-th-1', 'proj-1', 'WebSocket Reconnect Logic', 'antigravity', ts, ts, null, JSON.stringify({ branch: 'main' }));
    tdb
      .prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('t3-sub-1', 'proj-1', 'Subagent Worker', 'antigravity', ts, ts, null, '{}');
    tdb.prepare('INSERT INTO orchestration_v2_projection_subagents VALUES (?)').run('t3-sub-1');
    tdb
      .prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?)')
      .run('t3-th-1', 'user', ts, JSON.stringify({ text: '<user_request>Add exponential backoff to wsClient.ts</user_request>' }));
    tdb
      .prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?)')
      .run('t3-th-1', 'assistant', '2026-12-16T12:00:10Z', JSON.stringify({ text: 'Added capped exponential backoff with jitter in src/wsClient.ts.' }));
    tdb
      .prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?)')
      .run('t3-sub-1', 'user', ts, JSON.stringify({ text: 'subagent secret ping' }));
    tdb.close();

    const t3Res = syncT3Code(db, t3Dir);
    assert.equal(t3Res.imported, 1);
    assert.equal(db.searchConversations({ query: 'subagent secret ping' }).length, 0);

    // Antigravity standalone + T3-hosted mirror
    const standaloneRoot = path.join(tmp, '.gemini', 'antigravity-cli');
    const standaloneLogDir = path.join(standaloneRoot, 'brain', 'ag-solo-1', '.system_generated', 'logs');
    fs.mkdirSync(standaloneLogDir, { recursive: true });
    const sdb = new DatabaseSync(path.join(standaloneRoot, 'conversation_summaries.db'));
    sdb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT,
        parent_conversation_id TEXT, nesting_depth INTEGER, last_modified_time TEXT
      );
    `);
    sdb
      .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('ag-solo-1', 'SQLite WAL Checkpoint Tuning', 'Tuned WAL autocheckpoint', JSON.stringify(['file:///C:/Repos/db-lab']), null, 0, ts);
    sdb.close();
    fs.writeFileSync(
      path.join(standaloneLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Tune SQLite WAL autocheckpoint size', created_at: ts }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4', content: 'Set PRAGMA wal_autocheckpoint = 2000.', created_at: '2026-12-16T12:00:05Z' }),
      ].join('\n'),
    );

    // T3-hosted Antigravity brain matching the same workspace -> marked as mirrorOf
    const hostedRoot = path.join(userData, 'providers', 'antigravity', 'inst1', 'antigravity-acp');
    const hostedLogDir = path.join(hostedRoot, 'brain', 'ag-mirror-1', '.system_generated', 'logs');
    fs.mkdirSync(hostedLogDir, { recursive: true });
    const hdb = new DatabaseSync(path.join(hostedRoot, 'conversation_summaries.db'));
    hdb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT,
        parent_conversation_id TEXT, nesting_depth INTEGER, last_modified_time TEXT
      );
    `);
    hdb
      .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('ag-mirror-1', 'WebSocket Reconnect Logic', '', JSON.stringify(['file:///C:/Repos/t3-app']), null, 0, ts);
    hdb.close();
    fs.writeFileSync(
      path.join(hostedLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Add exponential backoff to wsClient.ts', created_at: ts }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Added capped exponential backoff with jitter in src/wsClient.ts.', created_at: '2026-12-16T12:00:10Z' }),
      ].join('\n'),
    );

    const agRes = syncAntigravityRoots(db, [standaloneRoot, hostedRoot]);
    assert.equal(agRes.imported, 2);

    // Standalone Antigravity shows up in default search
    const agHit = db.searchConversations({ query: 'wal_autocheckpoint 2000' });
    assert.equal(agHit[0].conversation.id, 'antigravity:ag-solo-1');

    // Mirror is hidden from default search so only the primary T3 thread appears
    const wsHits = db.searchConversations({ query: 'exponential backoff jitter wsClient' });
    assert.equal(wsHits.length, 1);
    assert.equal(wsHits[0].conversation.id, 't3code:t3-th-1');

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('OpenCode fixture: session/message/part SQLite tables, subagent skip, and watermark skip', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const ocDbPath = path.join(tmp, 'opencode.db');
    const odb = new DatabaseSync(ocDbPath);
    odb.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
    `);
    const now = Date.now();
    odb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)').run('oc-1', null, 'C:/Repos/go-svc', 'Graceful gRPC Shutdown', 'claude-sonnet', now - 5000, now);
    odb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)').run('oc-child', 'oc-1', 'C:/Repos/go-svc', 'Child Subagent', 'claude-sonnet', now - 4000, now);
    odb.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m1', 'oc-1', now - 5000, JSON.stringify({ role: 'user' }));
    odb.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m2', 'oc-1', now - 4000, JSON.stringify({ role: 'assistant' }));
    odb.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('p1', 'm1', now - 5000, JSON.stringify({ type: 'text', text: 'Handle SIGTERM with gRPC GracefulStop in cmd/server/main.go' }));
    odb.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('p2', 'm2', now - 4000, JSON.stringify({ type: 'tool', tool: 'edit_file' }));
    odb.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('p3', 'm2', now - 3999, JSON.stringify({ type: 'text', text: 'Wired signal.NotifyContext to grpcServer.GracefulStop with 10s fallback.' }));
    odb.close();

    const r1 = syncOpenCodeDb(db, ocDbPath);
    assert.equal(r1.imported, 1);
    assert.equal(r1.skipped, 1);

    const hits = db.searchConversations({ query: 'GracefulStop NotifyContext' });
    assert.equal(hits[0].conversation.id, 'opencode:oc-1');
    assert.equal(hits[0].conversation.workspace, 'C:/Repos/go-svc');

    const r2 = syncOpenCodeDb(db, ocDbPath);
    assert.equal(r2.imported, 0);

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});
