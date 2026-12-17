import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildExtractiveSummary,
  buildFtsQuery,
  cleanCommandSummary,
  cleanUserMessage,
  containsPotentialSecret,
  deriveTitle,
  extractFilePathsFromText,
  makeShortId,
  parseRelativeTimeRange,
  redactSecrets,
  runLocalDreamConsolidation,
  syncChatGptExport,
  syncClaudeDir,
  syncMarkdownDir,
  T3MemoryDatabase,
} from '../dist/lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'dist', 'bin.mjs');

function makeTempDir(prefix = 't3memory-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // Best-effort cleanup on Windows
  }
}

test('secret redactor scrubs API keys, GitHub tokens, PEM blocks, and Bearer tokens while keeping placeholders', () => {
  const sample = [
    'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz1234567890',
    'GH_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwx',
    'GOOGLE=AIzaSyD1234567890abcdefghijklmnopqrstuvw',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----',
    'SAFE_KEY=${OPENAI_API_KEY}',
  ].join('\n');

  assert.equal(containsPotentialSecret(sample), true);
  const redacted = redactSecrets(sample);
  assert.equal(containsPotentialSecret(redacted), false);
  assert.match(redacted, /\[REDACTED:api-key\]/);
  assert.match(redacted, /\[REDACTED:github-token\]/);
  assert.match(redacted, /\[REDACTED:google-api-key\]/);
  assert.match(redacted, /\[REDACTED:bearer-token\]/);
  assert.match(redacted, /\[REDACTED:private-key\]/);
  assert.match(redacted, /SAFE_KEY=\$\{OPENAI_API_KEY\}/);
});

test('cleanUserMessage strips T3 Code wrappers, unclosed tags, system reminders, and Codex question replies', () => {
  const wrapped = `<USER_REQUEST>\n<t3_code_instructions>\nHuge prompt\n</t3_code_instructions>\n<user_request>\nBuild t3Memory please\n</user_request><runtime_info>info</runtime_info>\n</USER_REQUEST>`;
  assert.equal(cleanUserMessage(wrapped), 'Build t3Memory please');

  const unclosed = `<t3_code_instructions>\nTruncated boilerplate without closing tag`;
  assert.equal(cleanUserMessage(unclosed), '');

  const claudeMsg = `<system-reminder>Secret boilerplate</system-reminder>\nFix the nginx config`;
  assert.equal(cleanUserMessage(claudeMsg), 'Fix the nginx config');

  const qReply = `<send_user_message_question_reply>\n[{"question":"Switch links to Chrome?","answers":["Yes, switch to Chrome"]}]\n</send_user_message_question_reply>`;
  assert.equal(cleanUserMessage(qReply), 'User answered: Switch links to Chrome? -> Yes, switch to Chrome');
});

test('cleanCommandSummary strips Codex WindowsApps PowerShell wrapper and extractFilePathsFromText ignores URLs', () => {
  const raw = `"C:\\Program Files\\WindowsApps\\OpenAI.CodexPrimaryRuntime_26.12\\powershell.exe" -NoProfile -Command "git status --short"`;
  assert.equal(cleanCommandSummary(raw), 'git status --short');

  const text = 'Check https://example.com/corp/xweb/xweb.asp and Users/dev/project/src/app.ts plus C:\\Users\\dev\\project\\src\\APP.TS';
  const files = extractFilePathsFromText(text);
  assert.deepEqual(files, ['C:/Users/dev/project/src/app.ts']);
});

test('deriveTitle and buildExtractiveSummary deduplicate title from Goal and produce clean metadata', () => {
  const msgs = [
    { ordinal: 0, role: 'user', content: 'Redesign [https://example.com](https://example.com) landing page', createdAt: 1000 },
    { ordinal: 1, role: 'assistant', content: 'Updated hero section and deployed preview to staging.', createdAt: 2000 },
  ];
  const title = deriveTitle(null, msgs);
  assert.equal(title, 'Redesign example.com landing page');
  const sum = buildExtractiveSummary(msgs, ['src/Hero.tsx', 'src/App.tsx'], null, title);
  assert.ok(!sum.includes('Goal:'), `Goal should be omitted when duplicating title: ${sum}`);
  assert.match(sum, /Outcome:/);
  assert.match(sum, /Hero\.tsx/);
});

test('short IDs, relative time ranges, external-content FTS5 integrity, outline, around, and focus reads work cleanly', () => {
  assert.equal(makeShortId('codex', 'a1b2c3d4-0000-4000-8000-000000000001'), 'c:a1b2c3d4');
  assert.equal(makeShortId('claude-code', 'e5f6a7b8-0000-4000-8000-000000000002'), 'cc:e5f6a7b8');

  const now = Date.UTC(2026, 11, 17, 15, 0, 0);
  const yest = parseRelativeTimeRange('yesterday', now);
  assert.ok(yest.sinceMs && yest.untilMs && yest.untilMs > yest.sinceMs);
  const week = parseRelativeTimeRange('this-week', now);
  assert.ok(week.sinceMs && week.sinceMs < now);

  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const msgs = [];
    for (let i = 0; i < 40; i++) {
      msgs.push({
        ordinal: i,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content:
          i === 24
            ? 'Configure Proxmox 192.0.2.10 Tailscale subnet router.'
            : `Regular turn number ${i} discussing general setup.`,
        createdAt: now - (40 - i) * 60000,
      });
    }
    db.upsertConversations([
      {
        id: 'codex:a1b2c3d4-0000-4000-8000-000000000001',
        source: 'codex',
        externalId: 'a1b2c3d4-0000-4000-8000-000000000001',
        hostId: 'local',
        title: 'Long Homelab Thread',
        summary: 'Outcome: Set up subnet router.',
        workspace: 'C:/Repos/homelab',
        gitBranch: 'main',
        model: 'gpt-5',
        filesTouched: [],
        tags: ['codex'],
        hasBody: true,
        isSubagent: false,
        createdAt: now - 40 * 60000,
        updatedAt: now,
        sourcePath: '/fake',
        sourceMtimeMs: now,
        messages: msgs,
      },
    ]);

    // External-content FTS5 integrity check after insert + re-upsert
    assert.equal(db.verifyFtsIntegrity(), true);

    // Lookup via short ID
    const conv = db.getConversation('c:a1b2c3d4');
    assert.ok(conv);
    assert.equal(conv.shortId, 'c:a1b2c3d4');

    // Outline mode
    const outline = db.readConversation({ conversationId: 'c:a1b2c3d4', mode: 'outline', turnLimit: 10 });
    assert.ok(outline?.outline && outline.outline.length === 10);

    // Focus jump straight to ordinal #24
    const focused = db.readConversation({ conversationId: 'c:a1b2c3d4', focus: 'Proxmox 192.0.2.10', window: 2 });
    assert.ok(focused);
    assert.equal(focused.focusOrdinal, 24);
    assert.ok(focused.messages.some((m) => m.ordinal === 24));
    assert.ok(focused.messages.length <= 5);

    // Vector RRF fusion works cleanly when embeddings exist
    const v = new Float32Array(4);
    v[0] = 1;
    db.saveEmbedding(conv.id, 'test-model', 'hash1', v);
    const vecHits = db.searchConversations({ query: 'unrelated', queryVector: v, limit: 5 });
    assert.equal(vecHits.length, 1);
    assert.equal(vecHits[0].conversation.id, conv.id);

    // Clean title/summary override persists cleanly
    assert.equal(db.setCleanMetadata('c:a1b2c3d4', 'Homelab Proxmox Router Setup', 'Configured Proxmox 192.0.2.10 over Tailscale.'), true);
    const updated = db.getConversation('c:a1b2c3d4');
    assert.equal(updated?.cleanTitle, 'Homelab Proxmox Router Setup');
    assert.equal(db.verifyFtsIntegrity(), true);

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('buildFtsQuery filters stopwords and handles punctuation, paths, and phrases safely', () => {
  const q1 = buildFtsQuery('from my state_5.sqlite "exact phrase" AND C:\\Users\\test');
  assert.ok(q1.includes('"state_5.sqlite"'));
  assert.ok(q1.includes('"exact phrase"'));
  assert.ok(!q1.includes('from'));
  assert.ok(!/\bAND\s+AND\b/.test(q1));
});

test('RRF search defeats mega-thread black hole, supports typos + concepts, and redacts read output', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const now = Date.now();

    // Build a huge 400-message "mega-thread" that happens to contain scattered words
    const megaMsgs = [];
    for (let i = 0; i < 400; i++) {
      megaMsgs.push({
        ordinal: i,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content:
          i === 10
            ? 'Checking remote phone connectivity for unrelated debug.'
            : i === 200
              ? 'We should control T3 Code daemon restarts cleanly.'
              : `Unrelated backend C rewrite step number ${i} discussing sockets and buffers.`,
        createdAt: now - 100000 + i * 10,
      });
    }

    db.upsertConversations([
      {
        id: 'claude-code:mega',
        source: 'claude-code',
        externalId: 'mega',
        hostId: 'local',
        title: 'Backend C Rewrite Mega Session',
        summary: 'Goal: Rewrite server in C | Outcome: Compiled native binary.',
        workspace: 'C:/Repos/t3code',
        gitBranch: 'main',
        model: 'claude-opus-5-5',
        filesTouched: ['src/server.c'],
        tags: ['claude-code'],
        hasBody: true,
        isSubagent: false,
        createdAt: now - 200000,
        updatedAt: now - 50000,
        sourcePath: '/fake/mega.jsonl',
        sourceMtimeMs: now,
        messages: megaMsgs,
      },
      {
        id: 't3code:phone-remote',
        source: 't3code',
        externalId: 'phone-remote',
        hostId: 'local',
        title: 'Remote T3 Code Access From Phone',
        summary: 'Goal: Manage this laptop T3 Code from my phone | Outcome: Set up tunnel for mobile access.',
        workspace: 'C:/Repos/scratch',
        gitBranch: null,
        model: 'gemini-4-neon',
        filesTouched: [],
        tags: ['t3code'],
        hasBody: true,
        isSubagent: false,
        createdAt: now - 80000,
        updatedAt: now - 10000,
        sourcePath: '/fake/statev2.sqlite',
        sourceMtimeMs: now,
        messages: [
          { ordinal: 0, role: 'user', content: 'I want to maange this laptop t3 code from my phone how do i do that', createdAt: now - 80000 },
          { ordinal: 1, role: 'assistant', content: 'Run t3 up --connect and pair with your phone. Token: ghp_1234567890abcdefghijklmnopqrstuvwx', createdAt: now - 10000 },
        ],
      },
      {
        id: 'codex:proxmox',
        source: 'codex',
        externalId: 'proxmox',
        hostId: 'local',
        title: 'Lab Proxmox Homelab Infrastructure',
        summary: 'Goal: Configure Proxmox VM over Tailscale | Outcome: Verified 192.0.2.10:8006.',
        workspace: 'C:/Repos/homelab',
        gitBranch: 'main',
        model: 'gpt-5',
        filesTouched: ['opentofu/vms.tf'],
        tags: ['codex'],
        hasBody: true,
        isSubagent: false,
        createdAt: now - 90000,
        updatedAt: now - 20000,
        sourcePath: '/fake/codex.sqlite',
        sourceMtimeMs: now,
        messages: [
          { ordinal: 0, role: 'user', content: 'Help me configure Proxmox node at 192.0.2.10', createdAt: now - 90000 },
          { ordinal: 1, role: 'assistant', content: 'Configured Proxmox VM and hosts.yml for Tailscale.', createdAt: now - 20000 },
        ],
      },
    ]);

    // 1. Paraphrased query must rank the focused phone thread #1 above the 400-msg mega-thread!
    const phoneHits = db.searchConversations({ query: 'control T3 Code from my phone remotely' });
    assert.ok(phoneHits.length > 0);
    assert.equal(phoneHits[0].conversation.id, 't3code:phone-remote');

    // 2. Typo query ("proxmoc") must still find Proxmox #1!
    const typoHits = db.searchConversations({ query: 'proxmoc tailscale homelab' });
    assert.ok(typoHits.length > 0);
    assert.equal(typoHits[0].conversation.id, 'codex:proxmox');

    // 3. Defense-in-depth redaction on readConversation
    const read = db.readConversation({ conversationId: 'phone-remote' });
    assert.ok(read);
    assert.ok(!read.messages[1].content.includes('ghp_1234567890'));
    assert.match(read.messages[1].content, /\[REDACTED:github-token\]/);

    // 4. Dream consolidation saves overview memory cleanly
    const dream = runLocalDreamConsolidation(db);
    assert.ok(dream.memoriesSaved >= 1);
    assert.ok(db.listMemories({}).length >= 1);

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('Claude Code adapter skips isMeta skill injections so skill docs never pollute search', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const claudeDir = path.join(tmp, 'claude');
    const projDir = path.join(claudeDir, 'projects', 'demo');
    fs.mkdirSync(projDir, { recursive: true });

    const lines = [
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-seo',
        cwd: 'C:/Repos/site',
        timestamp: '2026-12-17T08:00:00Z',
        message: { role: 'user', content: 'Fix 404 indexing errors on my website' },
      }),
      JSON.stringify({
        type: 'user',
        isMeta: true,
        sourceToolUseID: 'toolu_skill_1',
        sessionId: 'sess-seo',
        timestamp: '2026-12-17T08:00:01Z',
        message: { role: 'user', content: 'Base directory for this skill: # Claude in Chrome\nClaude in Chrome is a browser extension.' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-seo',
        timestamp: '2026-12-17T08:00:05Z',
        message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Fixed the sitemap and 404 routes.' }] },
      }),
    ];
    fs.writeFileSync(path.join(projDir, 'sess-seo.jsonl'), lines.join('\n'));

    const res = syncClaudeDir(db, claudeDir, { force: true });
    assert.equal(res.imported, 1);

    // Must NOT match "Chrome browser extension" from the skipped isMeta skill doc
    const badHits = db.searchConversations({ query: 'Chrome browser extension' });
    assert.equal(badHits.length, 0);

    // Must match the real SEO topic
    const goodHits = db.searchConversations({ query: '404 indexing sitemap' });
    assert.equal(goodHits.length, 1);
    assert.equal(goodHits[0].conversation.id, 'claude-code:sess-seo');

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('ChatGPT export and Markdown directory extra adapters import cleanly', () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));

    const exportPath = path.join(tmp, 'conversations.json');
    fs.writeFileSync(
      exportPath,
      JSON.stringify([
        {
          id: 'cgpt-123',
          title: 'Rust Async Patterns',
          create_time: 1750000000,
          update_time: 1750000500,
          current_node: 'n2',
          mapping: {
            root: { id: 'root', parent: null, message: null },
            n1: {
              id: 'n1',
              parent: 'root',
              message: {
                author: { role: 'user' },
                create_time: 1750000000,
                content: { parts: ['Explain Tokio select! cancellation safety'] },
              },
            },
            n2: {
              id: 'n2',
              parent: 'n1',
              message: {
                author: { role: 'assistant' },
                create_time: 1750000500,
                metadata: { model_slug: 'gpt-5' },
                content: { parts: ['AsyncReadExt::read is cancel-safe, whereas read_exact is not.'] },
              },
            },
          },
        },
      ]),
    );

    const cgRes = syncChatGptExport(db, exportPath);
    assert.equal(cgRes.imported, 1);

    const mdDir = path.join(tmp, 'notes');
    fs.mkdirSync(mdDir);
    fs.writeFileSync(path.join(mdDir, 'architecture.md'), '# System Design\n\nUses SQLite FTS5 + WAL.\n');
    const mdRes = syncMarkdownDir(db, mdDir, 'wiki');
    assert.equal(mdRes.imported, 1);

    const hits = db.searchConversations({ query: 'Tokio cancellation safety' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].conversation.source, 'chatgpt');

    const mdHits = db.searchConversations({ query: 'SQLite FTS5 WAL' });
    assert.equal(mdHits.length, 1);
    assert.equal(mdHits[0].conversation.source, 'custom');

    db.close();
  } finally {
    cleanupTempDir(tmp);
  }
});

test('MCP stdio server responds end-to-end and keeps default responses under 4.5 KB inline limit', async () => {
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const now = Date.now();
    const batch = [];
    for (let i = 0; i < 20; i++) {
      batch.push({
        id: `codex:c-${i}`,
        source: 'codex',
        externalId: `c-${i}`,
        hostId: 'local',
        title: `Project task number ${i} working on quantum benchmarks and tooling`,
        summary: `Goal: Build benchmark tool ${i} with full metrics | Outcome: Completed and tested everything cleanly.`,
        workspace: `C:/Users/test/repos/project-${i}`,
        gitBranch: 'main',
        model: 'gpt-6.3-astra',
        filesTouched: ['src/index.ts'],
        tags: ['codex'],
        hasBody: true,
        isSubagent: false,
        createdAt: now - i * 1000,
        updatedAt: now - i * 1000,
        sourcePath: '/fake',
        sourceMtimeMs: now,
        messages: [
          { ordinal: 0, role: 'user', content: `Task ${i} about quantum benchmarks`, createdAt: now - i * 1000 },
          { ordinal: 1, role: 'assistant', content: `Detailed output for task ${i}: ` + 'x'.repeat(2000), createdAt: now - i * 1000 + 500 },
        ],
      });
    }
    db.upsertConversations(batch);
    db.saveMemory({
      key: 'pref/editor',
      title: 'Editor Preference',
      content: 'Prefers concise diffs and automated tests.',
      category: 'preference',
    });
    db.close();

    const child = spawn(process.execPath, [BIN_PATH, 'mcp'], {
      env: {
        ...process.env,
        T3MEMORY_HOME: tmp,
        T3MEMORY_DISABLE_EMBEDDINGS: '1',
        HOME: tmp,
        USERPROFILE: tmp,
        CODEX_HOME: path.join(tmp, '.codex'),
        T3CODE_HOME: path.join(tmp, '.t3'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exitDone = new Promise((resolve) => child.once('exit', resolve));

    try {
      const responses = new Map();
      let buffer = '';
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let nl;
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id !== undefined) {
            const resolver = responses.get(msg.id);
            if (resolver) {
              responses.delete(msg.id);
              resolver(msg);
            }
          }
        }
      });

      const rpc = (id, method, params = {}) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 8000);
          responses.set(id, (msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });

      const init = await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 't3memory-test', version: '1.0.0' },
      });
      assert.equal(init.result.serverInfo.name, 't3memory');

      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      const listed = await rpc(2, 'tools/list');
      assert.deepEqual(listed.result.tools.map((t) => t.name).sort(), ['context', 'list', 'memory', 'read', 'search']);

      const listRes = await rpc(3, 'tools/call', { name: 'list', arguments: {} });
      assert.ok(listRes.result.content[0].text.length <= 4500, `list too large: ${listRes.result.content[0].text.length}`);

      const searchRes = await rpc(4, 'tools/call', { name: 'search', arguments: { query: 'quantum benchmarks' } });
      assert.ok(searchRes.result.content[0].text.length <= 4500, `search too large: ${searchRes.result.content[0].text.length}`);

      const readRes = await rpc(5, 'tools/call', { name: 'read', arguments: { id: 'codex:c-0' } });
      assert.ok(readRes.result.content[0].text.length <= 4600, `read too large: ${readRes.result.content[0].text.length}`);

      const memGet = await rpc(6, 'tools/call', { name: 'memory', arguments: { action: 'get', query: 'concise diffs' } });
      assert.match(memGet.result.content[0].text, /Editor Preference/);

      // Also test forgiving parameter aliases (q -> query, threadId -> id, mode:"outline")
      const aliasSearch = await rpc(7, 'tools/call', { name: 'search', arguments: { q: 'quantum benchmarks', when: 'this-week' } });
      assert.match(aliasSearch.result.content[0].text, /c:c\d+/i);

      const outlineRes = await rpc(8, 'tools/call', { name: 'read', arguments: { threadId: 'codex:c-0', mode: 'outline' } });
      assert.match(outlineRes.result.content[0].text, /outline:/);
    } finally {
      child.kill();
      await exitDone;
    }
  } finally {
    cleanupTempDir(tmp);
  }
});
