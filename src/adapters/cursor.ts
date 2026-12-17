import fs from 'node:fs';
import path from 'node:path';
import { openExternalSqliteReadOnly, type T3MemoryDatabase } from '../db/database.js';
import { cleanAssistantMessage, cleanUserMessage, parseTimestampMs } from '../shared/text.js';
import type { ImportedConversation, ImportedMessage } from '../shared/types.js';
import {
  appDataDir,
  buildImportedConversation,
  contentToText,
  emptyResult,
  isUnchanged,
  type AdapterOptions,
  type AdapterSyncResult,
} from './common.js';

/**
 * Cursor stores chats in two SQLite locations under `<appData>/Cursor/User/`:
 *   1. `globalStorage/state.vscdb` (`cursorDiskKV` table with `composerData:<id>` and `bubbleId:<composerId>:<bubbleId>`)
 *   2. `workspaceStorage/<hash>/state.vscdb` (`ItemTable` keys `workbench.panel.aichat.view.aichat.chatdata` & `composer.composerData`,
 *      paired with `workspace.json` for the project folder URI)
 */
export function syncCursorDir(
  db: T3MemoryDatabase,
  cursorUserDir = path.join(appDataDir(), 'Cursor', 'User'),
  opts?: AdapterOptions,
): AdapterSyncResult {
  const result = emptyResult();
  if (!fs.existsSync(cursorUserDir)) return result;

  const batch: ImportedConversation[] = [];
  const seenIds = new Set<string>();

  // 1. Global storage (Cursor 0.43+ composerDiskKV format)
  const globalDbPath = path.join(cursorUserDir, 'globalStorage', 'state.vscdb');
  if (fs.existsSync(globalDbPath)) {
    syncGlobalCursorDb(db, globalDbPath, batch, seenIds, result, opts);
  }

  // 2. Per-workspace storage (legacy aichat tabs + workspace-scoped composers)
  const wsRoot = path.join(cursorUserDir, 'workspaceStorage');
  if (fs.existsSync(wsRoot)) {
    for (const entry of safeReaddir(wsRoot)) {
      const wsDir = path.join(wsRoot, entry);
      const dbPath = path.join(wsDir, 'state.vscdb');
      if (!fs.existsSync(dbPath)) continue;
      const workspace = readWorkspaceJson(path.join(wsDir, 'workspace.json'));
      syncWorkspaceCursorDb(db, dbPath, workspace, batch, seenIds, result, opts);
    }
  }

  if (batch.length > 0) result.imported += db.upsertConversations(batch);
  return result;
}

function syncGlobalCursorDb(
  db: T3MemoryDatabase,
  dbPath: string,
  batch: ImportedConversation[],
  seenIds: Set<string>,
  result: AdapterSyncResult,
  opts?: AdapterOptions,
): void {
  const st = safeStat(dbPath);
  if (!st) return;
  let opened: ReturnType<typeof openExternalSqliteReadOnly> | null = null;
  try {
    opened = openExternalSqliteReadOnly(dbPath);
    const ext = opened.db;
    const hasDiskKv = ext
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cursorDiskKV'")
      .get();
    if (!hasDiskKv) return;

    const composers = ext
      .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'")
      .all() as Array<{ key: string; value: string | Uint8Array | null }>;

    const bubbleStmt = ext.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE ?");

    for (const row of composers) {
      const composerId = row.key.slice('composerData:'.length).trim();
      if (!composerId || seenIds.has(composerId)) continue;
      const parsed = safeJson(row.value);
      if (!parsed || typeof parsed !== 'object') continue;
      const rec = parsed as Record<string, unknown>;
      const updatedAt = parseTimestampMs(rec.lastUpdatedAt ?? rec.updatedAt ?? rec.createdAt) || st.mtimeMs;
      const id = `cursor:${composerId}`;
      if (isUnchanged(db, id, Math.max(st.mtimeMs, updatedAt), opts?.force)) {
        seenIds.add(composerId);
        result.skipped++;
        continue;
      }

      let messages: ImportedMessage[] = [];
      let model: string | null = null;
      if (Array.isArray(rec.conversation) && rec.conversation.length > 0) {
        ({ messages, model } = extractCursorBubbles(rec.conversation));
      } else {
        const bubbleRows = bubbleStmt.all(`bubbleId:${composerId}:%`) as Array<{
          key: string;
          value: string | Uint8Array | null;
        }>;
        const headerOrder = Array.isArray(rec.fullConversationHeadersOnly)
          ? (rec.fullConversationHeadersOnly as Array<{ bubbleId?: string }>)
              .map((h) => h?.bubbleId)
              .filter((x): x is string => typeof x === 'string')
          : [];
        const byId = new Map<string, Record<string, unknown>>();
        for (const b of bubbleRows) {
          const bId = b.key.split(':').slice(2).join(':');
          const bJson = safeJson(b.value);
          if (bJson && typeof bJson === 'object') byId.set(bId, bJson as Record<string, unknown>);
        }
        const ordered: Record<string, unknown>[] =
          headerOrder.length > 0
            ? headerOrder.map((bid) => byId.get(bid)).filter((x): x is Record<string, unknown> => Boolean(x))
            : Array.from(byId.values());
        ({ messages, model } = extractCursorBubbles(ordered));
      }

      if (messages.length === 0) continue;
      result.discovered++;
      seenIds.add(composerId);
      const workspace = typeof rec.workspaceFolder === 'string' ? rec.workspaceFolder : null;
      batch.push(
        buildImportedConversation({
          source: 'cursor',
          externalId: composerId,
          explicitTitle: typeof rec.name === 'string' ? rec.name : typeof rec.title === 'string' ? rec.title : null,
          messages,
          workspace,
          model,
          createdAt: parseTimestampMs(rec.createdAt),
          updatedAt,
          sourcePath: dbPath,
          sourceMtimeMs: Math.max(st.mtimeMs, updatedAt),
        }),
      );
    }
  } catch (err) {
    result.errors.push(`cursor global: ${(err as Error).message}`);
  } finally {
    opened?.cleanup();
  }
}

function syncWorkspaceCursorDb(
  db: T3MemoryDatabase,
  dbPath: string,
  workspace: string | null,
  batch: ImportedConversation[],
  seenIds: Set<string>,
  result: AdapterSyncResult,
  opts?: AdapterOptions,
): void {
  const st = safeStat(dbPath);
  if (!st) return;
  let opened: ReturnType<typeof openExternalSqliteReadOnly> | null = null;
  try {
    opened = openExternalSqliteReadOnly(dbPath);
    const ext = opened.db;
    const hasItem = ext
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ItemTable'")
      .get();
    if (!hasItem) return;

    const rows = ext
      .prepare(
        "SELECT key, value FROM ItemTable WHERE key IN ('workbench.panel.aichat.view.aichat.chatdata', 'composer.composerData')",
      )
      .all() as Array<{ key: string; value: string | Uint8Array | null }>;

    for (const row of rows) {
      const parsed = safeJson(row.value);
      if (!parsed || typeof parsed !== 'object') continue;
      const rec = parsed as Record<string, unknown>;
      const list = Array.isArray(rec.tabs)
        ? rec.tabs
        : Array.isArray(rec.allComposers)
          ? rec.allComposers
          : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const tab = item as Record<string, unknown>;
        const extId = String(tab.tabId ?? tab.composerId ?? tab.id ?? '').trim();
        if (!extId || seenIds.has(extId)) continue;
        const rawMsgs = Array.isArray(tab.bubbles)
          ? tab.bubbles
          : Array.isArray(tab.conversation)
            ? tab.conversation
            : [];
        if (rawMsgs.length === 0) continue;

        const updatedAt = parseTimestampMs(tab.lastSendTime ?? tab.lastUpdatedAt ?? tab.createdAt) || st.mtimeMs;
        const id = `cursor:${extId}`;
        if (isUnchanged(db, id, Math.max(st.mtimeMs, updatedAt), opts?.force)) {
          seenIds.add(extId);
          result.skipped++;
          continue;
        }
        const { messages, model } = extractCursorBubbles(rawMsgs);
        if (messages.length === 0) continue;
        result.discovered++;
        seenIds.add(extId);
        batch.push(
          buildImportedConversation({
            source: 'cursor',
            externalId: extId,
            explicitTitle:
              typeof tab.chatTitle === 'string'
                ? tab.chatTitle
                : typeof tab.name === 'string'
                  ? tab.name
                  : null,
            messages,
            workspace,
            model,
            createdAt: parseTimestampMs(tab.createdAt),
            updatedAt,
            sourcePath: dbPath,
            sourceMtimeMs: Math.max(st.mtimeMs, updatedAt),
          }),
        );
      }
    }
  } catch (err) {
    result.errors.push(`cursor workspace: ${(err as Error).message}`);
  } finally {
    opened?.cleanup();
  }
}

function extractCursorBubbles(raw: unknown[]): { messages: ImportedMessage[]; model: string | null } {
  const messages: ImportedMessage[] = [];
  let model: string | null = null;
  for (const b of raw) {
    if (!b || typeof b !== 'object') continue;
    const r = b as Record<string, unknown>;
    const rawType = r.type;
    const isUser = rawType === 1 || rawType === 'user' || r.role === 'user';
    const isAssistant = rawType === 2 || rawType === 'ai' || rawType === 'assistant' || r.role === 'assistant';
    if (!isUser && !isAssistant) continue;
    const textRaw =
      typeof r.text === 'string'
        ? r.text
        : typeof r.rawText === 'string'
          ? r.rawText
          : contentToText(r.content);
    const cleaned = isUser ? cleanUserMessage(textRaw) : cleanAssistantMessage(textRaw);
    if (!cleaned) continue;
    if (!isUser && typeof r.modelType === 'string') model = r.modelType;
    else if (!isUser && typeof r.model === 'string') model = r.model;
    messages.push({
      ordinal: messages.length,
      role: isUser ? 'user' : 'assistant',
      content: cleaned,
      createdAt: parseTimestampMs(r.createdAt ?? r.timestamp),
      model: isUser ? null : model,
    });
  }
  return { messages, model };
}

function readWorkspaceJson(filePath: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { folder?: string; workspace?: string };
    return raw.folder ?? raw.workspace ?? null;
  } catch {
    return null;
  }
}

function safeJson(val: string | Uint8Array | null): unknown {
  if (val == null) return null;
  try {
    const str = typeof val === 'string' ? val : Buffer.from(val).toString('utf8');
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function safeStat(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}
