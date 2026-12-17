import os from 'node:os';
import path from 'node:path';
import type { T3MemoryDatabase } from '../db/database.js';
import { normalizeWorkspacePath } from '../shared/config.js';
import { buildExtractiveSummary, deriveTitle, extractFilePathsFromText } from '../shared/text.js';
import type { AgentSource, ImportedConversation, ImportedMessage } from '../shared/types.js';
import type { AdapterSyncResult } from './codex.js';

export type { AdapterSyncResult };

export interface AdapterOptions {
  force?: boolean;
  includeSubagents?: boolean;
}

export function emptyResult(): AdapterSyncResult {
  return { discovered: 0, imported: 0, skipped: 0, errors: [] };
}

/** Per-user application data root (VS Code-family editors keep their state here). */
export function appDataDir(): string {
  const home = os.homedir();
  if (process.platform === 'win32') return process.env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support');
  return process.env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
}

/** True when the stored copy is at least as new as `mtimeMs` (skip re-parsing). */
export function isUnchanged(db: T3MemoryDatabase, id: string, mtimeMs: number, force?: boolean): boolean {
  if (force) return false;
  const existing = db.getConversationMtime(id);
  return Boolean(existing && existing.hasBody && existing.sourceMtimeMs >= Math.round(mtimeMs));
}

/** Assemble an ImportedConversation with derived title, extractive summary, and touched files. */
export function buildImportedConversation(input: {
  source: AgentSource;
  externalId: string;
  hostId?: string;
  explicitTitle?: string | null;
  messages: ImportedMessage[];
  workspace?: string | null;
  gitBranch?: string | null;
  model?: string | null;
  createdAt?: number;
  updatedAt?: number;
  sourcePath: string;
  sourceMtimeMs: number;
  extraFiles?: string[];
  tags?: string[];
}): ImportedConversation {
  const files = new Set<string>(input.extraFiles ?? []);
  for (const m of input.messages) for (const f of extractFilePathsFromText(m.content)) files.add(f);
  const filesTouched = Array.from(files).slice(0, 40);
  const stamps = input.messages.map((m) => m.createdAt).filter((t) => t > 0);
  const createdAt = input.createdAt || (stamps.length ? Math.min(...stamps) : input.sourceMtimeMs);
  const updatedAt = input.updatedAt || (stamps.length ? Math.max(...stamps) : input.sourceMtimeMs);
  const title = deriveTitle(input.explicitTitle, input.messages, `${input.source} session ${input.externalId.slice(0, 8)}`);
  return {
    id: `${input.source}:${input.externalId}`,
    source: input.source,
    externalId: input.externalId,
    hostId: input.hostId ?? 'local',
    title,
    summary: buildExtractiveSummary(input.messages, filesTouched, null, title),
    workspace: normalizeWorkspacePath(input.workspace ?? null),
    gitBranch: input.gitBranch ?? null,
    model: input.model ?? null,
    filesTouched,
    tags: input.tags ?? [input.source],
    hasBody: true,
    isSubagent: false,
    createdAt,
    updatedAt,
    sourcePath: input.sourcePath,
    sourceMtimeMs: Math.round(input.sourceMtimeMs),
    messages: input.messages,
  };
}

/** Flatten common message-content shapes (string | [{text}] | [{type:'text', text}]) to text. */
export function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === 'string') return p;
        if (p && typeof p === 'object') {
          const o = p as Record<string, unknown>;
          if (typeof o.text === 'string' && (o.type === undefined || o.type === 'text')) return o.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
    return (content as { text: string }).text;
  }
  return '';
}
