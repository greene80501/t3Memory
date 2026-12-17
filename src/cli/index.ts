import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { T3MemoryDatabase } from '../db/database.js';
import { describeEmbedderStatus } from '../search/embeddings.js';
import { formatConversationList, formatMemories, formatSearchHits, startMcpServer } from '../mcp/server.js';
import {
  APP_NAME,
  APP_VERSION,
  getConfigPath,
  getDataDir,
  getHomeDir,
  getMemoryMarkdownPath,
  loadConfig,
  saveConfig,
} from '../shared/config.js';
import { formatIsoDate, parseRelativeTimeRange, parseTimestampMs } from '../shared/text.js';
import type { AgentSource, ExtraImportSource, MemoryNote } from '../shared/types.js';
import { buildWorkspaceBriefing } from '../sync/brief.js';
import { runMemoryMaintenance } from '../sync/maintenance.js';
import { runLlmDreamConsolidation, runLocalDreamConsolidation } from '../sync/dream.js';
import { T3MemoryEngine } from '../sync/engine.js';

const RULE_START = '<!-- t3memory:start -->';
const RULE_END = '<!-- t3memory:end -->';

const GLOBAL_RULE_BLOCK = `${RULE_START}
## Cross-Agent History & Memory (t3Memory)

You have the \`t3memory\` MCP server with unified, auto-synced access to the user's previous conversations across **Codex, Claude Code, Antigravity, T3 Code, OpenCode**, and imported chat archives, plus persistent cross-agent memory.

- When you start working in a repo, call \`context({ workspace: <cwd> })\` once to load what was decided there before.
- Whenever the user references prior chats, past projects, machine setups, preferences, or "what we did before", call \`t3memory\` proactively instead of guessing or asking them to repeat context.
- Fast lookup pattern (1–2 calls):
  1. \`search({ query, boostWorkspace })\` or \`list({ source?, workspace?, limit? })\` to scan titles, summaries, and highlighted snippets.
  2. \`read({ id, turnLimit, fromEnd, maxCharsPerMessage })\` to pull clean dialogue from the best match.
  3. \`context({ workspace, topic })\` for a one-shot project/topic briefing (saved memories + past threads).
  4. \`memory({ action: "save", ... })\` when you discover durable preferences, architecture decisions, or machine setups worth remembering across agents.
${RULE_END}`;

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

function upsertMarkedBlock(filePath: string, block: string, remove = false): 'updated' | 'removed' | 'unchanged' {
  const exists = fs.existsSync(filePath);
  const current = exists ? fs.readFileSync(filePath, 'utf8') : '';
  const startIdx = current.indexOf(RULE_START);
  const endIdx = current.indexOf(RULE_END);

  if (remove) {
    if (startIdx === -1 || endIdx === -1) return 'unchanged';
    const next = (current.slice(0, startIdx).trimEnd() + '\n\n' + current.slice(endIdx + RULE_END.length).trimStart()).trim();
    if (!next) {
      fs.unlinkSync(filePath);
    } else {
      fs.writeFileSync(filePath, next + '\n', 'utf8');
    }
    return 'removed';
  }

  let next: string;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    next = current.slice(0, startIdx) + block + current.slice(endIdx + RULE_END.length);
  } else {
    next = current.trim() ? `${current.trimEnd()}\n\n${block}\n` : `${block}\n`;
  }

  if (next === current) return 'unchanged';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, next, 'utf8');
  return 'updated';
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
  dream [--llm] [--backend auto|codex|claude|ollama]
                                       Consolidate active projects/hosts/footprint (use --llm for AI-cleaned titles/summaries & profile)
  remember <key> <title> <content> [--category ...] [--workspace <p>] [--supersedes <key,key>]
                                       Save a durable cross-agent memory note
  memories [--query <q>] [--all]       List or search saved memory notes (--all includes retired ones)
  maintain                             Retire duplicate memories and refresh auto-dream memories (runs daily in the MCP server)
  memory-history <key>                 Show a memory's current and past versions
  brief [--workspace <p>] [--hook]     Print the start-of-session briefing for a workspace (used by hooks)
  setup-hooks [--remove]               Install a Claude Code SessionStart hook that injects the briefing
  setup-rules [--remove]               Install (or remove) global t3Memory instructions for Claude Code, Codex, and Antigravity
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
    const home = getHomeDir();
    const remove = Boolean(flags.remove);
    const targets = [
      path.join(home, '.claude', 'CLAUDE.md'),
      path.join(home, '.codex', 'AGENTS.md'),
      path.join(home, '.gemini', 'config', 'GEMINI.md'),
    ];
    for (const t of targets) {
      const status = upsertMarkedBlock(t, GLOBAL_RULE_BLOCK, remove);
      console.log(`  [${status}] ${t}`);
    }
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
      const sshHost = positionals[0];
      if (!sshHost) {
        console.error('Usage: t3memory sync-remote <ssh-host> [--label <name>] [--remote-dir ~/.codex]');
        process.exitCode = 1;
        return;
      }
      const label =
        typeof flags.label === 'string'
          ? flags.label
          : sshHost.replace(/[^a-zA-Z0-9._-]+/g, '-').toLowerCase();
      const remoteDir = typeof flags['remote-dir'] === 'string' ? flags['remote-dir'] : '~/.codex';
      const localCache = path.join(getDataDir(), 'remotes', label, 'codex');
      fs.mkdirSync(localCache, { recursive: true });

      const filesToPull = ['thread_history_1.sqlite', 'state_5.sqlite', 'session_index.jsonl'];
      let pulled = 0;
      for (const f of filesToPull) {
        const res = spawnSync('scp', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', `${sshHost}:${remoteDir}/${f}`, path.join(localCache, f)], {
          stdio: 'pipe',
          encoding: 'utf8',
        });
        if (res.status === 0) {
          pulled++;
          console.log(`  [pulled] ${sshHost}:${remoteDir}/${f}`);
        } else {
          console.log(`  [skip]   ${f} (${(res.stderr || 'not found').trim().split('\n')[0]})`);
        }
      }
      if (pulled === 0) {
        console.error(`Failed to pull any Codex files from ${sshHost}:${remoteDir}. Check SSH/Tailscale access.`);
        process.exitCode = 1;
        return;
      }

      const cfg = loadConfig();
      const id = `codex-dir-${label}`;
      cfg.extraSources = cfg.extraSources.filter((s) => s.id !== id && path.resolve(s.path) !== path.resolve(localCache));
      cfg.extraSources.push({ id, kind: 'codex-dir', path: localCache, label });
      saveConfig(cfg);

      const rep = engine.syncAll({ force: true });
      const s = rep.sources[`extra:${id}`];
      console.log(`Synced remote "${label}": discovered=${s?.discovered ?? 0}, imported=${s?.imported ?? 0}`);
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
