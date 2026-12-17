import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { T3MemoryDatabase } from '../db/database.js';
import { cleanAssistantMessage, cleanUserMessage, parseTimestampMs } from '../shared/text.js';
import type { ImportedConversation, ImportedMessage } from '../shared/types.js';
import {
  buildImportedConversation,
  contentToText,
  emptyResult,
  isUnchanged,
  type AdapterOptions,
  type AdapterSyncResult,
} from './common.js';

/**
 * Continue.dev stores chat sessions under `~/.continue/sessions/`:
 *   - `sessions.json` index (skipped when iterating session files)
 *   - `<sessionId>.json`: `{ sessionId, title, workspaceDirectory, history: [{ message: { role, content }, contextItems? }] }`
 */
export function syncContinueDir(
  db: T3MemoryDatabase,
  continueDir = path.join(os.homedir(), '.continue'),
  opts?: AdapterOptions,
): AdapterSyncResult {
  const result = emptyResult();
  const sessionsDir = path.join(continueDir, 'sessions');
  if (!fs.existsSync(sessionsDir)) return result;

  const batch: ImportedConversation[] = [];

  for (const file of safeReaddir(sessionsDir).filter((f) => f.endsWith('.json') && f !== 'sessions.json')) {
    const full = path.join(sessionsDir, file);
    try {
      const st = fs.statSync(full);
      const raw = JSON.parse(fs.readFileSync(full, 'utf8')) as Record<string, unknown>;
      const sessionId = String(raw.sessionId ?? path.basename(file, '.json')).trim();
      if (!sessionId) continue;
      const id = `continue:${sessionId}`;
      if (isUnchanged(db, id, st.mtimeMs, opts?.force)) {
        result.skipped++;
        continue;
      }
      result.discovered++;
      const messages = parseContinueHistory(raw.history, st.mtimeMs);
      if (messages.length === 0) {
        result.skipped++;
        continue;
      }
      const createdAt = parseTimestampMs(raw.dateCreated) || st.birthtimeMs || st.mtimeMs;
      batch.push(
        buildImportedConversation({
          source: 'continue',
          externalId: sessionId,
          explicitTitle: typeof raw.title === 'string' ? raw.title : null,
          messages,
          workspace: typeof raw.workspaceDirectory === 'string' ? raw.workspaceDirectory : null,
          createdAt,
          updatedAt: Math.max(createdAt, st.mtimeMs),
          sourcePath: full,
          sourceMtimeMs: st.mtimeMs,
        }),
      );
    } catch (err) {
      result.errors.push(`continue ${file}: ${(err as Error).message}`);
    }
  }

  if (batch.length > 0) result.imported += db.upsertConversations(batch);
  return result;
}

function parseContinueHistory(raw: unknown, fallbackMs: number): ImportedMessage[] {
  const messages: ImportedMessage[] = [];
  if (!Array.isArray(raw)) return messages;
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const msg = (rec.message && typeof rec.message === 'object' ? rec.message : rec) as Record<string, unknown>;
    const role = msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'assistant' : null;
    if (!role) continue;
    const rawText = contentToText(msg.content);
    const cleaned = role === 'user' ? cleanUserMessage(rawText) : cleanAssistantMessage(rawText);
    if (!cleaned) continue;
    messages.push({
      ordinal: messages.length,
      role,
      content: cleaned,
      createdAt: parseTimestampMs(msg.timestamp ?? rec.timestamp) || fallbackMs + i * 1000,
    });
  }
  return messages;
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
