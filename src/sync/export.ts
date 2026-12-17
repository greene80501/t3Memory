import fs from 'node:fs';
import path from 'node:path';
import type { T3MemoryDatabase } from '../db/database.js';
import { APP_VERSION } from '../shared/config.js';
import { redactSecrets } from '../shared/redact.js';
import { formatIsoDate, parseRelativeTimeRange } from '../shared/text.js';
import type { AgentSource, ConversationRow, MemoryNote, MessageRow } from '../shared/types.js';

export interface ExportOptions {
  id?: string;
  format?: 'md' | 'json';
  out?: string;
  source?: AgentSource;
  workspace?: string;
  when?: string;
  limit?: number;
  includeMemories?: boolean;
}

export interface ExportedConversation {
  conversation: ConversationRow;
  messages: MessageRow[];
}

export interface ExportResult {
  format: 'md' | 'json';
  count: number;
  memoriesCount: number;
  filesWritten: string[];
  content?: string;
}

function yamlEscape(v: string | null | undefined): string {
  if (!v) return '""';
  return JSON.stringify(redactSecrets(v));
}

function slugifyFilename(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'chat'
  );
}

export function renderConversationMarkdown(item: ExportedConversation): string {
  const c = item.conversation;
  const title = redactSecrets(c.cleanTitle || c.title);
  const summary = redactSecrets(c.cleanSummary || c.summary);
  const lines: string[] = [
    '---',
    `id: ${yamlEscape(c.id)}`,
    `shortId: ${yamlEscape(c.shortId)}`,
    `source: ${yamlEscape(c.source)}`,
    `host: ${yamlEscape(c.hostId)}`,
    `title: ${yamlEscape(title)}`,
    `workspace: ${yamlEscape(c.workspace)}`,
    `gitBranch: ${yamlEscape(c.gitBranch)}`,
    `model: ${yamlEscape(c.model)}`,
    `createdAt: ${yamlEscape(c.createdAt ? new Date(c.createdAt).toISOString() : '')}`,
    `updatedAt: ${yamlEscape(c.updatedAt ? new Date(c.updatedAt).toISOString() : '')}`,
    '---',
    '',
    `# ${title}`,
    '',
  ];
  if (summary) {
    lines.push(`> ${summary}`, '');
  }
  if (c.filesTouched.length > 0) {
    lines.push(`**Files touched:** ${c.filesTouched.map((f) => `\`${f}\``).join(', ')}`, '');
  }
  for (const m of item.messages) {
    const roleLabel = m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : m.role;
    const ts = m.createdAt ? ` · ${formatIsoDate(m.createdAt)}` : '';
    const tools = m.toolSummary ? ` · _tools: ${redactSecrets(m.toolSummary)}_` : '';
    lines.push(`### #${m.ordinal} ${roleLabel}${ts}${tools}`, '', redactSecrets(m.content), '');
  }
  return lines.join('\n');
}

function renderMemoriesMarkdown(memories: MemoryNote[]): string {
  const lines = ['# Saved Memories', ''];
  for (const m of memories) {
    lines.push(`## [${m.category}] ${redactSecrets(m.title)} (\`${m.key}\`)`, '');
    if (m.workspace) lines.push(`- Workspace: \`${m.workspace}\``);
    lines.push(`- Updated: ${formatIsoDate(m.updatedAt)}`, '', redactSecrets(m.content), '');
  }
  return lines.join('\n');
}

export function exportConversations(db: T3MemoryDatabase, opts: ExportOptions = {}): ExportResult {
  const format = opts.format ?? 'md';
  const range = opts.when ? parseRelativeTimeRange(opts.when) : null;

  let targets: ConversationRow[];
  if (opts.id) {
    const one = db.getConversation(opts.id);
    if (!one) throw new Error(`Conversation not found: ${opts.id}`);
    targets = [one];
  } else {
    targets = db.listConversations({
      source: opts.source,
      workspace: opts.workspace,
      sinceMs: range?.sinceMs,
      untilMs: range?.untilMs,
      limit: Math.max(1, Math.min(opts.limit ?? 100, 1000)),
    });
  }

  const exported: ExportedConversation[] = targets.map((conv) => {
    const read = db.readConversation({
      conversationId: conv.id,
      turnLimit: 10_000,
      maxCharsPerMessage: 50_000,
    });
    return {
      conversation: {
        ...conv,
        title: redactSecrets(conv.title),
        cleanTitle: conv.cleanTitle ? redactSecrets(conv.cleanTitle) : null,
        summary: redactSecrets(conv.summary),
        cleanSummary: conv.cleanSummary ? redactSecrets(conv.cleanSummary) : null,
      },
      messages: read?.messages ?? [],
    };
  });

  const memories: MemoryNote[] = opts.includeMemories
    ? db.listMemories({ limit: 500 }).map((m) => ({
        ...m,
        title: redactSecrets(m.title),
        content: redactSecrets(m.content),
      }))
    : [];

  const filesWritten: string[] = [];

  if (format === 'json') {
    const payload = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        version: APP_VERSION,
        count: exported.length,
        conversations: exported,
        ...(opts.includeMemories ? { memories } : {}),
      },
      null,
      2,
    );
    if (opts.out) {
      const outPath = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, payload + '\n', 'utf8');
      filesWritten.push(outPath);
      return { format, count: exported.length, memoriesCount: memories.length, filesWritten };
    }
    return { format, count: exported.length, memoriesCount: memories.length, filesWritten, content: payload };
  }

  // Markdown format
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    const isFileOut = outPath.toLowerCase().endsWith('.md') || (exported.length === 1 && !fs.existsSync(outPath) && path.extname(outPath) !== '');
    if (isFileOut) {
      const sections = exported.map(renderConversationMarkdown);
      if (memories.length > 0) sections.push(renderMemoriesMarkdown(memories));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, sections.join('\n---\n\n'), 'utf8');
      filesWritten.push(outPath);
    } else {
      fs.mkdirSync(outPath, { recursive: true });
      for (const item of exported) {
        const c = item.conversation;
        const date = c.updatedAt ? new Date(c.updatedAt).toISOString().slice(0, 10) : 'undated';
        const slug = slugifyFilename(c.cleanTitle || c.title);
        const handle = c.shortId.replace(/[^a-zA-Z0-9]+/g, '-');
        const fname = `${date}_${c.source}_${slug}_${handle}.md`;
        const full = path.join(outPath, fname);
        fs.writeFileSync(full, renderConversationMarkdown(item), 'utf8');
        filesWritten.push(full);
      }
      if (memories.length > 0) {
        const memPath = path.join(outPath, 'MEMORIES.md');
        fs.writeFileSync(memPath, renderMemoriesMarkdown(memories), 'utf8');
        filesWritten.push(memPath);
      }
    }
    return { format, count: exported.length, memoriesCount: memories.length, filesWritten };
  }

  const sections = exported.map(renderConversationMarkdown);
  if (memories.length > 0) sections.push(renderMemoriesMarkdown(memories));
  return {
    format,
    count: exported.length,
    memoriesCount: memories.length,
    filesWritten,
    content: sections.join('\n---\n\n'),
  };
}
