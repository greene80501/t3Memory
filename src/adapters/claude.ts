import fs from 'node:fs';
import path from 'node:path';
import type { T3MemoryDatabase } from '../db/database.js';
import { normalizeWorkspacePath } from '../shared/config.js';
import { forEachJsonlLine } from '../shared/stream-jsonl.js';
import {
  buildExtractiveSummary,
  cleanAssistantMessage,
  cleanUserMessage,
  deriveTitle,
  extractFilePathsFromText,
  parseTimestampMs,
} from '../shared/text.js';
import type { ImportedConversation, ImportedMessage } from '../shared/types.js';
import { walkFiles, type AdapterSyncResult } from './codex.js';

export function syncClaudeDir(
  db: T3MemoryDatabase,
  claudeDir: string,
  opts?: { hostLabel?: string; force?: boolean; includeSubagents?: boolean },
): AdapterSyncResult {
  const result: AdapterSyncResult = { discovered: 0, imported: 0, skipped: 0, errors: [] };
  const projectsDir = path.join(claudeDir, 'projects');
  if (!fs.existsSync(projectsDir)) return result;

  const hostLabel = opts?.hostLabel ?? 'local';
  const files = walkFiles(projectsDir, (f) => f.endsWith('.jsonl'));
  const t3Threads = hostLabel === 'local' ? db.listConversations({ source: 't3code', limit: 100 }) : [];
  const batch: ImportedConversation[] = [];

  for (const filePath of files) {
    const isSubagentPath = /[\\/]subagents[\\/]/i.test(filePath);
    if (isSubagentPath && !opts?.includeSubagents) {
      result.skipped++;
      continue;
    }

    let st: fs.Stats;
    try {
      st = fs.statSync(filePath);
    } catch {
      continue;
    }

    const baseId = path.basename(filePath, '.jsonl');
    const id = hostLabel === 'local' ? `claude-code:${baseId}` : `claude-code:${hostLabel}:${baseId}`;
    const mtimeMs = Math.round(st.mtimeMs);
    const existing = db.getConversationMtime(id);
    if (!opts?.force && existing && existing.hasBody && existing.sourceMtimeMs >= mtimeMs) {
      result.skipped++;
      continue;
    }

    result.discovered++;
    try {
      const conv = parseClaudeSessionFile(filePath, baseId, hostLabel, mtimeMs, isSubagentPath);
      if (conv && (!conv.isSubagent || opts?.includeSubagents || existing)) {
        if (hostLabel === 'local' && !conv.isSubagent) {
          const matchedT3 = t3Threads.find(
            (t) =>
              t.workspace &&
              conv.workspace &&
              t.workspace.toLowerCase() === conv.workspace.toLowerCase() &&
              (Math.abs(t.updatedAt - conv.updatedAt) < 180_000 ||
                t.title.toLowerCase() === conv.title.toLowerCase()),
          );
          if (matchedT3) {
            conv.mirrorOf = matchedT3.id;
          }
        }
        batch.push(conv);
      } else {
        result.skipped++;
      }
    } catch (err) {
      result.errors.push(`claude ${baseId}: ${(err as Error).message}`);
    }
  }

  if (batch.length > 0) {
    result.imported += db.upsertConversations(batch);
  }
  return result;
}

function parseClaudeSessionFile(
  filePath: string,
  baseId: string,
  hostLabel: string,
  mtimeMs: number,
  isSubagentPath: boolean,
): ImportedConversation | null {
  let sessionId = baseId;
  let customTitle: string | null = null;
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let model: string | null = null;
  let isSidechain = isSubagentPath;
  let isT3DelegatedSubagent = false;
  let firstTs = 0;
  let lastTs = 0;

  const messages: ImportedMessage[] = [];
  const filesSet = new Set<string>();
  const pendingTools: string[] = [];

  forEachJsonlLine(filePath, (line) => {
    // Fast raw-string pre-filter: skips ~85% of Claude telemetry lines (api-request-blob, data-flow-records, etc.) before JSON.parse()
    if (
      !line.includes('"type":"user"') &&
      !line.includes('"type":"assistant"') &&
      !line.includes('"type":"custom-title"') &&
      !line.includes('"type": "user"') &&
      !line.includes('"type": "assistant"') &&
      !line.includes('"type": "custom-title"')
    ) {
      return;
    }

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }

    const type = String(obj.type || '');
    const ts = parseTimestampMs(obj.timestamp);
    if (ts > 0) {
      if (firstTs === 0 || ts < firstTs) firstTs = ts;
      if (ts > lastTs) lastTs = ts;
    }

    if (typeof obj.sessionId === 'string' && obj.sessionId) sessionId = obj.sessionId;
    if (!cwd && typeof obj.cwd === 'string') cwd = obj.cwd;
    if (!gitBranch && typeof obj.gitBranch === 'string' && obj.gitBranch !== 'HEAD') {
      gitBranch = obj.gitBranch;
    }
    if (obj.isSidechain === true) isSidechain = true;

    if (type === 'custom-title') {
      const t = obj.customTitle || obj.title;
      if (typeof t === 'string' && t.trim()) customTitle = t.trim();
      return;
    }

    if (type === 'user') {
      // Skip Claude Code's injected skill docs, slash command expansions, and tool-triggered meta messages
      if (obj.isMeta === true || Boolean(obj.sourceToolUseID)) return;

      const msg = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as Record<string, unknown>;
      const rawText = extractClaudeText(msg.content, true);
      if (rawText.trimStart().startsWith('Base directory for this skill:')) return;
      if (messages.length === 0 && rawText.trimStart().startsWith('[T3 Code: the agent in T3 thread ')) {
        isT3DelegatedSubagent = true;
      }
      const text = cleanUserMessage(rawText);
      if (!text) return;
      for (const f of extractFilePathsFromText(text)) filesSet.add(f);
      messages.push({
        ordinal: messages.length,
        role: 'user',
        content: text,
        createdAt: ts || lastTs,
      });
    } else if (type === 'assistant') {
      const msg = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as Record<string, unknown>;
      if (!model && typeof msg.model === 'string') model = msg.model;

      // Capture tool_use calls for filesTouched + compact toolSummary
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && typeof block === 'object' && (block as Record<string, unknown>).type === 'tool_use') {
            const b = block as Record<string, unknown>;
            const name = String(b.name || '');
            const inp = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
            const fp = inp.file_path || inp.path || inp.Path;
            if (typeof fp === 'string') {
              const norm = fp.replace(/\\/g, '/');
              filesSet.add(norm);
              pendingTools.push(`${name}(${path.basename(norm)})`);
            } else if (name) {
              pendingTools.push(name);
            }
          }
        }
      }

      const text = cleanAssistantMessage(extractClaudeText(msg.content, false));
      if (!text) return;
      for (const f of extractFilePathsFromText(text)) filesSet.add(f);

      // Coalesce consecutive assistant text chunks from the same streamed turn
      const prev = messages[messages.length - 1];
      if (prev && prev.role === 'assistant' && Math.abs((ts || lastTs) - prev.createdAt) < 15000 && !pendingTools.length) {
        prev.content = `${prev.content}\n\n${text}`;
      } else {
        messages.push({
          ordinal: messages.length,
          role: 'assistant',
          content: text,
          createdAt: ts || lastTs,
          toolSummary: pendingTools.length > 0 ? pendingTools.slice(-8).join(', ') : null,
          model,
        });
        pendingTools.length = 0;
      }
    }
  });

  if (messages.length === 0) return null;

  const filesTouched = Array.from(filesSet).slice(0, 40);
  const title = deriveTitle(customTitle, messages, `Claude Code ${sessionId.slice(0, 8)}`);
  const summary = buildExtractiveSummary(messages, filesTouched, null, title);

  return {
    id: hostLabel === 'local' ? `claude-code:${baseId}` : `claude-code:${hostLabel}:${baseId}`,
    source: 'claude-code',
    externalId: sessionId,
    hostId: hostLabel,
    title,
    summary,
    workspace: normalizeWorkspacePath(cwd),
    gitBranch,
    model,
    filesTouched,
    tags: ['claude-code', hostLabel === 'local' ? 'local' : `host:${hostLabel}`],
    hasBody: true,
    isSubagent: isSidechain || isT3DelegatedSubagent,
    createdAt: firstTs || mtimeMs,
    updatedAt: lastTs || mtimeMs,
    sourcePath: filePath,
    sourceMtimeMs: mtimeMs,
    messages,
  };
}

function extractClaudeText(content: unknown, skipToolResults: boolean): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block && typeof block === 'object') {
      const b = block as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string') {
        parts.push(b.text);
      } else if (skipToolResults && b.type === 'tool_result') {
        // intentionally skip noisy tool output payloads inside user wrapper messages
      }
    }
  }
  return parts.join('\n').trim();
}
