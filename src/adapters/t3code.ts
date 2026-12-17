import fs from 'node:fs';
import path from 'node:path';
import { openExternalSqliteReadOnly, type T3MemoryDatabase } from '../db/database.js';
import { normalizeWorkspacePath } from '../shared/config.js';
import {
  buildExtractiveSummary,
  cleanAssistantMessage,
  cleanUserMessage,
  deriveTitle,
  extractFilePathsFromText,
  parseTimestampMs,
} from '../shared/text.js';
import type { ImportedConversation, ImportedMessage } from '../shared/types.js';
import type { AdapterSyncResult } from './codex.js';

export function syncT3Code(
  db: T3MemoryDatabase,
  t3Dir: string,
  opts?: { force?: boolean; includeSubagents?: boolean; hostLabel?: string },
): AdapterSyncResult {
  const result: AdapterSyncResult = { discovered: 0, imported: 0, skipped: 0, errors: [] };
  const hostLabel = opts?.hostLabel ?? 'local';
  const statePath = path.join(t3Dir, 'userdata', 'statev2.sqlite');
  if (!fs.existsSync(statePath)) return result;

  // Watermark on statev2.sqlite + WAL
  let maxMtime = 0;
  let totalSize = 0;
  for (const p of [statePath, `${statePath}-wal`]) {
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      totalSize += st.size;
    } catch {
      // ignore
    }
  }
  const wmKey = `t3code:${path.resolve(statePath)}`;
  const prevWm = db.getWatermark(wmKey);
  if (!opts?.force && prevWm && prevWm.mtimeMs === Math.round(maxMtime) && prevWm.sizeBytes === totalSize) {
    return result;
  }

  const batch: ImportedConversation[] = [];
  try {
    const { db: tdb, cleanup } = openExternalSqliteReadOnly(statePath);
    try {
      // Map projects -> workspace_root
      const projectRoots = new Map<string, string>();
      try {
        const projRows = tdb
          .prepare('SELECT project_id, workspace_root FROM projection_projects')
          .all() as Array<{ project_id: string; workspace_root: string }>;
        for (const p of projRows) {
          projectRoots.set(String(p.project_id), String(p.workspace_root));
        }
      } catch {
        // ignore
      }

      // Identify subagent child threads
      const subagentThreads = new Set<string>();
      try {
        const subRows = tdb
          .prepare('SELECT child_thread_id FROM orchestration_v2_projection_subagents WHERE child_thread_id IS NOT NULL')
          .all() as Array<{ child_thread_id: string }>;
        for (const s of subRows) subagentThreads.add(String(s.child_thread_id));
      } catch {
        // ignore
      }

      const threads = tdb
        .prepare(
          `SELECT thread_id, project_id, title, default_provider, created_at, updated_at, deleted_at, payload_json
           FROM orchestration_v2_projection_threads
           WHERE deleted_at IS NULL`,
        )
        .all() as Record<string, unknown>[];

      const getMsgs = tdb.prepare(
        `SELECT role, created_at, payload_json
         FROM orchestration_v2_projection_messages
         WHERE thread_id = ?
         ORDER BY created_at ASC`,
      );

      for (const th of threads) {
        const threadId = String(th.thread_id);
        const isSubagent = subagentThreads.has(threadId);
        if (isSubagent && !opts?.includeSubagents) {
          result.skipped++;
          continue;
        }

        const id = hostLabel === 'local' ? `t3code:${threadId}` : `t3code:${hostLabel}:${threadId}`;
        const updatedAt = parseTimestampMs(th.updated_at);
        const createdAt = parseTimestampMs(th.created_at);
        const existing = db.getConversationMtime(id);
        // Skip querying messages for unchanged threads (avoids 600ms+ spikes on active T3 WAL)
        if (!opts?.force && existing && existing.hasBody && existing.sourceMtimeMs >= updatedAt && updatedAt > 0) {
          result.skipped++;
          continue;
        }

        result.discovered++;
        let payload: Record<string, unknown> = {};
        try {
          payload = JSON.parse(String(th.payload_json || '{}'));
        } catch {
          // ignore
        }

        const msgRows = getMsgs.all(threadId) as Array<{
          role: string;
          created_at: string;
          payload_json: string;
        }>;

        const messages: ImportedMessage[] = [];
        const filesSet = new Set<string>();
        for (const m of msgRows) {
          const role = m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : null;
          if (!role) continue;
          let mp: Record<string, unknown> = {};
          try {
            mp = JSON.parse(String(m.payload_json || '{}'));
          } catch {
            continue;
          }
          const rawText = typeof mp.text === 'string' ? mp.text : '';
          // Skip internal T3 Code delegated-task status echoes injected into user turns
          if (role === 'user' && rawText.trimStart().startsWith('Delegated task node:')) continue;
          const cleaned = role === 'user' ? cleanUserMessage(rawText) : cleanAssistantMessage(rawText);
          if (!cleaned) continue;
          for (const f of extractFilePathsFromText(cleaned)) filesSet.add(f);
          messages.push({
            ordinal: messages.length,
            role,
            content: cleaned,
            createdAt: parseTimestampMs(m.created_at),
          });
        }

        if (messages.length === 0) {
          result.skipped++;
          continue;
        }

        const worktree = typeof payload.worktreePath === 'string' ? payload.worktreePath : null;
        const projRoot = projectRoots.get(String(th.project_id)) ?? null;
        const branch = typeof payload.branch === 'string' ? payload.branch : null;
        const modelSel = payload.modelSelection as Record<string, unknown> | undefined;
        const model = modelSel && typeof modelSel.model === 'string' ? modelSel.model : String(th.default_provider || '');

        const filesTouched = Array.from(filesSet).slice(0, 40);
        const title = deriveTitle(String(th.title || ''), messages, `T3 thread ${threadId.slice(0, 8)}`);
        const summary = buildExtractiveSummary(messages, filesTouched, null, title);

        batch.push({
          id,
          source: 't3code',
          externalId: threadId,
          hostId: hostLabel,
          title,
          summary,
          workspace: normalizeWorkspacePath(worktree || projRoot),
          gitBranch: branch,
          model: model || null,
          filesTouched,
          tags: ['t3code', `provider:${String(th.default_provider || 'unknown')}`],
          hasBody: true,
          isSubagent,
          createdAt,
          updatedAt: updatedAt || createdAt,
          sourcePath: statePath,
          sourceMtimeMs: updatedAt || Math.round(maxMtime),
          messages,
        });
      }
    } finally {
      cleanup();
    }
  } catch (err) {
    result.errors.push(`t3code statev2.sqlite: ${(err as Error).message}`);
  }

  if (batch.length > 0) {
    result.imported += db.upsertConversations(batch);
  }
  db.setWatermark(wmKey, Math.round(maxMtime), totalSize);
  return result;
}
