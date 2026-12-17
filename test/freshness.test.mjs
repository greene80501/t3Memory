import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { cleanupTempDir, hermeticEnv, makeTempDir, startMcp } from './helpers.mjs';

function claudeSession(dir, id, userText, replyText) {
  const lines = [
    { type: 'user', sessionId: id, cwd: 'C:/Repos/fresh', timestamp: new Date().toISOString(), message: { role: 'user', content: userText } },
    {
      type: 'assistant',
      sessionId: id,
      timestamp: new Date().toISOString(),
      message: { role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: replyText }] },
    },
  ];
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

test('a chat finished seconds ago is visible on the very next MCP call (no stale first call)', async () => {
  const tmp = makeTempDir();
  const projDir = path.join(tmp, '.claude', 'projects', 'C--Repos-fresh');
  fs.mkdirSync(projDir, { recursive: true });
  claudeSession(projDir, 'sess-old', 'Set up nginx reverse proxy', 'Configured nginx upstreams.');
  // Long full-sync interval so only the dirty-check path can pick up the new chat.
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ autoSyncMinIntervalMs: 600000, freshCheckMinIntervalMs: 0 }));

  const mcp = await startMcp(hermeticEnv(tmp));
  try {
    assert.match(await mcp.call('search', { query: 'nginx reverse proxy' }), /nginx/i);

    // New session written while the server is running ...
    claudeSession(projDir, 'sess-new', 'Rotate the Postgres replication slot', 'Dropped and recreated the logical slot.');
    // ... is found on the first call afterwards.
    const out = await mcp.call('search', { query: 'postgres replication slot' });
    assert.match(out, /Postgres replication slot/i, out);

    // An existing session that grows is re-read too.
    fs.appendFileSync(
      path.join(projDir, 'sess-old.jsonl'),
      JSON.stringify({ type: 'user', sessionId: 'sess-old', timestamp: new Date().toISOString(), message: { role: 'user', content: 'Also enable HTTP/3 quic listener' } }) + '\n',
    );
    assert.match(await mcp.call('search', { query: 'quic listener' }), /nginx/i);

    // Additional adapter (Continue) written while server is running is also visible on first call.
    const contSessions = path.join(tmp, '.continue', 'sessions');
    fs.mkdirSync(contSessions, { recursive: true });
    fs.writeFileSync(
      path.join(contSessions, 'c-live-1.json'),
      JSON.stringify({
        sessionId: 'c-live-1',
        title: 'Fresh Continue GraphQL Cache',
        workspaceDirectory: 'C:/Repos/fresh',
        dateCreated: String(Date.now()),
        history: [
          { message: { role: 'user', content: 'Configure Apollo normalized cache policies' } },
          { message: { role: 'assistant', content: 'Added keyFields merge policy for GraphQL cache.' } },
        ],
      }),
    );
    assert.match(await mcp.call('search', { query: 'Apollo normalized cache policies' }), /Continue GraphQL Cache/i);
  } finally {
    await mcp.close();
    cleanupTempDir(tmp);
  }
});
