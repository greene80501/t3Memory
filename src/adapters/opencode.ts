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

export function syncOpenCodeDb(
  db: T3MemoryDatabase,
  opencodeDbPath: string,
  opts?: { force?: boolean; includeSubagents?: boolean },
): AdapterSyncResult {
  const result: AdapterSyncResult = { discovered: 0, imported: 0, skipped: 0, errors: [] };
  if (!fs.existsSync(opencodeDbPath)) return result;

  let maxMtime = 0;
  let totalSize = 0;
  for (const p of [opencodeDbPath, `${opencodeDbPath}-wal`]) {
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      totalSize += st.size;
    } catch {
      // ignore
    }
  }
  const wmKey = `opencode:${path.resolve(opencodeDbPath)}`;
  const prevWm = db.getWatermark(wmKey);
  if (!opts?.force && prevWm && prevWm.mtimeMs === Math.round(maxMtime) && prevWm.sizeBytes === totalSize) {
    return result;
  }

  const batch: ImportedConversation[] = [];
  try {
    const { db: odb, cleanup } = openExternalSqliteReadOnly(opencodeDbPath);
    try {
      const sessions = odb
        .prepare(
          `SELECT id, parent_id, directory, title, model, time_created, time_updated
           FROM session`,
        )
        .all() as Record<string, unknown>[];

      const getMsgs = odb.prepare(
        `SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC`,
      );
      const getParts = odb.prepare(
        `SELECT time_created, data FROM part WHERE message_id = ? ORDER BY time_created ASC`,
      );

      for (const s of sessions) {
        const sid = String(s.id);
        const isSubagent = Boolean(s.parent_id);
        if (isSubagent && !opts?.includeSubagents) {
          result.skipped++;
          continue;
        }
        result.discovered++;

        const msgRows = getMsgs.all(sid) as Array<{ id: string; time_created: number; data: string }>;
        const messages: ImportedMessage[] = [];
        const filesSet = new Set<string>();

        for (const m of msgRows) {
          let mData: Record<string, unknown> = {};
          try {
            mData = JSON.parse(m.data);
          } catch {
            continue;
          }
          const role = mData.role === 'user' ? 'user' : mData.role === 'assistant' ? 'assistant' : null;
          if (!role) continue;

          const parts = getParts.all(m.id) as Array<{ time_created: number; data: string }>;
          const textChunks: string[] = [];
          const toolNotes: string[] = [];
          for (const prt of parts) {
            let pData: Record<string, unknown> = {};
            try {
              pData = JSON.parse(prt.data);
            } catch {
              continue;
            }
            if (pData.type === 'text' && typeof pData.text === 'string') {
              textChunks.push(pData.text);
            } else if (pData.type === 'tool' || pData.type === 'tool-invocation') {
              const name = String(pData.tool || pData.toolName || '');
              if (name) toolNotes.push(name);
            }
          }

          const joined = textChunks.join('\n').trim();
          const cleaned = role === 'user' ? cleanUserMessage(joined) : cleanAssistantMessage(joined);
          if (!cleaned) continue;
          for (const f of extractFilePathsFromText(cleaned)) filesSet.add(f);

          messages.push({
            ordinal: messages.length,
            role,
            content: cleaned,
            createdAt: parseTimestampMs(m.time_created),
            toolSummary: toolNotes.length > 0 ? toolNotes.slice(0, 8).join(', ') : null,
          });
        }

        if (messages.length === 0) {
          result.skipped++;
          continue;
        }

        const id = `opencode:${sid}`;
        const updatedAt = parseTimestampMs(s.time_updated);
        const createdAt = parseTimestampMs(s.time_created);
        const existing = db.getConversationMtime(id);
        if (!opts?.force && existing && existing.hasBody && existing.messageCount === messages.length && existing.sourceMtimeMs >= updatedAt) {
          result.skipped++;
          continue;
        }

        let modelStr: string | null = null;
        if (typeof s.model === 'string' && s.model.trim()) {
          try {
            const parsedModel = JSON.parse(s.model);
            modelStr = parsedModel?.id ? String(parsedModel.id) : s.model;
          } catch {
            modelStr = s.model;
          }
        }

        const filesTouched = Array.from(filesSet).slice(0, 40);
        const title = deriveTitle(s.title ? String(s.title) : null, messages, `OpenCode ${sid.slice(0, 8)}`);
        const summary = buildExtractiveSummary(messages, filesTouched, null, title);

        batch.push({
          id,
          source: 'opencode',
          externalId: sid,
          hostId: 'local',
          title,
          summary,
          workspace: normalizeWorkspacePath(s.directory ? String(s.directory) : null),
          gitBranch: null,
          model: modelStr,
          filesTouched,
          tags: ['opencode', 'local'],
          hasBody: true,
          isSubagent,
          createdAt,
          updatedAt: updatedAt || createdAt,
          sourcePath: opencodeDbPath,
          sourceMtimeMs: Math.max(updatedAt, Math.round(maxMtime)),
          messages,
        });
      }
    } finally {
      cleanup();
    }
  } catch (err) {
    result.errors.push(`opencode.db: ${(err as Error).message}`);
  }

  if (batch.length > 0) {
    result.imported += db.upsertConversations(batch);
  }
  db.setWatermark(wmKey, Math.round(maxMtime), totalSize);
  return result;
}
