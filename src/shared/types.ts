export type AgentSource =
  | 'codex'
  | 'claude-code'
  | 'antigravity'
  | 't3code'
  | 'opencode'
  | 'gemini-cli'
  | 'cursor'
  | 'windsurf'
  | 'cline'
  | 'roo-code'
  | 'aider'
  | 'continue'
  | 'chatgpt'
  | 'custom';

export interface ImportedMessage {
  ordinal: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  createdAt: number; // unix ms
  toolSummary?: string | null;
  model?: string | null;
}

export interface ImportedConversation {
  id: string; // canonical: "<source>:<externalId>"
  source: AgentSource;
  externalId: string;
  hostId: string; // "local", "remote-control:...", "chatgpt", etc.
  title: string;
  summary: string;
  workspace: string | null;
  gitBranch: string | null;
  model: string | null;
  filesTouched: string[];
  tags: string[];
  hasBody: boolean;
  isSubagent: boolean;
  mirrorOf?: string | null;
  createdAt: number; // unix ms
  updatedAt: number; // unix ms
  sourcePath: string;
  sourceMtimeMs: number;
  messages: ImportedMessage[];
}

export interface ConversationRow {
  id: string;
  shortId: string;
  source: AgentSource;
  externalId: string;
  hostId: string;
  title: string;
  summary: string;
  cleanTitle: string | null;
  cleanSummary: string | null;
  workspace: string | null;
  gitBranch: string | null;
  model: string | null;
  filesTouched: string[];
  tags: string[];
  hasBody: boolean;
  isSubagent: boolean;
  mirrorOf: string | null;
  turnCount: number;
  messageCount: number;
  charCount: number;
  createdAt: number;
  updatedAt: number;
  sourcePath: string;
}

export interface MessageRow {
  id: number;
  conversationId: string;
  ordinal: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  toolSummary: string | null;
  model: string | null;
  createdAt: number;
}

export interface SearchHit {
  conversation: ConversationRow;
  score: number;
  snippets: Array<{
    role: string;
    ordinal: number;
    snippet: string;
    createdAt: number;
  }>;
}

export interface MemoryNote {
  id: string;
  key: string;
  title: string;
  content: string;
  category: 'preference' | 'project' | 'machine' | 'decision' | 'fact' | 'workflow';
  workspace: string | null;
  tags: string[];
  sourceConversationId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Key of the memory that replaced this one (retired memories are hidden from normal reads). */
  supersededBy?: string | null;
  supersededAt?: number | null;
}

export interface MemoryVersion {
  key: string;
  title: string;
  content: string;
  category: string;
  validFrom: number;
  validUntil: number;
  reason: 'updated' | 'superseded';
}

export interface ExtraImportSource {
  id: string;
  kind: 'codex-dir' | 'claude-dir' | 't3-dir' | 'chatgpt-export' | 'markdown-dir';
  path: string;
  label?: string;
}

/** A remote machine whose agent histories are pulled over SSH by `t3memory sync-remote`. */
export interface RemoteHost {
  host: string;
  label: string;
  /** Agents to pull (default: all three). */
  agents?: Array<'codex' | 'claude-code' | 't3code'>;
}

export interface T3MemoryConfig {
  extraSources: ExtraImportSource[];
  remotes: RemoteHost[];
  /** Glob patterns or conversation IDs to exclude from indexing (e.g. "~/work/client-x/**"). */
  exclude: string[];
  includeSubagents: boolean;
  autoSyncMinIntervalMs: number;
  /** Build semantic vectors for new/changed chats in the background after each sync (default true). */
  autoEmbed: boolean;
  /** Minimum ms between stat-only dirty checks before tool calls (default 750). */
  freshCheckMinIntervalMs: number;
  /** Re-rank top search results with a local cross-encoder (default false). */
  rerank: boolean;
  /** Always invoke ONNX vector search even when lexical FTS5 already has a decisive match (default false). */
  alwaysVectorSearch: boolean;
  /** Unload cached ONNX embedder after this many idle ms to reclaim RAM (default 300000 = 5m, 0 = never). */
  embedderIdleUnloadMs: number;
  /** Hours between automatic memory maintenance passes in the MCP server (default 24, 0 = off). */
  autoMaintainHours: number;
  /** Maximum characters stored per message in SQLite/FTS5 (default 32000; 0 = unlimited). */
  maxStoredMessageChars: number;
}

export interface SyncReport {
  startedAt: number;
  durationMs: number;
  sources: Record<
    string,
    {
      discovered: number;
      imported: number;
      skipped: number;
      errors: string[];
    }
  >;
  totals: {
    conversations: number;
    withBody: number;
    messages: number;
    memories: number;
  };
}
