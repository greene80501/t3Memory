import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  getMcpInstallStatus,
  getSkillStatus,
  installSkills,
  setupMcpClients,
} from '../dist/lib.mjs';
import { cleanupTempDir, makeTempDir } from './helpers.mjs';

test('setupMcpClients wires T3 Code, Claude, Codex, Antigravity, OpenCode, and Cursor idempotently and uninstalls cleanly', () => {
  const tmp = makeTempDir();
  const prevEnv = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    T3CODE_HOME: process.env.T3CODE_HOME,
    CODEX_HOME: process.env.CODEX_HOME,
  };

  try {
    process.env.USERPROFILE = tmp;
    process.env.HOME = tmp;
    process.env.T3CODE_HOME = path.join(tmp, '.t3');
    process.env.CODEX_HOME = path.join(tmp, '.codex');

    // Seed existing agent dirs and existing unrelated MCP servers
    fs.mkdirSync(path.join(tmp, '.t3', 'userdata'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, '.t3', 'userdata', 'settings.json'),
      JSON.stringify({ theme: 'dark', mcpServers: { other: { enabled: true } } }, null, 2),
    );
    fs.mkdirSync(path.join(tmp, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.claude.json'), JSON.stringify({ mcpServers: { existing: { command: 'x' } } }));
    fs.mkdirSync(path.join(tmp, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.codex', 'config.toml'), 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "echo"\n');
    fs.mkdirSync(path.join(tmp, '.gemini', 'config'), { recursive: true });
    fs.mkdirSync(path.join(tmp, '.config', 'opencode'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, '.config', 'opencode', 'opencode.jsonc'),
      '// comment\n{\n  "mcp": {\n    "keep": { "type": "local", "command": ["echo"], "enabled": true }\n  }\n}\n',
    );
    fs.mkdirSync(path.join(tmp, '.cursor'), { recursive: true });

    const fakeBin = path.join(tmp, 'bin.mjs');
    fs.writeFileSync(fakeBin, '// fake');

    const res1 = setupMcpClients({ clients: 'detected', binScript: fakeBin, nodeCmd: '/usr/bin/node' });
    assert.equal(res1.length, 6);
    for (const r of res1) {
      assert.equal(r.status, 'updated', `expected updated for ${r.client}, got ${r.status} (${r.detail ?? ''})`);
    }

    // Verify existing entries were preserved
    const t3 = JSON.parse(fs.readFileSync(path.join(tmp, '.t3', 'userdata', 'settings.json'), 'utf8'));
    assert.equal(t3.theme, 'dark');
    assert.ok(t3.mcpServers.other);
    assert.equal(t3.mcpServers.t3memory.enabled, true);
    assert.equal(t3.mcpServers.t3memory.transport.args[0], fakeBin);

    const codexToml = fs.readFileSync(path.join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.match(codexToml, /\[mcp_servers\.other\]/);
    assert.match(codexToml, /\[mcp_servers\.t3memory\]/);

    // Second run must be completely idempotent (unchanged)
    const res2 = setupMcpClients({ clients: 'detected', binScript: fakeBin, nodeCmd: '/usr/bin/node' });
    for (const r of res2) {
      assert.equal(r.status, 'unchanged', `expected unchanged on 2nd run for ${r.client}`);
    }

    // Status reports all 6 configured, enabled, and non-stale
    const status = getMcpInstallStatus();
    assert.equal(status.filter((s) => s.configured && s.enabled && !s.stalePath).length, 6);

    // Uninstall removes t3memory without touching other servers
    const res3 = setupMcpClients({ clients: 'detected', uninstall: true });
    for (const r of res3) {
      assert.equal(r.status, 'removed', `expected removed for ${r.client}`);
    }
    const t3After = JSON.parse(fs.readFileSync(path.join(tmp, '.t3', 'userdata', 'settings.json'), 'utf8'));
    assert.ok(t3After.mcpServers.other);
    assert.equal(t3After.mcpServers.t3memory, undefined);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    cleanupTempDir(tmp);
  }
});

test('installSkills installs, reports status, and uninstalls cleanly for detected targets', () => {
  const tmp = makeTempDir();
  const prevEnv = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    CODEX_HOME: process.env.CODEX_HOME,
  };
  try {
    process.env.USERPROFILE = tmp;
    process.env.HOME = tmp;
    process.env.CODEX_HOME = path.join(tmp, '.codex');
    fs.mkdirSync(path.join(tmp, '.agents'), { recursive: true });
    fs.mkdirSync(path.join(tmp, '.claude'), { recursive: true });

    const r1 = installSkills({ targets: 'detected' });
    assert.equal(r1.find((r) => r.target === 'agents')?.status, 'installed');
    assert.equal(r1.find((r) => r.target === 'claude')?.status, 'installed');
    assert.equal(r1.find((r) => r.target === 'codex')?.status, 'skipped');

    const st = getSkillStatus();
    assert.equal(st.filter((s) => s.installed).length, 2);

    const r2 = installSkills({ targets: 'detected' });
    assert.equal(r2.find((r) => r.target === 'agents')?.status, 'unchanged');

    const r3 = installSkills({ targets: 'all', uninstall: true });
    assert.equal(r3.find((r) => r.target === 'agents')?.status, 'removed');
    assert.equal(r3.find((r) => r.target === 'claude')?.status, 'removed');
    assert.equal(getSkillStatus().filter((s) => s.installed).length, 0);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    cleanupTempDir(tmp);
  }
});
