import crypto from 'node:crypto';
import fs from 'node:fs';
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
 * Gemini CLI keeps per-project state in ~/.gemini/tmp/<sha256(projectRoot)>/:
 *   chats/session-*.json  full recorded sessions {sessionId, startTime, lastUpdated, messages:[{type:'user'|'gemini', content, toolCalls?, model?}]}
 *   logs.json             user prompts only [{sessionId, type:'user', message, timestamp}] (older versions)
 * The project root is only stored as a hash, so it is recovered by hashing workspaces seen elsewhere.
 */
export function syncGeminiCliDir(db: T3MemoryDatabase, geminiDir: string, opts?: AdapterOptions): AdapterSyncResult {
  const result = emptyResult();
  const tmpDir = path.join(geminiDir, 'tmp');
  if (!fs.existsSync(tmpDir)) return result;

  const hashToWorkspace = buildWorkspaceHashIndex(db);
  const batch: ImportedConversation[] = [];

  for (const entry of safeReaddir(tmpDir)) {
    const projDir = path.join(tmpDir, entry);
    if (!isDir(projDir)) continue;
    const workspace = readProjectRoot(projDir) ?? hashToWorkspace.get(entry.toLowerCase()) ?? null;
    const seenSessions = new Set<string>();

    for (const file of safeReaddir(path.join(projDir, 'chats')).filter((f) => f.endsWith('.json'))) {
      const full = path.join(projDir, 'chats', file);
      try {
        const st = fs.statSync(full);
        const raw = JSON.parse(fs.readFileSync(full, 'utf8')) as Record<string, unknown>;
        const sessionId = String(raw.sessionId || path.basename(file, '.json'));
        seenSessions.add(sessionId);
        const id = `gemini-cli:${sessionId}`;
        if (isUnchanged(db, id, st.mtimeMs, opts?.force)) {
          result.skipped++;
          continue;
        }
        result.discovered++;
        const { messages, model } = parseSessionMessages(raw.messages);
        if (messages.length === 0) {
          result.skipped++;
          continue;
        }
        batch.push(
          buildImportedConversation({
            source: 'gemini-cli',
            externalId: sessionId,
            messages,
            workspace,
            model,
            createdAt: parseTimestampMs(raw.startTime),
            updatedAt: parseTimestampMs(raw.lastUpdated),
            sourcePath: full,
            sourceMtimeMs: st.mtimeMs,
          }),
        );
      } catch (err) {
        result.errors.push(`gemini-cli ${file}: ${(err as Error).message}`);
      }
    }

    // Older CLI versions only log user prompts; import sessions that have no recorded chat file.
    const logsPath = path.join(projDir, 'logs.json');
    if (fs.existsSync(logsPath)) {
      try {
        const st = fs.statSync(logsPath);
        const rows = JSON.parse(fs.readFileSync(logsPath, 'utf8')) as Array<Record<string, unknown>>;
        const bySession = new Map<string, ImportedMessage[]>();
        for (const r of Array.isArray(rows) ? rows : []) {
          if (r.type !== 'user' || typeof r.message !== 'string') continue;
          const sid = String(r.sessionId ?? 'unknown');
          if (seenSessions.has(sid)) continue;
          const text = cleanUserMessage(r.message);
          if (!text || text.startsWith('/')) continue; // slash commands are not conversation content
          const list = bySession.get(sid) ?? [];
          list.push({ ordinal: list.length, role: 'user', content: text, createdAt: parseTimestampMs(r.timestamp) });
          bySession.set(sid, list);
        }
        for (const [sid, messages] of bySession) {
          const id = `gemini-cli:${sid}`;
          if (isUnchanged(db, id, st.mtimeMs, opts?.force)) {
            result.skipped++;
            continue;
          }
          result.discovered++;
          batch.push(
            buildImportedConversation({
              source: 'gemini-cli',
              externalId: sid,
              messages,
              workspace,
              sourcePath: logsPath,
              sourceMtimeMs: st.mtimeMs,
              tags: ['gemini-cli', 'prompts-only'],
            }),
          );
        }
      } catch (err) {
        result.errors.push(`gemini-cli logs.json: ${(err as Error).message}`);
      }
    }
  }

  if (batch.length > 0) result.imported += db.upsertConversations(batch);
  return result;
}

function parseSessionMessages(raw: unknown): { messages: ImportedMessage[]; model: string | null } {
  const messages: ImportedMessage[] = [];
  let model: string | null = null;
  let pendingTools: string[] = [];
  for (const m of Array.isArray(raw) ? raw : []) {
    if (!m || typeof m !== 'object') continue;
    const r = m as Record<string, unknown>;
    const ts = parseTimestampMs(r.timestamp);
    if (r.type === 'user') {
      const text = cleanUserMessage(contentToText(r.content));
      if (text) messages.push({ ordinal: messages.length, role: 'user', content: text, createdAt: ts });
    } else if (r.type === 'gemini' || r.type === 'model' || r.type === 'assistant') {
      for (const tc of Array.isArray(r.toolCalls) ? r.toolCalls : []) {
        const name = (tc as Record<string, unknown>)?.name;
        if (typeof name === 'string') pendingTools.push(name);
      }
      if (typeof r.model === 'string') model = r.model;
      const text = cleanAssistantMessage(contentToText(r.content));
      if (!text) continue;
      messages.push({
        ordinal: messages.length,
        role: 'assistant',
        content: text,
        createdAt: ts,
        toolSummary: pendingTools.length ? pendingTools.slice(-8).join('; ') : null,
        model,
      });
      pendingTools = [];
    }
  }
  return { messages, model };
}

function readProjectRoot(projDir: string): string | null {
  for (const f of ['.project_root', 'project_root']) {
    try {
      const v = fs.readFileSync(path.join(projDir, f), 'utf8').trim();
      if (v) return v;
    } catch {
      // not present in this CLI version
    }
  }
  return null;
}

/** sha256 of every workspace path already known from other agents (both slash styles). */
function buildWorkspaceHashIndex(db: T3MemoryDatabase): Map<string, string> {
  const map = new Map<string, string>();
  for (const w of db.listWorkspaces(1000)) {
    const variants = new Set([w.workspace, w.workspace.replace(/\//g, '\\'), w.workspace.charAt(0).toLowerCase() + w.workspace.slice(1)]);
    for (const v of variants) {
      for (const candidate of [v, v.replace(/\//g, '\\').replace(/^([A-Z]):/, (_m, d: string) => `${d.toLowerCase()}:`)]) {
        map.set(crypto.createHash('sha256').update(candidate).digest('hex'), w.workspace);
      }
    }
  }
  return map;
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
