import { discoverAntigravityRoots, syncAntigravityRoots } from '../adapters/antigravity.js';
import { syncClaudeDir } from '../adapters/claude.js';
import { syncCodexDir, type AdapterSyncResult } from '../adapters/codex.js';
import { syncExtraSource } from '../adapters/extra.js';
import { syncOpenCodeDb } from '../adapters/opencode.js';
import { syncT3Code } from '../adapters/t3code.js';
import type { SearchOptions, T3MemoryDatabase } from '../db/database.js';
import {
  embedQuery,
  getEmbedderStatus,
  syncConversationEmbeddings,
  type EmbedSyncReport,
} from '../search/embeddings.js';
import { getDefaultAgentPaths, loadConfig, normalizeWorkspacePath } from '../shared/config.js';
import type { AgentSource, ConversationRow, MemoryNote, SearchHit, SyncReport } from '../shared/types.js';

export class T3MemoryEngine {
  private lastAutoSyncAt = 0;
  private backgroundSyncScheduled = false;
  private embedRun: Promise<EmbedSyncReport | null> | null = null;
  private embedRequested = false;
  /** Last background embedding report (for status/tests). */
  public lastAutoEmbed: EmbedSyncReport | null = null;

  private readonly backgroundEmbed: boolean;

  /**
   * @param opts.backgroundEmbed queue embedding passes after auto-syncs (long-lived MCP server: true;
   *   short-lived CLI commands pass false so they never wait on the ONNX model).
   */
  constructor(
    public readonly db: T3MemoryDatabase,
    opts?: { backgroundEmbed?: boolean },
  ) {
    this.backgroundEmbed = opts?.backgroundEmbed ?? true;
  }

  /**
   * Run incremental sync across all discovered local coding agents + configured extra sources.
   */
  public syncAll(opts?: { force?: boolean; sources?: AgentSource[]; optimize?: boolean }): SyncReport {
    const startedAt = Date.now();
    const cfg = loadConfig();
    const paths = getDefaultAgentPaths();
    const allow = opts?.sources ? new Set(opts.sources) : null;

    const reportSources: Record<string, AdapterSyncResult> = {};

    if (!allow || allow.has('t3code')) {
      reportSources.t3code = syncT3Code(this.db, paths.t3Dir, {
        force: opts?.force,
        includeSubagents: cfg.includeSubagents,
      });
    }

    if (!allow || allow.has('codex')) {
      reportSources.codex = syncCodexDir(this.db, paths.codexDir, {
        force: opts?.force,
        includeSubagents: cfg.includeSubagents,
      });
    }

    if (!allow || allow.has('claude-code')) {
      reportSources['claude-code'] = syncClaudeDir(this.db, paths.claudeDir, {
        force: opts?.force,
        includeSubagents: cfg.includeSubagents,
      });
    }

    if (!allow || allow.has('antigravity')) {
      const agRoots = discoverAntigravityRoots(paths.t3Dir, paths.geminiDir);
      reportSources.antigravity = syncAntigravityRoots(this.db, agRoots, {
        force: opts?.force,
        includeSubagents: cfg.includeSubagents,
      });
    }

    if (!allow || allow.has('opencode')) {
      reportSources.opencode = syncOpenCodeDb(this.db, paths.opencodeDb, {
        force: opts?.force,
        includeSubagents: cfg.includeSubagents,
      });
    }

    for (const extra of cfg.extraSources) {
      const key = `extra:${extra.id}`;
      reportSources[key] = syncExtraSource(this.db, extra, {
        force: opts?.force,
        includeSubagents: cfg.includeSubagents,
      });
    }

    const totalImported = Object.values(reportSources).reduce((s, r) => s + r.imported, 0);
    if (opts?.force || opts?.optimize || totalImported >= 20) {
      this.db.optimizeIndex(Boolean(opts?.force));
    }

    this.lastAutoSyncAt = Date.now();
    const stats = this.db.getStats();
    this.db.exportMemoryMarkdown();

    return {
      startedAt,
      durationMs: Date.now() - startedAt,
      sources: reportSources,
      totals: {
        conversations: stats.conversations,
        withBody: stats.withBody,
        messages: stats.messages,
        memories: stats.memories,
      },
    };
  }

  public async syncEmbeddings(opts?: { force?: boolean }): Promise<EmbedSyncReport> {
    return syncConversationEmbeddings(this.db, opts);
  }

  /**
   * Queue a non-blocking incremental embedding pass (unchanged chats are skipped by text hash).
   * Coalesces: at most one run in flight plus one queued follow-up.
   */
  public scheduleEmbeddings(): Promise<EmbedSyncReport | null> {
    if (!loadConfig().autoEmbed || !getEmbedderStatus().available) return Promise.resolve(null);
    if (this.embedRun) {
      this.embedRequested = true;
      return this.embedRun;
    }
    this.embedRun = (async () => {
      let rep: EmbedSyncReport | null = null;
      do {
        this.embedRequested = false;
        try {
          rep = await syncConversationEmbeddings(this.db);
          this.lastAutoEmbed = rep;
        } catch {
          rep = null;
        }
      } while (this.embedRequested);
      return rep;
    })().finally(() => {
      this.embedRun = null;
    });
    return this.embedRun;
  }

  /** Resolves once any in-flight background embedding pass has finished. */
  public async whenIdle(): Promise<void> {
    while (this.embedRun) await this.embedRun;
  }

  /** Queue background embeddings after a sync when new chats arrived (no-op for CLI engines). */
  public afterSync(rep: SyncReport): void {
    if (!this.backgroundEmbed) return;
    const imported = Object.values(rep.sources).reduce((s, r) => s + r.imported, 0);
    if (imported > 0 || rep.totals.withBody > this.db.getEmbeddingCount()) {
      void this.scheduleEmbeddings();
    }
  }

  /**
   * Hybrid search: automatically adds local ONNX vector cosine similarity into RRF
   * whenever embeddings are populated in the database.
   */
  public async searchHybrid(opts: Omit<SearchOptions, 'queryVector'> & { useVectors?: boolean }): Promise<SearchHit[]> {
    let queryVector: Float32Array | null = null;
    if (
      opts.useVectors !== false &&
      opts.query.trim().length >= 3 &&
      this.db.getEmbeddingCount() > 0
    ) {
      queryVector = await embedQuery(opts.query);
    }
    return this.db.searchConversations({ ...opts, queryVector });
  }

  /**
   * Fast throttled freshness check called automatically before MCP queries.
   * Runs stale-while-revalidate on the next tick when the DB is already populated.
   */
  public ensureFresh(blocking = false): void {
    const cfg = loadConfig();
    const now = Date.now();
    if (now - this.lastAutoSyncAt < cfg.autoSyncMinIntervalMs) return;

    const stats = this.db.getStats();
    if (blocking || stats.withBody === 0) {
      try {
        this.afterSync(this.syncAll({ force: false }));
      } catch {
        this.lastAutoSyncAt = now;
      }
      return;
    }

    if (this.backgroundSyncScheduled) return;
    this.backgroundSyncScheduled = true;
    this.lastAutoSyncAt = now;
    setImmediate(() => {
      try {
        this.afterSync(this.syncAll({ force: false }));
      } catch {
        // non-fatal
      } finally {
        this.backgroundSyncScheduled = false;
      }
    });
  }

  /**
   * One-shot project / topic briefing combining curated memories, workspace chats,
   * and hybrid-searched topic matches.
   */
  public async getProjectContext(opts: {
    workspace?: string;
    topic?: string;
    limit?: number;
  }): Promise<{
    workspace: string | null;
    topic: string | null;
    memories: MemoryNote[];
    workspaceConversations: ConversationRow[];
    topicMatches: SearchHit[];
  }> {
    this.ensureFresh();
    const limit = Math.max(1, Math.min(opts.limit ?? 5, 20));
    const normWs = normalizeWorkspacePath(opts.workspace);
    const topic = opts.topic?.trim() || null;

    const memories = this.db.listMemories({
      query: topic ?? undefined,
      workspace: normWs ?? undefined,
      limit: 10,
    });

    const workspaceConversations = normWs
      ? this.db.listConversations({ workspace: normWs, limit })
      : [];

    const seenIds = new Set(workspaceConversations.map((c) => c.id));
    let topicMatches: SearchHit[] = [];

    if (topic) {
      topicMatches = await this.searchHybrid({
        query: topic,
        boostWorkspace: normWs ?? undefined,
        limit,
      });
    } else if (normWs) {
      const folderName = normWs.split('/').pop() || '';
      if (folderName.length >= 3) {
        topicMatches = (
          await this.searchHybrid({
            query: folderName,
            boostWorkspace: normWs,
            limit,
          })
        ).filter((h) => !seenIds.has(h.conversation.id));
      }
    }

    return {
      workspace: normWs,
      topic,
      memories,
      workspaceConversations,
      topicMatches,
    };
  }
}
