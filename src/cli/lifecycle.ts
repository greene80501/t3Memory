import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { appDataDir } from '../adapters/common.js';
import { T3MemoryDatabase } from '../db/database.js';
import { describeEmbedderStatus } from '../search/embeddings.js';
import {
  APP_VERSION,
  getConfigPath,
  getDataDir,
  getDbPath,
  getDefaultAgentPaths,
  getHomeDir,
  loadConfig,
} from '../shared/config.js';
import { discoverRuleTargets, hasInstalledRule, installGlobalRules } from '../shared/rules.js';
import { isVaultEncrypted } from '../shared/vault.js';
import { T3MemoryEngine } from '../sync/engine.js';

export interface DetectedAgent {
  name: string;
  path: string;
  found: boolean;
}

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

export interface DoctorReport {
  version: string;
  nodeVersion: string;
  platform: string;
  dataDir: string;
  checks: DoctorCheck[];
  detectedAgents: DetectedAgent[];
  ok: boolean;
}

export function detectInstalledAgents(): DetectedAgent[] {
  const defaults = getDefaultAgentPaths();
  const home = getHomeDir();
  const appData = appDataDir();
  const candidates: Array<{ name: string; path: string }> = [
    { name: 'codex', path: defaults.codexDir },
    { name: 'claude-code', path: defaults.claudeDir },
    { name: 't3code', path: path.join(defaults.t3Dir, 'userdata', 'statev2.sqlite') },
    { name: 'antigravity', path: path.join(defaults.geminiDir, 'antigravity-cli') },
    { name: 'opencode', path: defaults.opencodeDb },
    { name: 'gemini-cli', path: path.join(defaults.geminiDir, 'tmp') },
    { name: 'cursor', path: path.join(appData, 'Cursor', 'User') },
    { name: 'windsurf', path: path.join(home, '.codeium', 'windsurf') },
    { name: 'cline', path: path.join(appData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev') },
    { name: 'roo-code', path: path.join(appData, 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline') },
    { name: 'continue', path: path.join(home, '.continue', 'sessions') },
  ];
  return candidates.map((c) => ({ ...c, found: fs.existsSync(c.path) }));
}

function parseNodeSemver(v: string): [number, number, number] {
  const parts = v.replace(/^v/, '').split('.').map((n) => Number(n) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function runDoctor(opts?: { claudeHookInstalled?: boolean }): DoctorReport {
  const checks: DoctorCheck[] = [];
  const [maj, min] = parseNodeSemver(process.version);
  const nodeOk = maj > 22 || (maj === 22 && min >= 15);
  const hasZstd = typeof (zlib as unknown as { zstdDecompressSync?: unknown }).zstdDecompressSync === 'function';

  checks.push({
    name: 'node',
    status: nodeOk && hasZstd ? 'ok' : nodeOk ? 'warn' : 'fail',
    detail: `${process.version} (node:sqlite built-in, zstd=${hasZstd ? 'yes' : 'no'})`,
  });

  const dbPath = getDbPath();
  const encrypted = isVaultEncrypted(dbPath);
  if (fs.existsSync(dbPath) || encrypted) {
    try {
      const db = new T3MemoryDatabase(dbPath);
      try {
        const ftsOk = db.verifyFtsIntegrity();
        const stats = db.getStats();
        checks.push({
          name: 'database',
          status: ftsOk ? 'ok' : 'fail',
          detail: `${encrypted ? 'encrypted vault' : dbPath} — ${stats.withBody} readable chats, ${stats.messages} msgs, ${stats.memories} memories, FTS5=${ftsOk ? 'ok' : 'CORRUPT'}`,
        });
        checks.push({
          name: 'embeddings',
          status: stats.embeddings > 0 ? 'ok' : 'warn',
          detail: `${stats.embeddings} conv vectors + ${db.getChunkCount()} chunks (${describeEmbedderStatus()})`,
        });
      } finally {
        db.close();
      }
    } catch (err) {
      checks.push({
        name: 'database',
        status: encrypted ? 'warn' : 'fail',
        detail: (err as Error).message,
      });
    }
  } else {
    checks.push({
      name: 'database',
      status: 'warn',
      detail: `Not initialized yet (${dbPath}). Run "t3memory init" or "t3memory sync".`,
    });
  }

  const ruleTargets = discoverRuleTargets();
  const installedCount = ruleTargets.filter((t) => hasInstalledRule(t.filePath)).length;
  checks.push({
    name: 'rules',
    status: installedCount > 0 ? 'ok' : 'warn',
    detail: `${installedCount}/${ruleTargets.length} global agent rule file(s) configured`,
  });

  if (opts?.claudeHookInstalled !== undefined) {
    checks.push({
      name: 'claude-hook',
      status: opts.claudeHookInstalled ? 'ok' : 'warn',
      detail: opts.claudeHookInstalled
        ? 'Claude Code SessionStart briefing hook installed'
        : 'Claude Code SessionStart hook not installed (optional; run "t3memory setup-hooks")',
    });
  }

  const cfg = loadConfig();
  checks.push({
    name: 'config',
    status: 'ok',
    detail: `${getConfigPath()} (autoEmbed=${cfg.autoEmbed}, exclude=${cfg.exclude.length}, remotes=${cfg.remotes.length})`,
  });

  const detectedAgents = detectInstalledAgents();
  const ok = checks.every((c) => c.status !== 'fail');
  return {
    version: APP_VERSION,
    nodeVersion: process.version,
    platform: `${os.platform()}/${os.arch()}`,
    dataDir: getDataDir(),
    checks,
    detectedAgents,
    ok,
  };
}

export function formatDoctorReport(rep: DoctorReport): string {
  const icon = (s: DoctorCheck['status']) => (s === 'ok' ? '[OK]  ' : s === 'warn' ? '[WARN]' : '[FAIL]');
  const lines = [
    `t3Memory v${rep.version} doctor (${rep.platform}, Node ${rep.nodeVersion})`,
    `Data directory: ${rep.dataDir}`,
    '',
    'Checks:',
    ...rep.checks.map((c) => `  ${icon(c.status)} ${c.name}: ${c.detail}`),
    '',
    'Detected coding agents:',
    ...rep.detectedAgents.map((a) => `  ${a.found ? '[FOUND]' : '[  -  ]'} ${a.name.padEnd(13)} ${a.path}`),
  ];
  return lines.join('\n');
}

export function formatMcpSnippets(binPath?: string): string {
  const script = binPath ?? (process.argv[1] ? path.resolve(process.argv[1]) : 't3memory');
  const nodeCmd = process.execPath;
  const jsonSnippet = JSON.stringify(
    {
      mcpServers: {
        t3memory: {
          command: nodeCmd,
          args: [script, 'mcp'],
        },
      },
    },
    null,
    2,
  );
  const tomlSnippet = `[mcp_servers.t3memory]\ncommand = ${JSON.stringify(nodeCmd)}\nargs = [${JSON.stringify(script)}, "mcp"]`;
  return [
    'MCP Configuration Snippets:',
    '',
    '  Claude Code / Claude Desktop / Cursor / T3 Code (JSON):',
    ...jsonSnippet.split('\n').map((l) => `    ${l}`),
    '',
    '  Codex (~/.codex/config.toml):',
    ...tomlSnippet.split('\n').map((l) => `    ${l}`),
  ].join('\n');
}

export async function runInit(opts: {
  noEmbed?: boolean;
  noRules?: boolean;
  noHooks?: boolean;
  installClaudeHook?: () => 'updated' | 'removed' | 'unchanged';
}): Promise<string> {
  const lines: string[] = [`Initializing t3Memory v${APP_VERSION}...`];
  const agents = detectInstalledAgents().filter((a) => a.found);
  lines.push(`Detected ${agents.length} agent(s): ${agents.map((a) => a.name).join(', ') || 'none yet'}`);

  const db = new T3MemoryDatabase();
  const engine = new T3MemoryEngine(db, { backgroundEmbed: false });
  try {
    const syncRep = engine.syncAll({ force: false });
    lines.push(
      `Synced in ${syncRep.durationMs}ms: ${syncRep.totals.withBody} readable conversation(s), ${syncRep.totals.messages} message(s).`,
    );
    if (!opts.noEmbed) {
      const emb = await engine.syncEmbeddings({ force: false });
      if (emb.error) {
        lines.push(`Embeddings skipped (${emb.error}) — lexical FTS5 search is ready.`);
      } else {
        lines.push(`Embeddings ready: ${emb.embedded} new + ${emb.skipped} existing (${emb.durationMs}ms).`);
      }
    }
  } finally {
    db.close();
  }

  if (!opts.noRules) {
    const ruleRes = installGlobalRules(false);
    const updated = ruleRes.filter((r) => r.status === 'updated').length;
    lines.push(`Global rules: ${updated} updated, ${ruleRes.length - updated} unchanged across ${ruleRes.length} target(s).`);
  }

  if (!opts.noHooks && opts.installClaudeHook && fs.existsSync(path.join(getHomeDir(), '.claude'))) {
    const hookStatus = opts.installClaudeHook();
    lines.push(`Claude Code SessionStart hook: ${hookStatus}.`);
  }

  lines.push('', formatMcpSnippets());
  return lines.join('\n');
}

export function runUninstall(opts: {
  purge?: boolean;
  removeClaudeHook?: () => 'updated' | 'removed' | 'unchanged';
}): string {
  const lines: string[] = [];
  const ruleRes = installGlobalRules(true);
  for (const r of ruleRes) {
    if (r.status === 'removed') lines.push(`  [removed] rule (${r.agent}) ${r.filePath}`);
  }
  if (opts.removeClaudeHook) {
    const h = opts.removeClaudeHook();
    if (h === 'removed') lines.push('  [removed] Claude Code SessionStart hook');
  }
  const dataDir = getDataDir();
  if (opts.purge) {
    if (fs.existsSync(dataDir)) {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      lines.push(`  [purged]  data directory ${dataDir}`);
    }
  } else {
    lines.push(`  [kept]    data directory ${dataDir} (pass --purge to delete stored index and memories)`);
  }
  lines.push('t3Memory uninstall complete. Remember to remove the "t3memory" entry from your MCP client config if added.');
  return lines.join('\n');
}
