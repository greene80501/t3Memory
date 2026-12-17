import fs from 'node:fs';
import path from 'node:path';
import { openExternalSqliteReadOnly, type T3MemoryDatabase } from '../db/database.js';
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
import type { AdapterSyncResult } from './codex.js';

interface AntigravitySummaryMeta {
  title: string;
  preview: string;
  workspace: string | null;
  isSubagent: boolean;
  updatedAt: number;
}

export function discoverAntigravityRoots(t3Dir: string, geminiDir: string): string[] {
  const roots: string[] = [];
  const candidates = [
    path.join(geminiDir, 'antigravity-cli'),
    path.join(geminiDir, 'antigravity'),
  ];

  // Discover all T3 Code Antigravity provider instances
  const t3AgRoot = path.join(t3Dir, 'userdata', 'providers', 'antigravity');
  if (fs.existsSync(t3AgRoot)) {
    try {
      for (const entry of fs.readdirSync(t3AgRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const acpDir = path.join(t3AgRoot, entry.name, 'antigravity-acp');
          if (fs.existsSync(acpDir)) candidates.push(acpDir);
        }
      }
    } catch {
      // ignore
    }
  }

  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'brain'))) {
      roots.push(c);
    }
  }
  return roots;
}

export function syncAntigravityRoots(
  db: T3MemoryDatabase,
  roots: string[],
  opts?: { force?: boolean; includeSubagents?: boolean },
): AdapterSyncResult {
  const result: AdapterSyncResult = { discovered: 0, imported: 0, skipped: 0, errors: [] };
  const batch: ImportedConversation[] = [];

  // Fetch existing t3code threads so T3-hosted Antigravity transcripts can be marked as mirrors
  const t3Threads = db.listConversations({ source: 't3code', limit: 100 });

  for (const rootDir of roots) {
    const isT3Hosted = /[\\/]userdata[\\/]providers[\\/]antigravity[\\/]/i.test(rootDir);
    // Load conversation_summaries.db if available
    const metaMap = new Map<string, AntigravitySummaryMeta>();
    const sumDbPath = path.join(rootDir, 'conversation_summaries.db');
    if (fs.existsSync(sumDbPath)) {
      try {
        const { db: sdb, cleanup } = openExternalSqliteReadOnly(sumDbPath);
        try {
          const rows = sdb
            .prepare(
              `SELECT conversation_id, title, preview, workspace_uris,
                      parent_conversation_id, nesting_depth, last_modified_time
               FROM conversation_summaries`,
            )
            .all() as Record<string, unknown>[];

          for (const r of rows) {
            const cid = String(r.conversation_id);
            let ws: string | null = null;
            if (typeof r.workspace_uris === 'string' && r.workspace_uris.trim()) {
              try {
                const uris = JSON.parse(r.workspace_uris);
                if (Array.isArray(uris) && typeof uris[0] === 'string') {
                  ws = normalizeWorkspacePath(uris[0]);
                }
              } catch {
                ws = normalizeWorkspacePath(r.workspace_uris);
              }
            }
            metaMap.set(cid, {
              title: String(r.title || ''),
              preview: String(r.preview || ''),
              workspace: ws,
              isSubagent: Boolean(r.parent_conversation_id) || Number(r.nesting_depth ?? 0) > 0,
              updatedAt: parseTimestampMs(r.last_modified_time),
            });
          }
        } finally {
          cleanup();
        }
      } catch (err) {
        result.errors.push(`antigravity summaries.db: ${(err as Error).message}`);
      }
    }

    const brainDir = path.join(rootDir, 'brain');
    let convDirs: fs.Dirent[];
    try {
      convDirs = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of convDirs) {
      if (!entry.isDirectory()) continue;
      const convId = entry.name;
      const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
      const fullPath = path.join(logsDir, 'transcript_full.jsonl');
      const compactPath = path.join(logsDir, 'transcript.jsonl');
      const transcriptPath = fs.existsSync(fullPath) ? fullPath : fs.existsSync(compactPath) ? compactPath : null;
      if (!transcriptPath) continue;

      let st: fs.Stats;
      try {
        st = fs.statSync(transcriptPath);
      } catch {
        continue;
      }

      const meta = metaMap.get(convId);
      if (meta?.isSubagent && !opts?.includeSubagents) {
        result.skipped++;
        continue;
      }

      const id = `antigravity:${convId}`;
      const mtimeMs = Math.round(st.mtimeMs);
      const existing = db.getConversationMtime(id);
      if (!opts?.force && existing && existing.hasBody && existing.sourceMtimeMs >= mtimeMs) {
        result.skipped++;
        continue;
      }

      result.discovered++;
      try {
        const conv = parseAntigravityTranscript(transcriptPath, convId, mtimeMs, meta);
        if (conv) {
          if (isT3Hosted) {
            const matchedT3 = t3Threads.find(
              (t) =>
                (t.workspace && conv.workspace && t.workspace.toLowerCase() === conv.workspace.toLowerCase()) ||
                (Math.abs(t.updatedAt - conv.updatedAt) < 120_000 && Math.abs(t.messageCount - conv.messages.length) <= 3),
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
        result.errors.push(`antigravity ${convId}: ${(err as Error).message}`);
      }
    }
  }

  if (batch.length > 0) {
    result.imported += db.upsertConversations(batch);
  }
  return result;
}

function parseAntigravityTranscript(
  filePath: string,
  convId: string,
  mtimeMs: number,
  meta?: AntigravitySummaryMeta,
): ImportedConversation | null {
  const messages: ImportedMessage[] = [];
  const filesSet = new Set<string>();
  const pendingTools: string[] = [];
  let model: string | null = null;
  let firstTs = 0;
  let lastTs = 0;

  forEachJsonlLine(filePath, (line) => {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }

    const type = String(obj.type || '');
    const ts = parseTimestampMs(obj.created_at);
    if (ts > 0) {
      if (firstTs === 0 || ts < firstTs) firstTs = ts;
      if (ts > lastTs) lastTs = ts;
    }

    if (type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
      const text = cleanUserMessage(String(obj.content || ''));
      if (!text) return;
      for (const f of extractFilePathsFromText(text)) filesSet.add(f);
      messages.push({
        ordinal: messages.length,
        role: 'user',
        content: text,
        createdAt: ts || lastTs,
      });
    } else if (type === 'PLANNER_RESPONSE') {
      if (!model && typeof obj.model === 'string') model = obj.model;
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          if (tc && typeof tc === 'object') {
            const name = String((tc as Record<string, unknown>).name || '');
            if (name) pendingTools.push(name);
          }
        }
      }
      const rawResp = typeof obj.content === 'string' ? obj.content : typeof obj.response === 'string' ? obj.response : '';
      const text = cleanAssistantMessage(rawResp);
      if (!text) return;
      for (const f of extractFilePathsFromText(text)) filesSet.add(f);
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
  });

  if (messages.length === 0) return null;

  const filesTouched = Array.from(filesSet).slice(0, 40);
  const title = deriveTitle(meta?.title, messages, `Antigravity ${convId.slice(0, 8)}`);
  const summary = buildExtractiveSummary(messages, filesTouched, meta?.preview, title);

  return {
    id: `antigravity:${convId}`,
    source: 'antigravity',
    externalId: convId,
    hostId: 'local',
    title,
    summary,
    workspace: meta?.workspace ?? null,
    gitBranch: null,
    model,
    filesTouched,
    tags: ['antigravity', 'local'],
    hasBody: true,
    isSubagent: Boolean(meta?.isSubagent),
    createdAt: firstTs || mtimeMs,
    updatedAt: lastTs || meta?.updatedAt || mtimeMs,
    sourcePath: filePath,
    sourceMtimeMs: mtimeMs,
    messages,
  };
}
