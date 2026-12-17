import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_EMBED_MODEL,
  DEFAULT_RERANK_MODEL,
  T3MemoryDatabase,
  formatCleanupReport,
  loadConfig,
  runCleanup,
  saveConfig,
  trimOversizedMessage,
} from '../dist/lib.mjs';
import { cleanupTempDir, makeTempDir } from './helpers.mjs';

test('trimOversizedMessage preserves head + tail and respects maxChars', () => {
  const short = 'hello world';
  assert.equal(trimOversizedMessage(short, 100), short);
  assert.equal(trimOversizedMessage(short, 0), short);

  const head = 'HEAD_TOKEN_ALPHA ';
  const tail = ' TAIL_TOKEN_OMEGA';
  const big = head + 'x'.repeat(5000) + tail;
  const trimmed = trimOversizedMessage(big, 500);
  assert.ok(trimmed.length <= 500, `expected <= 500, got ${trimmed.length}`);
  assert.ok(trimmed.startsWith(head), 'must keep beginning of message');
  assert.ok(trimmed.endsWith(tail), 'must keep end of message');
  assert.match(trimmed, /\[trimmed \d+ chars\]/);
});

test('upsertConversations trims oversized messages and cleanup reclaims backups, unused models, and bloat', () => {
  const tmp = makeTempDir();
  const prevHome = process.env.T3MEMORY_HOME;
  const prevModels = process.env.T3MEMORY_MODELS_DIR;
  process.env.T3MEMORY_HOME = tmp;
  delete process.env.T3MEMORY_MODELS_DIR;

  try {
    // Allow unlimited first so we can simulate an older DB with a giant stored message
    const cfg = loadConfig();
    cfg.maxStoredMessageChars = 0;
    cfg.rerank = false;
    saveConfig(cfg);

    const dbPath = path.join(tmp, 'memory.sqlite');
    const db = new T3MemoryDatabase(dbPath);
    const hugeBody = 'START_UNIQUE_KEY ' + 'log line payload '.repeat(4000) + ' END_UNIQUE_KEY';
    db.upsertConversations([
      {
        id: 'codex:huge-log',
        source: 'codex',
        externalId: 'huge-log',
        hostId: 'local',
        title: 'Build log paste',
        summary: 'Huge pasted build output',
        workspace: '/repo/demo',
        gitBranch: 'main',
        model: null,
        filesTouched: [],
        tags: ['codex'],
        hasBody: true,
        isSubagent: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        sourcePath: '/tmp/huge.jsonl',
        sourceMtimeMs: Date.now(),
        messages: [{ ordinal: 0, role: 'user', content: hugeBody, createdAt: Date.now() }],
      },
    ]);
    assert.equal(db.getDialogue('codex:huge-log')[0].content.length, hugeBody.length);

    // Now set cap to 2000 chars and verify new ingests are trimmed automatically
    cfg.maxStoredMessageChars = 2000;
    saveConfig(cfg);
    db.upsertConversations([
      {
        id: 'codex:capped-log',
        source: 'codex',
        externalId: 'capped-log',
        hostId: 'local',
        title: 'Capped log paste',
        summary: 'Trimmed on ingest',
        workspace: '/repo/demo',
        gitBranch: 'main',
        model: null,
        filesTouched: [],
        tags: ['codex'],
        hasBody: true,
        isSubagent: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        sourcePath: '/tmp/capped.jsonl',
        sourceMtimeMs: Date.now(),
        messages: [{ ordinal: 0, role: 'user', content: hugeBody, createdAt: Date.now() }],
      },
    ]);
    const cappedText = db.getDialogue('codex:capped-log')[0].content;
    assert.ok(cappedText.length <= 2000);
    assert.ok(cappedText.includes('START_UNIQUE_KEY'));
    assert.ok(cappedText.includes('END_UNIQUE_KEY'));
    db.close();

    // Seed fake backups + both embed and unused rerank models
    const backupsDir = path.join(tmp, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.writeFileSync(path.join(backupsDir, 'old.sqlite'), Buffer.alloc(64 * 1024, 1));

    const embedDir = path.join(tmp, 'models', ...DEFAULT_EMBED_MODEL.split('/'));
    const rerankDir = path.join(tmp, 'models', ...DEFAULT_RERANK_MODEL.split('/'));
    fs.mkdirSync(embedDir, { recursive: true });
    fs.mkdirSync(rerankDir, { recursive: true });
    fs.writeFileSync(path.join(embedDir, 'model.onnx'), Buffer.alloc(16 * 1024, 2));
    fs.writeFileSync(path.join(rerankDir, 'model.onnx'), Buffer.alloc(32 * 1024, 3));

    // Dry-run must report everything without deleting anything
    const dry = runCleanup();
    assert.equal(dry.applied, false);
    assert.equal(dry.backups.files, 1);
    assert.equal(dry.backups.removed, false);
    assert.equal(dry.unusedModels.length, 1);
    assert.equal(dry.unusedModels[0].removed, false);
    assert.equal(dry.oversizedMessages.count, 1);
    assert.ok(formatCleanupReport(dry).includes('DRY-RUN'));
    assert.equal(fs.existsSync(backupsDir), true);
    assert.equal(fs.existsSync(rerankDir), true);

    // Apply must delete backups + unused reranker, keep embed model, trim huge message, and keep FTS5 valid
    const applied = runCleanup({ apply: true });
    assert.equal(applied.applied, true);
    assert.equal(applied.backups.removed, true);
    assert.equal(applied.unusedModels[0].removed, true);
    assert.equal(applied.oversizedMessages.trimmed, 1);
    assert.equal(applied.database.vacuumed, true);
    assert.ok(applied.reclaimedBytes > 90 * 1024);
    assert.equal(fs.existsSync(backupsDir), false);
    assert.equal(fs.existsSync(rerankDir), false);
    assert.equal(fs.existsSync(embedDir), true, 'active embed model must never be deleted');

    const dbCheck = new T3MemoryDatabase(dbPath);
    try {
      assert.equal(dbCheck.verifyFtsIntegrity(), true);
      const afterText = dbCheck.getDialogue('codex:huge-log')[0].content;
      assert.ok(afterText.length <= 2000);
      assert.ok(afterText.includes('START_UNIQUE_KEY'));
      assert.ok(afterText.includes('END_UNIQUE_KEY'));
      const hits = dbCheck.searchConversations({ query: 'END_UNIQUE_KEY' });
      assert.ok(hits.some((h) => h.conversation.id === 'codex:huge-log'));
    } finally {
      dbCheck.close();
    }
  } finally {
    if (prevHome === undefined) delete process.env.T3MEMORY_HOME;
    else process.env.T3MEMORY_HOME = prevHome;
    if (prevModels === undefined) delete process.env.T3MEMORY_MODELS_DIR;
    else process.env.T3MEMORY_MODELS_DIR = prevModels;
    cleanupTempDir(tmp);
  }
});
