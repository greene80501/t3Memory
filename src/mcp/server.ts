import { closeSourceMonitor } from '../sync/fingerprint.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { T3MemoryDatabase } from '../db/database.js';
import { describeEmbedderStatus } from '../search/embeddings.js';
import { APP_NAME, APP_VERSION, getMemoryMarkdownPath } from '../shared/config.js';
import { redactSecrets } from '../shared/redact.js';
import { formatIsoDate, parseRelativeTimeRange, parseTimestampMs, truncate } from '../shared/text.js';
import type { AgentSource, ConversationRow, MemoryNote, SearchHit } from '../shared/types.js';
import { runLlmDreamConsolidation, runLocalDreamConsolidation } from '../sync/dream.js';
import { T3MemoryEngine } from '../sync/engine.js';
import { buildWorkspaceBriefing } from '../sync/brief.js';
import { registerT3MemoryResources } from './resources.js';

const VALID_SOURCES = new Set<AgentSource>([
  'codex',
  'claude-code',
  'antigravity',
  't3code',
  'opencode',
  'gemini-cli',
  'cursor',
  'windsurf',
  'cline',
  'roo-code',
  'aider',
  'continue',
  'chatgpt',
  'custom',
]);

const VALID_CATEGORIES = new Set<MemoryNote['category']>([
  'preference',
  'project',
  'machine',
  'decision',
  'fact',
  'workflow',
]);

function parseSource(raw?: string): AgentSource | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase() as AgentSource;
  return VALID_SOURCES.has(s) ? s : undefined;
}

function parseCategory(raw?: string): MemoryNote['category'] | undefined {
  if (!raw) return undefined;
  const c = raw.trim().toLowerCase() as MemoryNote['category'];
  return VALID_CATEGORIES.has(c) ? c : undefined;
}

const DEFAULT_INLINE_CHAR_BUDGET = 3800;

const MCP_INSTRUCTIONS = [
  't3Memory: local cross-agent chat history & persistent memory.',
  'Use proactively when past chats, repos, setups, or preferences come up.',
  'Tools: search({query, when?, file?, branch?, boostWorkspace?}) | list({source?, workspace?, when?, file?, branch?}) | read({id, mode?:"outline"|"messages", around?, focus?, fromEnd?}) | context({workspace?, topic?}) | memory({action:"get"|"save"|"delete"|"forget"|"history"|"dream"|"embed"|"sync"|"status"}).',
].join('\n');

function shortWorkspace(ws: string | null, full = false): string | null {
  if (!ws) return null;
  if (full) return ws;
  const parts = ws.split('/').filter(Boolean);
  if (parts.length <= 2) return ws;
  return `…/${parts.slice(-2).join('/')}`;
}

export function formatConversationList(
  rows: ConversationRow[],
  heading: string,
  opts?: { full?: boolean; maxChars?: number },
): string {
  if (rows.length === 0) return `${heading}\n\nNo matching conversations found.`;
  const full = Boolean(opts?.full);
  const budget = opts?.maxChars ?? (full ? 16000 : DEFAULT_INLINE_CHAR_BUDGET);
  const sumLimit = full ? 280 : 145;

  const lines: string[] = [heading, ''];
  let curLen = lines[0].length + 2;
  let shown = 0;

  for (let i = 0; i < rows.length; i++) {
    const c = rows[i];
    const dispTitle = c.cleanTitle || c.title;
    const dispSummary = c.cleanSummary || c.summary;
    const handle = full ? c.id : c.shortId;
    const meta = [
      handle,
      formatIsoDate(c.updatedAt),
      c.hasBody ? `${c.messageCount}m` : `cat:${c.hostId}`,
      shortWorkspace(c.workspace, full),
      c.gitBranch ? `br:${c.gitBranch}` : null,
    ]
      .filter(Boolean)
      .join(' | ');

    const blockLines = [`${i + 1}. [${c.source}] ${truncate(dispTitle, full ? 105 : 80)}`, `   ${meta}`];
    if (dispSummary) {
      blockLines.push(`   ${truncate(redactSecrets(dispSummary), sumLimit)}`);
    }
    const block = blockLines.join('\n') + '\n';
    if (shown > 0 && curLen + block.length > budget) {
      lines.push(`…(${rows.length - shown} more; pass detail:"full" or offset:${shown})`);
      break;
    }
    lines.push(blockLines.join('\n'));
    curLen += block.length;
    shown++;
  }
  return lines.join('\n');
}

export function formatSearchHits(
  hits: SearchHit[],
  query: string,
  opts?: { full?: boolean; maxChars?: number },
): string {
  if (hits.length === 0) {
    return `No matches for "${query}". Try shorter keywords or list({ limit: 12 }).`;
  }
  const full = Boolean(opts?.full);
  const budget = opts?.maxChars ?? (full ? 16000 : DEFAULT_INLINE_CHAR_BUDGET);
  const sumLimit = full ? 260 : 135;
  const maxSnips = full ? 2 : 1;

  const lines: string[] = [`Matches for "${query}" (${hits.length}):`, ''];
  let curLen = lines[0].length + 2;
  let shown = 0;

  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const c = h.conversation;
    const dispTitle = c.cleanTitle || c.title;
    const dispSummary = c.cleanSummary || c.summary;
    const handle = full ? c.id : c.shortId;
    const meta = [
      handle,
      formatIsoDate(c.updatedAt),
      c.hasBody ? `${c.messageCount}m` : `cat:${c.hostId}`,
      shortWorkspace(c.workspace, full),
    ]
      .filter(Boolean)
      .join(' | ');

    const blockLines = [
      `${i + 1}. [${c.source}] ${truncate(dispTitle, full ? 105 : 80)} (${h.score})`,
      `   ${meta}`,
    ];
    if (dispSummary) {
      blockLines.push(`   ${truncate(redactSecrets(dispSummary), sumLimit)}`);
    }
    for (const s of h.snippets.slice(0, maxSnips)) {
      blockLines.push(`   ↳ ${s.role}#${s.ordinal}: ${truncate(redactSecrets(s.snippet), full ? 150 : 115)}`);
    }

    const block = blockLines.join('\n') + '\n';
    if (shown > 0 && curLen + block.length > budget) {
      lines.push(`…(${hits.length - shown} more; pass detail:"full")`);
      break;
    }
    lines.push(blockLines.join('\n'));
    curLen += block.length;
    shown++;
  }
  return lines.join('\n');
}

export function formatMemories(notes: MemoryNote[], maxChars = 1800): string {
  if (notes.length === 0) return 'No saved memories yet. Run memory({ action: "dream" }) or memory({ action: "save", ... }).';
  const lines: string[] = [];
  let len = 0;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const entry = `${i + 1}. **${n.title}** (${n.key} | ${n.category}): ${truncate(redactSecrets(n.content), 220)}`;
    if (i > 0 && len + entry.length > maxChars) {
      lines.push(`…(${notes.length - i} more memories)`);
      break;
    }
    lines.push(entry);
    len += entry.length + 1;
  }
  return lines.join('\n');
}

export function createT3MemoryMcpServer(engine: T3MemoryEngine): McpServer {
  const server = new McpServer(
    { name: APP_NAME, version: APP_VERSION },
    { instructions: MCP_INSTRUCTIONS },
  );

  // Cache only bounded, already formatted text. Never retain raw memory rows.
  const recent = new Map<string, string>();
  let revision: string | undefined;
  function readText(key: string, render: () => string): string {
    if (key.length > 1024) return render();
    const current = engine.db.readRevision();
    if (revision !== current) {
      revision = current;
      recent.clear();
    }
    const cached = recent.get(key);
    if (cached !== undefined) return cached;
    const text = render();
    if (text.length <= 16384) {
      if (recent.size >= 8) recent.delete(recent.keys().next().value!);
      recent.set(key, text);
    }
    return text;
  }

  // 1. list
  server.tool(
    'list',
    'List recent chats across agents.',
    {
      source: z.string().optional(),
      workspace: z.string().optional(),
      cwd: z.string().optional(),
      when: z.string().optional(),
      since: z.string().optional(),
      file: z.string().optional(),
      branch: z.string().optional(),
      limit: z.number().optional(),
      offset: z.number().optional(),
      detail: z.enum(['compact', 'full']).optional(),
      includeCatalogOnly: z.boolean().optional(),
    },
    async (args) => {
      engine.ensureFresh();
      const range = args.when ? parseRelativeTimeRange(args.when) : {};
      const sinceMs = args.since ? parseTimestampMs(args.since) : range.sinceMs;
      const options = {
        source: parseSource(args.source),
        file: args.file,
        branch: args.branch,
        workspace: args.workspace ?? args.cwd,
        sinceMs: sinceMs || undefined,
        untilMs: range.untilMs,
        limit: Math.max(1, Math.min(Math.round(args.limit ?? 10), 50)),
        offset: Math.max(0, Math.round(args.offset ?? 0)),
        includeCatalogOnly: args.includeCatalogOnly ?? false,
      };
      const text = readText(JSON.stringify(['list', options, args.detail]), () => {
        const rows = engine.db.listConversations(options);
        const heading = `Conversations (${rows.length}/${engine.db.countEmbeddingCandidates()} readable):`;
        return formatConversationList(rows, heading, { full: args.detail === 'full' });
      });
      return { content: [{ type: 'text', text }] };
    },
  );

  // 2. search
  server.tool(
    'search',
    'Hybrid FTS5 + semantic search across all chats.',
    {
      query: z.string().optional(),
      q: z.string().optional(),
      source: z.string().optional(),
      workspace: z.string().optional(),
      boostWorkspace: z.string().optional(),
      cwd: z.string().optional(),
      when: z.string().optional(),
      since: z.string().optional(),
      file: z.string().optional(),
      branch: z.string().optional(),
      limit: z.number().optional(),
      rerank: z.boolean().optional(),
      detail: z.enum(['compact', 'full']).optional(),
      includeCatalogOnly: z.boolean().optional(),
    },
    async (args) => {
      engine.ensureFresh();
      const query = (args.query ?? args.q ?? '').trim();
      const range = args.when ? parseRelativeTimeRange(args.when) : {};
      const sinceMs = args.since ? parseTimestampMs(args.since) : range.sinceMs;
      const hits = await engine.searchHybrid({
        query,
        rerank: args.rerank,
        file: args.file,
        branch: args.branch,
        source: parseSource(args.source),
        workspace: args.workspace,
        boostWorkspace: args.boostWorkspace ?? args.cwd,
        sinceMs: sinceMs || undefined,
        untilMs: range.untilMs,
        limit: Math.max(1, Math.min(Math.round(args.limit ?? 6), 30)),
        includeCatalogOnly: args.includeCatalogOnly ?? false,
      });
      return {
        content: [{ type: 'text', text: formatSearchHits(hits, query, { full: args.detail === 'full' }) }],
      };
    },
  );

  // 3. read
  server.tool(
    'read',
    'Read a chat (mode:"outline"|"messages", around, focus, fromEnd).',
    {
      id: z.string().optional(),
      threadId: z.string().optional(),
      mode: z.enum(['messages', 'outline']).optional(),
      around: z.number().optional(),
      window: z.number().optional(),
      focus: z.string().optional(),
      turnLimit: z.number().optional(),
      offset: z.number().optional(),
      fromEnd: z.boolean().optional(),
      maxCharsPerMessage: z.number().optional(),
      includeTools: z.boolean().optional(),
    },
    async (args) => {
      engine.ensureFresh();
      const convId = (args.id ?? args.threadId ?? '').trim();
      if (!convId) {
        return { content: [{ type: 'text', text: 'read requires `id` (e.g. "c:a1b2c3d4").' }] };
      }

      const explicitLarge = Boolean(
        (args.maxCharsPerMessage && args.maxCharsPerMessage > 1500) || (args.turnLimit && args.turnLimit > 10),
      );
      const totalBudget = explicitLarge ? 18000 : 4100;

      let around = args.around;
      if (around === undefined && args.focus?.trim() && args.mode !== 'outline') {
        around = (await engine.resolveFocusOrdinal(convId, args.focus)) ?? undefined;
      }

      const res = engine.db.readConversation({
        conversationId: convId,
        mode: args.mode ?? 'messages',
        turnLimit: args.turnLimit ?? (args.mode === 'outline' ? 24 : 6),
        offset: args.offset ?? 0,
        fromEnd: args.fromEnd ?? false,
        around,
        window: args.window,
        focus: around === undefined ? args.focus : undefined,
        maxCharsPerMessage: args.maxCharsPerMessage ?? 1000,
        includeTools: false,
      });

      if (!res) {
        return { content: [{ type: 'text', text: `Conversation "${convId}" not found.` }] };
      }

      const c = res.conversation;
      const dispTitle = c.cleanTitle || c.title;
      const lines = [
        `# [${c.source}] ${dispTitle}`,
        [
          `${c.shortId} (${c.id})`,
          formatIsoDate(c.updatedAt),
          c.workspace ? `ws:${shortWorkspace(c.workspace)}` : null,
          c.gitBranch ? `br:${c.gitBranch}` : null,
          c.model ? `model:${c.model}` : null,
        ]
          .filter(Boolean)
          .join(' | '),
      ];

      if (!c.hasBody) {
        lines.push('', `Catalog-only title from ${c.hostId}. Sync via \`t3memory sync-remote\` or \`t3memory import\`.`);
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }

      if (args.mode === 'outline' && res.outline) {
        lines.push(`outline: ${res.outline.length}/${c.turnCount} user turns (${res.totalMessages} msgs). Jump with read({ id: "${c.shortId}", around: <ordinal> })`, '');
        let curLen = lines.join('\n').length;
        for (const o of res.outline) {
          const row = `#${o.ordinal} (${formatIsoDate(o.createdAt).slice(5, 16)}) U: ${o.userPreview}` +
            (o.replyPreview ? `\n   A: ${o.replyPreview}` : '');
          if (curLen + row.length > totalBudget) {
            lines.push('…(outline budget reached)');
            break;
          }
          lines.push(row);
          curLen += row.length + 1;
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }

      const focusTag = res.focusOrdinal !== null && res.focusOrdinal !== undefined ? ` | centered on #${res.focusOrdinal}` : '';
      lines.push(`messages: ${res.messages.length}/${res.totalMessages} (#${res.returnedRange.startOrdinal}-#${res.returnedRange.endOrdinal}${focusTag})`);
      if (c.filesTouched.length > 0) {
        lines.push(`files: ${c.filesTouched.slice(0, 8).map((f) => f.split('/').pop()).join(', ')}`);
      }
      lines.push('');

      const showToolHint = args.includeTools !== false;
      let curLen = lines.join('\n').length;
      let emitted = 0;

      for (const m of res.messages) {
        const toolTag = showToolHint && m.toolSummary ? ` [${truncate(m.toolSummary, 85)}]` : '';
        const block = `### [${m.ordinal}] ${m.role.toUpperCase()} (${formatIsoDate(m.createdAt)})${toolTag}\n${m.content}\n`;
        if (emitted > 0 && curLen + block.length > totalBudget) {
          const nextOrd = m.ordinal;
          lines.push(`…(cap reached; call read({ id: "${c.shortId}", around: ${nextOrd} }) or pass mode:"outline")`);
          break;
        }
        lines.push(block);
        curLen += block.length + 1;
        emitted++;
      }

      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  );

  // 4. context
  server.tool(
    'context',
    'Project/topic briefing: memories + past chats.',
    {
      workspace: z.string().optional(),
      cwd: z.string().optional(),
      topic: z.string().optional(),
      query: z.string().optional(),
      limit: z.number().optional(),
    },
    async (args) => {
      const ctx = await engine.getProjectContext({
        workspace: args.workspace ?? args.cwd,
        topic: args.topic ?? args.query,
        limit: Math.max(1, Math.min(Math.round(args.limit ?? 4), 15)),
      });

      const sections: string[] = ['# t3Memory Briefing', ''];

      if (ctx.memories.length > 0) {
        sections.push('## Memories', formatMemories(ctx.memories, 1200), '');
      }
      if (ctx.workspaceConversations.length > 0) {
        sections.push(
          formatConversationList(
            ctx.workspaceConversations,
            `## Workspace (${shortWorkspace(ctx.workspace) ?? ''})`,
            { maxChars: 1200 },
          ),
          '',
        );
      }
      if (ctx.topicMatches.length > 0) {
        sections.push(
          formatSearchHits(ctx.topicMatches, ctx.topic || ctx.workspace || '', { maxChars: 1400 }),
          '',
        );
      }
      if (ctx.memories.length === 0 && ctx.workspaceConversations.length === 0 && ctx.topicMatches.length === 0) {
        sections.push('No matches found. Try `search({ query })` or `list({ limit: 12 })`.');
      }

      return { content: [{ type: 'text', text: truncate(sections.join('\n'), 3950) }] };
    },
  );

  // 5. memory
  server.tool(
    'memory',
    'Manage memories, forget chats, sync, embed, or dream.',
    {
      action: z.enum(['get', 'save', 'delete', 'forget', 'history', 'dream', 'embed', 'sync', 'status']),
      id: z.string().optional(),
      query: z.string().optional(),
      category: z.string().optional(),
      workspace: z.string().optional(),
      key: z.string().optional(),
      title: z.string().optional(),
      content: z.string().optional(),
      tags: z.array(z.string()).optional(),
      sourceConversationId: z.string().optional(),
      supersedes: z.union([z.string(), z.array(z.string())]).optional(),
      llm: z.boolean().optional(),
      force: z.boolean().optional(),
    },
    async (args) => {
      if (args.action === 'status') {
        engine.ensureFresh();
        const stats = engine.db.getStats();
        const lines = [
          `t3Memory v${APP_VERSION}`,
          `DB: ${engine.db.dbPath}`,
          `Mirror: ${getMemoryMarkdownPath()}`,
          `Readable: ${stats.withBody} (catalog-only: ${stats.catalogOnly}) | Messages: ${stats.messages} | Vectors: ${stats.embeddings} (+${engine.db.getChunkCount()} chunks) — ${describeEmbedderStatus()} | Memories: ${stats.memories}`,
          ...Object.entries(stats.bySource).map(
            ([src, info]) => `  - ${src}: ${info.withBody}/${info.total} (${formatIsoDate(info.latestAt)})`,
          ),
        ];
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }

      if (args.action === 'sync') {
        const rep = engine.syncAll({ force: args.force ?? false });
        engine.afterSync(rep);
        const lines = [
          `Synced in ${rep.durationMs}ms (${rep.totals.withBody} readable, ${rep.totals.messages} msgs).`,
          ...Object.entries(rep.sources).map(
            ([k, v]) => `  - ${k}: +${v.imported} / skip=${v.skipped}${v.errors.length ? ` err=${v.errors[0]}` : ''}`,
          ),
        ];
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }

      if (args.action === 'embed') {
        const rep = await engine.syncEmbeddings({ force: args.force ?? false });
        const msg = rep.error
          ? `Embedding failed: ${rep.error}`
          : `Embeddings ready (${rep.model}): embedded=${rep.embedded}, skipped=${rep.skipped}/${rep.totalEligible} in ${rep.durationMs}ms.`;
        return { content: [{ type: 'text', text: msg }] };
      }

      if (args.action === 'dream') {
        engine.ensureFresh(true);
        const rep = args.llm
          ? await runLlmDreamConsolidation(engine.db)
          : runLocalDreamConsolidation(engine.db);
        const lines = [
          `Dream (${rep.mode}${rep.backend ? `:${rep.backend}` : ''}) saved ${rep.memoriesSaved} memories, cleaned ${rep.conversationsCleaned} titles/summaries -> ${getMemoryMarkdownPath()}`,
          `Keys: ${rep.keys.join(', ')}`,
          ...(rep.warnings.length ? [`Warnings: ${rep.warnings.join('; ')}`] : []),
        ];
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }

      if (args.action === 'get') {
        const options = {
          query: args.query,
          category: parseCategory(args.category),
          workspace: args.workspace,
          limit: 20,
        };
        const text = readText(JSON.stringify(['get', options]), () => formatMemories(engine.db.listMemories(options), 3800));
        return { content: [{ type: 'text', text }] };
      }

      if (args.action === 'save') {
        if (!args.key || !args.title || !args.content) {
          return { content: [{ type: 'text', text: 'action="save" requires key, title, and content.' }] };
        }
        const saved = engine.db.saveMemory({
          key: args.key,
          title: redactSecrets(args.title),
          content: redactSecrets(args.content),
          category: parseCategory(args.category) ?? 'fact',
          workspace: args.workspace ?? null,
          tags: args.tags ?? [],
          sourceConversationId: args.sourceConversationId ?? null,
          supersedes: typeof args.supersedes === 'string' ? [args.supersedes] : (args.supersedes ?? []),
        });
        const lines = [`Saved "${saved.title}" (${saved.key}) -> ${getMemoryMarkdownPath()}`];
        if (saved.superseded.length) lines.push(`Retired (superseded): ${saved.superseded.join(', ')}`);
        if (saved.possibleConflicts.length) {
          lines.push(
            `Possibly conflicting memories still active: ${saved.possibleConflicts
              .map((m) => `${m.key} ("${truncate(m.title, 50)}")`)
              .join('; ')}. If this replaces them, save again with supersedes:[...].`,
          );
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }

      if (args.action === 'history') {
        if (!args.key) return { content: [{ type: 'text', text: 'action="history" requires key.' }] };
        const h = engine.db.getMemoryHistory(args.key);
        if (!h.current && h.versions.length === 0) return { content: [{ type: 'text', text: `No memory "${args.key}".` }] };
        const lines: string[] = [];
        if (h.current) {
          const state = h.current.supersededBy ? `retired, superseded by ${h.current.supersededBy}` : 'active';
          lines.push(`Current (${state}, since ${formatIsoDate(h.current.updatedAt)}): ${h.current.title} — ${truncate(h.current.content, 300)}`);
        }
        for (const v of h.versions.slice(0, 10)) {
          lines.push(`- ${formatIsoDate(v.validFrom)} → ${formatIsoDate(v.validUntil)} [${v.reason}]: ${v.title} — ${truncate(v.content, 200)}`);
        }
        return { content: [{ type: 'text', text: redactSecrets(lines.join('\n')) }] };
      }

      if (args.action === 'forget') {
        const target = args.id ?? args.key ?? args.sourceConversationId;
        if (!target) {
          return { content: [{ type: 'text', text: 'action="forget" requires id.' }] };
        }
        const res = engine.db.forgetConversation(target);
        return {
          content: [
            {
              type: 'text',
              text: res.deleted
                ? `Forgot ${res.id}${res.shortId ? ` (${res.shortId})` : ''} — removed from database and search indexes.`
                : `Recorded tombstone for "${res.id}".`,
            },
          ],
        };
      }

      if (args.action === 'delete') {
        if (!args.key) return { content: [{ type: 'text', text: 'action="delete" requires key.' }] };
        const ok = engine.db.deleteMemory(args.key);
        return { content: [{ type: 'text', text: ok ? `Deleted "${args.key}".` : `Not found: "${args.key}".` }] };
      }

      return { content: [{ type: 'text', text: 'Unknown action.' }] };
    },
  );

  registerT3MemoryResources(server, engine);

  server.registerPrompt(
    'brief',
    {
      title: 'Workspace briefing',
      description: 'Load memories and recent chats for a workspace at the start of a session.',
      argsSchema: { workspace: z.string().optional() },
    },
    async ({ workspace }) => {
      const text = buildWorkspaceBriefing(engine.db, workspace ?? process.cwd()) || 'No saved context for this workspace yet.';
      return { messages: [{ role: 'user', content: { type: 'text', text } }] };
    },
  );
  return server;
}

export async function startMcpServer(): Promise<void> {
  process.env.T3MEMORY_MCP_SERVER = '1';
  const db = new T3MemoryDatabase();
  const engine = new T3MemoryEngine(db);
  const server = createT3MemoryMcpServer(engine);
  const transport = new StdioServerTransport();

  const cleanup = () => {
    closeSourceMonitor(db);
    db.close();
  };
  process.once('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  process.stdin.once('close', cleanup);

  await server.connect(transport);
}
