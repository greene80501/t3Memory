import fs from 'node:fs';
import path from 'node:path';
import {
  ALL_MCP_CLIENTS,
  ALL_SKILL_TARGETS,
  getSkillStatus,
  installSkills,
  setupMcpClients,
  type McpClientName,
  type SkillTargetName,
} from './installer.js';
import { formatCleanupReport, formatDoctorReport, runCleanup, runDoctor, runInit, runUninstall } from './lifecycle.js';
import { T3MemoryDatabase } from '../db/database.js';
import { describeEmbedderStatus } from '../search/embeddings.js';
import { readEmbedDaemonInfo, startEmbedDaemon, stopRunningEmbedDaemon } from '../search/embed-daemon.js';
import { formatConversationList, formatMemories, formatSearchHits, startMcpServer } from '../mcp/server.js';
import {
  APP_NAME,
  APP_VERSION,
  getConfigPath,
  getDataDir,
  getDbPath,
  getHomeDir,
  getMemoryMarkdownPath,
  loadConfig,
  saveConfig,
} from '../shared/config.js';
import { installGlobalRules } from '../shared/rules.js';
import {
  decryptDatabaseFile,
  encryptDatabaseFile,
  isVaultEncrypted,
  resolveVaultPassphrase,
} from '../shared/vault.js';
import { formatIsoDate, parseRelativeTimeRange, parseTimestampMs } from '../shared/text.js';
import type { AgentSource, ExtraImportSource, MemoryNote, RemoteHost } from '../shared/types.js';
import { buildWorkspaceBriefing } from '../sync/brief.js';
import { exportConversations } from '../sync/export.js';
import { computeUsageStats, formatUsageStats } from '../sync/stats.js';
import { ALL_REMOTE_AGENTS, pullRemoteHost, type RemoteAgent } from '../sync/remote.js';
import { runMemoryMaintenance } from '../sync/maintenance.js';
import { runLlmDreamConsolidation, runLocalDreamConsolidation } from '../sync/dream.js';
import { T3MemoryEngine } from '../sync/engine.js';
import { startWebUiServer } from '../web/server.js';

function parseFlags(argv: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

const HOOK_MARKER = ' brief --hook';

export function claudeSettingsPath(): string {
  return path.join(getHomeDir(), '.claude', 'settings.json');
}

/** Absolute command for hooks, so they work without t3memory on PATH. */
function selfCommand(args: string): string {
  const script = process.argv[1] ? path.resolve(process.argv[1]) : 't3memory';
  return `"${process.execPath}" "${script}"${args}`;
}

/**
 * Add (or remove) a Claude Code SessionStart hook that injects the workspace briefing.
 * Idempotent; leaves every other setting and hook untouched.
 */
export function installClaudeSessionHook(remove = false): 'updated' | 'removed' | 'unchanged' {
  const file = claudeSettingsPath();
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}';
  const settings = JSON.parse(raw || '{}') as { hooks?: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>> };
  const groups = settings.hooks?.SessionStart ?? [];
  const isOurs = (h: { command?: string }) => typeof h.command === 'string' && h.command.includes(HOOK_MARKER);
  const cleaned = groups
    .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOurs(h)) }))
    .filter((g) => g.hooks.length > 0);
  const hadOurs = groups.some((g) => (g.hooks ?? []).some(isOurs));
  if (remove) {
    if (!hadOurs) return 'unchanged';
  } else {
    cleaned.push({ matcher: 'startup|clear|compact', hooks: [{ type: 'command', command: selfCommand(HOOK_MARKER) }] });
  }
  settings.hooks = { ...(settings.hooks ?? {}), SessionStart: cleaned };
  if (settings.hooks.SessionStart.length === 0) delete settings.hooks.SessionStart;
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  const next = JSON.stringify(settings, null, 2) + '\n';
  if (next === raw) return 'unchanged';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.t3memory-backup`);
  fs.writeFileSync(file, next, 'utf8');
  return remove ? 'removed' : 'updated';
}

function printHelp(): void {
  console.log(`${APP_NAME} v${APP_VERSION} — Unified Cross-Agent Conversation History & Memory

USAGE
  t3memory <command> [args] [flags]

COMMANDS
  mcp                                  Start stdio MCP server (used by T3 Code / Claude / Codex / Antigravity)
  sync [--force] [--source <name>] [--no-embed]
                                       Sync conversations from Codex, Claude Code, Antigravity, T3 Code, OpenCode + imports
  status                               Show indexed stats by source, database path, and configured extra sources
  list [--source <src>] [--workspace <p>] [--file <name>] [--branch <b>] [--when today|yesterday|this-week|7d] [--limit N] [--all]
                                       List recent conversations with summaries
  search <query> [--source <src>] [--workspace <p>] [--file <name>] [--branch <b>] [--when ...] [--limit N] [--no-vectors] [--rerank] [--all]
                                       Hybrid FTS5 + local ONNX vector search across all conversations
  read <id> [--mode outline|messages] [--around N] [--focus <q>] [--turns N] [--from-end] [--max-chars N]
                                       Read a conversation cleanly (supports short IDs like c:a1b2c3d4)
  context [--workspace <p>] [--topic <t>] [--limit N]
                                       One-shot briefing (saved memories + matching past chats)
  embed [--force]                      Build/update local ONNX semantic vectors (~768 KB in SQLite)
  embed-daemon [start|stop|status] [--idle-ms N]
                                       Run a shared loopback embedder daemon so multiple MCP servers share one ONNX runtime
  dream [--llm] [--backend auto|codex|claude|ollama]
                                       Consolidate active projects/hosts/footprint (use --llm for AI-cleaned titles/summaries & profile)
  sync-remote [<ssh-host>] [--label <name>] [--agents codex,claude-code,t3code]
                                       Pull Codex, Claude Code, and T3 Code histories from a machine over SSH/Tailscale
                                       (no host: re-sync every saved remote)
  remember <key> <title> <content> [--category ...] [--workspace <p>] [--supersedes <key,key>]
                                       Save a durable cross-agent memory note
  memories [--query <q>] [--all]       List or search saved memory notes (--all includes retired ones)
  forget <id> [--undo] [--list]        Remove a chat from DB & search indexes and prevent re-import
  exclude [list|add <glob>|remove <glob>]
                                       Manage excluded folder/path/chat patterns (e.g. "~/work/client-x/**")
  encrypt [--key-file <path>]          Encrypt memory.sqlite at rest (AES-256-GCM; uses T3MEMORY_KEY / T3MEMORY_KEY_FILE)
  decrypt [--key-file <path>]          Decrypt memory.sqlite.enc back to plaintext SQLite
  rescrub                              Re-run secret redaction over already-stored messages, conversations, and memories
  cleanup [--apply] [--prune-backups] [--prune-unused-models] [--trim-messages] [--vacuum] [--json]
                                       Inspect or reclaim disk space (backups, unused models, oversized messages, VACUUM)
  maintain                             Retire duplicate memories and refresh auto-dream memories (runs daily in the MCP server)
  memory-history <key>                 Show a memory's current and past versions
  brief [--workspace <p>] [--hook]     Print the start-of-session briefing for a workspace (used by hooks)
  setup-hooks [--remove]               Install a Claude Code SessionStart hook that injects the briefing
  setup-rules [--remove]               Install (or remove) global t3Memory instructions for Claude Code, Codex, and Antigravity
  setup [--t3 | --agents t3code,claude,codex,antigravity,opencode,cursor|all|detected] [--skill] [--uninstall]
                                       Auto-configure t3memory MCP server in T3 Code and detected coding agents
  skill [status|install|uninstall] [--targets agents,claude,codex,opencode|all|detected]
                                       Install, check, or remove the bundled t3memory Agent Skill
  init [--no-embed] [--no-mcp] [--no-rules] [--no-skill] [--no-hooks]
                                       One-command onboarding: detect agents, sync, embed, wire MCP + rules/skill/hooks
  doctor [--json]                      Verify Node, SQLite/FTS5, embeddings, detected agents, rules, and config health
  uninstall [--purge]                  Remove installed rules & hooks (--purge also deletes ~/.t3memory)
  ui [--port 3737] [--host 127.0.0.1]  Launch a local web UI to browse/search history and manage memories
  export [<id>] [--format md|json] [--out <path>] [--source <src>] [--workspace <p>] [--when ...] [--include-memories]
                                       Export conversation(s) as secret-redacted Markdown or JSON
  stats [--when today|this-week|30d] [--limit N] [--json]
                                       Show usage analytics per agent, project, model, and touched files
  help                                 Show this help`);
}

export async function runCli(argv: string[]): Promise<void> {
  const [cmd = 'help', ...rest] = argv;
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log(`${APP_NAME} ${APP_VERSION}`);
    return;
  }
  if (cmd === 'mcp') {
    await startMcpServer();
    return;
  }

  const { positionals, flags } = parseFlags(rest);

  if (cmd === 'embed-daemon') {
    const sub = positionals[0] ?? 'start';
    if (sub === 'status') {
      const info = readEmbedDaemonInfo();
      console.log(info ? `Embed daemon running (pid=${info.pid}, port=${info.port})` : 'Embed daemon is not running.');
      return;
    }
    if (sub === 'stop') {
      const stopped = await stopRunningEmbedDaemon();
      console.log(stopped ? 'Stopped embed daemon.' : 'Embed daemon was not running.');
      return;
    }
    process.env.T3MEMORY_IS_EMBED_DAEMON = '1';
    const idleMs = typeof flags['idle-ms'] === 'string' ? Number(flags['idle-ms']) : undefined;
    const handle = await startEmbedDaemon({ idleMs });
    if (!process.env.T3MEMORY_QUIET) {
      console.error(`t3Memory embed-daemon listening on 127.0.0.1:${handle.info.port} (pid=${handle.info.pid})`);
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        handle.close().finally(resolve);
      };
      process.once('SIGINT', done);
      process.once('SIGTERM', done);
      handle.closed.then(() => {
        process.removeListener('SIGINT', done);
        process.removeListener('SIGTERM', done);
        resolve();
      });
    });
    return;
  }

  if (cmd === 'setup-hooks') {
    const status = installClaudeSessionHook(Boolean(flags.remove));
    console.log(`  [${status}] ${claudeSettingsPath()} (SessionStart -> t3memory brief --hook)`);
    return;
  }

  if (cmd === 'brief') {
    // Hook mode: Claude Code passes {"cwd": ...} on stdin; plain stdout becomes session context.
    let workspace = typeof flags.workspace === 'string' ? flags.workspace : process.cwd();
    if (flags.hook) {
      try {
        const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}') as { cwd?: string };
        if (input.cwd) workspace = input.cwd;
      } catch {
        // no/invalid stdin: fall back to process cwd
      }
    }
    try {
      const bdb = new T3MemoryDatabase();
      try {
        const text = buildWorkspaceBriefing(bdb, workspace);
        if (text) console.log(text);
      } finally {
        bdb.close();
      }
    } catch (err) {
      // A briefing must never break session start.
      if (!flags.hook) throw err;
    }
    return;
  }

  if (cmd === 'setup-rules') {
    const results = installGlobalRules(Boolean(flags.remove));
    for (const r of results) {
      console.log(`  [${r.status}] (${r.agent}) ${r.filePath}`);
    }
    return;
  }

  if (cmd === 'setup') {
    const uninstall = Boolean(flags.uninstall);
    let clients: McpClientName[] | 'detected' | 'all' = 'detected';
    if (flags.t3) {
      clients = ['t3code'];
    } else if (typeof flags.agents === 'string') {
      const raw = flags.agents.trim().toLowerCase();
      if (raw === 'all' || raw === 'detected') {
        clients = raw;
      } else {
        clients = raw
          .split(',')
          .map((s) => s.trim())
          .filter((s): s is McpClientName => (ALL_MCP_CLIENTS as string[]).includes(s));
      }
    }
    const results = setupMcpClients({ clients, uninstall });
    for (const r of results) {
      if (r.status === 'skipped') continue;
      console.log(`  [${r.status.padEnd(9)}] (${r.client}) ${r.filePath}${r.detail ? ` — ${r.detail}` : ''}`);
    }
    if (flags.skill) {
      const sRes = installSkills({ targets: uninstall ? 'all' : 'detected', uninstall });
      for (const s of sRes) {
        if (s.status === 'skipped') continue;
        console.log(`  [${s.status.padEnd(9)}] (skill:${s.target}) ${s.filePath}`);
      }
    }
    return;
  }

  if (cmd === 'skill') {
    const sub = positionals[0] ?? 'status';
    let targets: SkillTargetName[] | 'detected' | 'all' = 'detected';
    if (typeof flags.targets === 'string') {
      const raw = flags.targets.trim().toLowerCase();
      if (raw === 'all' || raw === 'detected') {
        targets = raw;
      } else {
        targets = raw
          .split(',')
          .map((s) => s.trim())
          .filter((s): s is SkillTargetName => (ALL_SKILL_TARGETS as string[]).includes(s));
      }
    }
    if (sub === 'status') {
      for (const s of getSkillStatus()) {
        const tag = s.installed ? '[INSTALLED]' : s.detected ? '[  -  ]    ' : '[not found]';
        console.log(`  ${tag} ${s.target.padEnd(10)} ${s.filePath}`);
      }
      return;
    }
    if (sub === 'install' || sub === 'uninstall') {
      const uninstall = sub === 'uninstall';
      const res = installSkills({ targets: uninstall && !flags.targets ? 'all' : targets, uninstall });
      for (const r of res) {
        if (r.status === 'skipped') continue;
        console.log(`  [${r.status.padEnd(9)}] (${r.target}) ${r.filePath}`);
      }
      return;
    }
    console.error('Usage: t3memory skill [status|install|uninstall] [--targets agents,claude,codex,opencode|all|detected]');
    process.exitCode = 1;
    return;
  }

  if (cmd === 'init') {
    const out = await runInit({
      noEmbed: Boolean(flags['no-embed']),
      noMcp: Boolean(flags['no-mcp']),
      noRules: Boolean(flags['no-rules']),
      noSkill: Boolean(flags['no-skill']),
      noHooks: Boolean(flags['no-hooks']),
      installClaudeHook: () => installClaudeSessionHook(false),
    });
    console.log(out);
    return;
  }

  if (cmd === 'doctor') {
    let claudeHookInstalled: boolean | undefined;
    const settingsFile = claudeSettingsPath();
    if (fs.existsSync(settingsFile)) {
      try {
        claudeHookInstalled = fs.readFileSync(settingsFile, 'utf8').includes(HOOK_MARKER);
      } catch {
        claudeHookInstalled = false;
      }
    }
    const rep = runDoctor({ claudeHookInstalled });
    if (flags.json) {
      console.log(JSON.stringify(rep, null, 2));
    } else {
      console.log(formatDoctorReport(rep));
    }
    if (!rep.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'cleanup') {
    const rep = runCleanup({
      apply: Boolean(flags.apply),
      pruneBackups: Boolean(flags['prune-backups']),
      pruneUnusedModels: Boolean(flags['prune-unused-models']),
      trimMessages: Boolean(flags['trim-messages']),
      vacuum: Boolean(flags.vacuum),
    });
    if (flags.json) {
      console.log(JSON.stringify(rep, null, 2));
    } else {
      console.log(formatCleanupReport(rep));
    }
    return;
  }

  if (cmd === 'uninstall') {
    const out = runUninstall({
      purge: Boolean(flags.purge),
      removeClaudeHook: () => installClaudeSessionHook(true),
    });
    console.log(out);
    return;
  }

  if (cmd === 'encrypt') {
    const plainPath = getDbPath();
    if (isVaultEncrypted(plainPath)) {
      console.log(`Database is already encrypted at ${plainPath}.enc.`);
      return;
    }
    const passphrase = resolveVaultPassphrase({
      keyFile: typeof flags['key-file'] === 'string' ? flags['key-file'] : undefined,
    });
    if (!passphrase) {
      console.error('Set T3MEMORY_KEY, T3MEMORY_KEY_FILE, or pass --key-file <path> to encrypt the database.');
      process.exitCode = 1;
      return;
    }
    const res = encryptDatabaseFile(plainPath, passphrase);
    console.log(`Encrypted database -> ${res.encPath} (${(res.bytes / 1024).toFixed(1)} KB, AES-256-GCM). Plaintext removed.`);
    return;
  }

  if (cmd === 'decrypt') {
    const plainPath = getDbPath();
    if (!isVaultEncrypted(plainPath)) {
      console.log(`Database at ${plainPath} is not encrypted.`);
      return;
    }
    const passphrase = resolveVaultPassphrase({
      keyFile: typeof flags['key-file'] === 'string' ? flags['key-file'] : undefined,
    });
    if (!passphrase) {
      console.error('Set T3MEMORY_KEY, T3MEMORY_KEY_FILE, or pass --key-file <path> to decrypt the database.');
      process.exitCode = 1;
      return;
    }
    const res = decryptDatabaseFile(plainPath, passphrase);
    console.log(`Decrypted database -> ${res.plainPath} (${(res.bytes / 1024).toFixed(1)} KB). Encrypted vault removed.`);
    return;
  }

  const db = new T3MemoryDatabase();
  const engine = new T3MemoryEngine(db, { backgroundEmbed: false });

  try {
    if (cmd === 'sync') {
      const sourceFlag = typeof flags.source === 'string' ? [flags.source as AgentSource] : undefined;
      const rep = engine.syncAll({ force: Boolean(flags.force), sources: sourceFlag });
      console.log(`Synced in ${rep.durationMs}ms:`);
      for (const [name, s] of Object.entries(rep.sources)) {
        const errPart = s.errors.length > 0 ? ` | errors: ${s.errors.join('; ')}` : '';
        console.log(`  - ${name}: discovered=${s.discovered}, imported=${s.imported}, skipped=${s.skipped}${errPart}`);
      }
      console.log(
        `Totals: ${rep.totals.withBody} readable conversations (${rep.totals.conversations} total), ${rep.totals.messages} messages, ${rep.totals.memories} memories`,
      );
      if (!flags['no-embed']) {
        const emb = await engine.scheduleEmbeddings();
        if (emb && !emb.error) console.log(`Vectors: embedded ${emb.embedded}, unchanged ${emb.skipped} (${emb.durationMs}ms)`);
      }
      return;
    }

    if (cmd === 'status') {
      const stats = db.getStats();
      const cfg = loadConfig();
      console.log(`${APP_NAME} v${APP_VERSION}`);
      console.log(`Database:      ${db.dbPath}`);
      console.log(`Config:        ${getConfigPath()}`);
      console.log(`Memory mirror: ${getMemoryMarkdownPath()}`);
      console.log(`Conversations: ${stats.withBody} readable, ${stats.catalogOnly} catalog-only (${stats.conversations} total)`);
      console.log(`Messages:      ${stats.messages}`);
      console.log(`Vectors:       ${stats.embeddings} conversations + ${db.getChunkCount()} long-thread chunks — ${describeEmbedderStatus()}`);
      console.log(`Memories:      ${stats.memories}`);
      console.log('\nBy source:');
      for (const [src, info] of Object.entries(stats.bySource)) {
        console.log(`  - ${src.padEnd(13)} ${String(info.withBody).padStart(4)} readable / ${String(info.total).padStart(4)} total  (latest: ${formatIsoDate(info.latestAt)})`);
      }
      if (cfg.extraSources.length > 0) {
        console.log('\nConfigured extra sources:');
        for (const e of cfg.extraSources) {
          console.log(`  - [${e.kind}] ${e.id}: ${e.path}`);
        }
      }
      return;
    }

    if (cmd === 'list') {
      if (!flags['no-sync']) engine.ensureFresh(true);
      const range = typeof flags.when === 'string' ? parseRelativeTimeRange(flags.when) : {};
      const rows = db.listConversations({
        source: typeof flags.source === 'string' ? (flags.source as AgentSource) : undefined,
        file: typeof flags.file === 'string' ? flags.file : undefined,
        branch: typeof flags.branch === 'string' ? flags.branch : undefined,
        workspace: typeof flags.workspace === 'string' ? flags.workspace : undefined,
        sinceMs: typeof flags.since === 'string' ? parseTimestampMs(flags.since) : range.sinceMs,
        untilMs: range.untilMs,
        limit: typeof flags.limit === 'string' ? Number(flags.limit) : 15,
        offset: typeof flags.offset === 'string' ? Number(flags.offset) : 0,
        includeCatalogOnly: Boolean(flags.all),
      });
      console.log(formatConversationList(rows, `Recent conversations (${rows.length}):`, { full: Boolean(flags.full) }));
      return;
    }

    if (cmd === 'search') {
      const query = positionals.join(' ').trim();
      if (!query) {
        console.error('Usage: t3memory search <query> [--source <src>] [--workspace <path>] [--when ...] [--limit N]');
        process.exitCode = 1;
        return;
      }
      if (!flags['no-sync']) engine.ensureFresh(true);
      const range = typeof flags.when === 'string' ? parseRelativeTimeRange(flags.when) : {};
      const hits = await engine.searchHybrid({
        query,
        rerank: flags.rerank ? true : undefined,
        file: typeof flags.file === 'string' ? flags.file : undefined,
        branch: typeof flags.branch === 'string' ? flags.branch : undefined,
        useVectors: !flags['no-vectors'],
        source: typeof flags.source === 'string' ? (flags.source as AgentSource) : undefined,
        workspace: typeof flags.workspace === 'string' ? flags.workspace : undefined,
        boostWorkspace: typeof flags['boost-workspace'] === 'string' ? flags['boost-workspace'] : undefined,
        sinceMs: typeof flags.since === 'string' ? parseTimestampMs(flags.since) : range.sinceMs,
        untilMs: range.untilMs,
        limit: typeof flags.limit === 'string' ? Number(flags.limit) : 8,
        includeCatalogOnly: Boolean(flags.all),
      });
      console.log(formatSearchHits(hits, query, { full: Boolean(flags.full) }));
      return;
    }

    if (cmd === 'read') {
      const id = positionals[0];
      if (!id) {
        console.error('Usage: t3memory read <id> [--mode outline|messages] [--around N] [--focus <q>] [--turns N] [--from-end]');
        process.exitCode = 1;
        return;
      }
      const mode = flags.mode === 'outline' ? 'outline' : 'messages';
      let around = typeof flags.around === 'string' ? Number(flags.around) : undefined;
      if (around === undefined && typeof flags.focus === 'string' && mode !== 'outline') {
        around = (await engine.resolveFocusOrdinal(id, flags.focus)) ?? undefined;
      }
      const res = db.readConversation({
        conversationId: id,
        mode,
        around,
        window: typeof flags.window === 'string' ? Number(flags.window) : undefined,
        turnLimit: typeof flags.turns === 'string' ? Number(flags.turns) : mode === 'outline' ? 24 : 10,
        offset: typeof flags.offset === 'string' ? Number(flags.offset) : 0,
        fromEnd: Boolean(flags['from-end']),
        maxCharsPerMessage: typeof flags['max-chars'] === 'string' ? Number(flags['max-chars']) : 1400,
      });
      if (!res) {
        console.error(`Conversation not found: ${id}`);
        process.exitCode = 1;
        return;
      }
      const c = res.conversation;
      console.log(`# [${c.source}] ${c.cleanTitle || c.title}`);
      console.log(`id: ${c.shortId} (${c.id}) | updated: ${formatIsoDate(c.updatedAt)} | workspace: ${c.workspace ?? 'none'}`);
      if (mode === 'outline' && res.outline) {
        console.log(`outline: ${res.outline.length}/${c.turnCount} user turns\n`);
        for (const o of res.outline) {
          console.log(`#${o.ordinal} (${formatIsoDate(o.createdAt)}) U: ${o.userPreview}`);
          if (o.replyPreview) console.log(`   A: ${o.replyPreview}`);
        }
        return;
      }
      console.log(`showing ${res.messages.length} of ${res.totalMessages} messages\n`);
      for (const m of res.messages) {
        const toolTag = m.toolSummary ? ` [tools: ${m.toolSummary}]` : '';
        console.log(`### [${m.ordinal}] ${m.role.toUpperCase()} (${formatIsoDate(m.createdAt)})${toolTag}`);
        console.log(m.content);
        console.log('');
      }
      return;
    }

    if (cmd === 'context') {
      const ctx = await engine.getProjectContext({
        workspace: typeof flags.workspace === 'string' ? flags.workspace : process.cwd(),
        topic: typeof flags.topic === 'string' ? flags.topic : positionals.join(' ') || undefined,
        limit: typeof flags.limit === 'string' ? Number(flags.limit) : 5,
      });
      if (ctx.memories.length > 0) {
        console.log('## Saved Memories\n');
        console.log(formatMemories(ctx.memories));
        console.log('');
      }
      if (ctx.workspaceConversations.length > 0) {
        console.log(formatConversationList(ctx.workspaceConversations, `## Workspace Conversations (${ctx.workspace})`));
        console.log('');
      }
      if (ctx.topicMatches.length > 0) {
        console.log(formatSearchHits(ctx.topicMatches, ctx.topic || ctx.workspace || ''));
      }
      return;
    }

    if (cmd === 'embed') {
      const rep = await engine.syncEmbeddings({ force: Boolean(flags.force) });
      if (rep.error) {
        console.error(`Embedding error: ${rep.error}`);
        process.exitCode = 1;
        return;
      }
      console.log(
        `Embedded ${rep.embedded} conversation(s) + ${rep.chunksEmbedded} long-thread chunk(s) (skipped ${rep.skipped}/${rep.totalEligible}) using ${rep.model} in ${rep.durationMs}ms.`,
      );
      return;
    }

    if (cmd === 'import') {
      const kind = positionals[0] as ExtraImportSource['kind'] | undefined;
      const targetPath = positionals[1];
      const validKinds: ExtraImportSource['kind'][] = ['codex-dir', 'claude-dir', 'chatgpt-export', 'markdown-dir'];
      if (!kind || !validKinds.includes(kind) || !targetPath) {
        console.error('Usage: t3memory import <codex-dir|claude-dir|chatgpt-export|markdown-dir> <path> [--label <name>]');
        process.exitCode = 1;
        return;
      }
      const resolved = path.resolve(targetPath);
      if (!fs.existsSync(resolved)) {
        console.error(`Path does not exist: ${resolved}`);
        process.exitCode = 1;
        return;
      }
      const label =
        typeof flags.label === 'string'
          ? flags.label
          : path.basename(resolved).replace(/[^a-zA-Z0-9._-]+/g, '-').toLowerCase() || kind;
      const cfg = loadConfig();
      const id = `${kind}-${label}`;
      cfg.extraSources = cfg.extraSources.filter((s) => s.id !== id && path.resolve(s.path) !== resolved);
      cfg.extraSources.push({ id, kind, path: resolved, label });
      saveConfig(cfg);
      console.log(`Added extra source "${id}" (${kind} -> ${resolved}). Syncing...`);
      const rep = engine.syncAll({ force: Boolean(flags.force) });
      const res = rep.sources[`extra:${id}`];
      if (res) {
        console.log(`Imported: discovered=${res.discovered}, imported=${res.imported}, skipped=${res.skipped}`);
        if (res.errors.length > 0) console.log(`Errors: ${res.errors.join('; ')}`);
      }
      return;
    }

    if (cmd === 'dream') {
      engine.ensureFresh(true);
      const useLlm = Boolean(flags.llm);
      const backend = (typeof flags.backend === 'string' ? flags.backend : 'auto') as 'auto' | 'codex' | 'claude' | 'ollama';
      const rep = useLlm
        ? await runLlmDreamConsolidation(db, { backend })
        : runLocalDreamConsolidation(db);
      console.log(
        `Dream (${rep.mode}${rep.backend ? `:${rep.backend}` : ''}) consolidated ${rep.memoriesSaved} memories, cleaned ${rep.conversationsCleaned} titles/summaries (${rep.projectsDetected} projects, ${rep.remoteHostsDetected} remote hosts) -> ${getMemoryMarkdownPath()}`,
      );
      for (const k of rep.keys) console.log(`  - ${k}`);
      if (rep.warnings.length > 0) console.log(`Warnings: ${rep.warnings.join('; ')}`);
      return;
    }

    if (cmd === 'sync-remote') {
      const cfg = loadConfig();
      const agents =
        typeof flags.agents === 'string'
          ? (flags.agents.split(',').map((a) => a.trim()) as RemoteAgent[]).filter((a) => ALL_REMOTE_AGENTS.includes(a))
          : undefined;
      const targets: RemoteHost[] = positionals[0]
        ? [{ host: positionals[0], label: typeof flags.label === 'string' ? flags.label : positionals[0], agents }]
        : cfg.remotes;
      if (targets.length === 0) {
        console.error('Usage: t3memory sync-remote [<ssh-host>] [--label <name>] [--agents codex,claude-code,t3code]');
        console.error('With no host, re-syncs every host saved in config.json "remotes".');
        process.exitCode = 1;
        return;
      }
      let anyPulled = false;
      for (const t of targets) {
        const rep = await pullRemoteHost(t);
        console.log(`Remote ${rep.host} (label "${rep.label}"):`);
        for (const [agent, r] of Object.entries(rep.agents)) {
          console.log(`  - ${agent}: pulled ${r.pulled}, unchanged/missing ${r.skipped}${r.error ? ` (error: ${r.error})` : ''}`);
          if (r.pulled > 0) anyPulled = true;
        }
      }
      if (!anyPulled) console.log('Nothing new pulled.');
      const rep = engine.syncAll({ force: false });
      for (const [name, s] of Object.entries(rep.sources)) {
        if (name.startsWith('extra:') && /-dir-/.test(name)) {
          console.log(`  indexed ${name}: imported=${s.imported}, skipped=${s.skipped}${s.errors.length ? `, errors=${s.errors.join('; ')}` : ''}`);
        }
      }
      return;
    }

    if (cmd === 'remember') {
      const [key, title, ...contentParts] = positionals;
      const content = contentParts.join(' ').trim();
      if (!key || !title || !content) {
        console.error('Usage: t3memory remember <key> <title> <content> [--category fact|preference|project|machine|decision|workflow]');
        process.exitCode = 1;
        return;
      }
      const note = db.saveMemory({
        key,
        title,
        content,
        category: (typeof flags.category === 'string' ? flags.category : 'fact') as MemoryNote['category'],
        workspace: typeof flags.workspace === 'string' ? flags.workspace : null,
        supersedes: typeof flags.supersedes === 'string' ? flags.supersedes.split(',').map((k) => k.trim()) : [],
      });
      console.log(`Saved memory "${note.title}" (${note.key}) -> ${getMemoryMarkdownPath()}`);
      if (note.superseded.length) console.log(`Retired: ${note.superseded.join(', ')}`);
      if (note.possibleConflicts.length) {
        console.log(`Possibly conflicting (still active): ${note.possibleConflicts.map((m) => m.key).join(', ')} — use --supersedes to retire.`);
      }
      return;
    }

    if (cmd === 'forget') {
      if (flags.list) {
        const list = db.listForgotten();
        if (list.length === 0) {
          console.log('No forgotten conversations.');
        } else {
          for (const f of list) console.log(`  - ${f.id} (${formatIsoDate(f.forgottenAt)})`);
        }
        return;
      }
      const id = positionals[0];
      if (!id) {
        console.error('Usage: t3memory forget <id> [--undo] [--list]');
        process.exitCode = 1;
        return;
      }
      if (flags.undo) {
        const ok = db.unforgetConversation(id);
        console.log(ok ? `Removed tombstone for "${id}" (run sync to re-import).` : `No tombstone found for "${id}".`);
        return;
      }
      const res = db.forgetConversation(id);
      console.log(
        res.deleted
          ? `Forgot ${res.id}${res.shortId ? ` (${res.shortId})` : ''} — removed from database and search indexes.`
          : `Recorded tombstone for "${res.id}" (not currently in database).`,
      );
      return;
    }

    if (cmd === 'exclude') {
      const sub = positionals[0] ?? 'list';
      const cfg = loadConfig();
      if (sub === 'list') {
        if (cfg.exclude.length === 0) {
          console.log('No exclude patterns configured.');
        } else {
          for (const p of cfg.exclude) console.log(`  - ${p}`);
        }
        return;
      }
      const pattern = positionals[1];
      if (!pattern) {
        console.error('Usage: t3memory exclude [list | add <glob> | remove <glob>]');
        process.exitCode = 1;
        return;
      }
      if (sub === 'add') {
        if (!cfg.exclude.includes(pattern)) {
          cfg.exclude.push(pattern);
          saveConfig(cfg);
        }
        const pruned = db.pruneExcluded(cfg.exclude);
        console.log(`Excluded "${pattern}" (purged ${pruned} already-indexed conversation(s)).`);
        return;
      }
      if (sub === 'remove') {
        const before = cfg.exclude.length;
        cfg.exclude = cfg.exclude.filter((p) => p !== pattern);
        saveConfig(cfg);
        console.log(cfg.exclude.length < before ? `Removed exclude pattern "${pattern}".` : `Pattern "${pattern}" not found.`);
        return;
      }
      console.error('Usage: t3memory exclude [list | add <glob> | remove <glob>]');
      process.exitCode = 1;
      return;
    }

    if (cmd === 'rescrub') {
      const rep = db.rescrubSecrets();
      console.log(
        `Rescrubbed ${rep.messagesScrubbed} message(s), ${rep.conversationsScrubbed} conversation(s), ${rep.memoriesScrubbed} memory note(s). FTS5 integrity: ${db.verifyFtsIntegrity() ? 'ok' : 'FAILED'}.`,
      );
      return;
    }

    if (cmd === 'maintain') {
      const rep = runMemoryMaintenance(db);
      console.log(
        `Maintenance: retired ${rep.duplicatesRetired.length} duplicate memor${rep.duplicatesRetired.length === 1 ? 'y' : 'ies'}${rep.duplicatesRetired.length ? ` (${rep.duplicatesRetired.join(', ')})` : ''}; refreshed ${rep.dreamMemories} auto-dream memories.`,
      );
      return;
    }

    if (cmd === 'memory-history') {
      const key = positionals[0];
      if (!key) {
        console.error('Usage: t3memory memory-history <key>');
        process.exitCode = 1;
        return;
      }
      const h = db.getMemoryHistory(key);
      if (h.current) {
        console.log(`${h.current.supersededBy ? `RETIRED (superseded by ${h.current.supersededBy})` : 'ACTIVE'}: ${h.current.title} — ${h.current.content}`);
      }
      for (const v of h.versions) {
        console.log(`  ${formatIsoDate(v.validFrom)} → ${formatIsoDate(v.validUntil)} [${v.reason}] ${v.title} — ${v.content}`);
      }
      if (!h.current && h.versions.length === 0) console.log(`No memory "${key}".`);
      return;
    }

    if (cmd === 'ui' || cmd === 'web') {
      const port = typeof flags.port === 'string' ? Number(flags.port) : 3737;
      const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
      const handle = await startWebUiServer(engine, { host, port });
      console.log(`t3Memory local UI listening at ${handle.url} (Ctrl+C to stop)`);
      await new Promise<void>((resolve) => {
        const stop = () => {
          handle.close().finally(resolve);
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return;
    }

    if (cmd === 'export') {
      const fmt = flags.format === 'json' ? 'json' : 'md';
      const res = exportConversations(db, {
        id: positionals[0],
        format: fmt,
        out: typeof flags.out === 'string' ? flags.out : undefined,
        source: typeof flags.source === 'string' ? (flags.source as AgentSource) : undefined,
        workspace: typeof flags.workspace === 'string' ? flags.workspace : undefined,
        when: typeof flags.when === 'string' ? flags.when : undefined,
        limit: typeof flags.limit === 'string' ? Number(flags.limit) : undefined,
        includeMemories: Boolean(flags['include-memories']),
      });
      if (res.content !== undefined) {
        console.log(res.content);
      } else {
        console.log(
          `Exported ${res.count} conversation(s)${res.memoriesCount ? ` + ${res.memoriesCount} memories` : ''} (${res.format}) -> ${res.filesWritten.length} file(s).`,
        );
        for (const f of res.filesWritten.slice(0, 10)) console.log(`  - ${f}`);
        if (res.filesWritten.length > 10) console.log(`  …(${res.filesWritten.length - 10} more)`);
      }
      return;
    }

    if (cmd === 'stats') {
      const rep = computeUsageStats(db, {
        when: typeof flags.when === 'string' ? flags.when : undefined,
        limit: typeof flags.limit === 'string' ? Number(flags.limit) : 10,
      });
      if (flags.json) {
        console.log(JSON.stringify(rep, null, 2));
      } else {
        console.log(formatUsageStats(rep));
      }
      return;
    }

    if (cmd === 'memories') {
      const notes = db.listMemories({
        query: typeof flags.query === 'string' ? flags.query : positionals.join(' ') || undefined,
        category: typeof flags.category === 'string' ? flags.category : undefined,
        workspace: typeof flags.workspace === 'string' ? flags.workspace : undefined,
        includeSuperseded: Boolean(flags.all),
      });
      console.log(formatMemories(notes));
      return;
    }

    console.error(`Unknown command: ${cmd}\nRun "t3memory help" for usage.`);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
