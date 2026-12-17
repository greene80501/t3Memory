import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  T3MemoryDatabase,
  normalizeWorkspacePath,
  syncAiderHistory,
  syncClineFamily,
  syncContinueDir,
  syncCursorDir,
  syncGeminiCliDir,
  syncWindsurfDir,
} from '../dist/lib.mjs';
import { cleanupTempDir, makeTempDir } from './helpers.mjs';

test('Gemini CLI adapter imports full chat JSON + legacy logs.json and recovers workspace hash', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    // Seed a known workspace so sha256 recovery works
    const ws = 'C:/Repos/apollo';
    db.upsertConversations([
      {
        id: 'codex:seed-ws',
        source: 'codex',
        externalId: 'seed-ws',
        hostId: 'local',
        title: 'Seed workspace',
        summary: 'seed',
        workspace: ws,
        gitBranch: null,
        model: null,
        filesTouched: [],
        tags: ['codex'],
        hasBody: true,
        isSubagent: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        sourcePath: '/seed',
        sourceMtimeMs: Date.now(),
        messages: [{ ordinal: 0, role: 'user', content: 'seed', createdAt: Date.now() }],
      },
    ]);

    const hash = crypto.createHash('sha256').update(ws).digest('hex');
    const projDir = path.join(tmp, '.gemini', 'tmp', hash);
    fs.mkdirSync(path.join(projDir, 'chats'), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'chats', 'session-1.json'),
      JSON.stringify({
        sessionId: 'gem-sess-1',
        startTime: '2026-12-10T10:00:00Z',
        lastUpdated: '2026-12-10T10:05:00Z',
        messages: [
          { type: 'user', content: 'Optimize PostgreSQL query plan for orders table', timestamp: '2026-12-10T10:00:00Z' },
          {
            type: 'gemini',
            model: 'gemini-2.5-pro',
            toolCalls: [{ name: 'run_shell_command' }],
            content: 'Added composite index on (customer_id, created_at) in migrations/004.sql.',
            timestamp: '2026-12-10T10:05:00Z',
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(projDir, 'logs.json'),
      JSON.stringify([
        { sessionId: 'gem-sess-1', type: 'user', message: 'duplicate already in chats/', timestamp: '2026-12-10T10:00:00Z' },
        { sessionId: 'gem-legacy-2', type: 'user', message: '/help', timestamp: '2026-12-11T10:00:00Z' },
        { sessionId: 'gem-legacy-2', type: 'user', message: 'Explain GraphQL dataloader batching', timestamp: '2026-12-11T10:01:00Z' },
      ]),
    );

    const res1 = syncGeminiCliDir(db, path.join(tmp, '.gemini'));
    assert.equal(res1.imported, 2);
    assert.equal(res1.errors.length, 0);

    const hits = db.searchConversations({ query: 'composite index customer_id' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].conversation.source, 'gemini-cli');
    assert.equal(hits[0].conversation.workspace, ws);

    const legacyHits = db.searchConversations({ query: 'GraphQL dataloader batching' });
    assert.equal(legacyHits.length, 1);
    assert.equal(legacyHits[0].conversation.id, 'gemini-cli:gem-legacy-2');

    // Incremental sync skips unchanged
    const res2 = syncGeminiCliDir(db, path.join(tmp, '.gemini'));
    assert.equal(res2.imported, 0);
    assert.equal(res2.skipped, 2);

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('normalizeWorkspacePath handles Windows and POSIX file:/// URIs identically on all platforms', () => {
  assert.equal(normalizeWorkspacePath('file:///C:/Repos/payments'), 'C:/Repos/payments');
  assert.equal(normalizeWorkspacePath('file:///c:/repos/payments/'), 'C:/repos/payments');
  assert.equal(normalizeWorkspacePath('file:///Users/alice/app'), '/Users/alice/app');
  assert.equal(normalizeWorkspacePath('file:///home/dev/project/'), '/home/dev/project');
});

test('Cursor adapter reads global cursorDiskKV and workspace ItemTable SQLite stores', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const cursorUser = path.join(tmp, 'Cursor', 'User');
    fs.mkdirSync(path.join(cursorUser, 'globalStorage'), { recursive: true });
    fs.mkdirSync(path.join(cursorUser, 'workspaceStorage', 'ws1'), { recursive: true });

    // Global DB with composerData + bubbleId rows
    const gDb = new DatabaseSync(path.join(cursorUser, 'globalStorage', 'state.vscdb'));
    gDb.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
    gDb.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
      'composerData:comp-1',
      JSON.stringify({
        composerId: 'comp-1',
        name: 'Refactor Stripe Webhook Handler',
        createdAt: 1765000000000,
        lastUpdatedAt: 1765000060000,
        fullConversationHeadersOnly: [{ bubbleId: 'b1' }, { bubbleId: 'b2' }],
      }),
    );
    gDb.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
      'bubbleId:comp-1:b1',
      JSON.stringify({ type: 1, text: 'Verify Stripe webhook signature in src/billing/webhook.ts' }),
    );
    gDb.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(
      'bubbleId:comp-1:b2',
      JSON.stringify({ type: 2, modelType: 'claude-3.5-sonnet', text: 'Used stripe.webhooks.constructEvent with raw body buffer.' }),
    );
    gDb.close();

    // Workspace DB with legacy aichat tab
    fs.writeFileSync(
      path.join(cursorUser, 'workspaceStorage', 'ws1', 'workspace.json'),
      JSON.stringify({ folder: 'file:///C:/Repos/payments' }),
    );
    const wDb = new DatabaseSync(path.join(cursorUser, 'workspaceStorage', 'ws1', 'state.vscdb'));
    wDb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
    wDb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
      'workbench.panel.aichat.view.aichat.chatdata',
      JSON.stringify({
        tabs: [
          {
            tabId: 'tab-legacy-1',
            chatTitle: 'CSS Grid Sticky Header',
            lastSendTime: 1765000100000,
            bubbles: [
              { type: 'user', text: 'Why is position sticky broken inside overflow hidden?' },
              { type: 'ai', text: 'Replace overflow: hidden with overflow: clip on the ancestor container.' },
            ],
          },
        ],
      }),
    );
    wDb.close();

    const res = syncCursorDir(db, cursorUser);
    assert.equal(res.imported, 2);
    assert.equal(res.errors.length, 0);

    const h1 = db.searchConversations({ query: 'Stripe webhook constructEvent' });
    assert.equal(h1[0].conversation.id, 'cursor:comp-1');

    const h2 = db.searchConversations({ query: 'overflow clip sticky' });
    assert.equal(h2[0].conversation.id, 'cursor:tab-legacy-1');
    assert.equal(h2[0].conversation.workspace, 'C:/Repos/payments');

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('normalizeWorkspacePath handles Windows and POSIX file:/// URIs identically on all platforms', () => {
  assert.equal(normalizeWorkspacePath('file:///C:/Repos/payments'), 'C:/Repos/payments');
  assert.equal(normalizeWorkspacePath('file:///c:/repos/payments/'), 'C:/repos/payments');
  assert.equal(normalizeWorkspacePath('file:///Users/alice/app'), '/Users/alice/app');
  assert.equal(normalizeWorkspacePath('file:///home/dev/project/'), '/home/dev/project');
});

test('Cline and Roo Code adapters strip envelope tags and import task history', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const clineTasks = path.join(tmp, 'cline-tasks');
    const rooTasks = path.join(tmp, 'roo-tasks');
    fs.mkdirSync(path.join(clineTasks, '1765000000000'), { recursive: true });
    fs.mkdirSync(path.join(rooTasks, '1765000500000'), { recursive: true });

    fs.writeFileSync(
      path.join(clineTasks, '1765000000000', 'api_conversation_history.json'),
      JSON.stringify([
        {
          role: 'user',
          content: [{ type: 'text', text: '<task>Add Redis rate limiter middleware</task><environment_details>noisy</environment_details>' }],
        },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'write_to_file' },
            { type: 'text', text: 'Implemented sliding window limiter in src/rateLimit.ts.' },
          ],
        },
      ]),
    );
    fs.writeFileSync(
      path.join(clineTasks, '1765000000000', 'task_metadata.json'),
      JSON.stringify({ workspace: 'C:/Repos/api-gateway', files_in_context: [{ path: 'src/rateLimit.ts' }] }),
    );

    fs.writeFileSync(
      path.join(rooTasks, '1765000500000', 'api_conversation_history.json'),
      JSON.stringify([
        { role: 'user', content: 'Write Terraform module for S3 lifecycle rules' },
        { role: 'assistant', content: 'Created infra/s3.tf with 30-day Glacier transition.' },
      ]),
    );

    const r1 = syncClineFamily(db, 'cline', { taskRoots: [clineTasks] });
    const r2 = syncClineFamily(db, 'roo-code', { taskRoots: [rooTasks] });
    assert.equal(r1.imported, 1);
    assert.equal(r2.imported, 1);

    const cHit = db.searchConversations({ query: 'Redis rate limiter' });
    assert.equal(cHit[0].conversation.source, 'cline');
    assert.ok(!cHit[0].conversation.title.includes('<task>'));
    assert.equal(cHit[0].conversation.workspace, 'C:/Repos/api-gateway');

    const rHit = db.searchConversations({ query: 'Glacier transition Terraform' });
    assert.equal(rHit[0].conversation.source, 'roo-code');

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('normalizeWorkspacePath handles Windows and POSIX file:/// URIs identically on all platforms', () => {
  assert.equal(normalizeWorkspacePath('file:///C:/Repos/payments'), 'C:/Repos/payments');
  assert.equal(normalizeWorkspacePath('file:///c:/repos/payments/'), 'C:/repos/payments');
  assert.equal(normalizeWorkspacePath('file:///Users/alice/app'), '/Users/alice/app');
  assert.equal(normalizeWorkspacePath('file:///home/dev/project/'), '/home/dev/project');
});

test('Windsurf, Aider, and Continue adapters parse their native formats cleanly', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));

    // Windsurf Cascade JSON
    const codeiumDir = path.join(tmp, '.codeium', 'windsurf');
    fs.mkdirSync(path.join(codeiumDir, 'cascade'), { recursive: true });
    fs.writeFileSync(
      path.join(codeiumDir, 'cascade', 'cas-1.json'),
      JSON.stringify({
        cascadeId: 'cas-1',
        title: 'Migrate Vite 6 config',
        workspace: 'C:/Repos/frontend',
        steps: [
          { userInput: { userResponse: 'Upgrade vite.config.ts to Vite 6 environment API' } },
          { plannerResponse: { response: 'Updated vite.config.ts and removed deprecated optimizeDeps flags.' } },
        ],
      }),
    );

    // Aider markdown history with two sessions
    const aiderRepo = path.join(tmp, 'aider-repo');
    fs.mkdirSync(aiderRepo, { recursive: true });
    const aiderFile = path.join(aiderRepo, '.aider.chat.history.md');
    fs.writeFileSync(
      aiderFile,
      [
        '# aider chat started at 2026-12-01 09:00:00',
        '#### /add src/parser.py',
        '#### Fix off-by-one bug in CSV tokenizer',
        '> Applied edit to src/parser.py',
        'Adjusted the end-of-line boundary check in parse_row.',
        '# aider chat started at 2026-12-02 14:30:00',
        '#### Add pytest parametrize coverage for quoted commas',
        'Added 6 test cases in tests/test_parser.py.',
      ].join('\n'),
    );

    // Continue sessions directory
    const contDir = path.join(tmp, '.continue');
    fs.mkdirSync(path.join(contDir, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(contDir, 'sessions', 'sessions.json'), JSON.stringify([{ sessionId: 'cont-1' }]));
    fs.writeFileSync(
      path.join(contDir, 'sessions', 'cont-1.json'),
      JSON.stringify({
        sessionId: 'cont-1',
        title: 'Kubernetes Liveness Probe Tuning',
        workspaceDirectory: 'C:/Repos/k8s',
        dateCreated: '1765100000000',
        history: [
          { message: { role: 'user', content: 'Our Go pod restarts during warm-up migrations' } },
          { message: { role: 'assistant', content: 'Add a startupProbe with failureThreshold 30 before livenessProbe.' } },
        ],
      }),
    );

    const wRes = syncWindsurfDir(db, { codeiumDir, windsurfUserDir: path.join(tmp, 'no-ws') });
    const aRes = syncAiderHistory(db, { historyFiles: [aiderFile] });
    const cRes = syncContinueDir(db, contDir);

    assert.equal(wRes.imported, 1);
    assert.equal(aRes.imported, 2);
    assert.equal(cRes.imported, 1);

    assert.equal(db.searchConversations({ query: 'Vite 6 environment API' })[0].conversation.source, 'windsurf');
    assert.equal(db.searchConversations({ query: 'CSV tokenizer parse_row' })[0].conversation.source, 'aider');
    assert.equal(db.searchConversations({ query: 'startupProbe failureThreshold' })[0].conversation.source, 'continue');

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('normalizeWorkspacePath handles Windows and POSIX file:/// URIs identically on all platforms', () => {
  assert.equal(normalizeWorkspacePath('file:///C:/Repos/payments'), 'C:/Repos/payments');
  assert.equal(normalizeWorkspacePath('file:///c:/repos/payments/'), 'C:/repos/payments');
  assert.equal(normalizeWorkspacePath('file:///Users/alice/app'), '/Users/alice/app');
  assert.equal(normalizeWorkspacePath('file:///home/dev/project/'), '/home/dev/project');
});
