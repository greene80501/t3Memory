import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { T3MemoryDatabase } from '../dist/lib.mjs';
import { cleanupTempDir, hermeticEnv, makeConv, makeTempDir, runCli } from './helpers.mjs';

test('t3memory export writes secret-redacted Markdown (directory + single) and JSON', async () => {
  const tmp = makeTempDir();
  const env = hermeticEnv(tmp);
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    db.upsertConversations([
      makeConv('codex', 'exp11111', {
        title: 'API Auth Migration',
        workspace: 'C:/Repos/auth',
        gitBranch: 'feat/oauth',
        messages: [
          { ordinal: 0, role: 'user', content: 'Rotate key sk-proj-1234567890abcdefghijklmnop', createdAt: Date.now() },
          { ordinal: 1, role: 'assistant', content: 'Rotated token safely.', createdAt: Date.now() + 1 },
        ],
      }),
      makeConv('claude-code', 'exp22222', {
        title: 'Cache Invalidation Bug',
        workspace: 'C:/Repos/cache',
      }),
    ]);
    db.saveMemory({
      key: 'arch/cache',
      title: 'Cache Layer',
      content: 'Use Redis TTL of 300s.',
      category: 'decision',
    });
    db.close();

    // 1. Single chat Markdown to stdout
    const singleMd = await runCli(['export', 'c:exp11111', '--format', 'md'], env);
    assert.equal(singleMd.code, 0, singleMd.stderr);
    assert.match(singleMd.stdout, /# API Auth Migration/);
    assert.match(singleMd.stdout, /\[REDACTED:api-key\]/);
    assert.ok(!singleMd.stdout.includes('sk-proj-1234567890'));

    // 2. Bulk directory Markdown + memories
    const mdDir = path.join(tmp, 'md-out');
    const dirRes = await runCli(['export', '--format', 'md', '--out', mdDir, '--include-memories'], env);
    assert.equal(dirRes.code, 0, dirRes.stderr);
    const mdFiles = fs.readdirSync(mdDir);
    assert.equal(mdFiles.length, 3, '2 conversation files + MEMORIES.md');
    assert.ok(mdFiles.includes('MEMORIES.md'));

    // 3. JSON export to file
    const jsonFile = path.join(tmp, 'backup.json');
    const jsonRes = await runCli(['export', '--format', 'json', '--out', jsonFile, '--include-memories'], env);
    assert.equal(jsonRes.code, 0, jsonRes.stderr);
    const parsed = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    assert.equal(parsed.count, 2);
    assert.equal(parsed.memories.length, 1);
    assert.ok(!fs.readFileSync(jsonFile, 'utf8').includes('sk-proj-1234567890'));
  } finally {
    cleanupTempDir(tmp);
  }
});
