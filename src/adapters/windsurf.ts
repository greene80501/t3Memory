import fs from 'node:fs';
import os from 'node:os';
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
 * Windsurf (Codeium Cascade) stores conversation history in:
 *   1. `~/.codeium/windsurf/cascade/*.json` (exported/plain JSON Cascade trajectories)
 *   2. `<appData>/Windsurf/User/workspaceStorage/<hash>/state.vscdb` (ItemTable keys with cascade/chat JSON)
 */
export function syncWindsurfDir(
  db: T3MemoryDatabase,
  opts?: AdapterOptions & { codeiumDir?: string; windsurfUserDir?: string },
): AdapterSyncResult {
  const result = emptyResult();
  const codeiumDir = opts?.codeiumDir ?? path.join(os.homedir(), '.codeium', 'windsurf');
  const windsurfUserDir = opts?.windsurfUserDir ?? path.join(appDataDir(), 'Windsurf', 'User');
  const batch: ImportedConversation[] = [];
  const seen = new Set<string>();

  // 1. JSON files under ~/.codeium/windsurf/cascade
  const cascadeDir = path.join(codeiumDir, 'cascade');
  if (fs.existsSync(cascadeDir)) {
    for (const file of safeReaddir(cascadeDir).filter((f) => f.endsWith('.json'))) {
      const full = path.join(cascadeDir, file);
      try {
        const st = fs.statSync(full);
        const raw = JSON.parse(fs.readFileSync(full, 'utf8')) as Record<string, unknown>;
        const extId = String(raw.cascadeId ?? raw.id ?? path.basename(file, '.json')).trim();
        if (!extId || seen.has(extId)) continue;
        const id = `windsurf:${extId}`;
        if (isUnchanged(db, id, st.mtimeMs, opts?.force)) {
          seen.add(extId);
          result.skipped++;
          continue;
        }
        result.discovered++;
        const messages = parseCascadeMessages(raw.steps ?? raw.messages ?? raw.trajectory);
        if (messages.length === 0) {
          result.skipped++;
          continue;
        }
        seen.add(extId);
        batch.push(
          buildImportedConversation({
            source: 'windsurf',
            externalId: extId,
            explicitTitle: typeof raw.title === 'string' ? raw.title : typeof raw.summary === 'string' ? raw.summary : null,
            messages,
            workspace: typeof raw.workspace === 'string' ? raw.workspace : typeof raw.workspacePath === 'string' ? raw.workspacePath : null,
            model: typeof raw.model === 'string' ? raw.model : null,
            createdAt: parseTimestampMs(raw.createdAt ?? raw.startTime),
            updatedAt: parseTimestampMs(raw.updatedAt) || st.mtimeMs,
            sourcePath: full,
            sourceMtimeMs: st.mtimeMs,
          }),
        );
      } catch (err) {
        result.errors.push(`windsurf ${file}: ${(err as Error).message}`);
      }
    }
  }

  // 2. Workspace state.vscdb ItemTable entries
  const wsRoot = path.join(windsurfUserDir, 'workspaceStorage');
  if (fs.existsSync(wsRoot)) {
    for (const entry of safeReaddir(wsRoot)) {
      const wsDir = path.join(wsRoot, entry);
      const dbPath = path.join(wsDir, 'state.vscdb');
      if (!fs.existsSync(dbPath)) continue;
      const st = safeStat(dbPath);
      if (!st) continue;
      const workspace = readWorkspaceJson(path.join(wsDir, 'workspace.json'));
      let opened: ReturnType<typeof openExternalSqliteReadOnly> | null = null;
      try {
        opened = openExternalSqliteReadOnly(dbPath);
        const ext = opened.db;
        const hasItem = ext
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ItemTable'")
          .get();
        if (!hasItem) continue;
        const rows = ext
          .prepare("SELECT key, value FROM ItemTable WHERE key LIKE '%cascade%' OR key LIKE '%windsurf%chat%'")
          .all() as Array<{ key: string; value: string | Uint8Array | null }>;
        for (const row of rows) {
          const parsed = safeJson(row.value);
          if (!parsed || typeof parsed !== 'object') continue;
          const items = Array.isArray(parsed)
            ? parsed
            : Array.isArray((parsed as Record<string, unknown>).cascades)
              ? ((parsed as Record<string, unknown>).cascades as unknown[])
              : Array.isArray((parsed as Record<string, unknown>).conversations)
                ? ((parsed as Record<string, unknown>).conversations as unknown[])
                : [parsed];
          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const extId = String(rec.cascadeId ?? rec.id ?? '').trim();
            if (!extId || seen.has(extId)) continue;
            const id = `windsurf:${extId}`;
            if (isUnchanged(db, id, st.mtimeMs, opts?.force)) {
              seen.add(extId);
              result.skipped++;
              continue;
            }
            const messages = parseCascadeMessages(rec.steps ?? rec.messages);
            if (messages.length === 0) continue;
            result.discovered++;
            seen.add(extId);
            batch.push(
              buildImportedConversation({
                source: 'windsurf',
                externalId: extId,
                explicitTitle: typeof rec.title === 'string' ? rec.title : null,
                messages,
                workspace,
                createdAt: parseTimestampMs(rec.createdAt),
                updatedAt: parseTimestampMs(rec.updatedAt) || st.mtimeMs,
                sourcePath: dbPath,
                sourceMtimeMs: st.mtimeMs,
              }),
            );
          }
        }
      } catch (err) {
        result.errors.push(`windsurf state.vscdb: ${(err as Error).message}`);
      } finally {
        opened?.cleanup();
      }
    }
  }

  if (batch.length > 0) result.imported += db.upsertConversations(batch);
  return result;
}

function parseCascadeMessages(raw: unknown): ImportedMessage[] {
  const messages: ImportedMessage[] = [];
  if (!Array.isArray(raw)) return messages;
  for (const step of raw) {
    if (!step || typeof step !== 'object') continue;
    const s = step as Record<string, unknown>;
    const ts = parseTimestampMs(s.timestamp ?? s.createdAt);

    // Format A: Cascade trajectory step { type: 'CORTEX_STEP_TYPE_USER_INPUT' | 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', userInput?, plannerResponse? }
    if (s.userInput && typeof s.userInput === 'object') {
      const ui = s.userInput as Record<string, unknown>;
      const rawText = typeof ui.userResponse === 'string' ? ui.userResponse : contentToText(ui.items ?? ui.text);
      const cleaned = cleanUserMessage(rawText);
      if (cleaned) messages.push({ ordinal: messages.length, role: 'user', content: cleaned, createdAt: ts });
      continue;
    }
    if (s.plannerResponse && typeof s.plannerResponse === 'object') {
      const pr = s.plannerResponse as Record<string, unknown>;
      const rawText = typeof pr.response === 'string' ? pr.response : typeof pr.modifiedResponse === 'string' ? pr.modifiedResponse : '';
      const cleaned = cleanAssistantMessage(rawText);
      if (cleaned) messages.push({ ordinal: messages.length, role: 'assistant', content: cleaned, createdAt: ts });
      continue;
    }

    // Format B: Standard { role: 'user'|'assistant', content }
    const role = s.role === 'user' ? 'user' : s.role === 'assistant' || s.role === 'cascade' ? 'assistant' : null;
    if (!role) continue;
    const rawText = contentToText(s.content ?? s.text);
    const cleaned = role === 'user' ? cleanUserMessage(rawText) : cleanAssistantMessage(rawText);
    if (cleaned) messages.push({ ordinal: messages.length, role, content: cleaned, createdAt: ts });
  }
  return messages;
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
    return JSON.parse(typeof val === 'string' ? val : Buffer.from(val).toString('utf8'));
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
