import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RULE_END, RULE_START, discoverRuleTargets, hasInstalledRule, installGlobalRules } from '../dist/lib.mjs';
import { cleanupTempDir, makeTempDir } from './helpers.mjs';

test('setup-rules targets T3 Code Antigravity provider config/AGENTS.md and preserves user rules', () => {
  const tmp = makeTempDir();
  try {
    const t3Dir = path.join(tmp, '.t3');
    const agyCfg = path.join(t3Dir, 'userdata', 'providers', 'antigravity', 'deadbeef12345678', 'config');
    fs.mkdirSync(agyCfg, { recursive: true });
    const agyAgents = path.join(agyCfg, 'AGENTS.md');
    fs.writeFileSync(agyAgents, '<!-- global-base-rules:start -->\n# Global Rules\n- Keep me\n<!-- global-base-rules:end -->\n');

    const opencodeDir = path.join(tmp, '.config', 'opencode');
    fs.mkdirSync(opencodeDir, { recursive: true });

    const targets = discoverRuleTargets({ home: tmp, t3Dir });
    const paths = targets.map((t) => t.filePath);
    assert.ok(paths.includes(agyAgents), 'must discover T3 Antigravity config/AGENTS.md');
    assert.ok(paths.includes(path.join(tmp, '.gemini', 'config', 'AGENTS.md')), 'must discover standalone Antigravity AGENTS.md');
    assert.ok(paths.includes(path.join(opencodeDir, 'AGENTS.md')), 'must discover OpenCode AGENTS.md when present');

    const first = installGlobalRules(false, { home: tmp, t3Dir });
    assert.ok(first.every((r) => r.status === 'updated'));
    assert.ok(hasInstalledRule(agyAgents));
    const afterInstall = fs.readFileSync(agyAgents, 'utf8');
    assert.ok(afterInstall.includes('# Global Rules'), 'existing rules preserved');
    assert.ok(afterInstall.includes(RULE_START) && afterInstall.includes(RULE_END));

    // Idempotent second install
    const second = installGlobalRules(false, { home: tmp, t3Dir });
    assert.ok(second.every((r) => r.status === 'unchanged'));

    // Clean removal leaves existing user rules intact
    const removed = installGlobalRules(true, { home: tmp, t3Dir });
    assert.ok(removed.every((r) => r.status === 'removed'));
    assert.equal(hasInstalledRule(agyAgents), false);
    const afterRemove = fs.readFileSync(agyAgents, 'utf8');
    assert.ok(afterRemove.includes('# Global Rules'));
    assert.ok(!afterRemove.includes(RULE_START));
  } finally {
    cleanupTempDir(tmp);
  }
});
