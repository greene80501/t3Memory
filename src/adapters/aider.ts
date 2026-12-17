import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { T3MemoryDatabase } from '../db/database.js';
import { cleanAssistantMessage, cleanUserMessage, parseTimestampMs } from '../shared/text.js';
import type { ImportedConversation, ImportedMessage } from '../shared/types.js';
import {
  buildImportedConversation,
  emptyResult,
  isUnchanged,
  type AdapterOptions,
  type AdapterSyncResult,
} from './common.js';

const SESSION_HEADER_RE = /^#\s+aider chat started at\s+(.+?)\s*$/i;

/**
 * Aider appends markdown transcripts to `.aider.chat.history.md` in each project root
 * (and optionally `~/.aider.chat.history.md` or paths listed in `AIDER_HISTORY_PATHS`).
 * Each `# aider chat started at YYYY-MM-DD HH:MM:SS` section becomes one conversation.
 */
export function syncAiderHistory(
  db: T3MemoryDatabase,
  opts?: AdapterOptions & { historyFiles?: string[] },
): AdapterSyncResult {
  const result = emptyResult();
  const candidates = new Set<string>();

  if (opts?.historyFiles) {
    for (const f of opts.historyFiles) candidates.add(path.resolve(f));
  } else {
    candidates.add(path.join(os.homedir(), '.aider.chat.history.md'));
    const envPaths = process.env.AIDER_HISTORY_PATHS?.trim();
    if (envPaths) {
      for (const p of envPaths.split(path.delimiter).filter(Boolean)) {
        candidates.add(path.resolve(p));
      }
    }
    for (const w of db.listWorkspaces(500)) {
      candidates.add(path.join(w.workspace, '.aider.chat.history.md'));
    }
  }

  const batch: ImportedConversation[] = [];

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const st = fs.statSync(filePath);
      const raw = fs.readFileSync(filePath, 'utf8');
      const sections = splitAiderSessions(raw, st.mtimeMs);
      const workspace = path.dirname(filePath);

      for (const sec of sections) {
        const externalId = crypto
          .createHash('sha256')
          .update(`${filePath}::${sec.headerKey}`)
          .digest('hex')
          .slice(0, 16);
        const id = `aider:${externalId}`;
        if (isUnchanged(db, id, st.mtimeMs, opts?.force)) {
          result.skipped++;
          continue;
        }
        result.discovered++;
        if (sec.messages.length === 0) {
          result.skipped++;
          continue;
        }
        batch.push(
          buildImportedConversation({
            source: 'aider',
            externalId,
            messages: sec.messages,
            workspace,
            createdAt: sec.startedAt || st.mtimeMs,
            updatedAt: sec.startedAt ? Math.max(sec.startedAt, st.mtimeMs) : st.mtimeMs,
            sourcePath: filePath,
            sourceMtimeMs: st.mtimeMs,
          }),
        );
      }
    } catch (err) {
      result.errors.push(`aider ${filePath}: ${(err as Error).message}`);
    }
  }

  if (batch.length > 0) result.imported += db.upsertConversations(batch);
  return result;
}

interface ParsedAiderSession {
  headerKey: string;
  startedAt: number;
  messages: ImportedMessage[];
}

function splitAiderSessions(raw: string, fallbackMs: number): ParsedAiderSession[] {
  const lines = raw.split(/\r?\n/);
  const sessions: Array<{ headerKey: string; startedAt: number; bodyLines: string[] }> = [];
  let current: { headerKey: string; startedAt: number; bodyLines: string[] } | null = null;

  for (const line of lines) {
    const m = line.match(SESSION_HEADER_RE);
    if (m) {
      if (current) sessions.push(current);
      const dateStr = m[1].trim();
      const parsed = parseTimestampMs(dateStr.replace(' ', 'T')) || fallbackMs;
      current = { headerKey: dateStr, startedAt: parsed, bodyLines: [] };
    } else {
      if (!current) {
        current = { headerKey: 'session-0', startedAt: fallbackMs, bodyLines: [] };
      }
      current.bodyLines.push(line);
    }
  }
  if (current) sessions.push(current);

  return sessions.map((sec) => ({
    headerKey: sec.headerKey,
    startedAt: sec.startedAt,
    messages: parseAiderBody(sec.bodyLines, sec.startedAt),
  }));
}

function parseAiderBody(lines: string[], baseTs: number): ImportedMessage[] {
  const messages: ImportedMessage[] = [];
  let assistantBuf: string[] = [];
  let pendingTools: string[] = [];

  const flushAssistant = () => {
    const joined = cleanAssistantMessage(assistantBuf.join('\n'));
    assistantBuf = [];
    if (joined) {
      messages.push({
        ordinal: messages.length,
        role: 'assistant',
        content: joined,
        createdAt: baseTs + messages.length * 1000,
        toolSummary: pendingTools.length ? pendingTools.slice(-6).join('; ') : null,
      });
      pendingTools = [];
    }
  };

  for (const line of lines) {
    if (line.startsWith('#### ')) {
      flushAssistant();
      const prompt = cleanUserMessage(line.slice(5));
      if (prompt && !prompt.startsWith('/')) {
        messages.push({
          ordinal: messages.length,
          role: 'user',
          content: prompt,
          createdAt: baseTs + messages.length * 1000,
        });
      }
    } else if (line.startsWith('> ')) {
      const note = line.slice(2).trim();
      if (note && /applied edit|commit|tokens|added .* to the chat/i.test(note)) {
        pendingTools.push(note.slice(0, 80));
      }
    } else {
      assistantBuf.push(line);
    }
  }
  flushAssistant();
  return messages;
}
