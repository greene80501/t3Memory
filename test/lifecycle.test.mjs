import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { cleanupTempDir, hermeticEnv, makeTempDir, runCli } from './helpers.mjs';

test('t3memory init, doctor (--json and text), and uninstall (--purge) work end-to-end', async () => {
  const tmp = makeTempDir();
  const env = hermeticEnv(tmp);
  try {
    // Seed a Claude directory + simple transcript so init detects and syncs it
    const projDir = path.join(tmp, '.claude', 'projects', 'demo');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 's1.jsonl'),
      [
        JSON.stringify({ type: 'user', sessionId: 's1', cwd: 'C:/Repos/demo', timestamp: '2026-12-16T10:00:00Z', message: { role: 'user', content: 'Bootstrap demo app' } }),
        JSON.stringify({ type: 'assistant', sessionId: 's1', timestamp: '2026-12-16T10:00:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Bootstrapped demo app cleanly.' }] } }),
      ].join('\n'),
    );

    // 1. init
    const initRes = await runCli(['init', '--no-embed'], env);
    assert.equal(initRes.code, 0, initRes.stderr);
    assert.match(initRes.stdout, /Detected .*claude-code/);
    assert.match(initRes.stdout, /1 readable conversation/);
    assert.match(initRes.stdout, /MCP Configuration Snippets/);
    assert.ok(fs.existsSync(path.join(tmp, '.claude', 'CLAUDE.md')));
    assert.ok(fs.existsSync(path.join(tmp, '.claude', 'settings.json')));

    // 2. doctor --json
    const docJson = await runCli(['doctor', '--json'], env);
    assert.equal(docJson.code, 0, docJson.stderr);
    const parsed = JSON.parse(docJson.stdout);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.checks.some((c) => c.name === 'database' && c.status === 'ok' && c.detail.includes('FTS5=ok')));
    assert.ok(parsed.checks.some((c) => c.name === 'rules' && c.status === 'ok'));
    assert.ok(parsed.detectedAgents.some((a) => a.name === 'claude-code' && a.found));

    // 3. doctor human text
    const docText = await runCli(['doctor'], env);
    assert.equal(docText.code, 0, docText.stderr);
    assert.match(docText.stdout, /\[OK\]\s+database:/);

    // 4. uninstall without --purge removes rules + hook but keeps DB
    const un1 = await runCli(['uninstall'], env);
    assert.equal(un1.code, 0, un1.stderr);
    assert.match(un1.stdout, /\[removed\] rule/);
    assert.match(un1.stdout, /\[kept\]\s+data directory/);
    assert.ok(fs.existsSync(path.join(tmp, 'memory.sqlite')));

    // 5. uninstall --purge removes data dir too
    const un2 = await runCli(['uninstall', '--purge'], env);
    assert.equal(un2.code, 0, un2.stderr);
    assert.equal(fs.existsSync(path.join(tmp, 'memory.sqlite')), false);
  } finally {
    cleanupTempDir(tmp);
  }
});
