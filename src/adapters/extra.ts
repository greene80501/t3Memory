import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { T3MemoryDatabase } from '../db/database.js';
import {
  buildExtractiveSummary,
  cleanAssistantMessage,
  cleanUserMessage,
  deriveTitle,
  extractFilePathsFromText,
  parseTimestampMs,
} from '../shared/text.js';
import type { ExtraImportSource, ImportedConversation, ImportedMessage } from '../shared/types.js';
import { syncT3Code } from './t3code.js';
import { syncClaudeDir } from './claude.js';
import { syncCodexDir, walkFiles, type AdapterSyncResult } from './codex.js';

export function syncExtraSource(
  db: T3MemoryDatabase,
  src: ExtraImportSource,
  opts?: { force?: boolean; includeSubagents?: boolean },
): AdapterSyncResult {
  if (src.kind === 'codex-dir') {
    return syncCodexDir(db, src.path, {
      hostLabel: src.label || src.id,
      force: opts?.force,
      includeSubagents: opts?.includeSubagents,
    });
  }
  if (src.kind === 'claude-dir') {
    return syncClaudeDir(db, src.path, {
      hostLabel: src.label || src.id,
      force: opts?.force,
      includeSubagents: opts?.includeSubagents,
    });
  }
  if (src.kind === 't3-dir') {
    return syncT3Code(db, src.path, {
      hostLabel: src.label || src.id,
      force: opts?.force,
      includeSubagents: opts?.includeSubagents,
    });
  }
  if (src.kind === 'chatgpt-export') {
    return syncChatGptExport(db, src.path, opts);
  }
  if (src.kind === 'markdown-dir') {
    return syncMarkdownDir(db, src.path, src.label || src.id, opts);
  }
  return { discovered: 0, imported: 0, skipped: 0, errors: [`Unknown extra source kind: ${src.kind}`] };
}

/**
 * Import ChatGPT Data Export (`conversations.json` or directory containing `conversations.json`).
 */
export function syncChatGptExport(
  db: T3MemoryDatabase,
  inputPath: string,
  opts?: { force?: boolean },
): AdapterSyncResult {
  const result: AdapterSyncResult = { discovered: 0, imported: 0, skipped: 0, errors: [] };
  const jsonPath = fs.existsSync(inputPath) && fs.statSync(inputPath).isDirectory()
    ? path.join(inputPath, 'conversations.json')
    : inputPath;

  if (!fs.existsSync(jsonPath)) {
    result.errors.push(`ChatGPT conversations.json not found at ${jsonPath}`);
    return result;
  }

  const st = fs.statSync(jsonPath);
  const wmKey = `chatgpt:${path.resolve(jsonPath)}`;
  const prevWm = db.getWatermark(wmKey);
  if (!opts?.force && prevWm && prevWm.mtimeMs === Math.round(st.mtimeMs) && prevWm.sizeBytes === st.size) {
    return result;
  }

  let rawData: unknown;
  try {
    rawData = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  } catch (err) {
    result.errors.push(`Failed to parse ChatGPT export: ${(err as Error).message}`);
    return result;
  }

  if (!Array.isArray(rawData)) {
    result.errors.push('Expected ChatGPT conversations.json to be a JSON array');
    return result;
  }

  const batch: ImportedConversation[] = [];
  for (const convObj of rawData) {
    if (!convObj || typeof convObj !== 'object') continue;
    const c = convObj as Record<string, unknown>;
    const extId = String(c.id || c.conversation_id || '');
    if (!extId) continue;

    result.discovered++;
    const mapping = (c.mapping && typeof c.mapping === 'object' ? c.mapping : null) as
      | Record<string, Record<string, unknown>>
      | null;
    if (!mapping) {
      result.skipped++;
      continue;
    }

    // Reconstruct active branch from current_node back to root
    const chain: Record<string, unknown>[] = [];
    let cursor = typeof c.current_node === 'string' ? c.current_node : null;
    const visited = new Set<string>();
    while (cursor && mapping[cursor] && !visited.has(cursor)) {
      visited.add(cursor);
      chain.push(mapping[cursor]);
      const parent = mapping[cursor].parent;
      cursor = typeof parent === 'string' ? parent : null;
    }
    chain.reverse();

    // Fallback if current_node was missing: sort all nodes by create_time
    const nodes =
      chain.length > 0
        ? chain
        : Object.values(mapping).sort((a, b) => {
            const ma = (a.message as Record<string, unknown> | null)?.create_time;
            const mb = (b.message as Record<string, unknown> | null)?.create_time;
            return parseTimestampMs(ma) - parseTimestampMs(mb);
          });

    const messages: ImportedMessage[] = [];
    const filesSet = new Set<string>();
    let model: string | null = null;

    for (const node of nodes) {
      const msg = node.message as Record<string, unknown> | null | undefined;
      if (!msg || typeof msg !== 'object') continue;
      const author = (msg.author as Record<string, unknown> | undefined)?.role;
      if (author !== 'user' && author !== 'assistant') continue;
      const contentObj = msg.content as Record<string, unknown> | undefined;
      const parts = Array.isArray(contentObj?.parts) ? contentObj.parts : [];
      const textParts = parts.filter((p): p is string => typeof p === 'string').join('\n').trim();
      const cleaned = author === 'user' ? cleanUserMessage(textParts) : cleanAssistantMessage(textParts);
      if (!cleaned) continue;

      const meta = msg.metadata as Record<string, unknown> | undefined;
      if (!model && typeof meta?.model_slug === 'string') model = meta.model_slug;
      for (const f of extractFilePathsFromText(cleaned)) filesSet.add(f);

      messages.push({
        ordinal: messages.length,
        role: author,
        content: cleaned,
        createdAt: parseTimestampMs(msg.create_time),
        model: author === 'assistant' ? model : null,
      });
    }

    if (messages.length === 0) {
      result.skipped++;
      continue;
    }

    const createdAt = parseTimestampMs(c.create_time);
    const updatedAt = parseTimestampMs(c.update_time) || createdAt;
    const filesTouched = Array.from(filesSet).slice(0, 40);
    const title = deriveTitle(typeof c.title === 'string' ? c.title : null, messages, `ChatGPT ${extId.slice(0, 8)}`);
    const summary = buildExtractiveSummary(messages, filesTouched, null, title);

    batch.push({
      id: `chatgpt:${extId}`,
      source: 'chatgpt',
      externalId: extId,
      hostId: 'chatgpt-export',
      title,
      summary,
      workspace: null,
      gitBranch: null,
      model,
      filesTouched,
      tags: ['chatgpt', 'export'],
      hasBody: true,
      isSubagent: false,
      createdAt,
      updatedAt,
      sourcePath: jsonPath,
      sourceMtimeMs: Math.round(st.mtimeMs),
      messages,
    });
  }

  if (batch.length > 0) {
    result.imported += db.upsertConversations(batch);
  }
  db.setWatermark(wmKey, Math.round(st.mtimeMs), st.size);
  return result;
}

export function syncMarkdownDir(
  db: T3MemoryDatabase,
  dirPath: string,
  label: string,
  opts?: { force?: boolean },
): AdapterSyncResult {
  const result: AdapterSyncResult = { discovered: 0, imported: 0, skipped: 0, errors: [] };
  if (!fs.existsSync(dirPath)) return result;

  const files = walkFiles(dirPath, (f) => /\.(md|markdown|txt)$/i.test(f));
  const batch: ImportedConversation[] = [];

  for (const filePath of files) {
    let st: fs.Stats;
    try {
      st = fs.statSync(filePath);
    } catch {
      continue;
    }
    const rel = path.relative(dirPath, filePath).replace(/\\/g, '/');
    const hash = crypto.createHash('sha1').update(rel).digest('hex').slice(0, 12);
    const id = `custom:${label}:${hash}`;
    const mtimeMs = Math.round(st.mtimeMs);
    const existing = db.getConversationMtime(id);
    if (!opts?.force && existing && existing.sourceMtimeMs >= mtimeMs) {
      result.skipped++;
      continue;
    }

    result.discovered++;
    try {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (!content) {
        result.skipped++;
        continue;
      }
      const firstHeading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
      const title = firstHeading || path.basename(filePath, path.extname(filePath));
      const messages: ImportedMessage[] = [
        {
          ordinal: 0,
          role: 'assistant',
          content,
          createdAt: mtimeMs,
        },
      ];
      batch.push({
        id,
        source: 'custom',
        externalId: rel,
        hostId: label,
        title,
        summary: buildExtractiveSummary(messages),
        workspace: dirPath.replace(/\\/g, '/'),
        gitBranch: null,
        model: null,
        filesTouched: [filePath.replace(/\\/g, '/')],
        tags: ['markdown', label],
        hasBody: true,
        isSubagent: false,
        createdAt: Math.round(st.birthtimeMs || mtimeMs),
        updatedAt: mtimeMs,
        sourcePath: filePath,
        sourceMtimeMs: mtimeMs,
        messages,
      });
    } catch (err) {
      result.errors.push(`markdown ${rel}: ${(err as Error).message}`);
    }
  }

  if (batch.length > 0) {
    result.imported += db.upsertConversations(batch);
  }
  return result;
}
