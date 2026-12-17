import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { appDataDir } from '../adapters/common.js';
import { T3MemoryDatabase } from '../db/database.js';
import { DEFAULT_EMBED_MODEL, describeEmbedderStatus, getModelsCacheDir } from '../search/embeddings.js';
import { DEFAULT_RERANK_MODEL } from '../search/rerank.js';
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
import { getMcpInstallStatus, getSkillStatus, installSkills, setupMcpClients } from './installer.js';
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

  const mcpStatus = getMcpInstallStatus();
  const detectedMcp = mcpStatus.filter((m) => m.detected);
  const configuredMcp = detectedMcp.filter((m) => m.configured && m.enabled && !m.stalePath);
  const staleMcp = detectedMcp.filter((m) => m.stalePath);
  checks.push({
    name: 'mcp',
    status:
      staleMcp.length > 0
        ? 'warn'
        : detectedMcp.length === 0 || configuredMcp.length > 0
          ? 'ok'
          : 'warn',
    detail:
      staleMcp.length > 0
        ? `stale binary path in ${staleMcp.map((s) => s.client).join(', ')} (run "t3memory setup")`
        : configuredMcp.length > 0
          ? `configured in ${configuredMcp.length}/${detectedMcp.length} detected agent(s): ${configuredMcp.map((m) => m.client).join(', ')}`
          : `not registered in any detected agent yet (run "t3memory setup")`,
  });

  const skillStatus = getSkillStatus();
  const installedSkills = skillStatus.filter((s) => s.installed);
  checks.push({
    name: 'skill',
    status: 'ok',
    detail:
      installedSkills.length > 0
        ? `installed in ${installedSkills.map((s) => s.target).join(', ')}`
        : 'not installed (optional; run "t3memory skill install")',
  });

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
  noMcp?: boolean;
  noSkill?: boolean;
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

  if (!opts.noMcp) {
    const mcpRes = setupMcpClients({ clients: 'detected' });
    const wired = mcpRes.filter((r) => r.status === 'updated' || r.status === 'unchanged');
    const updated = mcpRes.filter((r) => r.status === 'updated').length;
    if (wired.length > 0) {
      lines.push(
        `MCP servers: ${updated} updated, ${wired.length - updated} unchanged (${wired.map((r) => r.client).join(', ')}).`,
      );
    } else {
      lines.push('MCP servers: no supported agent configs detected yet — see snippets below.');
    }
  }

  if (!opts.noRules) {
    const ruleRes = installGlobalRules(false);
    const updated = ruleRes.filter((r) => r.status === 'updated').length;
    lines.push(`Global rules: ${updated} updated, ${ruleRes.length - updated} unchanged across ${ruleRes.length} target(s).`);
  }

  if (!opts.noSkill) {
    const skillRes = installSkills({ targets: 'detected' });
    const active = skillRes.filter((r) => r.status === 'installed' || r.status === 'unchanged');
    if (active.length > 0) {
      lines.push(`Agent skill: ready in ${active.map((r) => r.target).join(', ')}.`);
    }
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
  for (const m of setupMcpClients({ clients: 'detected', uninstall: true })) {
    if (m.status === 'removed') lines.push(`  [removed] mcp (${m.client}) ${m.filePath}`);
  }
  for (const s of installSkills({ targets: 'all', uninstall: true })) {
    if (s.status === 'removed') lines.push(`  [removed] skill (${s.target}) ${s.filePath}`);
  }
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

function dirSizeBytes(dirPath: string): { bytes: number; files: number } {
  if (!fs.existsSync(dirPath)) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  const walk = (cur: string) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        try {
          bytes += fs.statSync(full).size;
          files++;
        } catch {
          // ignore
        }
      }
    }
  };
  walk(dirPath);
  return { bytes, files };
}

function fileSizeOrZero(p: string): number {
  try {
    return fs.existsSync(p) ? fs.statSync(p).size : 0;
  } catch {
    return 0;
  }
}

export interface CleanupOptions {
  apply?: boolean;
  pruneBackups?: boolean;
  pruneUnusedModels?: boolean;
  trimMessages?: boolean;
  vacuum?: boolean;
}

export interface CleanupReport {
  applied: boolean;
  dataDir: string;
  backups: { bytes: number; files: number; removed: boolean };
  unusedModels: Array<{ model: string; path: string; bytes: number; removed: boolean }>;
  oversizedMessages: { count: number; excessChars: number; maxChars: number; trimmed: number; charsSaved: number };
  database: { beforeBytes: number; afterBytes: number; freelistBeforeBytes: number; vacuumed: boolean };
  reclaimedBytes: number;
}

/**
 * Inspect (or reclaim, with `apply: true` or explicit prune flags) disk bloat inside `~/.t3memory`:
 * stale backup snapshots, unused cached ONNX models (e.g. reranker when `rerank: false`),
 * oversized stored messages, and SQLite freelist/WAL pages.
 */
export function runCleanup(opts?: CleanupOptions): CleanupReport {
  const dataDir = getDataDir();
  const cfg = loadConfig();
  const doBackups = Boolean(opts?.apply || opts?.pruneBackups);
  const doModels = Boolean(opts?.apply || opts?.pruneUnusedModels);
  const doTrim = Boolean(opts?.apply || opts?.trimMessages);
  const doVacuum = Boolean(opts?.apply || opts?.vacuum || doTrim);
  const applied = doBackups || doModels || doTrim || doVacuum;

  let reclaimedBytes = 0;

  // 1. Backups directory
  const backupsDir = path.join(dataDir, 'backups');
  const backupStats = dirSizeBytes(backupsDir);
  let backupsRemoved = false;
  if (doBackups && backupStats.files > 0) {
    fs.rmSync(backupsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    reclaimedBytes += backupStats.bytes;
    backupsRemoved = true;
  }

  // 2. Unused ONNX models (keep DEFAULT_EMBED_MODEL; prune DEFAULT_RERANK_MODEL when rerank === false)
  const unusedModels: CleanupReport['unusedModels'] = [];
  const modelsDir = getModelsCacheDir();
  if (!cfg.rerank) {
    const rerankDir = path.join(modelsDir, ...DEFAULT_RERANK_MODEL.split('/'));
    if (fs.existsSync(rerankDir)) {
      const st = dirSizeBytes(rerankDir);
      let removed = false;
      if (doModels) {
        fs.rmSync(rerankDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        reclaimedBytes += st.bytes;
        removed = true;
      }
      unusedModels.push({ model: DEFAULT_RERANK_MODEL, path: rerankDir, bytes: st.bytes, removed });
    }
  }

  // 3. Database oversized messages & VACUUM
  const dbPath = getDbPath();
  const dbBytesOf = () =>
    fileSizeOrZero(dbPath) + fileSizeOrZero(`${dbPath}-wal`) + fileSizeOrZero(`${dbPath}-shm`);
  const beforeBytes = dbBytesOf();
  let afterBytes = beforeBytes;
  let freelistBeforeBytes = 0;
  let oversized = { count: 0, excessChars: 0 };
  let trimmed = 0;
  let charsSaved = 0;
  let vacuumed = false;

  if (fs.existsSync(dbPath) && !isVaultEncrypted(dbPath)) {
    const db = new T3MemoryDatabase(dbPath);
    try {
      freelistBeforeBytes = db.getFreelistBytes();
      oversized = db.getOversizedMessageStats(cfg.maxStoredMessageChars);
      if (doTrim && oversized.count > 0) {
        const res = db.trimStoredMessages(cfg.maxStoredMessageChars);
        trimmed = res.trimmedMessages;
        charsSaved = res.charsSaved;
      }
      if (doVacuum) {
        db.optimizeIndex(true);
        vacuumed = true;
      }
    } finally {
      db.close();
    }
    afterBytes = dbBytesOf();
    reclaimedBytes += Math.max(0, beforeBytes - afterBytes);
  }

  return {
    applied,
    dataDir,
    backups: { ...backupStats, removed: backupsRemoved },
    unusedModels,
    oversizedMessages: {
      count: oversized.count,
      excessChars: oversized.excessChars,
      maxChars: cfg.maxStoredMessageChars,
      trimmed,
      charsSaved,
    },
    database: { beforeBytes, afterBytes, freelistBeforeBytes, vacuumed },
    reclaimedBytes,
  };
}

function fmtMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatCleanupReport(rep: CleanupReport): string {
  const mode = rep.applied ? 'APPLIED' : 'DRY-RUN (pass --apply to reclaim)';
  const lines = [
    `t3Memory cleanup — ${mode}`,
    `Data dir: ${rep.dataDir}`,
    '',
    `  backups/:           ${fmtMb(rep.backups.bytes)} (${rep.backups.files} file(s))${rep.backups.removed ? ' -> REMOVED' : ''}`,
    `  unused models:      ${
      rep.unusedModels.length === 0
        ? 'none'
        : rep.unusedModels.map((m) => `${m.model} (${fmtMb(m.bytes)})${m.removed ? ' -> REMOVED' : ''}`).join(', ')
    }`,
    `  oversized messages: ${rep.oversizedMessages.count} msg(s) > ${rep.oversizedMessages.maxChars} chars (~${fmtMb(rep.oversizedMessages.excessChars)} excess)${
      rep.oversizedMessages.trimmed > 0 ? ` -> trimmed ${rep.oversizedMessages.trimmed} (${fmtMb(rep.oversizedMessages.charsSaved)} saved)` : ''
    }`,
    `  database:           ${fmtMb(rep.database.beforeBytes)}${
      rep.database.vacuumed ? ` -> ${fmtMb(rep.database.afterBytes)} (VACUUM + FTS optimize)` : ` (freelist ${fmtMb(rep.database.freelistBeforeBytes)})`
    }`,
  ];
  if (rep.applied) {
    lines.push('', `Total disk reclaimed: ${fmtMb(rep.reclaimedBytes)}`);
  } else {
    const potential =
      rep.backups.bytes +
      rep.unusedModels.reduce((s, m) => s + m.bytes, 0) +
      rep.database.freelistBeforeBytes +
      rep.oversizedMessages.excessChars;
    lines.push('', `Estimated reclaimable: ~${fmtMb(potential)} — run "t3memory cleanup --apply" to reclaim.`);
  }
  return lines.join('\n');
}
