import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { openExternalSqliteReadOnly, T3MemoryDatabase } from '../db/database.js';
import { normalizeWorkspacePath } from '../shared/config.js';
import {
  buildExtractiveSummary,
  cleanAssistantMessage,
  cleanCommandSummary,
  cleanUserMessage,
  deriveTitle,
  extractFilePathsFromText,
  parseTimestampMs,
} from '../shared/text.js';
import type { ImportedConversation, ImportedMessage } from '../shared/types.js';

interface CodexThreadMeta {
  id: string;
  title?: string;
  cwd?: string | null;
  gitBranch?: string | null;
  model?: string | null;
  preview?: string | null;
  createdAt?: number;
  updatedAt?: number;
  rolloutPath?: string | null;
  hostId?: string;
  isSubagent?: boolean;
  sourceKind?: string;
}

export interface AdapterSyncResult {
  discovered: number;
  imported: number;
  skipped: number;
  errors: string[];
}

function statSignature(filePaths: string[]): { mtimeMs: number; sizeBytes: number } {
  let maxMtime = 0;
  let totalSize = 0;
  for (const p of filePaths) {
    for (const candidate of [p, `${p}-wal`]) {
      try {
        const st = fs.statSync(candidate);
        if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
        totalSize += st.size;
      } catch {
        // missing file is fine
      }
    }
  }
  return { mtimeMs: Math.round(maxMtime), sizeBytes: totalSize };
}

export function syncCodexDir(
  db: T3MemoryDatabase,
  codexDir: string,
  opts?: { hostLabel?: string; force?: boolean; includeSubagents?: boolean },
): AdapterSyncResult {
  const result: AdapterSyncResult = { discovered: 0, imported: 0, skipped: 0, errors: [] };
  if (!fs.existsSync(codexDir)) return result;

  const hostLabel = opts?.hostLabel ?? 'local';
  const threadHistoryDb = path.join(codexDir, 'thread_history_1.sqlite');
  const stateDb = path.join(codexDir, 'state_5.sqlite');
  const codexCatalogDb = path.join(codexDir, 'sqlite', 'codex.db');
  const sessionIndexPath = path.join(codexDir, 'session_index.jsonl');
  const sessionsDir = path.join(codexDir, 'sessions');

  const watermarkKey = `codex:${path.resolve(codexDir)}`;
  const sig = statSignature([threadHistoryDb, stateDb, codexCatalogDb, sessionIndexPath]);
  const prevWm = db.getWatermark(watermarkKey);

  // Fast-path check before recursively walking sessions/: compare the exact same signature that gets saved.
  const dirMtime = fastDirMaxMtime(sessionsDir);
  const newestLeafMtime = fastNewestLeafFileMaxMtime(sessionsDir);
  const fastMtime = Math.max(sig.mtimeMs, dirMtime, newestLeafMtime);
  if (
    !opts?.force &&
    prevWm &&
    prevWm.mtimeMs === fastMtime &&
    prevWm.sizeBytes === sig.sizeBytes
  ) {
    return result;
  }

  const rolloutFiles = walkFiles(sessionsDir, (f) => f.endsWith('.jsonl') || f.endsWith('.jsonl.zst'));
  const rolloutByThreadId = new Map<string, string>();
  let latestRolloutMtime = fastMtime;
  for (const f of rolloutFiles) {
    const tid = extractUuidFromFilename(f);
    if (tid) rolloutByThreadId.set(tid, f);
    try {
      const m = Math.round(fs.statSync(f).mtimeMs);
      if (m > latestRolloutMtime) latestRolloutMtime = m;
    } catch {
      // ignore
    }
  }
  const combinedMtime = Math.max(fastMtime, latestRolloutMtime);
  const combinedSize = sig.sizeBytes;

  // 1. Gather metadata from state_5.sqlite, session_index.jsonl, and sqlite/codex.db
  const metaMap = new Map<string, CodexThreadMeta>();
  const subagentIds = new Set<string>();

  if (fs.existsSync(stateDb)) {
    try {
      const { db: sdb, cleanup } = openExternalSqliteReadOnly(stateDb);
      try {
        try {
          const edges = sdb.prepare('SELECT child_thread_id FROM thread_spawn_edges').all() as Array<{
            child_thread_id: string;
          }>;
          for (const e of edges) subagentIds.add(String(e.child_thread_id));
        } catch {
          // optional table
        }

        const rows = sdb
          .prepare(
            `SELECT id, title, cwd, git_branch, model, preview, first_user_message,
                    created_at, updated_at, rollout_path, agent_role
             FROM threads`,
          )
          .all() as Record<string, unknown>[];

        for (const r of rows) {
          const id = String(r.id);
          metaMap.set(id, {
            id,
            title: String(r.title || r.first_user_message || ''),
            cwd: r.cwd ? String(r.cwd) : null,
            gitBranch: r.git_branch ? String(r.git_branch) : null,
            model: r.model ? String(r.model) : null,
            preview: r.preview ? String(r.preview) : null,
            createdAt: parseTimestampMs(r.created_at),
            updatedAt: parseTimestampMs(r.updated_at),
            rolloutPath: r.rollout_path ? String(r.rollout_path) : null,
            hostId: hostLabel,
            isSubagent: subagentIds.has(id) || Boolean(r.agent_role),
          });
        }
      } finally {
        cleanup();
      }
    } catch (err) {
      result.errors.push(`codex state_5.sqlite: ${(err as Error).message}`);
    }
  }

  if (fs.existsSync(sessionIndexPath)) {
    try {
      const lines = fs.readFileSync(sessionIndexPath, 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          const id = String(obj.id || '');
          if (!id) continue;
          const existing = metaMap.get(id) ?? { id, hostId: hostLabel };
          if (!existing.title && obj.thread_name) existing.title = String(obj.thread_name);
          const u = parseTimestampMs(obj.updated_at);
          if (u > (existing.updatedAt ?? 0)) existing.updatedAt = u;
          metaMap.set(id, existing);
        } catch {
          // skip malformed line
        }
      }
    } catch (err) {
      result.errors.push(`codex session_index.jsonl: ${(err as Error).message}`);
    }
  }

  // Catalog metadata (including remote & ChatGPT titles)
  const catalogOnly = new Map<string, CodexThreadMeta>();
  if (fs.existsSync(codexCatalogDb)) {
    try {
      const { db: cdb, cleanup } = openExternalSqliteReadOnly(codexCatalogDb);
      try {
        const rows = cdb
          .prepare(
            `SELECT host_id, thread_id, display_title, cwd, git_branch,
                    source_created_at, source_updated_at, source_kind
             FROM local_thread_catalog`,
          )
          .all() as Record<string, unknown>[];

        for (const r of rows) {
          const id = String(r.thread_id);
          const hId = String(r.host_id || 'local');
          const m: CodexThreadMeta = {
            id,
            title: String(r.display_title || ''),
            cwd: r.cwd ? String(r.cwd) : null,
            gitBranch: r.git_branch ? String(r.git_branch) : null,
            createdAt: parseTimestampMs(r.source_created_at),
            updatedAt: parseTimestampMs(r.source_updated_at),
            hostId: hId === 'local' ? hostLabel : hId,
            sourceKind: r.source_kind ? String(r.source_kind) : undefined,
          };
          if (hId === 'local') {
            const existing = metaMap.get(id);
            if (!existing) {
              metaMap.set(id, m);
            } else {
              if (!existing.title && m.title) existing.title = m.title;
              if (!existing.cwd && m.cwd) existing.cwd = m.cwd;
            }
          } else {
            catalogOnly.set(`${hId}:${id}`, m);
          }
        }
      } finally {
        cleanup();
      }
    } catch (err) {
      result.errors.push(`codex sqlite/codex.db: ${(err as Error).message}`);
    }
  }

  const importedIds = new Set<string>();
  const batch: ImportedConversation[] = [];

  // 2. Read full structured transcripts from thread_history_1.sqlite
  if (fs.existsSync(threadHistoryDb)) {
    try {
      const { db: hdb, cleanup } = openExternalSqliteReadOnly(threadHistoryDb);
      try {
        // One aggregate pass gives each thread's newest item time, so unchanged threads are skipped
        // without fetching or parsing their items (a single new message no longer re-parses everything).
        const threadIds = hdb
          .prepare('SELECT thread_id, MAX(created_at_ms) AS last_ms FROM thread_items GROUP BY thread_id')
          .all() as Array<{ thread_id: string; last_ms: number | null }>;

        const getItems = hdb.prepare(
          `SELECT item_type, item_json, created_at_ms, rollout_ordinal
           FROM thread_items
           WHERE thread_id = ?
             AND item_type IN ('userMessage', 'agentMessage', 'fileChange', 'commandExecution', 'mcpToolCall')
           ORDER BY rollout_ordinal ASC, created_at_ms ASC`,
        );

        for (const { thread_id: threadId, last_ms: lastItemMs } of threadIds) {
          result.discovered++;
          const id = hostLabel === 'local' ? `codex:${threadId}` : `codex:${hostLabel}:${threadId}`;
          const lastItemTs = parseTimestampMs(lastItemMs);
          if (!opts?.force && lastItemTs > 0) {
            const prev = db.getConversationMtime(id);
            if (prev && prev.hasBody && prev.sourceMtimeMs >= lastItemTs) {
              importedIds.add(threadId);
              result.skipped++;
              continue;
            }
          }
          const meta = metaMap.get(threadId);
          const isSubagent = Boolean(meta?.isSubagent || subagentIds.has(threadId));
          if (isSubagent && !opts?.includeSubagents) {
            // Still record as importedId so rollout fallback skips it
            importedIds.add(threadId);
            result.skipped++;
            continue;
          }

          const items = getItems.all(threadId) as Array<{
            item_type: string;
            item_json: string;
            created_at_ms: number;
            rollout_ordinal: number;
          }>;

          const messages: ImportedMessage[] = [];
          const filesSet = new Set<string>();
          const pendingTools: string[] = [];
          let firstTs = meta?.createdAt ?? 0;
          let lastTs = meta?.updatedAt ?? 0;

          for (const item of items) {
            const ts = parseTimestampMs(item.created_at_ms);
            if (ts > 0) {
              if (firstTs === 0 || ts < firstTs) firstTs = ts;
              if (ts > lastTs) lastTs = ts;
            }
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(item.item_json);
            } catch {
              continue;
            }

            if (item.item_type === 'userMessage') {
              const text = cleanUserMessage(extractCodexUserText(parsed));
              if (!text) continue;
              for (const f of extractFilePathsFromText(text)) filesSet.add(f);
              messages.push({
                ordinal: messages.length,
                role: 'user',
                content: text,
                createdAt: ts,
              });
            } else if (item.item_type === 'agentMessage') {
              const text = cleanAssistantMessage(extractCodexAgentText(parsed));
              if (!text) continue;
              for (const f of extractFilePathsFromText(text)) filesSet.add(f);
              messages.push({
                ordinal: messages.length,
                role: 'assistant',
                content: text,
                createdAt: ts,
                toolSummary: pendingTools.length > 0 ? pendingTools.slice(-8).join('; ') : null,
                model: meta?.model ?? null,
              });
              pendingTools.length = 0;
            } else if (item.item_type === 'fileChange') {
              const changes = extractCodexFileChanges(parsed);
              for (const f of changes) {
                filesSet.add(f);
                pendingTools.push(`edit ${path.basename(f)}`);
              }
            } else if (item.item_type === 'commandExecution') {
              const rawCmd = typeof parsed.command === 'string' ? parsed.command.trim() : '';
              const cmd = cleanCommandSummary(rawCmd);
              if (cmd) pendingTools.push(`cmd: ${cmd}`);
            } else if (item.item_type === 'mcpToolCall') {
              const srv = String(parsed.server || '');
              const tl = String(parsed.tool || '');
              if (tl && tl !== 'update_running_summary') {
                pendingTools.push(`mcp:${srv ? `${srv}.` : ''}${tl}`);
              }
            }
          }

          importedIds.add(threadId);
          if (messages.length === 0) {
            result.skipped++;
            continue;
          }

          const existing = db.getConversationMtime(id);
          const convMtime = Math.max(lastTs, combinedMtime);
          if (!opts?.force && existing && existing.hasBody && existing.messageCount === messages.length && existing.sourceMtimeMs >= lastTs) {
            result.skipped++;
            continue;
          }

          let cwd = meta?.cwd ?? null;
          let model = meta?.model ?? null;
          const rolloutPath = meta?.rolloutPath || rolloutByThreadId.get(threadId) || null;
          if (!cwd && rolloutPath && fs.existsSync(rolloutPath)) {
            const headerMeta = readCodexRolloutHeaderMeta(rolloutPath);
            if (headerMeta.cwd) cwd = headerMeta.cwd;
            if (!model && headerMeta.model) model = headerMeta.model;
          }

          const filesTouched = Array.from(filesSet).slice(0, 40);
          const title = deriveTitle(meta?.title, messages, `Codex session ${threadId.slice(0, 8)}`);
          const summary = buildExtractiveSummary(messages, filesTouched, meta?.preview, title);

          batch.push({
            id,
            source: 'codex',
            externalId: threadId,
            hostId: hostLabel,
            title,
            summary,
            workspace: normalizeWorkspacePath(cwd),
            gitBranch: meta?.gitBranch ?? null,
            model,
            filesTouched,
            tags: ['codex', hostLabel === 'local' ? 'local' : `host:${hostLabel}`],
            hasBody: true,
            isSubagent,
            createdAt: firstTs,
            updatedAt: lastTs || firstTs,
            sourcePath: rolloutPath || threadHistoryDb,
            sourceMtimeMs: convMtime,
            messages,
          });
        }
      } finally {
        cleanup();
      }
    } catch (err) {
      result.errors.push(`codex thread_history_1.sqlite: ${(err as Error).message}`);
    }
  }

  // 3. Fallback: parse any rollout .jsonl / .jsonl.zst files NOT already in thread_history_1.sqlite
  for (const filePath of rolloutFiles) {
    const threadId = extractUuidFromFilename(filePath);
    if (threadId && importedIds.has(threadId)) continue;

    try {
      const st = fs.statSync(filePath);
      const extId = threadId || path.basename(filePath);
      const id = hostLabel === 'local' ? `codex:${extId}` : `codex:${hostLabel}:${extId}`;
      const existing = db.getConversationMtime(id);
      if (!opts?.force && existing && existing.hasBody && existing.sourceMtimeMs >= Math.round(st.mtimeMs)) {
        result.skipped++;
        continue;
      }

      result.discovered++;
      const conv = parseCodexRolloutFile(filePath, extId, hostLabel, Math.round(st.mtimeMs), metaMap.get(extId));
      if (conv && (!conv.isSubagent || opts?.includeSubagents)) {
        batch.push(conv);
      } else {
        result.skipped++;
      }
    } catch (err) {
      result.errors.push(`codex rollout ${path.basename(filePath)}: ${(err as Error).message}`);
    }
  }

  // 4. Add remote / ChatGPT catalog-only entries (so users can see titles/hosts when requested)
  for (const meta of catalogOnly.values()) {
    const isChatGpt = meta.sourceKind === 'chatgpt' || (meta.hostId ?? '').startsWith('chatgpt:');
    const source = isChatGpt ? 'chatgpt' : 'codex';
    const id = `${source}:catalog:${meta.id}`;
    // Don't overwrite if user actually imported the full body via ChatGPT export or remote sync!
    const fullBodyId = `${source}:${meta.id}`;
    const existingFull = db.getConversationMtime(fullBodyId);
    if (existingFull?.hasBody || db.hasBodyForExternalId(source, meta.id)) {
      // Full transcript imported (locally, from a remote host, or a ChatGPT export): drop the placeholder.
      if (db.getConversationMtime(id)) db.deleteConversation(id);
      continue;
    }

    const existingCat = db.getConversationMtime(id);
    if (!opts?.force && existingCat && existingCat.sourceMtimeMs >= (meta.updatedAt ?? 0)) {
      continue;
    }

    batch.push({
      id,
      source,
      externalId: meta.id,
      hostId: meta.hostId ?? 'remote',
      title: meta.title || `${source} thread ${meta.id.slice(0, 8)}`,
      summary: `[Catalog title only — full transcript lives on ${meta.hostId ?? 'remote host'}]`,
      workspace: normalizeWorkspacePath(meta.cwd),
      gitBranch: meta.gitBranch ?? null,
      model: null,
      filesTouched: [],
      tags: ['catalog-only', meta.hostId ?? 'remote'],
      hasBody: false,
      isSubagent: false,
      createdAt: meta.createdAt ?? 0,
      updatedAt: meta.updatedAt ?? meta.createdAt ?? 0,
      sourcePath: codexCatalogDb,
      sourceMtimeMs: meta.updatedAt ?? combinedMtime,
      messages: [],
    });
  }

  if (batch.length > 0) {
    result.imported += db.upsertConversations(batch);
  }
  db.setWatermark(watermarkKey, combinedMtime, combinedSize);
  return result;
}

function parseCodexRolloutFile(
  filePath: string,
  extId: string,
  hostLabel: string,
  mtimeMs: number,
  meta?: CodexThreadMeta,
): ImportedConversation | null {
  const rawBuf = fs.readFileSync(filePath);
  const textContent = filePath.endsWith('.zst')
    ? zlib.zstdDecompressSync(rawBuf).toString('utf8')
    : rawBuf.toString('utf8');

  let cwd: string | null = meta?.cwd ?? null;
  let model: string | null = meta?.model ?? null;
  let firstTs = meta?.createdAt ?? 0;
  let lastTs = meta?.updatedAt ?? 0;
  const messages: ImportedMessage[] = [];
  const filesSet = new Set<string>();

  for (const line of textContent.split('\n')) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = parseTimestampMs(obj.timestamp);
    if (ts > 0) {
      if (firstTs === 0 || ts < firstTs) firstTs = ts;
      if (ts > lastTs) lastTs = ts;
    }

    const type = obj.type;
    const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : {}) as Record<string, unknown>;

    if (type === 'session_meta') {
      if (!cwd && typeof payload.cwd === 'string') cwd = payload.cwd;
      if (!model && typeof payload.model === 'string') model = payload.model;
    } else if (type === 'turn_context') {
      if (!cwd && typeof payload.cwd === 'string') cwd = payload.cwd;
      if (!model && typeof payload.model === 'string') model = payload.model;
    } else if (type === 'response_item' && payload.type === 'message') {
      const role = payload.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const content = extractContentBlocks(payload.content);
      const cleaned = role === 'user' ? cleanUserMessage(content) : cleanAssistantMessage(content);
      if (!cleaned) continue;
      for (const f of extractFilePathsFromText(cleaned)) filesSet.add(f);
      messages.push({
        ordinal: messages.length,
        role,
        content: cleaned,
        createdAt: ts || lastTs,
        model: role === 'assistant' ? model : null,
      });
    }
  }

  if (messages.length === 0) return null;
  const filesTouched = Array.from(filesSet).slice(0, 40);
  const title = deriveTitle(meta?.title, messages, `Codex session ${extId.slice(0, 8)}`);
  const summary = buildExtractiveSummary(messages, filesTouched, meta?.preview, title);

  return {
    id: hostLabel === 'local' ? `codex:${extId}` : `codex:${hostLabel}:${extId}`,
    source: 'codex',
    externalId: extId,
    hostId: hostLabel,
    title,
    summary,
    workspace: normalizeWorkspacePath(cwd),
    gitBranch: meta?.gitBranch ?? null,
    model,
    filesTouched,
    tags: ['codex', 'rollout', hostLabel === 'local' ? 'local' : `host:${hostLabel}`],
    hasBody: true,
    isSubagent: Boolean(meta?.isSubagent),
    createdAt: firstTs || mtimeMs,
    updatedAt: lastTs || mtimeMs,
    sourcePath: filePath,
    sourceMtimeMs: mtimeMs,
    messages,
  };
}

function extractCodexUserText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string') return item.text;
  return extractContentBlocks(item.content);
}

function extractCodexAgentText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string') return item.text;
  return extractContentBlocks(item.content);
}

function extractContentBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block && typeof block === 'object') {
      const b = block as Record<string, unknown>;
      if (typeof b.text === 'string' && b.type !== 'thinking') {
        parts.push(b.text);
      }
    }
  }
  return parts.join('\n').trim();
}

function extractCodexFileChanges(item: Record<string, unknown>): string[] {
  const paths: string[] = [];
  if (typeof item.path === 'string') paths.push(item.path.replace(/\\/g, '/'));
  if (Array.isArray(item.changes)) {
    for (const c of item.changes) {
      if (c && typeof c === 'object' && typeof (c as Record<string, unknown>).path === 'string') {
        paths.push(String((c as Record<string, unknown>).path).replace(/\\/g, '/'));
      }
    }
  }
  return paths;
}

function extractUuidFromFilename(filePath: string): string | null {
  // Forked/continued Codex rollouts include `<parentUuid>_<childUuid>.jsonl`; the thread's own ID is the LAST UUID.
  const matches = path.basename(filePath).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
  return matches && matches.length > 0 ? matches[matches.length - 1] : null;
}

function fastDirMaxMtime(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let maxMtime = 0;
  const stack: Array<{ p: string; depth: number }> = [{ p: dir, depth: 0 }];
  while (stack.length > 0) {
    const { p, depth } = stack.pop()!;
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      if (depth < 4) {
        for (const e of fs.readdirSync(p, { withFileTypes: true })) {
          if (e.isDirectory()) stack.push({ p: path.join(p, e.name), depth: depth + 1 });
        }
      }
    } catch {
      // ignore
    }
  }
  return Math.round(maxMtime);
}

/**
 * Recover cwd/model from the first `session_meta` or `turn_context` line of a Codex rollout
 * without parsing the whole conversation.
 */
function readCodexRolloutHeaderMeta(filePath: string): { cwd: string | null; model: string | null } {
  let cwd: string | null = null;
  let model: string | null = null;
  try {
    let headText: string;
    if (filePath.endsWith('.zst')) {
      const rawBuf = fs.readFileSync(filePath);
      headText = zlib.zstdDecompressSync(rawBuf).subarray(0, 32768).toString('utf8');
    } else {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(32768);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        headText = buf.subarray(0, n).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    }
    const lines = headText.split('\n').slice(0, 12);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        const p = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};
        if (!cwd && typeof p.cwd === 'string') cwd = p.cwd;
        if (!model && typeof p.model === 'string') model = p.model;
        if (cwd && model) break;
      } catch {
        // partial last line in 32KB chunk is fine
      }
    }
  } catch {
    // ignore
  }
  return { cwd, model };
}

function fastNewestLeafFileMaxMtime(sessionsDir: string): number {
  let cur = sessionsDir;
  for (let depth = 0; depth < 3; depth++) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return 0;
    }
    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    if (dirs.length === 0) break;
    cur = path.join(cur, dirs[dirs.length - 1]);
  }
  let maxMtime = 0;
  try {
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      if (!e.isFile()) continue;
      if (!e.name.endsWith('.jsonl') && !e.name.endsWith('.jsonl.zst')) continue;
      try {
        const m = Math.round(fs.statSync(path.join(cur, e.name)).mtimeMs);
        if (m > maxMtime) maxMtime = m;
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return maxMtime;
}

export function walkFiles(dir: string, predicate: (filePath: string) => boolean): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile() && predicate(full)) {
        out.push(full);
      }
    }
  }
  return out;
}
