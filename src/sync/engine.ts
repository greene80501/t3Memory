import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { discoverAntigravityRoots, syncAntigravityRoots } from '../adapters/antigravity.js';
import { syncClaudeDir } from '../adapters/claude.js';
import { syncCodexDir, type AdapterSyncResult } from '../adapters/codex.js';
import { syncExtraSource } from '../adapters/extra.js';
import { syncOpenCodeDb } from '../adapters/opencode.js';
import { ADDITIONAL_AGENT_ADAPTERS } from '../adapters/registry.js';
import { syncT3Code } from '../adapters/t3code.js';
import type { SearchOptions, T3MemoryDatabase } from '../db/database.js';
import {
  DEFAULT_EMBED_MODEL,
  embedQuery,
  findSemanticFocusOrdinal,
  getEmbedderStatus,
  syncConversationEmbeddings,
  type EmbedSyncReport,
} from '../search/embeddings.js';
import { QueryVectorCache } from '../search/query-cache.js';
import { rerankHits } from '../search/rerank.js';
import { isLexicalResultDecisive } from '../search/ranking.js';
import { getDefaultAgentPaths, loadConfig, normalizeWorkspacePath } from '../shared/config.js';
import { maybeRunMemoryMaintenance } from './maintenance.js';
import { sourceMonitor, computeFingerprints, FINGERPRINT_SOURCES, type FingerprintSource } from './fingerprint.js';
import type { AgentSource, ConversationRow, MemoryNote, SearchHit, SyncReport } from '../shared/types.js';

export class T3MemoryEngine {
  private lastAutoSyncAt = 0;
  private backgroundSyncScheduled = false;
  private lastDirtyCheckAt = 0;
  /** Sources re-synced by the most recent dirty check (for tests/diagnostics). */
  public lastDirtySources: FingerprintSource[] = [];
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
  public syncAll(opts?: {
    force?: boolean;
    sources?: AgentSource[];
    optimize?: boolean;
    /** Sync configured extra sources too (default: only when no `sources` filter is given). */
    includeExtras?: boolean;
  }): SyncReport {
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

    for (const adapter of ADDITIONAL_AGENT_ADAPTERS) {
      if (allow && !allow.has(adapter.source)) continue;
      try {
        reportSources[adapter.source] = adapter.sync(this.db, { force: opts?.force, includeSubagents: cfg.includeSubagents });
      } catch (err) {
        reportSources[adapter.source] = { discovered: 0, imported: 0, skipped: 0, errors: [(err as Error).message] };
      }
    }

    const includeExtras = opts?.includeExtras ?? !allow;
    for (const extra of includeExtras ? cfg.extraSources : []) {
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
    this.db.exportMemoryMarkdown(undefined, stats);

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
   * Offloads to a short-lived worker thread when available so the MCP main thread neither stalls
   * nor retains ONNX RAM after background indexing completes.
   */
  public scheduleEmbeddings(): Promise<EmbedSyncReport | null> {
    if (!loadConfig().autoEmbed || !this.db.hasPendingEmbeddings() || !getEmbedderStatus().available) {
      return Promise.resolve(null);
    }
    if (this.embedRun) {
      this.embedRequested = true;
      return this.embedRun;
    }
    this.embedRun = (async () => {
      let rep: EmbedSyncReport | null = null;
      do {
        this.embedRequested = false;
        try {
          rep = await this.runBackgroundEmbedPass();
          this.db.invalidateVectorCaches();
          if (rep) this.lastAutoEmbed = rep;
        } catch {
          rep = null;
        }
      } while (this.embedRequested && this.db.hasPendingEmbeddings());
      return rep;
    })().finally(() => {
      this.embedRun = null;
    });
    return this.embedRun;
  }

  private async runBackgroundEmbedPass(): Promise<EmbedSyncReport | null> {
    if (this.backgroundEmbed && !this.db.encrypted && process.env.T3MEMORY_INLINE_EMBED !== '1') {
      const workerPath = resolveWorkerPath();
      if (workerPath) {
        const lease = this.db.acquireEmbeddingLease();
        if (!lease) return null;
        try {
          return await runWorker<EmbedSyncReport>(workerPath, { dbPath: this.db.dbPath, lease });
        } catch {
          // Fall back to in-process yielding embed if worker cannot start.
        } finally {
          this.db.releaseEmbeddingLease(lease);
        }
      }
    }
    return syncConversationEmbeddings(this.db);
  }

  /** Resolves once any in-flight background embedding pass has finished. */
  public async whenIdle(): Promise<void> {
    while (this.embedRun) await this.embedRun;
  }

  /** Queue background embeddings after a sync when new chats arrived (no-op for CLI engines). */
  public afterSync(_rep: SyncReport): void {
    if (this.backgroundEmbed) void this.scheduleEmbeddings();
  }

  /**
   * Resolve read({focus}) to an ordinal: exact FTS match first, then the best semantic chunk
   * window for long threads (so paraphrased focus terms still land in the right place).
   */
  public async resolveFocusOrdinal(conversationId: string, focus: string): Promise<number | null> {
    const lexical = this.db.findBestOrdinalInConversation(conversationId, focus);
    if (lexical !== null) return lexical;
    return findSemanticFocusOrdinal(this.db, conversationId, focus);
  }

  /**
   * Hybrid search: runs fast lexical FTS5 + fuzzy + concept ranking first and skips ONNX
   * embedding when lexical already has a decisive winner (unless `forceVectors` or
   * `config.alwaysVectorSearch` is set), preserving full recall while cutting CPU/RAM.
   */
  public async searchHybrid(
    opts: Omit<SearchOptions, 'queryVector'> & { useVectors?: boolean; forceVectors?: boolean; rerank?: boolean },
  ): Promise<SearchHit[]> {
    const rerank = opts.rerank ?? loadConfig().rerank;
    if (rerank && opts.query.trim()) {
      const limit = opts.limit ?? 6;
      const pool = await this.searchHybridRaw({ ...opts, limit: Math.max(limit, 10), forceVectors: true });
      return (await rerankHits(opts.query, pool)).slice(0, limit);
    }
    return this.searchHybridRaw(opts);
  }

  private readonly queries = new QueryVectorCache();

  private queryVector(query: string): Promise<Float32Array | null> {
    return this.queries.get(query, DEFAULT_EMBED_MODEL, () => embedQuery(query));
  }

  private async searchHybridRaw(
    opts: Omit<SearchOptions, 'queryVector'> & { useVectors?: boolean; forceVectors?: boolean },
  ): Promise<SearchHit[]> {
    const canVector =
      opts.useVectors !== false &&
      opts.query.trim().length >= 3 &&
      this.db.getEmbeddingCount() > 0;

    if (!canVector) {
      return this.db.searchConversations({ ...opts, queryVector: null });
    }

    const alwaysVec = opts.forceVectors || loadConfig().alwaysVectorSearch;
    if (!alwaysVec) {
      const prepared = this.db.prepareHybridSearch(opts);
      if (isLexicalResultDecisive(opts.query, prepared.hits)) return prepared.hits;
      return prepared.finish(await this.queryVector(opts.query));
    }

    const queryVector = await this.queryVector(opts.query);
    return this.db.searchConversations({ ...opts, queryVector });
  }

  private readFingerprints(): Partial<Record<FingerprintSource, string>> {
    try {
      return JSON.parse(this.db.getMeta('source_fingerprints') ?? '{}');
    } catch {
      return {};
    }
  }

  private writeFingerprints(update: Partial<Record<FingerprintSource, string>>): void {
    this.db.setMeta('source_fingerprints', JSON.stringify({ ...this.readFingerprints(), ...update }));
  }

  /** Full sync that also records per-source fingerprints taken *before* syncing. */
  public syncAllTracked(): SyncReport {
    const fps = computeFingerprints();
    const rep = this.syncAll({ force: false });
    this.writeFingerprints(fps);
    if (Object.values(rep.sources).every((r) => !r.errors.length)) {
      sourceMonitor(this.db).recordFullSync(rep.startedAt);
    }
    return rep;
  }

  /**
   * Instant freshness: stat-only fingerprints decide which agent sources changed since
   * their last sync, and only those are re-synced synchronously before the tool call answers.
   * Returns the sources that were re-synced.
   */
  public syncDirtySources(): FingerprintSource[] {
    const fps = computeFingerprints();
    const prev = this.readFingerprints();
    const dirty = FINGERPRINT_SOURCES.filter((s) => prev[s] !== fps[s]);
    this.lastDirtySources = dirty;
    if (dirty.length === 0) {
      // A metadata edit or a previous process exit can leave queued work
      // without any change to the source files.
      if (this.backgroundEmbed && !this.embedRun && this.db.hasPendingEmbeddings()) void this.scheduleEmbeddings();
      return dirty;
    }
    const rep = this.syncAll({ force: false, sources: dirty, includeExtras: false });
    const update: Partial<Record<FingerprintSource, string>> = {};
    for (const s of dirty) update[s] = fps[s];
    this.writeFingerprints(update);
    this.afterSync(rep);
    return dirty;
  }

  /**
   * Called automatically before MCP queries:
   *  1. blocking full sync when the DB is empty (or `blocking`),
   *  2. otherwise a synchronous dirty-source sync (only changed agents, throttled to `freshCheckMinIntervalMs`),
   *  3. plus a periodic background full sync (extra sources, anything the fingerprints cannot see).
   */
  public ensureFresh(blocking = false): void {
    const cfg = loadConfig();
    const now = Date.now();

    const monitor = sourceMonitor(this.db);
    if (blocking || !this.db.hasReadableConversation()) {
      if (now - this.lastAutoSyncAt < cfg.autoSyncMinIntervalMs && !blocking) return;
      try {
        this.afterSync(this.syncAllTracked());
      } catch {
        // non-fatal
      }
      this.lastAutoSyncAt = now;
      this.lastDirtyCheckAt = now;
      return;
    }

    if (monitor.changed() || now - this.lastDirtyCheckAt >= cfg.freshCheckMinIntervalMs) {
      this.lastDirtyCheckAt = now;
      try {
        this.syncDirtySources();
      } catch {
        // non-fatal: fall through to the background sync
      }
    }

    if (now - this.lastAutoSyncAt < cfg.autoSyncMinIntervalMs) return;
    if (this.backgroundSyncScheduled || monitor.recentFullSync(now, cfg.autoSyncMinIntervalMs)) return;
    this.backgroundSyncScheduled = true;
    this.lastAutoSyncAt = now;
    setImmediate(async () => {
      let claimed = false;
      try {
        claimed = monitor.claimFullSync(Date.now(), cfg.autoSyncMinIntervalMs);
        if (!claimed) return;
        const worker = process.env.T3MEMORY_MCP_SERVER === '1' && !this.db.encrypted && resolveWorkerPath();
        let rep: SyncReport | undefined;
        if (worker) {
          try {
            rep = await runWorker<SyncReport>(worker, { dbPath: this.db.dbPath, scan: true });
          } catch {
            // A missing or unsupported worker must not disable reconciliation.
          }
        }
        this.afterSync(rep ?? this.syncAllTracked());
        if (this.backgroundEmbed) maybeRunMemoryMaintenance(this.db, cfg.autoMaintainHours);
      } catch {
        // A later request will retry a failed scan.
      } finally {
        if (claimed) monitor.releaseFullSync();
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

function resolveWorkerPath(): string | null {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.join(dir, 'embed-worker.mjs');
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function runWorker<T>(workerPath: string, workerData: { dbPath: string; lease?: string; scan?: boolean }): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, {
      workerData,
      env: { ...process.env, T3MEMORY_PARENT_BIN: process.argv[1] ?? '' },
    });
    let settled = false;
    worker.once('message', (msg: { ok?: boolean; report?: T; error?: string }) => {
      settled = true;
      if (msg?.ok && msg.report) resolve(msg.report);
      else reject(new Error(msg?.error || 'background worker failed'));
    });
    worker.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    worker.once('exit', (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`background worker exited with code ${code}`));
      }
    });
  });
}
