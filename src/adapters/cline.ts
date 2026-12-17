import fs from 'node:fs';
import path from 'node:path';
import type { T3MemoryDatabase } from '../db/database.js';
import { cleanAssistantMessage, cleanUserMessage, parseTimestampMs } from '../shared/text.js';
import type { AgentSource, ImportedConversation, ImportedMessage } from '../shared/types.js';
import {
  appDataDir,
  buildImportedConversation,
  emptyResult,
  isUnchanged,
  type AdapterOptions,
  type AdapterSyncResult,
} from './common.js';

const EDITOR_DIRS = ['Code', 'Cursor', 'Windsurf', 'Code - Insiders', 'VSCodium'];

const EXTENSION_IDS: Record<'cline' | 'roo-code', string> = {
  cline: 'saoudrizwan.claude-dev',
  'roo-code': 'rooveterinaryinc.roo-cline',
};

/**
 * Both Cline (`saoudrizwan.claude-dev`) and Roo Code (`rooveterinaryinc.roo-cline`) store task
 * conversations under `<appData>/<Editor>/User/globalStorage/<extId>/tasks/<taskId>/api_conversation_history.json`.
 */
export function syncClineFamily(
  db: T3MemoryDatabase,
  source: 'cline' | 'roo-code',
  opts?: AdapterOptions & { taskRoots?: string[] },
): AdapterSyncResult {
  const result = emptyResult();
  const extId = EXTENSION_IDS[source];
  const roots =
    opts?.taskRoots ??
    EDITOR_DIRS.map((editor) => path.join(appDataDir(), editor, 'User', 'globalStorage', extId, 'tasks'));

  const batch: ImportedConversation[] = [];
  const seen = new Set<string>();

  for (const tasksRoot of roots) {
    if (!fs.existsSync(tasksRoot)) continue;
    for (const taskId of safeReaddir(tasksRoot)) {
      if (seen.has(taskId)) continue;
      const taskDir = path.join(tasksRoot, taskId);
      const historyPath = path.join(taskDir, 'api_conversation_history.json');
      if (!fs.existsSync(historyPath)) continue;

      try {
        const st = fs.statSync(historyPath);
        const id = `${source}:${taskId}`;
        if (isUnchanged(db, id, st.mtimeMs, opts?.force)) {
          seen.add(taskId);
          result.skipped++;
          continue;
        }
        result.discovered++;
        const raw = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
        if (!Array.isArray(raw)) {
          result.skipped++;
          continue;
        }
        const messages = parseAnthropicStyleMessages(raw, taskId, st.mtimeMs);
        if (messages.length === 0) {
          result.skipped++;
          continue;
        }
        const meta = readTaskMeta(taskDir);
        seen.add(taskId);
        batch.push(
          buildImportedConversation({
            source: source as AgentSource,
            externalId: taskId,
            messages,
            workspace: meta.workspace,
            extraFiles: meta.files,
            createdAt: meta.createdAt || parseTaskIdTimestamp(taskId) || st.birthtimeMs || st.mtimeMs,
            updatedAt: st.mtimeMs,
            sourcePath: historyPath,
            sourceMtimeMs: st.mtimeMs,
          }),
        );
      } catch (err) {
        result.errors.push(`${source} ${taskId}: ${(err as Error).message}`);
      }
    }
  }

  if (batch.length > 0) result.imported += db.upsertConversations(batch);
  return result;
}

function parseAnthropicStyleMessages(raw: unknown[], taskId: string, fallbackMs: number): ImportedMessage[] {
  const baseTs = parseTaskIdTimestamp(taskId) || fallbackMs;
  const messages: ImportedMessage[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const role = r.role === 'user' ? 'user' : r.role === 'assistant' ? 'assistant' : null;
    if (!role) continue;

    const textParts: string[] = [];
    const tools: string[] = [];
    if (typeof r.content === 'string') {
      textParts.push(r.content);
    } else if (Array.isArray(r.content)) {
      for (const block of r.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') {
          textParts.push(b.text);
        } else if (b.type === 'tool_use' && typeof b.name === 'string') {
          tools.push(b.name);
        }
      }
    }
    const rawText = stripClineEnvelope(textParts.join('\n'));
    const cleaned = role === 'user' ? cleanUserMessage(rawText) : cleanAssistantMessage(rawText);
    if (!cleaned) continue;
    messages.push({
      ordinal: messages.length,
      role,
      content: cleaned,
      createdAt: parseTimestampMs(r.ts ?? r.timestamp) || baseTs + i * 1000,
      toolSummary: tools.length ? tools.slice(-8).join('; ') : null,
    });
  }
  return messages;
}

function stripClineEnvelope(text: string): string {
  // Cline wraps user prompts in <task>...</task> alongside <environment_details>...</environment_details>.
  let out = text.replace(/<environment_details>[\s\S]*?<\/environment_details>/gi, '').trim();
  const taskMatch = out.match(/<task>([\s\S]*?)<\/task>/i);
  if (taskMatch && taskMatch[1].trim()) {
    out = taskMatch[1].trim();
  }
  return out;
}

function readTaskMeta(taskDir: string): { workspace: string | null; files: string[]; createdAt: number } {
  const files: string[] = [];
  let workspace: string | null = null;
  let createdAt = 0;
  try {
    const metaPath = path.join(taskDir, 'task_metadata.json');
    if (fs.existsSync(metaPath)) {
      const m = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
      if (typeof m.workspace === 'string') workspace = m.workspace;
      if (Array.isArray(m.files_in_context)) {
        for (const f of m.files_in_context) {
          if (f && typeof f === 'object' && typeof (f as { path?: unknown }).path === 'string') {
            files.push((f as { path: string }).path);
          }
        }
      }
    }
  } catch {
    // optional metadata
  }
  try {
    const uiPath = path.join(taskDir, 'ui_messages.json');
    if (fs.existsSync(uiPath)) {
      const ui = JSON.parse(fs.readFileSync(uiPath, 'utf8')) as Array<{ ts?: number }>;
      if (Array.isArray(ui) && ui[0]?.ts) createdAt = parseTimestampMs(ui[0].ts);
    }
  } catch {
    // optional ui messages
  }
  return { workspace, files, createdAt };
}

function parseTaskIdTimestamp(taskId: string): number {
  return /^\d{13}$/.test(taskId) ? Number(taskId) : 0;
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
