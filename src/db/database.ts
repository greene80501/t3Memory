import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_EMBED_MODEL,
  decodeVectorToFloat32,
  decodeVectorToQuantized,
  dotProductQuantized,
  isInt8VectorBlob,
  quantizeVectorInt8,
  type QuantizedVector,
} from '../search/embeddings.js';
import {
  buildFtsExprFromTerms,
  countTermCoverage,
  expandConceptTerms,
  extractVocabWords,
  findFuzzyVocabMatches,
  parseSearchQuery,
} from '../search/ranking.js';
import { ensureDataDir, getDbPath, isConversationExcluded, loadConfig, normalizeWorkspacePath } from '../shared/config.js';
import {
  closeVaultSession,
  getEncryptedDbPath,
  isVaultEncrypted,
  openVaultSession,
  resolveVaultPassphrase,
  type VaultSession,
} from '../shared/vault.js';
import { isT3MemoryInternalPrompt } from '../shared/internal.js';
import { REDACTOR_VERSION, redactSecrets } from '../shared/redact.js';
import { firstMeaningfulSentence, formatIsoDate, makeShortId, trimOversizedMessage, truncate } from '../shared/text.js';
import type {
  AgentSource,
  ConversationRow,
  ImportedConversation,
  MemoryNote,
  MemoryVersion,
  MessageRow,
  SearchHit,
} from '../shared/types.js';

const SCHEMA_VERSION = 2;

function addRrf(scores: Map<string, number>, id: string, rank: number, weight: number): void {
  const RRF_K = 40;
  scores.set(id, (scores.get(id) ?? 0) + weight / (RRF_K + rank + 1));
}

export interface ListOptions {
  source?: AgentSource;
  /** Only conversations that touched this file (path suffix or bare filename). */
  file?: string;
  /** Only conversations on this git branch (exact, case-insensitive). */
  branch?: string;
  workspace?: string;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
  offset?: number;
  includeCatalogOnly?: boolean;
  includeSubagents?: boolean;
}

export interface SearchOptions {
  query: string;
  file?: string;
  branch?: string;
  /** Internal: conversation ids resolved from `file`. */
  allowedIds?: Set<string> | null;
  queryVector?: Float32Array | null;
  source?: AgentSource;
  workspace?: string;
  boostWorkspace?: string;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
  includeCatalogOnly?: boolean;
  includeSubagents?: boolean;
}

export interface ReadOptions {
  conversationId: string;
  mode?: 'messages' | 'outline';
  turnLimit?: number;
  offset?: number;
  fromEnd?: boolean;
  around?: number;
  window?: number;
  focus?: string;
  maxCharsPerMessage?: number;
  includeTools?: boolean;
}

interface ChunkVector {
  startOrdinal: number;
  endOrdinal: number;
  vector: QuantizedVector;
}

export interface OutlineEntry {
  ordinal: number;
  createdAt: number;
  userPreview: string;
  replyPreview: string;
  tools: string | null;
}

/**
 * Safely open an external SQLite database read-only without blocking or corrupting
 * live Codex / T3 Code / OpenCode databases.
 */
export function openExternalSqliteReadOnly(dbFilePath: string): {
  db: DatabaseSync;
  cleanup: () => void;
} {
  try {
    const db = new DatabaseSync(dbFilePath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000;');
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return {
      db,
      cleanup: () => {
        try {
          db.close();
        } catch {
          // ignore
        }
      },
    };
  } catch {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3mem-ro-'));
    const base = path.basename(dbFilePath);
    const dst = path.join(tmpDir, base);
    fs.copyFileSync(dbFilePath, dst);
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = dbFilePath + suffix;
      if (fs.existsSync(sidecar)) {
        try {
          fs.copyFileSync(sidecar, dst + suffix);
        } catch {
          // ignore
        }
      }
    }
    const db = new DatabaseSync(dst, { readOnly: true });
    return {
      db,
      cleanup: () => {
        try {
          db.close();
        } catch {
          // ignore
        }
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      },
    };
  }
}

export class T3MemoryDatabase {
  public readonly dbPath: string;
  public readonly encrypted: boolean;
  private readonly db: DatabaseSync;
  private vaultSession: VaultSession | null = null;
  private closed = false;
  private cacheDataVersion?: number;
  private vocabCache: Set<string> | null = null;
  private embeddingCache: Map<string, QuantizedVector> | null = null;
  private chunkCache: Map<string, ChunkVector[]> | null = null;

  constructor(dbPath?: string) {
    if (!dbPath) {
      ensureDataDir();
      this.dbPath = getDbPath();
    } else {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      this.dbPath = dbPath;
    }

    let openPath = this.dbPath;
    if (isVaultEncrypted(this.dbPath)) {
      const encPath = getEncryptedDbPath(this.dbPath);
      const passphrase = resolveVaultPassphrase();
      if (!passphrase) {
        throw new Error(
          `Database is encrypted at ${encPath}. Set T3MEMORY_KEY or T3MEMORY_KEY_FILE to unlock, or run "t3memory decrypt".`,
        );
      }
      this.vaultSession = openVaultSession(encPath, passphrase);
      openPath = this.vaultSession.tempDbPath;
      this.encrypted = true;
    } else {
      this.encrypted = false;
    }

    this.db = new DatabaseSync(openPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA mmap_size = 67108864;');
    this.db.exec('PRAGMA temp_store = MEMORY;');
    this.initSchema();
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.vaultSession) {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    } catch {
      // ignore
    }
    try {
      this.db.close();
    } catch {
      // ignore
    }
    if (this.vaultSession) {
      const session = this.vaultSession;
      this.vaultSession = null;
      closeVaultSession(session);
    }
  }

  private initSchema(): void {
    const verRow = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    const currentVer = Number(verRow?.user_version ?? 0);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        short_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL,
        external_id TEXT NOT NULL,
        host_id TEXT NOT NULL DEFAULT 'local',
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        clean_title TEXT,
        clean_summary TEXT,
        workspace TEXT,
        git_branch TEXT,
        model TEXT,
        files_touched_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        body_preview TEXT NOT NULL DEFAULT '',
        has_body INTEGER NOT NULL DEFAULT 1,
        is_subagent INTEGER NOT NULL DEFAULT 0,
        mirror_of TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        char_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        source_path TEXT NOT NULL DEFAULT '',
        source_mtime_ms INTEGER NOT NULL DEFAULT 0,
        indexed_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_conv_source_updated
        ON conversations(source, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conv_updated
        ON conversations(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conv_workspace
        ON conversations(workspace);
      CREATE INDEX IF NOT EXISTS idx_conv_has_body
        ON conversations(has_body, is_subagent, updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_summary TEXT,
        model TEXT,
        is_fts_indexed INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL DEFAULT 0,
        UNIQUE(conversation_id, ordinal)
      );
      CREATE INDEX IF NOT EXISTS idx_dialogue_page ON messages(conversation_id, ordinal, role)
        WHERE role IN ('user', 'assistant');

      DROP INDEX IF EXISTS idx_msg_conv_ord;

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        mem_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'fact',
        workspace TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        source_conversation_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_updated
        ON memories(updated_at DESC);

      CREATE TABLE IF NOT EXISTS memory_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mem_key TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        category TEXT NOT NULL,
        valid_from INTEGER NOT NULL,
        valid_until INTEGER NOT NULL,
        reason TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_history_key ON memory_history(mem_key, valid_until DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        memory_id UNINDEXED,
        mem_key,
        title,
        content,
        workspace,
        tags,
        tokenize = 'porter unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS embeddings (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        text_hash TEXT NOT NULL,
        vector BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chunk_embeddings (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        start_ordinal INTEGER NOT NULL,
        end_ordinal INTEGER NOT NULL,
        model TEXT NOT NULL,
        text_hash TEXT NOT NULL,
        vector BLOB NOT NULL,
        PRIMARY KEY (conversation_id, chunk_index)
      );

      CREATE TABLE IF NOT EXISTS conversation_files (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        path_lc TEXT NOT NULL,
        basename_lc TEXT NOT NULL,
        reverse_path_lc TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (conversation_id, path_lc)
      );
      CREATE INDEX IF NOT EXISTS idx_conv_files_basename ON conversation_files(basename_lc);
      CREATE INDEX IF NOT EXISTS idx_conv_branch ON conversations(git_branch);

      CREATE TABLE IF NOT EXISTS meta_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_watermarks (
        source_key TEXT PRIMARY KEY,
        mtime_ms INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        last_synced_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS forgotten_conversations (
        id TEXT PRIMARY KEY,
        forgotten_at INTEGER NOT NULL
      );
    `);

    if (currentVer < SCHEMA_VERSION) {
      this.migrateToV2();
    } else {
      this.ensureFtsTablesV2();
    }
    this.ensureContentlessConvFts();
    this.ensureConversationFilesReverseIndex();
    this.backfillConversationFiles();
    this.fixShortIdCollisions();
    const memCols = new Set(
      (this.db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!memCols.has('superseded_by')) this.db.exec('ALTER TABLE memories ADD COLUMN superseded_by TEXT');
    if (!memCols.has('superseded_at')) this.db.exec('ALTER TABLE memories ADD COLUMN superseded_at INTEGER');
    if (Number(this.getMeta('redactor_version') ?? 0) < REDACTOR_VERSION) {
      this.rescrubSecrets();
    }
    this.compactVectorsToInt8();
    this.initEmbeddingQueue();
  }

  /** One-time conversion of legacy Float32 vector blobs to 4x smaller Int8 quantized blobs. */
  private compactVectorsToInt8(): void {
    if (this.getMeta('vectors_int8_v1') === '1') return;
    const embRows = this.db
      .prepare('SELECT conversation_id, dim, vector FROM embeddings')
      .all() as Array<{ conversation_id: string; dim: number; vector: Uint8Array }>;
    const chunkRows = this.db
      .prepare('SELECT conversation_id, chunk_index, vector FROM chunk_embeddings')
      .all() as Array<{ conversation_id: string; chunk_index: number; vector: Uint8Array }>;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updEmb = this.db.prepare('UPDATE embeddings SET vector = ? WHERE conversation_id = ?');
      for (const r of embRows) {
        if (!r.vector || isInt8VectorBlob(r.vector, Number(r.dim))) continue;
        const f32 = decodeVectorToFloat32(r.vector, Number(r.dim));
        updEmb.run(quantizeVectorInt8(f32), r.conversation_id);
      }
      const updChunk = this.db.prepare(
        'UPDATE chunk_embeddings SET vector = ? WHERE conversation_id = ? AND chunk_index = ?',
      );
      for (const c of chunkRows) {
        if (!c.vector || isInt8VectorBlob(c.vector)) continue;
        const f32 = decodeVectorToFloat32(c.vector);
        updChunk.run(quantizeVectorInt8(f32), c.conversation_id, c.chunk_index);
      }
      this.setMeta('vectors_int8_v1', '1');
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Re-run secret redaction across already-stored messages, conversations, and memories,
   * keeping external-content FTS5 tables in sync. Records REDACTOR_VERSION in meta_kv.
   */
  public rescrubSecrets(): {
    messagesScrubbed: number;
    conversationsScrubbed: number;
    memoriesScrubbed: number;
  } {
    let messagesScrubbed = 0;
    let conversationsScrubbed = 0;
    let memoriesScrubbed = 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delMsgFts = this.db.prepare(
        "INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', ?, ?)",
      );
      const insMsgFts = this.db.prepare('INSERT INTO messages_fts(rowid, content) VALUES(?, ?)');
      const updMsg = this.db.prepare('UPDATE messages SET content = ?, tool_summary = ? WHERE id = ?');

      const msgRows = this.db
        .prepare('SELECT id, content, tool_summary, is_fts_indexed FROM messages')
        .all() as Array<{ id: number; content: string; tool_summary: string | null; is_fts_indexed: number }>;

      for (const m of msgRows) {
        const nextContent = redactSecrets(m.content || '');
        const nextTool = m.tool_summary ? redactSecrets(m.tool_summary) : m.tool_summary;
        if (nextContent !== m.content || nextTool !== m.tool_summary) {
          if (m.is_fts_indexed === 1 && m.content.trim()) {
            delMsgFts.run(m.id, m.content);
          }
          updMsg.run(nextContent, nextTool, m.id);
          if (m.is_fts_indexed === 1 && nextContent.trim()) {
            insMsgFts.run(m.id, nextContent);
          }
          messagesScrubbed++;
        }
      }

      const updConv = this.db.prepare(
        'UPDATE conversations SET title = ?, clean_title = ?, summary = ?, clean_summary = ?, body_preview = ? WHERE id = ?',
      );
      const delConvFts = this.db.prepare('DELETE FROM conversations_fts WHERE rowid = ?');
      const insConvFts = this.db.prepare(
        `INSERT INTO conversations_fts (rowid, title, summary, workspace, files_touched, tags, body_preview)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const convRows = this.db
        .prepare(
          'SELECT rowid, id, title, clean_title, summary, clean_summary, workspace, files_touched_json, tags_json, body_preview FROM conversations',
        )
        .all() as Array<{
        rowid: number;
        id: string;
        title: string;
        clean_title: string | null;
        summary: string;
        clean_summary: string | null;
        workspace: string | null;
        files_touched_json: string;
        tags_json: string;
        body_preview: string;
      }>;

      for (const c of convRows) {
        const title = redactSecrets(c.title || '');
        const cleanTitle = c.clean_title ? redactSecrets(c.clean_title) : c.clean_title;
        const summary = redactSecrets(c.summary || '');
        const cleanSummary = c.clean_summary ? redactSecrets(c.clean_summary) : c.clean_summary;
        const preview = redactSecrets(c.body_preview || '');
        if (
          title !== c.title ||
          cleanTitle !== c.clean_title ||
          summary !== c.summary ||
          cleanSummary !== c.clean_summary ||
          preview !== c.body_preview
        ) {
          updConv.run(title, cleanTitle, summary, cleanSummary, preview, c.id);
          delConvFts.run(c.rowid);
          insConvFts.run(
            c.rowid,
            cleanTitle || title,
            cleanSummary || summary,
            c.workspace || '',
            safeParseStringArray(c.files_touched_json).join(' '),
            safeParseStringArray(c.tags_json).join(' '),
            preview,
          );
          conversationsScrubbed++;
        }
      }

      const updMem = this.db.prepare('UPDATE memories SET title = ?, content = ? WHERE id = ?');
      const delMemFts = this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?');
      const insMemFts = this.db.prepare(
        'INSERT INTO memories_fts (memory_id, mem_key, title, content, workspace, tags) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const memRows = this.db
        .prepare('SELECT id, mem_key, title, content, workspace, tags_json, superseded_by FROM memories')
        .all() as Array<{
        id: string;
        mem_key: string;
        title: string;
        content: string;
        workspace: string | null;
        tags_json: string;
        superseded_by: string | null;
      }>;

      for (const mem of memRows) {
        const title = redactSecrets(mem.title || '');
        const content = redactSecrets(mem.content || '');
        if (title !== mem.title || content !== mem.content) {
          updMem.run(title, content, mem.id);
          delMemFts.run(mem.id);
          if (!mem.superseded_by) {
            insMemFts.run(
              mem.id,
              mem.mem_key,
              title,
              content,
              mem.workspace || '',
              safeParseStringArray(mem.tags_json).join(' '),
            );
          }
          memoriesScrubbed++;
        }
      }

      const updHist = this.db.prepare('UPDATE memory_history SET title = ?, content = ? WHERE id = ?');
      const histRows = this.db
        .prepare('SELECT id, title, content FROM memory_history')
        .all() as Array<{ id: number; title: string; content: string }>;
      for (const h of histRows) {
        const title = redactSecrets(h.title || '');
        const content = redactSecrets(h.content || '');
        if (title !== h.title || content !== h.content) {
          updHist.run(title, content, h.id);
        }
      }

      this.setMeta('redactor_version', String(REDACTOR_VERSION));
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    if (messagesScrubbed > 0 || conversationsScrubbed > 0) {
      this.vocabCache = null;
    }
    if (memoriesScrubbed > 0) {
      this.exportMemoryMarkdown();
    }
    return { messagesScrubbed, conversationsScrubbed, memoriesScrubbed };
  }

  /** Short id that no *other* conversation already uses (falls back to the disambiguated form). */
  private uniqueShortId(id: string, source: string, externalId: string): string {
    const base = makeShortId(source, externalId);
    const clash = this.db.prepare('SELECT 1 FROM conversations WHERE short_id = ? AND id != ? LIMIT 1').get(base, id);
    if (!clash) return base;
    const longer = makeShortId(source, externalId, true);
    const clash2 = this.db.prepare('SELECT 1 FROM conversations WHERE short_id = ? AND id != ? LIMIT 1').get(longer, id);
    return clash2 ? `${makeShortId(source, '')}${id.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}` : longer;
  }

  /**
   * Repair databases where two conversations share a short id: the earliest-created keeps the short
   * form (so handles already quoted in chats/memories stay valid), the rest get disambiguated ids.
   */
  private fixShortIdCollisions(): void {
    if (this.getMeta('short_id_collisions_fixed') === '1') return;
    const groups = this.db
      .prepare('SELECT short_id FROM conversations GROUP BY short_id HAVING COUNT(*) > 1')
      .all() as Array<{ short_id: string }>;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const upd = this.db.prepare('UPDATE conversations SET short_id = ? WHERE id = ?');
      for (const g of groups) {
        const rows = this.db
          .prepare('SELECT id, source, external_id FROM conversations WHERE short_id = ? ORDER BY created_at ASC, id ASC')
          .all(g.short_id) as Array<{ id: string; source: string; external_id: string }>;
        for (const r of rows.slice(1)) upd.run(makeShortId(r.source, r.external_id, true), r.id);
      }
      this.setMeta('short_id_collisions_fixed', '1');
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** One-time upgrade: add reverse_path_lc + B-tree index on conversation_files for O(log N) suffix seeks. */
  private ensureConversationFilesReverseIndex(): void {
    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(conversation_files)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!cols.has('reverse_path_lc')) {
      this.db.exec("ALTER TABLE conversation_files ADD COLUMN reverse_path_lc TEXT NOT NULL DEFAULT ''");
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_conv_files_rev ON conversation_files(reverse_path_lc)');
    if (this.getMeta('conversation_files_rev_backfilled') === '1') return;
    const rows = this.db
      .prepare("SELECT conversation_id, path_lc FROM conversation_files WHERE reverse_path_lc = ''")
      .all() as Array<{ conversation_id: string; path_lc: string }>;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const upd = this.db.prepare(
        'UPDATE conversation_files SET reverse_path_lc = ? WHERE conversation_id = ? AND path_lc = ?',
      );
      for (const r of rows) {
        upd.run(reverseString(r.path_lc), r.conversation_id, r.path_lc);
      }
      this.setMeta('conversation_files_rev_backfilled', '1');
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** One-time upgrade: convert legacy content-storing conversations_fts to contentless_delete=1 keyed by rowid. */
  private ensureContentlessConvFts(): void {
    if (this.getMeta('conv_fts_contentless_v1') === '1') return;
    const ftsSql = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'conversations_fts'")
      .get() as { sql?: string } | undefined;
    if (ftsSql?.sql && ftsSql.sql.includes('contentless_delete')) {
      this.setMeta('conv_fts_contentless_v1', '1');
      return;
    }

    const existingConvs = this.db
      .prepare(
        `SELECT rowid, title, summary, clean_title, clean_summary, workspace, files_touched_json, tags_json, body_preview
         FROM conversations`,
      )
      .all() as Array<{
      rowid: number;
      title: string;
      summary: string;
      clean_title: string | null;
      clean_summary: string | null;
      workspace: string | null;
      files_touched_json: string;
      tags_json: string;
      body_preview: string;
    }>;

    this.db.exec('DROP TABLE IF EXISTS conversations_fts');
    this.ensureFtsTablesV2();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ins = this.db.prepare(
        `INSERT INTO conversations_fts (rowid, title, summary, workspace, files_touched, tags, body_preview)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const c of existingConvs) {
        ins.run(
          c.rowid,
          c.clean_title || c.title,
          c.clean_summary || c.summary,
          c.workspace ?? '',
          safeParseStringArray(c.files_touched_json).join(' '),
          safeParseStringArray(c.tags_json).join(' '),
          c.body_preview || '',
        );
      }
      this.setMeta('conv_fts_contentless_v1', '1');
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** One-time fill of conversation_files from files_touched_json for databases created before it existed. */
  private backfillConversationFiles(): void {
    if (this.getMeta('conversation_files_backfilled') === '1') return;
    const rows = this.db.prepare('SELECT id, files_touched_json FROM conversations').all() as Array<{
      id: string;
      files_touched_json: string;
    }>;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ins = this.db.prepare(
        'INSERT OR IGNORE INTO conversation_files (conversation_id, path_lc, basename_lc, reverse_path_lc) VALUES (?, ?, ?, ?)',
      );
      for (const r of rows) {
        for (const f of safeParseStringArray(r.files_touched_json)) {
          const n = normalizeFileKey(f);
          if (n) ins.run(r.id, n.path, n.base, reverseString(n.path));
        }
      }
      this.setMeta('conversation_files_backfilled', '1');
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Conversation ids that touched a file (matches full path suffix or bare filename, case-insensitive). */
  public findConversationIdsByFile(file: string): Set<string> {
    const n = normalizeFileKey(file);
    if (!n) return new Set();
    let rows: Array<{ conversation_id: string }>;
    if (n.path.includes('/')) {
      const rev = reverseString(n.path);
      // ASCII '/' is 47, '0' is 48 -> [rev+'/', rev+'0') is an exact B-tree prefix range for `%/<path>`
      rows = this.db
        .prepare(
          'SELECT DISTINCT conversation_id FROM conversation_files WHERE reverse_path_lc = ? OR (reverse_path_lc >= ? AND reverse_path_lc < ?)',
        )
        .all(rev, `${rev}/`, `${rev}0`) as Array<{ conversation_id: string }>;
    } else {
      rows = this.db
        .prepare('SELECT DISTINCT conversation_id FROM conversation_files WHERE basename_lc = ?')
        .all(n.base) as Array<{ conversation_id: string }>;
    }
    return new Set(rows.map((r) => String(r.conversation_id)));
  }

  private ensureFtsTablesV2(): void {
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_conv_short_id ON conversations(short_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS conversations_fts USING fts5(
        title,
        summary,
        workspace,
        files_touched,
        tags,
        body_preview,
        content = '',
        contentless_delete = 1,
        tokenize = 'porter unicode61 remove_diacritics 2',
        prefix = '2 3'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        content = 'messages',
        content_rowid = 'id',
        tokenize = 'porter unicode61 remove_diacritics 2',
        prefix = '2 3'
      );
    `);
  }

  private migrateToV2(): void {
    // Ensure new columns exist on older DBs
    const convCols = new Set(
      (this.db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    const alterConv: Array<[string, string]> = [
      ['short_id', "TEXT NOT NULL DEFAULT ''"],
      ['clean_title', 'TEXT'],
      ['clean_summary', 'TEXT'],
      ['body_preview', "TEXT NOT NULL DEFAULT ''"],
      ['mirror_of', 'TEXT'],
    ];
    for (const [col, def] of alterConv) {
      if (!convCols.has(col)) {
        this.db.exec(`ALTER TABLE conversations ADD COLUMN ${col} ${def}`);
      }
    }

    const msgCols = new Set(
      (this.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!msgCols.has('is_fts_indexed')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN is_fts_indexed INTEGER NOT NULL DEFAULT 1');
    }

    // Backfill short_id on existing conversations
    const missingShort = this.db
      .prepare("SELECT id, source, external_id FROM conversations WHERE short_id = '' OR short_id IS NULL")
      .all() as Array<{ id: string; source: string; external_id: string }>;
    if (missingShort.length > 0) {
      const upd = this.db.prepare('UPDATE conversations SET short_id = ? WHERE id = ?');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const r of missingShort) {
          upd.run(makeShortId(r.source, r.external_id), r.id);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    // Rebuild FTS5 virtual tables as external-content + prefix='2 3'
    this.db.exec('DROP TABLE IF EXISTS conversations_fts');
    this.db.exec('DROP TABLE IF EXISTS messages_fts');
    this.ensureFtsTablesV2();

    // Repopulate FTS tables cleanly from existing rows
    const existingConvs = this.db
      .prepare(
        `SELECT rowid, id, title, summary, clean_title, clean_summary, workspace, files_touched_json, tags_json, body_preview, is_subagent, mirror_of
         FROM conversations`,
      )
      .all() as Array<{
        rowid: number;
        id: string;
        title: string;
        summary: string;
        clean_title: string | null;
        clean_summary: string | null;
        workspace: string | null;
        files_touched_json: string;
        tags_json: string;
        body_preview: string;
        is_subagent: number;
        mirror_of: string | null;
      }>;

    if (existingConvs.length > 0) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const insConvFts = this.db.prepare(
          `INSERT INTO conversations_fts (rowid, title, summary, workspace, files_touched, tags, body_preview)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        const insMsgFts = this.db.prepare('INSERT INTO messages_fts (rowid, content) VALUES (?, ?)');
        const markIndexed = this.db.prepare('UPDATE messages SET is_fts_indexed = ? WHERE conversation_id = ?');
        const getMsgs = this.db.prepare('SELECT id, content FROM messages WHERE conversation_id = ?');

        for (const c of existingConvs) {
          const files = safeParseStringArray(c.files_touched_json).join(' ');
          const tags = safeParseStringArray(c.tags_json).join(' ');
          insConvFts.run(
            c.rowid,
            c.clean_title || c.title,
            c.clean_summary || c.summary,
            c.workspace ?? '',
            files,
            tags,
            c.body_preview || '',
          );

          const shouldIndexMsgs = c.is_subagent === 0 && !c.mirror_of;
          markIndexed.run(shouldIndexMsgs ? 1 : 0, c.id);
          if (shouldIndexMsgs) {
            const msgs = getMsgs.all(c.id) as Array<{ id: number; content: string }>;
            for (const m of msgs) {
              if (m.content.trim()) insMsgFts.run(m.id, m.content);
            }
          }
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    this.optimizeIndex(true);
  }

  public optimizeIndex(vacuum = false): void {
    try {
      this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize')");
      this.db.exec("INSERT INTO conversations_fts(conversations_fts) VALUES('optimize')");
      if (vacuum) {
        this.db.exec('VACUUM');
      }
    } catch {
      // ignore if locked
    }
  }

  public verifyFtsIntegrity(): boolean {
    try {
      this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
      this.db.exec("INSERT INTO conversations_fts(conversations_fts) VALUES('integrity-check')");
      return true;
    } catch {
      return false;
    }
  }

  public getWatermark(sourceKey: string): { mtimeMs: number; sizeBytes: number; lastSyncedAt: number } | null {
    const row = this.db
      .prepare('SELECT mtime_ms, size_bytes, last_synced_at FROM sync_watermarks WHERE source_key = ?')
      .get(sourceKey) as { mtime_ms: number; size_bytes: number; last_synced_at: number } | undefined;
    if (!row) return null;
    return {
      mtimeMs: Number(row.mtime_ms),
      sizeBytes: Number(row.size_bytes),
      lastSyncedAt: Number(row.last_synced_at),
    };
  }

  public setWatermark(sourceKey: string, mtimeMs: number, sizeBytes: number): void {
    this.db
      .prepare(
        `INSERT INTO sync_watermarks (source_key, mtime_ms, size_bytes, last_synced_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source_key) DO UPDATE SET
           mtime_ms = excluded.mtime_ms,
           size_bytes = excluded.size_bytes,
           last_synced_at = excluded.last_synced_at`,
      )
      .run(sourceKey, Math.round(mtimeMs), Math.round(sizeBytes), Date.now());
  }

  /** Atomic claim for periodic source reconciliation. SQLite reads the leading
   * expiry timestamp as an integer. The suffix distinguishes successive owners. */
  public claimPeriodicScan(key: string, token: string, now: number): boolean {
    return this.db.prepare(
      'INSERT INTO meta_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value ' +
      'WHERE CAST(meta_kv.value AS INTEGER) <= ?',
    ).run(key, token, now).changes === 1;
  }

  public releasePeriodicScan(key: string, token: string): void {
    this.db.prepare('DELETE FROM meta_kv WHERE key = ? AND value = ?').run(key, token);
  }

  public getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta_kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? String(row.value) : null;
  }

  public setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  /** True when any host already has the full transcript for this external thread id. */
  public hasBodyForExternalId(source: string, externalId: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM conversations WHERE source = ? AND external_id = ? AND has_body = 1 AND id NOT LIKE '%:catalog:%' LIMIT 1")
        .get(source, externalId),
    );
  }

  public getConversationMtime(id: string): { sourceMtimeMs: number; messageCount: number; hasBody: boolean } | null {
    const row = this.db
      .prepare('SELECT source_mtime_ms, message_count, has_body FROM conversations WHERE id = ?')
      .get(id) as { source_mtime_ms: number; message_count: number; has_body: number } | undefined;
    if (!row) return null;
    return {
      sourceMtimeMs: Number(row.source_mtime_ms),
      messageCount: Number(row.message_count),
      hasBody: Number(row.has_body) === 1,
    };
  }

  /**
   * Remove a conversation and every derived row (messages, both FTS indexes, embedding).
   * External-content FTS rows must be deleted with the original text before the messages go.
   */
  public deleteConversation(id: string): boolean {
    const existing = this.db.prepare('SELECT rowid FROM conversations WHERE id = ?').get(id) as { rowid: number } | undefined;
    if (!existing) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const del = this.db.prepare("INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', ?, ?)");
      const rows = this.db
        .prepare('SELECT id, content FROM messages WHERE conversation_id = ? AND is_fts_indexed = 1')
        .all(id) as Array<{ id: number; content: string }>;
      for (const r of rows) del.run(r.id, r.content);
      this.db.prepare('DELETE FROM conversations_fts WHERE rowid = ?').run(existing.rowid);
      this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id);
      this.db.prepare('DELETE FROM embeddings WHERE conversation_id = ?').run(id);
      this.db.prepare('DELETE FROM chunk_embeddings WHERE conversation_id = ?').run(id);
      this.db.prepare('DELETE FROM conversation_files WHERE conversation_id = ?').run(id);
      this.db.prepare('UPDATE conversations SET mirror_of = NULL WHERE mirror_of = ?').run(id);
      this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.vocabCache = null;
    this.embeddingCache = null;
    this.chunkCache = null;
    return true;
  }

  public isForgotten(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM forgotten_conversations WHERE id = ?').get(id));
  }

  public listForgotten(): Array<{ id: string; forgottenAt: number }> {
    return (
      this.db
        .prepare('SELECT id, forgotten_at FROM forgotten_conversations ORDER BY forgotten_at DESC')
        .all() as Array<{ id: string; forgotten_at: number }>
    ).map((r) => ({ id: String(r.id), forgottenAt: Number(r.forgotten_at) }));
  }

  /**
   * Permanently remove a conversation from the DB and search indexes and record a tombstone so
   * future syncs never re-import it (unless undone via `unforgetConversation`).
   */
  public forgetConversation(idOrShortId: string): {
    id: string;
    shortId: string | null;
    deleted: boolean;
  } {
    const existing = this.getConversation(idOrShortId);
    const targetId = existing?.id ?? idOrShortId.trim();
    const deleted = existing ? this.deleteConversation(existing.id) : false;
    if (targetId) {
      this.db
        .prepare('INSERT OR REPLACE INTO forgotten_conversations (id, forgotten_at) VALUES (?, ?)')
        .run(targetId, Date.now());
    }
    return { id: targetId, shortId: existing?.shortId ?? null, deleted };
  }

  public unforgetConversation(id: string): boolean {
    const res = this.db.prepare('DELETE FROM forgotten_conversations WHERE id = ?').run(id.trim());
    return Number(res.changes) > 0;
  }

  /** Delete any already-indexed conversations matching `exclude` patterns. */
  public pruneExcluded(patterns: string[]): number {
    if (patterns.length === 0) return 0;
    const rows = this.db
      .prepare('SELECT id, short_id, workspace, source_path FROM conversations')
      .all() as Array<{ id: string; short_id: string; workspace: string | null; source_path: string }>;
    let removed = 0;
    for (const r of rows) {
      if (isConversationExcluded({ id: r.id, shortId: r.short_id, workspace: r.workspace, sourcePath: r.source_path }, patterns)) {
        if (this.deleteConversation(r.id)) removed++;
      }
    }
    return removed;
  }

  public upsertConversations(convs: ImportedConversation[]): number {
    // Never index t3Memory's own LLM jobs that an agent CLI logged as a session.
    const internal = convs.filter((c) => isT3MemoryInternalPrompt(c.messages.find((m) => m.role === 'user')?.content));
    for (const c of internal) this.deleteConversation(c.id);
    if (internal.length > 0) convs = convs.filter((c) => !internal.includes(c));
    if (convs.length === 0) return 0;

    // Respect forgotten tombstones and user-configured exclude patterns.
    const excludePatterns = loadConfig().exclude;
    const filtered: ImportedConversation[] = [];
    for (const c of convs) {
      if (this.isForgotten(c.id)) continue;
      if (excludePatterns.length > 0 && isConversationExcluded(c, excludePatterns)) {
        this.deleteConversation(c.id);
        continue;
      }
      filtered.push(c);
    }
    convs = filtered;
    if (convs.length === 0) return 0;

    const getClean = this.db.prepare('SELECT clean_title, clean_summary FROM conversations WHERE id = ?');
    const upsertConv = this.db.prepare(`
      INSERT INTO conversations (
        id, short_id, source, external_id, host_id, title, summary, workspace, git_branch, model,
        files_touched_json, tags_json, body_preview, has_body, is_subagent, mirror_of,
        turn_count, message_count, char_count, created_at, updated_at,
        source_path, source_mtime_ms, indexed_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        short_id = excluded.short_id,
        host_id = excluded.host_id,
        title = excluded.title,
        summary = excluded.summary,
        workspace = COALESCE(excluded.workspace, conversations.workspace),
        git_branch = COALESCE(excluded.git_branch, conversations.git_branch),
        model = COALESCE(excluded.model, conversations.model),
        files_touched_json = excluded.files_touched_json,
        tags_json = excluded.tags_json,
        body_preview = excluded.body_preview,
        has_body = excluded.has_body,
        is_subagent = excluded.is_subagent,
        mirror_of = excluded.mirror_of,
        turn_count = excluded.turn_count,
        message_count = excluded.message_count,
        char_count = excluded.char_count,
        created_at = CASE WHEN excluded.created_at > 0 THEN excluded.created_at ELSE conversations.created_at END,
        updated_at = CASE WHEN excluded.updated_at > 0 THEN excluded.updated_at ELSE conversations.updated_at END,
        source_path = excluded.source_path,
        source_mtime_ms = excluded.source_mtime_ms,
        indexed_at = excluded.indexed_at
    `);

    const getOldIndexedMsgs = this.db.prepare(
      'SELECT id, content FROM messages WHERE conversation_id = ? AND is_fts_indexed = 1',
    );
    const delMsgFtsRow = this.db.prepare(
      "INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', ?, ?)",
    );
    const delMsgs = this.db.prepare('DELETE FROM messages WHERE conversation_id = ?');
    const getConvRowid = this.db.prepare('SELECT rowid FROM conversations WHERE id = ?');
    const delConvFts = this.db.prepare('DELETE FROM conversations_fts WHERE rowid = ?');

    const insMsg = this.db.prepare(`
      INSERT INTO messages (conversation_id, ordinal, role, content, tool_summary, model, is_fts_indexed, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insMsgFts = this.db.prepare('INSERT INTO messages_fts (rowid, content) VALUES (?, ?)');
    const insConvFts = this.db.prepare(`
      INSERT INTO conversations_fts (
        rowid, title, summary, workspace, files_touched, tags, body_preview
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const delConvFiles = this.db.prepare('DELETE FROM conversation_files WHERE conversation_id = ?');
    const insConvFile = this.db.prepare(
      'INSERT OR IGNORE INTO conversation_files (conversation_id, path_lc, basename_lc, reverse_path_lc) VALUES (?, ?, ?, ?)',
    );

    let count = 0;
    const now = Date.now();
    const maxMsgChars = loadConfig().maxStoredMessageChars;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const conv of convs) {
        const ws = normalizeWorkspacePath(conv.workspace);
        const shortId = this.uniqueShortId(conv.id, conv.source, conv.externalId);
        const turnCount = conv.messages.filter((m) => m.role === 'user').length;
        const storedContents = conv.messages.map((m) => trimOversizedMessage(m.content, maxMsgChars));
        const charCount = storedContents.reduce((sum, s) => sum + s.length, 0);

        const previewChunks: string[] = [];
        let previewLen = 0;
        for (const content of storedContents) {
          if (content.trim().length > 0 && previewLen < 2400) {
            const slice = content.slice(0, 500);
            previewChunks.push(slice);
            previewLen += slice.length;
          }
        }
        const bodyPreview = previewChunks.join('\n');

        // Preserve any LLM-cleaned title/summary across incremental syncs
        const prevClean = getClean.get(conv.id) as
          | { clean_title: string | null; clean_summary: string | null }
          | undefined;

        upsertConv.run(
          conv.id,
          shortId,
          conv.source,
          conv.externalId,
          conv.hostId || 'local',
          conv.title,
          conv.summary,
          ws,
          conv.gitBranch,
          conv.model,
          JSON.stringify(conv.filesTouched),
          JSON.stringify(conv.tags),
          bodyPreview,
          conv.hasBody ? 1 : 0,
          conv.isSubagent ? 1 : 0,
          conv.mirrorOf ?? null,
          turnCount,
          conv.messages.length,
          charCount,
          Math.round(conv.createdAt),
          Math.round(conv.updatedAt),
          conv.sourcePath,
          Math.round(conv.sourceMtimeMs),
          now,
        );

        const convRow = getConvRowid.get(conv.id) as { rowid: number };

        // External-content FTS5 requires deleting old FTS entries BEFORE deleting rows from `messages`
        const oldIndexed = getOldIndexedMsgs.all(conv.id) as Array<{ id: number; content: string }>;
        for (const old of oldIndexed) {
          delMsgFtsRow.run(old.id, old.content);
        }
        delMsgs.run(conv.id);
        delConvFts.run(convRow.rowid);

        // Only index canonical (non-mirror, non-subagent) messages into messages_fts
        const shouldIndexMsgs = !conv.isSubagent && !conv.mirrorOf;
        for (let mi = 0; mi < conv.messages.length; mi++) {
          const msg = conv.messages[mi];
          const content = storedContents[mi];
          const hasText = content.trim().length > 0;
          const willIndex = shouldIndexMsgs && hasText ? 1 : 0;
          const info = insMsg.run(
            conv.id,
            msg.ordinal,
            msg.role,
            content,
            msg.toolSummary ?? null,
            msg.model ?? null,
            willIndex,
            Math.round(msg.createdAt),
          );
          if (willIndex === 1) {
            insMsgFts.run(Number(info.lastInsertRowid), content);
          }
        }

        delConvFiles.run(conv.id);
        for (const f of conv.filesTouched) {
          const n = normalizeFileKey(f);
          if (n) insConvFile.run(conv.id, n.path, n.base, reverseString(n.path));
        }

        insConvFts.run(
          convRow.rowid,
          prevClean?.clean_title || conv.title,
          prevClean?.clean_summary || conv.summary,
          ws ?? '',
          conv.filesTouched.join(' '),
          conv.tags.join(' '),
          bodyPreview,
        );
        count++;
      }
      this.db.exec('COMMIT');
      this.vocabCache = null;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return count;
  }

  public setCleanMetadata(conversationId: string, cleanTitle: string, cleanSummary: string): boolean {
    const conv = this.getConversation(conversationId);
    if (!conv) return false;
    const ct = redactSecrets(cleanTitle.trim());
    const cs = redactSecrets(cleanSummary.trim());

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE conversations SET clean_title = ?, clean_summary = ? WHERE id = ?')
        .run(ct || null, cs || null, conv.id);

      const previewRow = this.db
        .prepare('SELECT rowid, body_preview FROM conversations WHERE id = ?')
        .get(conv.id) as { rowid: number; body_preview: string } | undefined;

      if (previewRow) {
        this.db.prepare('DELETE FROM conversations_fts WHERE rowid = ?').run(previewRow.rowid);
        this.db
          .prepare(
            `INSERT INTO conversations_fts (rowid, title, summary, workspace, files_touched, tags, body_preview)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            previewRow.rowid,
            ct || conv.title,
            cs || conv.summary,
            conv.workspace ?? '',
            conv.filesTouched.join(' '),
            conv.tags.join(' '),
            previewRow.body_preview ?? '',
          );
      }

      this.db.exec('COMMIT');
      this.vocabCache = null;
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // Imports replace messages in the same transaction as their conversation upsert.
  // In-place maintenance edits messages directly, so they have their own trigger.
  private initEmbeddingQueue(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS embedding_queue (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        revision TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS embedding_lease (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        owner TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_embedding_eligible ON conversations(updated_at DESC, created_at DESC)
        WHERE has_body = 1 AND is_subagent = 0 AND mirror_of IS NULL;
      CREATE TRIGGER IF NOT EXISTS embedding_insert AFTER INSERT ON conversations
        WHEN NEW.has_body = 1 AND NEW.is_subagent = 0 AND NEW.mirror_of IS NULL
        BEGIN
          INSERT INTO embedding_queue VALUES (NEW.id, hex(randomblob(16)));
        END;
      CREATE TRIGGER IF NOT EXISTS embedding_update AFTER UPDATE OF title, clean_title, summary,
        clean_summary, workspace, files_touched_json, has_body, is_subagent, mirror_of, message_count ON conversations
        BEGIN
          DELETE FROM embedding_queue WHERE conversation_id = NEW.id;
          INSERT INTO embedding_queue SELECT NEW.id, hex(randomblob(16))
            WHERE NEW.has_body = 1 AND NEW.is_subagent = 0 AND NEW.mirror_of IS NULL;
        END;
      CREATE TRIGGER IF NOT EXISTS embedding_message_update AFTER UPDATE OF content, role, ordinal ON messages
        BEGIN
          INSERT INTO embedding_queue SELECT id, hex(randomblob(16)) FROM conversations
            WHERE id = NEW.conversation_id AND has_body = 1 AND is_subagent = 0 AND mirror_of IS NULL
            ON CONFLICT(conversation_id) DO UPDATE SET revision = excluded.revision;
        END;
      CREATE TRIGGER IF NOT EXISTS embedding_missing AFTER DELETE ON embeddings
        BEGIN
          INSERT INTO embedding_queue SELECT id, hex(randomblob(16)) FROM conversations
            WHERE id = OLD.conversation_id AND has_body = 1 AND is_subagent = 0 AND mirror_of IS NULL
            ON CONFLICT(conversation_id) DO UPDATE SET revision = excluded.revision;
        END;
    `);
  }

  public hasPendingEmbeddings(model = DEFAULT_EMBED_MODEL): boolean {
    // Bump the prefix whenever the input builders or chunking rules change.
    return this.getMeta('embedding_inputs') !== `1:${model}` ||
      !!this.db.prepare('SELECT 1 FROM embedding_queue LIMIT 1').get();
  }

  public countEmbeddingCandidates(): number {
    return Number(this.db.prepare(
      'SELECT count(*) AS n FROM conversations WHERE has_body = 1 AND is_subagent = 0 AND mirror_of IS NULL',
    ).get()?.n);
  }

  public acquireEmbeddingLease(): string | null {
    const now = Date.now();
    const row = this.db.prepare(`
      INSERT INTO embedding_lease VALUES (1, hex(randomblob(16)), ?)
      ON CONFLICT(singleton) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
      WHERE expires_at <= ? RETURNING owner
    `).get(now + 60_000, now);
    return row ? String(row.owner) : null;
  }

  public renewEmbeddingLease(owner: string): void {
    const result = this.db.prepare('UPDATE embedding_lease SET expires_at = ? WHERE owner = ?')
      .run(Date.now() + 60_000, owner);
    if (!result.changes) throw new Error('Embedding lease lost');
  }

  public releaseEmbeddingLease(owner: string): void {
    this.db.prepare('DELETE FROM embedding_lease WHERE owner = ?').run(owner);
  }

  public prepareEmbeddingQueue(owner: string, model: string, force: boolean): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.renewEmbeddingLease(owner);
      if (force || this.getMeta('embedding_inputs') !== `1:${model}`) {
        this.db.exec(`
          DELETE FROM embedding_queue;
          INSERT INTO embedding_queue SELECT id, hex(randomblob(16)) FROM conversations
            WHERE has_body = 1 AND is_subagent = 0 AND mirror_of IS NULL
            ORDER BY updated_at DESC, created_at DESC;
        `);
        this.setMeta('embedding_inputs', `1:${model}`);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public nextEmbeddingBatch(owner: string, model: string): Array<{id: string; revision: string; hash: string | null}> {
    const rows = this.db.prepare(`
      SELECT q.conversation_id AS id, q.revision, e.text_hash AS hash
      FROM embedding_queue q LEFT JOIN embeddings e ON e.conversation_id = q.conversation_id AND e.model = ?
      ORDER BY q.rowid LIMIT 64
    `).all(model) as Array<{id: string; revision: string; hash: string | null}>;
    if (rows.length) return rows;
    // Another process may enqueue just as we finish. Release only if still empty.
    const released = this.db.prepare(
      'DELETE FROM embedding_lease WHERE owner = ? AND NOT EXISTS (SELECT 1 FROM embedding_queue)',
    ).run(owner);
    if (released.changes) return [];
    this.renewEmbeddingLease(owner);
    return this.nextEmbeddingBatch(owner, model);
  }

  // A migration can verify thousands of unchanged rows. Acknowledge them
  // together, but never delete a revision added while the batch was read.
  public acknowledgeUnchanged(owner: string, revisions: Array<[string, string]>): void {
    this.db.prepare(`
      DELETE FROM embedding_queue WHERE (conversation_id, revision) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
        AND EXISTS (SELECT 1 FROM embedding_lease WHERE owner = ?)
    `).run(JSON.stringify(revisions), owner);
  }

  public commitEmbeddingJob(owner: string, id: string, revision: string, save: () => void): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const job = this.db.prepare(`
        DELETE FROM embedding_queue WHERE conversation_id = ? AND revision = ?
        AND EXISTS (SELECT 1 FROM embedding_lease WHERE owner = ?)
      `).run(id, revision, owner);
      if (job.changes) save();
      this.db.exec('COMMIT');
      return !!job.changes;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // --- Embeddings Persistence ---

  public saveEmbedding(conversationId: string, model: string, textHash: string, vector: Float32Array): void {
    const bytes = quantizeVectorInt8(vector);
    this.db
      .prepare(
        `INSERT INTO embeddings (conversation_id, model, dim, text_hash, vector, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           model = excluded.model,
           dim = excluded.dim,
           text_hash = excluded.text_hash,
           vector = excluded.vector,
           updated_at = excluded.updated_at`,
      )
      .run(conversationId, model, vector.length, textHash, bytes, Date.now());
    this.embeddingCache = null;
  }

  public getEmbeddingHashes(model: string): Map<string, string> {
    const rows = this.db
      .prepare('SELECT conversation_id, text_hash FROM embeddings WHERE model = ?')
      .all(model) as Array<{ conversation_id: string; text_hash: string }>;
    const map = new Map<string, string>();
    for (const r of rows) map.set(String(r.conversation_id), String(r.text_hash));
    return map;
  }

  /** Ordered chunk text hashes for a conversation (used to skip unchanged chunk sets). */
  public getChunkHashes(conversationId: string, model: string): string[] {
    const rows = this.db
      .prepare('SELECT text_hash FROM chunk_embeddings WHERE conversation_id = ? AND model = ? ORDER BY chunk_index ASC')
      .all(conversationId, model) as Array<{ text_hash: string }>;
    return rows.map((r) => String(r.text_hash));
  }

  /** Replace all chunk vectors of a conversation atomically. */
  public saveChunkEmbeddings(
    conversationId: string,
    model: string,
    chunks: Array<{ startOrdinal: number; endOrdinal: number; textHash: string; vector: Float32Array }>,
  ): void {
    this.db.exec('SAVEPOINT chunk_write');
    try {
      this.db.prepare('DELETE FROM chunk_embeddings WHERE conversation_id = ?').run(conversationId);
      const ins = this.db.prepare(
        `INSERT INTO chunk_embeddings (conversation_id, chunk_index, start_ordinal, end_ordinal, model, text_hash, vector)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      chunks.forEach((c, i) => {
        ins.run(
          conversationId,
          i,
          c.startOrdinal,
          c.endOrdinal,
          model,
          c.textHash,
          quantizeVectorInt8(c.vector),
        );
      });
      this.db.exec('RELEASE chunk_write');
    } catch (err) {
      this.db.exec('ROLLBACK TO chunk_write; RELEASE chunk_write');
      throw err;
    }
    this.chunkCache = null;
  }

  /** Stored chunk vectors of one conversation, in chunk order. */
  public getChunkVectors(conversationId: string): Float32Array[] {
    const rows = this.db
      .prepare('SELECT vector FROM chunk_embeddings WHERE conversation_id = ? ORDER BY chunk_index ASC')
      .all(conversationId) as Array<{ vector: Uint8Array }>;
    return rows.map((r) => decodeVectorToFloat32(r.vector));
  }

  public getChunkCount(): number {
    const r = this.db.prepare('SELECT COUNT(*) AS cnt FROM chunk_embeddings').get() as { cnt: number };
    return Number(r?.cnt ?? 0);
  }

  private getChunksInMemory(): Map<string, ChunkVector[]> {
    this.refreshSearchCaches();
    if (this.chunkCache) return this.chunkCache;
    const map = new Map<string, ChunkVector[]>();
    const rows = this.db
      .prepare('SELECT conversation_id, start_ordinal, end_ordinal, vector FROM chunk_embeddings ORDER BY conversation_id, chunk_index')
      .all() as Array<{ conversation_id: string; start_ordinal: number; end_ordinal: number; vector: Uint8Array }>;
    for (const r of rows) {
      const list = map.get(String(r.conversation_id)) ?? [];
      list.push({
        startOrdinal: Number(r.start_ordinal),
        endOrdinal: Number(r.end_ordinal),
        vector: decodeVectorToQuantized(r.vector),
      });
      map.set(String(r.conversation_id), list);
    }
    this.chunkCache = map;
    return map;
  }

  /**
   * Best-matching chunk per conversation for a query vector (max cosine).
   * Single-conversation queries (e.g. read({focus})) query SQLite directly instead of loading
   * every chunk in the database into RAM; large corpora optionally restrict to `candidateIds`.
   */
  public bestChunkMatches(
    queryVector: Float32Array,
    conversationId?: string,
    candidateIds?: Set<string>,
  ): Map<string, { sim: number; startOrdinal: number }> {
    const out = new Map<string, { sim: number; startOrdinal: number }>();

    if (conversationId) {
      const rows = this.db
        .prepare('SELECT start_ordinal, end_ordinal, vector FROM chunk_embeddings WHERE conversation_id = ? ORDER BY chunk_index ASC')
        .all(conversationId) as Array<{ start_ordinal: number; end_ordinal: number; vector: Uint8Array }>;
      let best: { sim: number; startOrdinal: number } | null = null;
      for (const r of rows) {
        const q = decodeVectorToQuantized(r.vector, queryVector.length);
        if (q.data.length !== queryVector.length) continue;
        const sim = dotProductQuantized(queryVector, q);
        if (!best || sim > best.sim) best = { sim, startOrdinal: Number(r.start_ordinal) };
      }
      if (best) out.set(conversationId, best);
      return out;
    }

    const chunks = this.getChunksInMemory();
    const iter =
      candidateIds && candidateIds.size > 0 && chunks.size > 200
        ? Array.from(candidateIds).map((cid) => [cid, chunks.get(cid) ?? []] as const)
        : chunks.entries();
    for (const [cid, list] of iter) {
      let best: { sim: number; startOrdinal: number } | null = null;
      for (const c of list) {
        if (c.vector.data.length !== queryVector.length) continue;
        const sim = dotProductQuantized(queryVector, c.vector);
        if (!best || sim > best.sim) best = { sim, startOrdinal: c.startOrdinal };
      }
      if (best) out.set(cid, best);
    }
    return out;
  }

  /** user/assistant messages in order, for chunking. */
  public getDialogue(conversationId: string): Array<{ ordinal: number; role: string; content: string }> {
    return (
      this.db
        .prepare(
          `SELECT ordinal, role, content FROM messages
           WHERE conversation_id = ? AND role IN ('user', 'assistant') ORDER BY ordinal ASC`,
        )
        .all(conversationId) as Array<{ ordinal: number; role: string; content: string }>
    ).map((r) => ({ ordinal: Number(r.ordinal), role: String(r.role), content: String(r.content) }));
  }

  // PRAGMA data_version changes on commits by other connections, including the embed worker.
  private refreshSearchCaches(): number {
    const { data_version } = this.db.prepare('PRAGMA data_version').get() as { data_version: number };
    if (this.cacheDataVersion !== data_version) {
      this.invalidateVectorCaches();
      this.vocabCache = null;
      this.cacheDataVersion = data_version;
    }
    return data_version;
  }

  public readRevision(): string {
    const { changes } = this.db.prepare('SELECT total_changes() AS changes').get() as { changes: number };
    return this.refreshSearchCaches() + '/' + changes;
  }

  public invalidateVectorCaches(): void {
    this.embeddingCache = null;
    this.chunkCache = null;
  }

  public getEmbeddingCount(): number {
    const r = this.db.prepare('SELECT COUNT(*) AS cnt FROM embeddings').get() as { cnt: number };
    return Number(r?.cnt ?? 0);
  }

  private getEmbeddingsInMemory(): Map<string, QuantizedVector> {
    this.refreshSearchCaches();
    if (this.embeddingCache) return this.embeddingCache;
    const map = new Map<string, QuantizedVector>();
    const rows = this.db
      .prepare('SELECT conversation_id, dim, vector FROM embeddings')
      .all() as Array<{ conversation_id: string; dim: number; vector: Uint8Array }>;
    for (const r of rows) {
      if (!r.vector) continue;
      map.set(String(r.conversation_id), decodeVectorToQuantized(r.vector, Number(r.dim)));
    }
    this.embeddingCache = map;
    return map;
  }

  // --- List / Read / Outline ---

  public listConversations(opts: ListOptions = {}): ConversationRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (!opts.includeCatalogOnly) clauses.push('has_body = 1');
    if (!opts.includeSubagents) clauses.push('is_subagent = 0');
    if (opts.source) {
      clauses.push('source = ?');
      params.push(opts.source);
    } else {
      clauses.push('mirror_of IS NULL');
    }
    if (opts.workspace) {
      const norm = normalizeWorkspacePath(opts.workspace);
      if (norm) {
        clauses.push("LOWER(COALESCE(workspace, '')) LIKE ?");
        params.push(`%${norm.toLowerCase()}%`);
      }
    }
    if (typeof opts.sinceMs === 'number' && opts.sinceMs > 0) {
      clauses.push('updated_at >= ?');
      params.push(opts.sinceMs);
    }
    if (typeof opts.untilMs === 'number' && opts.untilMs > 0) {
      clauses.push('updated_at <= ?');
      params.push(opts.untilMs);
    }
    if (opts.branch?.trim()) {
      clauses.push('LOWER(git_branch) = ?');
      params.push(opts.branch.trim().toLowerCase());
    }
    if (opts.file?.trim()) {
      const ids = [...this.findConversationIdsByFile(opts.file)];
      if (ids.length === 0) return [];
      clauses.push(`id IN (${ids.map(() => '?').join(',')})`);
      params.push(...ids);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 1000));
    const offset = Math.max(0, opts.offset ?? 0);

    const rows = this.db
      .prepare(
        `SELECT * FROM conversations ${where} ORDER BY updated_at DESC, created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Record<string, unknown>[];

    return rows.map(mapConversationRow);
  }

  public getConversation(idOrShortOrExternal: string): ConversationRow | null {
    const key = idOrShortOrExternal.trim();
    if (!key) return null;

    const direct = this.db
      .prepare('SELECT * FROM conversations WHERE id = ? OR short_id = ? ORDER BY has_body DESC, mirror_of IS NULL DESC LIMIT 1')
      .get(key, key.toLowerCase()) as Record<string, unknown> | undefined;
    if (direct) return mapConversationRow(direct);

    const byExt = this.db
      .prepare(
        `SELECT * FROM conversations
         WHERE external_id = ? OR external_id LIKE ? OR id LIKE ?
         ORDER BY has_body DESC, mirror_of IS NULL DESC, updated_at DESC
         LIMIT 1`,
      )
      .get(key, `${key}%`, `%${key}%`) as Record<string, unknown> | undefined;
    return byExt ? mapConversationRow(byExt) : null;
  }

  public getConversationOutline(conversationId: string, maxTurns = 24): OutlineEntry[] {
    const conv = this.getConversation(conversationId);
    if (!conv) return [];
    // On long threads, sample positions from the covering index before
    // loading message text. Keep the two reads in one SQLite snapshot.
    const sample = conv.messageCount > 120 && maxTurns <= 60;
    if (sample) this.db.exec('SAVEPOINT outline_page');
    try {
      return this.sampleOutline(conv.id, maxTurns, sample);
    } finally {
      if (sample) this.db.exec('RELEASE outline_page');
    }
  }

  private sampleOutline(id: string, maxTurns: number, sample: boolean): OutlineEntry[] {
    const rows = this.db
      .prepare(
        `SELECT ordinal, role ${sample ? '' : ', content, tool_summary, created_at'}
         FROM messages
         WHERE conversation_id = ? AND role IN ('user', 'assistant')
         ORDER BY ordinal ASC`,
      )
      .all(id) as Array<{
        ordinal: number;
        role: string;
        content: string;
        tool_summary: string | null;
        created_at: number;
      }>;

    // Sample user positions first. Only selected previews need redaction and sentence parsing.
    const positions: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].role === 'user') positions.push(i);
    }
    let selected = positions;
    if (positions.length > maxTurns) {
      const head = Math.ceil(maxTurns * 0.4);
      const tail = Math.floor(maxTurns * 0.45);
      const middle = maxTurns - head - tail;
      selected = positions.slice(0, head);
      for (let k = 0; k < middle; k++) {
        const idx = head + Math.floor(((k + 0.5) * (positions.length - tail - head)) / middle);
        if (positions[idx] !== undefined) selected.push(positions[idx]);
      }
      selected.push(...positions.slice(positions.length - tail));
    }

    if (sample && selected.length) {
      const positionsByOrdinal = new Map<number, number>();
      for (const i of selected) {
        positionsByOrdinal.set(rows[i].ordinal, i);
        if (rows[i + 1]?.role === 'assistant') positionsByOrdinal.set(rows[i + 1].ordinal, i + 1);
      }
      const ordinals = [...positionsByOrdinal.keys()];
      const selectedRows = this.db.prepare(
        `SELECT ordinal, role, content, tool_summary, created_at FROM messages
         WHERE conversation_id = ? AND ordinal IN (${ordinals.map(() => '?').join(',')})`,
      ).all(id, ...ordinals) as typeof rows;
      for (const row of selectedRows) rows[positionsByOrdinal.get(row.ordinal)!] = row;
    }

    return selected.map((i) => {
      const r = rows[i];
      const nextAsst = rows[i + 1]?.role === 'assistant' ? rows[i + 1] : null;
      const userText = redactSecrets(String(r.content));
      return {
        ordinal: Number(r.ordinal),
        createdAt: Number(r.created_at),
        userPreview: firstMeaningfulSentence(userText, 95) || truncate(userText, 95),
        replyPreview: nextAsst ? firstMeaningfulSentence(redactSecrets(String(nextAsst.content)), 95) : '',
        tools: nextAsst?.tool_summary ? truncate(redactSecrets(String(nextAsst.tool_summary)), 60) : null,
      };
    });
  }

  public findBestOrdinalInConversation(conversationId: string, focusQuery: string): number | null {
    const conv = this.getConversation(conversationId);
    if (!conv || !focusQuery.trim()) return null;
    const parsed = parseSearchQuery(focusQuery);
    const expr = buildFtsExprFromTerms(parsed.phrases, parsed.terms, 'OR');
    if (expr) {
      try {
        const row = this.db
          .prepare(
            `SELECT m.ordinal
             FROM messages_fts
             JOIN messages m ON m.id = messages_fts.rowid
             WHERE messages_fts MATCH ? AND m.conversation_id = ?
             ORDER BY bm25(messages_fts) ASC
             LIMIT 1`,
          )
          .get(expr, conv.id) as { ordinal: number } | undefined;
        if (row) return Number(row.ordinal);
      } catch {
        // fallback below
      }
    }
    const like = `%${focusQuery.trim().toLowerCase()}%`;
    const sub = this.db
      .prepare('SELECT ordinal FROM messages WHERE conversation_id = ? AND LOWER(content) LIKE ? ORDER BY ordinal ASC LIMIT 1')
      .get(conv.id, like) as { ordinal: number } | undefined;
    return sub ? Number(sub.ordinal) : null;
  }

  public readConversation(opts: ReadOptions): {
    conversation: ConversationRow;
    messages: MessageRow[];
    outline?: OutlineEntry[];
    focusOrdinal?: number | null;
    totalMessages: number;
    returnedRange: { startOrdinal: number; endOrdinal: number };
    truncated: boolean;
  } | null {
    const conv = this.getConversation(opts.conversationId);
    if (!conv) return null;

    if (opts.mode === 'outline') {
      const outline = this.getConversationOutline(conv.id, Math.max(4, Math.min(opts.turnLimit ?? 24, 60)));
      return {
        conversation: conv,
        messages: [],
        outline,
        totalMessages: conv.messageCount,
        returnedRange: {
          startOrdinal: outline[0]?.ordinal ?? 0,
          endOrdinal: outline[outline.length - 1]?.ordinal ?? 0,
        },
        truncated: outline.length < conv.turnCount,
      };
    }

    const where = `conversation_id = ? ${opts.includeTools ? '' : "AND role IN ('user', 'assistant')"}`;
    const limit = Math.max(1, Math.min(opts.turnLimit ? opts.turnLimit * 2 : 12, 120));
    let focusOrdinal = typeof opts.around === 'number' ? opts.around : null;
    if (focusOrdinal === null && opts.focus?.trim()) {
      focusOrdinal = this.findBestOrdinalInConversation(conv.id, opts.focus);
    }

    // Keep the counts and page in one snapshot. Ordinals may have gaps,
    // so compute offsets among visible messages rather than subtracting ordinals.
    let totalMessages: number;
    let sliced: Record<string, unknown>[];
    this.db.exec('SAVEPOINT read_page');
    try {
      totalMessages = Number(this.db.prepare(`SELECT count(*) AS n FROM messages WHERE ${where}`).get(conv.id)?.n);
      const offset = Math.max(0, opts.offset ?? 0);
      let start = offset;
      let end = Math.min(totalMessages, start + limit);
      if (focusOrdinal !== null) {
        const win = Math.max(1, Math.min(opts.window ?? Math.ceil(limit / 2), 20));
        const before = this.db.prepare(`SELECT count(*) AS n FROM messages WHERE ${where} AND ordinal < ?`)
          .get(conv.id, focusOrdinal);
        const idx = Math.min(Number(before?.n), Math.max(0, totalMessages - 1));
        start = Math.max(0, idx - win);
        end = Math.min(totalMessages, idx + win + 1);
      } else if (opts.fromEnd) {
        end = Math.max(0, totalMessages - offset);
        start = Math.max(0, end - limit);
      }
      const skip = Math.trunc(Math.min(start, totalMessages));
      sliced = this.db.prepare(
        `SELECT id, conversation_id, ordinal, role, content, tool_summary, model, created_at
         FROM messages WHERE ${where} ORDER BY ordinal ASC LIMIT ? OFFSET ?`,
      ).all(conv.id, Math.max(0, Math.trunc(end) - skip), skip);
    } finally {
      this.db.exec('RELEASE read_page');
    }

    const maxChars = Math.max(200, Math.min(opts.maxCharsPerMessage ?? 1000, 20000));
    let truncated = sliced.length < totalMessages;
    const messages: MessageRow[] = sliced.map((r) => {
      const rawContent = redactSecrets(String(r.content ?? ''));
      if (rawContent.length > maxChars) truncated = true;
      return {
        id: Number(r.id),
        conversationId: String(r.conversation_id),
        ordinal: Number(r.ordinal),
        role: String(r.role) as MessageRow['role'],
        content: truncate(rawContent, maxChars),
        toolSummary: r.tool_summary ? truncate(redactSecrets(String(r.tool_summary)), 180) : null,
        model: r.model ? String(r.model) : null,
        createdAt: Number(r.created_at),
      };
    });

    return {
      conversation: conv,
      messages,
      focusOrdinal,
      totalMessages,
      returnedRange: {
        startOrdinal: messages.length > 0 ? messages[0].ordinal : 0,
        endOrdinal: messages.length > 0 ? messages[messages.length - 1].ordinal : 0,
      },
      truncated,
    };
  }

  // --- Ultra-Fast Multi-Channel Hybrid RRF Search (FTS5 + Fuzzy + Concept + Optional Local ONNX Vectors) ---

  private getMetaVocabulary(): Set<string> {
    this.refreshSearchCaches();
    if (this.vocabCache) return this.vocabCache;
    const vocab = new Set<string>();
    const rows = this.db
      .prepare('SELECT COALESCE(clean_title, title) AS t, COALESCE(clean_summary, summary) AS s, workspace, files_touched_json FROM conversations WHERE is_subagent = 0')
      .all() as Array<{ t: string; s: string; workspace: string | null; files_touched_json: string }>;
    for (const r of rows) {
      for (const w of extractVocabWords(`${r.t} ${r.s} ${r.workspace ?? ''} ${r.files_touched_json}`)) {
        vocab.add(w);
      }
    }
    this.vocabCache = vocab;
    return vocab;
  }

  // Reuse only query-dependent work. Recompute filters and recency on every call.
  private lastLexical?: { revision: string; query: string; value: ReturnType<T3MemoryDatabase['rankLexical']> };
  private readonly recentSnippets = new Map<string, SearchHit['snippets'][]>();
  private snippetRevision?: string;

  public prepareHybridSearch(options: SearchOptions) {
    const opts = { ...options, queryVector: null };
    const revision = this.readRevision();
    const state: { lexical?: ReturnType<T3MemoryDatabase['rankLexical']> } = {};
    if (this.lastLexical?.revision === revision && this.lastLexical.query === options.query) {
      state.lexical = this.lastLexical.value;
    }
    const hits = this.runSearch(opts, state);
    if (state.lexical && options.query.length <= 512) {
      this.lastLexical = { revision, query: options.query, value: state.lexical };
    }
    return {
      hits,
      finish: (queryVector: Float32Array | null) =>
        this.runSearch({ ...opts, queryVector }, revision === this.readRevision() ? state : undefined),
    };
  }

  public searchConversations(opts: SearchOptions): SearchHit[] {
    return this.runSearch(opts);
  }

  private runSearch(opts: SearchOptions, state?: { lexical?: ReturnType<T3MemoryDatabase['rankLexical']> }): SearchHit[] {
    const rawQuery = opts.query.trim();
    if (!rawQuery) {
      return this.listConversations({
        source: opts.source,
        file: opts.file,
        branch: opts.branch,
        workspace: opts.workspace,
        sinceMs: opts.sinceMs,
        untilMs: opts.untilMs,
        limit: opts.limit ?? 6,
        includeCatalogOnly: opts.includeCatalogOnly,
        includeSubagents: opts.includeSubagents,
      }).map((conversation) => ({ conversation, score: 1, snippets: [] }));
    }

    const limit = Math.max(1, Math.min(opts.limit ?? 6, 50));
    const fileIds = opts.file?.trim() ? this.findConversationIdsByFile(opts.file) : null;
    if (fileIds && fileIds.size === 0) return [];
    opts = { ...opts, allowedIds: fileIds };
    const parsed = parseSearchQuery(rawQuery);
    const { phrases, terms } = parsed;
    if (!phrases.length && !terms.length && !opts.queryVector) return this.runSubstringFallback(rawQuery, opts, limit);
    const lexical = state?.lexical ?? this.rankLexical(parsed);
    if (state) state.lexical = lexical;
    const hits = this.runHybridRrfSearch(parsed, opts, limit, lexical);
    return hits.length ? hits : this.runSubstringFallback(rawQuery, opts, limit);
  }

  private rankLexical({ phrases, terms }: ReturnType<typeof parseSearchQuery>) {
    const strictExpr = buildFtsExprFromTerms(phrases, terms, 'AND');
    const relaxedExpr = buildFtsExprFromTerms(phrases, terms, 'OR');

    // Only run JS Levenshtein vocab scan on query terms that have ZERO direct FTS hits (saves ~10ms on clean queries!)
    const unmatchedTerms = terms.filter((t) => {
      if (t.length < 4 || !/^[a-z0-9]+$/i.test(t)) return false;
      const singleExpr = buildFtsExprFromTerms([], [t], 'OR');
      try {
        const hit = this.db
          .prepare('SELECT 1 FROM conversations_fts WHERE conversations_fts MATCH ? LIMIT 1')
          .get(singleExpr);
        return !hit;
      } catch {
        return false;
      }
    });
    const fuzzyTerms = unmatchedTerms.length > 0 ? findFuzzyVocabMatches(unmatchedTerms, this.getMetaVocabulary()) : [];
    const fuzzyOrExpr =
      fuzzyTerms.length > 0
        ? buildFtsExprFromTerms(phrases, [...terms, ...fuzzyTerms], 'OR')
        : relaxedExpr;

    const conceptTerms = expandConceptTerms(terms);
    const conceptExpr =
      conceptTerms.length > 0
        ? buildFtsExprFromTerms([], [...terms, ...fuzzyTerms, ...conceptTerms], 'OR')
        : '';

    const rrfScores = new Map<string, number>();

    const runMetaChannel = (expr: string, weight: number, maxRows = 50) => {
      if (!expr) return;
      try {
        const rows = this.db
          .prepare(
            `SELECT c.id AS conversation_id
             FROM conversations_fts
             JOIN conversations c ON c.rowid = conversations_fts.rowid
             WHERE conversations_fts MATCH ?
             ORDER BY bm25(conversations_fts, 10.0, 5.0, 4.0, 3.0, 4.0, 1.0) ASC
             LIMIT ?`,
          )
          .all(expr, maxRows) as Array<{ conversation_id: string }>;
        rows.forEach((r, idx) => addRrf(rrfScores, String(r.conversation_id), idx, weight));
      } catch {
        // ignore FTS syntax edge cases
      }
    };

    // Fast message ID ranking channel (NO snippet() computation on 180 rows — deferred to top-K winners only!)
    const runMsgRankChannel = (expr: string, weight: number, maxRows = 90) => {
      if (!expr) return;
      try {
        const rows = this.db
          .prepare(
            `SELECT m.conversation_id
             FROM messages_fts
             JOIN messages m ON m.id = messages_fts.rowid
             WHERE messages_fts MATCH ?
             ORDER BY bm25(messages_fts) ASC
             LIMIT ?`,
          )
          .all(expr, maxRows) as Array<{ conversation_id: string }>;
        const seen = new Set<string>();
        let rank = 0;
        for (const r of rows) {
          const cid = String(r.conversation_id);
          if (!seen.has(cid)) {
            seen.add(cid);
            addRrf(rrfScores, cid, rank++, weight);
          }
        }
      } catch {
        // ignore
      }
    };

    // Channel 1 & 2: Metadata strict AND + relaxed/fuzzy OR (~1ms!)
    runMetaChannel(strictExpr, 2.2, 40);
    if (fuzzyOrExpr && fuzzyOrExpr !== strictExpr) {
      runMetaChannel(fuzzyOrExpr, 1.5, 70);
    }

    // Channel 3: Verbatim message ranking (strict AND + relaxed/fuzzy OR)
    runMsgRankChannel(strictExpr, 1.8, 70);
    if (fuzzyOrExpr && fuzzyOrExpr !== strictExpr) {
      runMsgRankChannel(fuzzyOrExpr, 1.0, 80);
    }

    // Channel 4: Concept expansion on fast conversations_fts (~1ms)
    if (conceptExpr) {
      runMetaChannel(conceptExpr, 0.9, 50);
    }

    return { strictExpr, fuzzyOrExpr, conceptExpr, conceptTerms, fuzzyTerms, rrfScores };
  }

  private runHybridRrfSearch(
    parsed: ReturnType<typeof parseSearchQuery>,
    opts: SearchOptions,
    limit: number,
    lexical: ReturnType<T3MemoryDatabase['rankLexical']>,
  ): SearchHit[] {
    const { phrases, terms } = parsed;
    const { strictExpr, fuzzyOrExpr, conceptExpr, conceptTerms, fuzzyTerms } = lexical;
    const rrfScores = opts.queryVector ? new Map(lexical.rrfScores) : lexical.rrfScores;

    // Channel 5: Local ONNX Vector Cosine Similarity (<0.2ms in RAM when queryVector is provided!)
    const vectorSims = new Map<string, number>();
    const chunkHits = new Map<string, { sim: number; startOrdinal: number }>();
    if (opts.queryVector) {
      const embMap = this.getEmbeddingsInMemory();
      const convCandidates = new Set<string>(rrfScores.keys());
      if (embMap.size > 0) {
        const scored: Array<{ id: string; sim: number }> = [];
        for (const [cid, vec] of embMap) {
          if (vec.data.length !== opts.queryVector.length) continue;
          const sim = dotProductQuantized(opts.queryVector, vec);
          if (sim >= 0.42) {
            scored.push({ id: cid, sim });
            vectorSims.set(cid, sim);
          }
        }
        scored.sort((a, b) => b.sim - a.sim);
        scored.slice(0, 60).forEach((s) => convCandidates.add(s.id));
        scored.slice(0, 35).forEach((s, idx) => {
          // Strong semantic weight when vector similarity is genuinely high (>0.62)
          const w = s.sim >= 0.65 ? 2.6 : s.sim >= 0.55 ? 1.8 : 1.0;
          addRrf(rrfScores, s.id, idx, w);
        });
      }
      // Channel 6: long-thread chunk windows, candidate-filtered on large corpora.
      const chunkRanked = [...this.bestChunkMatches(opts.queryVector, undefined, convCandidates)]
        .filter(([, m]) => m.sim >= 0.55)
        .sort((a, b) => b[1].sim - a[1].sim)
        .slice(0, 10);
      chunkRanked.forEach(([cid, m], idx) => {
        chunkHits.set(cid, m);
        addRrf(rrfScores, cid, idx, m.sim >= 0.62 ? 1.4 : 0.7);
      });
    }

    if (rrfScores.size === 0) return [];

    // Fetch candidate rows and score with length normalization + title/meta coverage + recency + workspace
    const ids = Array.from(rrfScores.keys());
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM conversations WHERE id IN (${placeholders})`)
      .all(...ids) as Record<string, unknown>[];

    const filterWs = opts.workspace ? normalizeWorkspacePath(opts.workspace)?.toLowerCase() : null;
    const boostWs = opts.boostWorkspace ? normalizeWorkspacePath(opts.boostWorkspace)?.toLowerCase() : null;
    const now = Date.now();
    const rawLower = parsed.raw.toLowerCase();
    const allQueryTokens = [...phrases, ...terms];
    const hasFuzzy = fuzzyTerms.length > 0;

    const results: SearchHit[] = [];
    for (const raw of rows) {
      const conv = mapConversationRow(raw);
      if (!opts.includeCatalogOnly && !conv.hasBody) continue;
      if (!opts.includeSubagents && conv.isSubagent) continue;
      if (opts.source) {
        if (conv.source !== opts.source) continue;
      } else if (conv.mirrorOf) {
        continue;
      }
      if (filterWs && !(conv.workspace || '').toLowerCase().includes(filterWs)) continue;
      if (!passesFileBranchFilter(conv, opts)) continue;
      if (typeof opts.sinceMs === 'number' && conv.updatedAt < opts.sinceMs) continue;
      if (typeof opts.untilMs === 'number' && conv.updatedAt > opts.untilMs) continue;

      let score = (rrfScores.get(conv.id) ?? 0) * 100;

      // Length normalization: prevent 5,888-message mega-threads from hijacking focused chats
      if (conv.messageCount > 30) {
        score /= 1 + 0.45 * Math.log10(conv.messageCount / 20);
      }

      const displayTitle = conv.cleanTitle || conv.title;
      const displaySummary = conv.cleanSummary || conv.summary;

      if (allQueryTokens.length > 0) {
        const titleCov = countTermCoverage(allQueryTokens, displayTitle, hasFuzzy) / allQueryTokens.length;
        const metaText = `${displayTitle} ${displaySummary} ${conv.workspace ?? ''} ${conv.filesTouched.join(' ')}`;
        const metaCov = countTermCoverage(allQueryTokens, metaText, hasFuzzy) / allQueryTokens.length;
        const conceptCov =
          conceptTerms.length > 0
            ? Math.min(1, countTermCoverage(conceptTerms, `${displayTitle} ${displaySummary}`, false) / Math.max(2, allQueryTokens.length))
            : 0;

        if (displayTitle.toLowerCase().includes(rawLower) && rawLower.length >= 5) {
          score *= 1.55;
        }
        score *= 0.6 + 0.65 * metaCov + 0.55 * titleCov + 0.35 * conceptCov;
      }

      // Bonus for high semantic vector cosine similarity
      const vSim = vectorSims.get(conv.id);
      if (vSim !== undefined && vSim >= 0.62) {
        score *= 1 + (vSim - 0.55) * 1.1;
      }

      // Gentle recency boost (+20% decay)
      if (conv.updatedAt > 0) {
        const ageDays = Math.max(0, (now - conv.updatedAt) / (1000 * 60 * 60 * 24));
        score *= 1 + 0.2 / (1 + ageDays / 14);
      }

      // Current workspace affinity boost (+30%)
      if (boostWs && conv.workspace) {
        const convWs = conv.workspace.toLowerCase();
        if (convWs === boostWs || convWs.includes(boostWs) || boostWs.includes(convWs)) {
          score *= 1.3;
        }
      }

      if (!conv.hasBody) score *= 0.4;

      results.push({
        conversation: conv,
        score: Math.round(score * 100) / 100,
        snippets: [],
      });
    }

    results.sort((a, b) => b.score - a.score || b.conversation.updatedAt - a.conversation.updatedAt);
    const topSlice = results.slice(0, limit);

    // Deferred snippet extraction: compute snippet() ONLY for the final top-K winners!
    const snippetExpr = fuzzyOrExpr || strictExpr || conceptExpr;
    if (topSlice.length > 0 && snippetExpr) {
      this.attachTopSnippets(topSlice, snippetExpr, terms);
    }
    // Semantic-only hits inside long threads: point at the matching window instead of nothing.
    for (const h of topSlice) {
      const ch = chunkHits.get(h.conversation.id);
      if (h.snippets.length > 0 || !ch) continue;
      const row = this.db
        .prepare('SELECT role, content, created_at FROM messages WHERE conversation_id = ? AND ordinal = ?')
        .get(h.conversation.id, ch.startOrdinal) as { role: string; content: string; created_at: number } | undefined;
      if (row) {
        h.snippets.push({
          role: String(row.role),
          ordinal: ch.startOrdinal,
          snippet: `~ ${truncate(redactSecrets(String(row.content).replace(/\s+/g, ' ')), 110)}`,
          createdAt: Number(row.created_at),
        });
      }
    }

    return topSlice;
  }

  private attachTopSnippets(hits: SearchHit[], matchExpr: string, queryTerms: string[]): void {
    const bodyIds = hits.filter((h) => h.conversation.hasBody).map((h) => h.conversation.id);
    if (bodyIds.length === 0) return;

    const revision = this.readRevision();
    if (revision !== this.snippetRevision) {
      this.recentSnippets.clear();
      this.snippetRevision = revision;
    }
    // Include catalog-only positions so snippets cannot shift between rows.
    const key = JSON.stringify([matchExpr, queryTerms, hits.map(h => h.conversation.id)]);
    const cached = this.recentSnippets.get(key);
    if (cached) {
      hits.forEach((hit, i) => { hit.snippets = cached[i].map(s => ({ ...s })); });
      return;
    }

    const placeholders = bodyIds.map(() => '?').join(',');
    try {
      const rows = this.db
        .prepare(
          `SELECT m.conversation_id,
                  m.ordinal,
                  m.role,
                  m.created_at,
                  snippet(messages_fts, 0, '«', '»', '…', 16) AS snip
           FROM messages_fts
           JOIN messages m ON m.id = messages_fts.rowid
           WHERE messages_fts MATCH ? AND m.conversation_id IN (${placeholders})
           ORDER BY bm25(messages_fts) ASC
           LIMIT ?`,
        )
        .all(matchExpr, ...bodyIds, bodyIds.length * 4) as Array<{
          conversation_id: string;
          ordinal: number;
          role: string;
          created_at: number;
          snip: string;
        }>;

      const byConv = new Map<string, Array<{ role: string; ordinal: number; snippet: string; createdAt: number; cov: number }>>();
      for (const r of rows) {
        const cid = String(r.conversation_id);
        const list = byConv.get(cid) ?? [];
        if (list.some((x) => x.ordinal === Number(r.ordinal))) continue;
        const cleanSnip = redactSecrets(String(r.snip ?? '').replace(/\s+/g, ' ').trim());
        list.push({
          role: String(r.role),
          ordinal: Number(r.ordinal),
          snippet: truncate(cleanSnip, 130),
          createdAt: Number(r.created_at ?? 0),
          cov: countTermCoverage(queryTerms, cleanSnip, false),
        });
        byConv.set(cid, list);
      }

      for (const h of hits) {
        const list = byConv.get(h.conversation.id);
        if (list && list.length > 0) {
          list.sort((a, b) => b.cov - a.cov);
          h.snippets = list.slice(0, 2).map(({ role, ordinal, snippet, createdAt }) => ({
            role,
            ordinal,
            snippet,
            createdAt,
          }));
        }
      }
      if (key.length <= 8192) {
        if (this.recentSnippets.size >= 4) this.recentSnippets.delete(this.recentSnippets.keys().next().value!);
        this.recentSnippets.set(key, hits.map(h => h.snippets.map(s => ({ ...s }))));
      }
    } catch {
      // ignore
    }
  }

  private runSubstringFallback(rawQuery: string, opts: SearchOptions, limit: number): SearchHit[] {
    const like = `%${rawQuery.toLowerCase()}%`;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT c.*
         FROM conversations c
         LEFT JOIN messages m ON m.conversation_id = c.id
         WHERE LOWER(COALESCE(c.clean_title, c.title)) LIKE ?
            OR LOWER(COALESCE(c.clean_summary, c.summary)) LIKE ?
            OR LOWER(COALESCE(c.workspace, '')) LIKE ?
            OR LOWER(COALESCE(m.content, '')) LIKE ?
         ORDER BY c.updated_at DESC
         LIMIT ?`,
      )
      .all(like, like, like, like, limit * 2) as Record<string, unknown>[];

    const filterWs = opts.workspace ? normalizeWorkspacePath(opts.workspace)?.toLowerCase() : null;
    const out: SearchHit[] = [];
    for (const raw of rows) {
      const conv = mapConversationRow(raw);
      if (!opts.includeCatalogOnly && !conv.hasBody) continue;
      if (!opts.includeSubagents && conv.isSubagent) continue;
      if (opts.source) {
        if (conv.source !== opts.source) continue;
      } else if (conv.mirrorOf) {
        continue;
      }
      if (filterWs && !(conv.workspace || '').toLowerCase().includes(filterWs)) continue;
      if (!passesFileBranchFilter(conv, opts)) continue;
      out.push({ conversation: conv, score: 0.5, snippets: [] });
      if (out.length >= limit) break;
    }
    return out;
  }

  // --- Persistent Curated Memory Layer ---

  /**
   * Save (or update) a durable memory.
   * - Updating an existing key keeps the previous text in memory_history (reason "updated").
   * - `supersedes` retires older memories: they get superseded_by/superseded_at, leave the search
   *   index and MEMORY.md, and their last text is kept in memory_history (reason "superseded").
   * - The result lists likely conflicts (same category/workspace, overlapping title) that were NOT
   *   retired, so the caller can decide to pass `supersedes` explicitly.
   */
  public saveMemory(input: {
    key: string;
    title: string;
    content: string;
    category?: MemoryNote['category'];
    workspace?: string | null;
    tags?: string[];
    sourceConversationId?: string | null;
    supersedes?: string[];
  }): MemoryNote & { superseded: string[]; possibleConflicts: MemoryNote[] } {
    const now = Date.now();
    const key = normalizeMemoryKey(input.key);
    const existing = this.db.prepare('SELECT * FROM memories WHERE mem_key = ?').get(key) as
      | Record<string, unknown>
      | undefined;

    const id = existing ? String(existing.id) : `mem:${key}`;
    const createdAt = existing ? Number(existing.created_at) : now;
    const ws = normalizeWorkspacePath(input.workspace);
    const tags = input.tags ?? [];
    const category = input.category ?? 'fact';
    const title = redactSecrets(input.title.trim());
    const content = redactSecrets(input.content.trim());
    const supersedeKeys = (input.supersedes ?? []).map(normalizeMemoryKey).filter((k) => k && k !== key);
    const superseded: string[] = [];

    const archive = this.db.prepare(
      `INSERT INTO memory_history (mem_key, title, content, category, valid_from, valid_until, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (existing && (String(existing.content) !== content || String(existing.title) !== title)) {
        archive.run(
          key,
          String(existing.title),
          String(existing.content),
          String(existing.category),
          Number(existing.updated_at),
          now,
          'updated',
        );
      }
      this.db
        .prepare(
          `INSERT INTO memories (id, mem_key, title, content, category, workspace, tags_json, source_conversation_id, created_at, updated_at, superseded_by, superseded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
           ON CONFLICT(mem_key) DO UPDATE SET
             title = excluded.title,
             content = excluded.content,
             category = excluded.category,
             workspace = excluded.workspace,
             tags_json = excluded.tags_json,
             source_conversation_id = COALESCE(excluded.source_conversation_id, memories.source_conversation_id),
             updated_at = excluded.updated_at,
             superseded_by = NULL,
             superseded_at = NULL`,
        )
        .run(id, key, title, content, category, ws, JSON.stringify(tags), input.sourceConversationId ?? null, createdAt, now);

      this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id);
      this.db
        .prepare('INSERT INTO memories_fts (memory_id, mem_key, title, content, workspace, tags) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, key, title, content, ws ?? '', tags.join(' '));

      for (const oldKey of supersedeKeys) {
        const old = this.db
          .prepare('SELECT * FROM memories WHERE mem_key = ? AND superseded_by IS NULL')
          .get(oldKey) as Record<string, unknown> | undefined;
        if (!old) continue;
        archive.run(oldKey, String(old.title), String(old.content), String(old.category), Number(old.updated_at), now, 'superseded');
        this.db.prepare('UPDATE memories SET superseded_by = ?, superseded_at = ? WHERE id = ?').run(key, now, String(old.id));
        this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(String(old.id));
        superseded.push(oldKey);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const note: MemoryNote = {
      id,
      key,
      title,
      content,
      category,
      workspace: ws,
      tags,
      sourceConversationId: input.sourceConversationId ?? null,
      createdAt,
      updatedAt: now,
      supersededBy: null,
      supersededAt: null,
    };

    this.exportMemoryMarkdown();
    return { ...note, superseded, possibleConflicts: this.findMemoryConflicts(note) };
  }

  /** Retire an active memory without deleting it (kept in memory_history). */
  public retireMemory(key: string, supersededBy: string): boolean {
    const k = normalizeMemoryKey(key);
    const old = this.db.prepare('SELECT * FROM memories WHERE mem_key = ? AND superseded_by IS NULL').get(k) as
      | Record<string, unknown>
      | undefined;
    if (!old) return false;
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO memory_history (mem_key, title, content, category, valid_from, valid_until, reason)
           VALUES (?, ?, ?, ?, ?, ?, 'superseded')`,
        )
        .run(k, String(old.title), String(old.content), String(old.category), Number(old.updated_at), now);
      this.db.prepare('UPDATE memories SET superseded_by = ?, superseded_at = ? WHERE id = ?').run(supersededBy, now, String(old.id));
      this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(String(old.id));
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.exportMemoryMarkdown();
    return true;
  }

  /** Active memories in the same category/workspace whose title overlaps strongly with `note`. */
  public findMemoryConflicts(note: Pick<MemoryNote, 'key' | 'title' | 'category' | 'workspace'>): MemoryNote[] {
    const words = (t: string) =>
      new Set(
        t
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((w) => w.length >= 3),
      );
    const mine = words(note.title);
    if (mine.size === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM memories WHERE superseded_by IS NULL AND mem_key != ? AND category = ?
         AND COALESCE(workspace, '') = COALESCE(?, '')`,
      )
      .all(note.key, note.category, note.workspace ?? null) as Record<string, unknown>[];
    return rows.map(mapMemoryRow).filter((m) => {
      const theirs = words(m.title);
      let inter = 0;
      for (const w of theirs) if (mine.has(w)) inter++;
      const union = new Set([...mine, ...theirs]).size;
      return union > 0 && inter / union >= 0.5;
    });
  }

  /** Current version (if any) plus archived versions of a memory key, newest first. */
  public getMemoryHistory(key: string): { current: MemoryNote | null; versions: MemoryVersion[] } {
    const k = normalizeMemoryKey(key);
    const cur = this.db.prepare('SELECT * FROM memories WHERE mem_key = ?').get(k) as Record<string, unknown> | undefined;
    const rows = this.db
      .prepare('SELECT * FROM memory_history WHERE mem_key = ? ORDER BY valid_until DESC, id DESC')
      .all(k) as Record<string, unknown>[];
    return {
      current: cur ? mapMemoryRow(cur) : null,
      versions: rows.map((r) => ({
        key: String(r.mem_key),
        title: String(r.title),
        content: String(r.content),
        category: String(r.category),
        validFrom: Number(r.valid_from),
        validUntil: Number(r.valid_until),
        reason: String(r.reason) as MemoryVersion['reason'],
      })),
    };
  }

  public deleteMemory(keyOrId: string): boolean {
    const row = this.db
      .prepare('SELECT id FROM memories WHERE mem_key = ? OR id = ? LIMIT 1')
      .get(keyOrId, keyOrId) as { id: string } | undefined;
    if (!row) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM memories WHERE id = ?').run(row.id);
      this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(row.id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.exportMemoryMarkdown();
    return true;
  }

  public deleteMemoriesByTag(tag: string): number {
    const rows = this.db
      .prepare("SELECT id FROM memories WHERE tags_json LIKE ?")
      .all(`%"${tag}"%`) as Array<{ id: string }>;
    if (rows.length === 0) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delM = this.db.prepare('DELETE FROM memories WHERE id = ?');
      const delF = this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?');
      for (const r of rows) {
        delM.run(r.id);
        delF.run(r.id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.exportMemoryMarkdown();
    return rows.length;
  }

  public listMemories(opts?: {
    query?: string;
    category?: string;
    workspace?: string;
    limit?: number;
    /** Include retired (superseded) memories. */
    includeSuperseded?: boolean;
  }): MemoryNote[] {
    const limit = Math.max(1, Math.min(opts?.limit ?? 30, 100));
    const q = opts?.query?.trim();

    if (q) {
      const ftsQ = buildFtsQuery(q, 'OR');
      if (ftsQ) {
        try {
          const rows = this.db
            .prepare(
              `SELECT m.*
               FROM memories_fts f
               JOIN memories m ON m.id = f.memory_id
               WHERE memories_fts MATCH ? AND (m.superseded_by IS NULL OR ? = 1)
               ORDER BY bm25(memories_fts, 4.0, 6.0, 2.0, 3.0, 4.0) ASC, m.updated_at DESC
               LIMIT ?`,
            )
            .all(ftsQ, opts?.includeSuperseded ? 1 : 0, limit) as Record<string, unknown>[];
          if (rows.length > 0) return rows.map(mapMemoryRow);
        } catch {
          // fallback below
        }
      }
    }

    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (!opts?.includeSuperseded) clauses.push('superseded_by IS NULL');
    if (opts?.category) {
      clauses.push('category = ?');
      params.push(opts.category);
    }
    if (opts?.workspace) {
      const ws = normalizeWorkspacePath(opts.workspace);
      if (ws) {
        clauses.push('(workspace IS NULL OR LOWER(workspace) LIKE ?)');
        params.push(`%${ws.toLowerCase()}%`);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];
    return rows.map(mapMemoryRow);
  }

  public hasReadableConversation(): boolean {
    return !!this.db.prepare(
      'SELECT 1 FROM conversations WHERE is_subagent = 0 AND mirror_of IS NULL AND has_body = 1 LIMIT 1',
    ).get();
  }

  public exportMemoryMarkdown(targetPath?: string, counts?: { withBody: number; embeddings: number }): void {
    try {
      const outPath = targetPath ?? path.join(path.dirname(this.dbPath), 'MEMORY.md');
      const notes = this.listMemories({ limit: 100 });
      const stats = counts ?? this.getStats();

      const lines: string[] = [
        '# t3Memory — Cross-Agent Persistent Memory',
        '',
        `> Auto-synced from \`${this.dbPath}\` (${stats.withBody} readable conversations, ${stats.embeddings} semantic vectors).`,
        '',
      ];

      if (notes.length === 0) {
        lines.push('_No curated memory notes saved yet._', '');
      } else {
        const byCat = new Map<string, MemoryNote[]>();
        for (const n of notes) {
          const list = byCat.get(n.category) ?? [];
          list.push(n);
          byCat.set(n.category, list);
        }
        for (const [cat, list] of byCat) {
          lines.push(`## ${cat.charAt(0).toUpperCase() + cat.slice(1)}s`, '');
          for (const n of list) {
            const meta = [n.workspace ? `workspace: \`${n.workspace}\`` : null, `updated: ${formatIsoDate(n.updatedAt)}`]
              .filter(Boolean)
              .join(' | ');
            lines.push(`- **${n.title}** (\`${n.key}\`${meta ? ` — ${meta}` : ''}): ${n.content}`);
          }
          lines.push('');
        }
      }

      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const output = Buffer.from(lines.join('\n'));
      try {
        if (fs.statSync(outPath).size === output.length && fs.readFileSync(outPath).equals(output)) return;
      } catch {
        // The export may be missing or unreadable.
      }
      fs.writeFileSync(outPath, output);
    } catch {
      // non-fatal
    }
  }

  /** Workspaces with readable conversations, most recently active first. */
  public listWorkspaces(limit = 20): Array<{ workspace: string; count: number; latestAt: number }> {
    const rows = this.db
      .prepare(
        `SELECT workspace, COUNT(*) AS n, MAX(updated_at) AS latest FROM conversations
         WHERE workspace IS NOT NULL AND workspace != '' AND has_body = 1 AND is_subagent = 0 AND mirror_of IS NULL
         GROUP BY workspace ORDER BY latest DESC LIMIT ?`,
      )
      .all(limit) as Array<{ workspace: string; n: number; latest: number }>;
    return rows.map((r) => ({ workspace: String(r.workspace), count: Number(r.n), latestAt: Number(r.latest) }));
  }

  /** Inspect SQLite freelist (reclaimable pages via VACUUM). */
  public getFreelistBytes(): number {
    const fl = this.db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined;
    const ps = this.db.prepare('PRAGMA page_size').get() as { page_size?: number } | undefined;
    return Number(fl?.freelist_count ?? 0) * Number(ps?.page_size ?? 4096);
  }

  /** Count stored messages exceeding `maxChars` and total excess characters. */
  public getOversizedMessageStats(maxChars = loadConfig().maxStoredMessageChars): {
    count: number;
    excessChars: number;
  } {
    if (!maxChars || maxChars <= 0) return { count: 0, excessChars: 0 };
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(content) - ?), 0) AS excess FROM messages WHERE LENGTH(content) > ?')
      .get(maxChars, maxChars) as { cnt?: number; excess?: number } | undefined;
    return { count: Number(row?.cnt ?? 0), excessChars: Number(row?.excess ?? 0) };
  }

  /**
   * Retroactively trim already-stored messages longer than `maxChars`, keeping external-content
   * FTS5 (`messages_fts`) and `conversations.char_count` synchronized.
   */
  public trimStoredMessages(maxChars = loadConfig().maxStoredMessageChars): {
    trimmedMessages: number;
    charsSaved: number;
  } {
    if (!maxChars || maxChars <= 0) return { trimmedMessages: 0, charsSaved: 0 };
    const rows = this.db
      .prepare('SELECT id, conversation_id, content, is_fts_indexed FROM messages WHERE LENGTH(content) > ?')
      .all(maxChars) as Array<{ id: number; conversation_id: string; content: string; is_fts_indexed: number }>;
    if (rows.length === 0) return { trimmedMessages: 0, charsSaved: 0 };

    let trimmedMessages = 0;
    let charsSaved = 0;
    const touchedConvs = new Set<string>();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delMsgFts = this.db.prepare("INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', ?, ?)");
      const insMsgFts = this.db.prepare('INSERT INTO messages_fts(rowid, content) VALUES(?, ?)');
      const updMsg = this.db.prepare('UPDATE messages SET content = ? WHERE id = ?');
      const updConvChars = this.db.prepare(
        'UPDATE conversations SET char_count = COALESCE((SELECT SUM(LENGTH(content)) FROM messages WHERE conversation_id = ?), 0) WHERE id = ?',
      );

      for (const r of rows) {
        const next = trimOversizedMessage(r.content, maxChars);
        if (next === r.content) continue;
        if (r.is_fts_indexed === 1 && r.content.trim()) {
          delMsgFts.run(r.id, r.content);
        }
        updMsg.run(next, r.id);
        if (r.is_fts_indexed === 1 && next.trim()) {
          insMsgFts.run(r.id, next);
        }
        charsSaved += Math.max(0, r.content.length - next.length);
        trimmedMessages++;
        touchedConvs.add(r.conversation_id);
      }

      for (const cid of touchedConvs) {
        updConvChars.run(cid, cid);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { trimmedMessages, charsSaved };
  }

  public getStats(): {
    conversations: number;
    withBody: number;
    catalogOnly: number;
    messages: number;
    memories: number;
    embeddings: number;
    bySource: Record<string, { total: number; withBody: number; latestAt: number }>;
  } {
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN has_body = 1 THEN 1 ELSE 0 END) AS with_body,
                SUM(CASE WHEN has_body = 0 THEN 1 ELSE 0 END) AS catalog_only
         FROM conversations WHERE is_subagent = 0 AND mirror_of IS NULL`,
      )
      .get() as { total: number; with_body: number | null; catalog_only: number | null };

    const msgCnt = this.db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number };
    const memCnt = this.db.prepare('SELECT COUNT(*) AS cnt FROM memories').get() as { cnt: number };
    const embCnt = this.db.prepare('SELECT COUNT(*) AS cnt FROM embeddings').get() as { cnt: number };

    const sourceRows = this.db
      .prepare(
        `SELECT source,
                COUNT(*) AS total,
                SUM(CASE WHEN has_body = 1 THEN 1 ELSE 0 END) AS with_body,
                MAX(updated_at) AS latest_at
         FROM conversations
         WHERE is_subagent = 0
         GROUP BY source
         ORDER BY with_body DESC, total DESC`,
      )
      .all() as Array<{ source: string; total: number; with_body: number | null; latest_at: number | null }>;

    const bySource: Record<string, { total: number; withBody: number; latestAt: number }> = {};
    for (const r of sourceRows) {
      bySource[r.source] = {
        total: Number(r.total),
        withBody: Number(r.with_body ?? 0),
        latestAt: Number(r.latest_at ?? 0),
      };
    }

    return {
      conversations: Number(totals.total ?? 0),
      withBody: Number(totals.with_body ?? 0),
      catalogOnly: Number(totals.catalog_only ?? 0),
      messages: Number(msgCnt.cnt ?? 0),
      memories: Number(memCnt.cnt ?? 0),
      embeddings: Number(embCnt.cnt ?? 0),
      bySource,
    };
  }
}

export function buildFtsQuery(raw: string, combinator: 'AND' | 'OR' = 'AND'): string {
  const parsed = parseSearchQuery(raw);
  return buildFtsExprFromTerms(parsed.phrases, parsed.terms, combinator);
}

function mapConversationRow(row: Record<string, unknown>): ConversationRow {
  const source = String(row.source) as AgentSource;
  const externalId = String(row.external_id);
  const shortId = row.short_id ? String(row.short_id) : makeShortId(source, externalId);
  return {
    id: String(row.id),
    shortId,
    source,
    externalId,
    hostId: String(row.host_id ?? 'local'),
    title: String(row.title ?? ''),
    summary: String(row.summary ?? ''),
    cleanTitle: row.clean_title ? String(row.clean_title) : null,
    cleanSummary: row.clean_summary ? String(row.clean_summary) : null,
    workspace: row.workspace ? String(row.workspace) : null,
    gitBranch: row.git_branch ? String(row.git_branch) : null,
    model: row.model ? String(row.model) : null,
    filesTouched: safeParseStringArray(row.files_touched_json),
    tags: safeParseStringArray(row.tags_json),
    hasBody: Number(row.has_body) === 1,
    isSubagent: Number(row.is_subagent) === 1,
    mirrorOf: row.mirror_of ? String(row.mirror_of) : null,
    turnCount: Number(row.turn_count ?? 0),
    messageCount: Number(row.message_count ?? 0),
    charCount: Number(row.char_count ?? 0),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    sourcePath: String(row.source_path ?? ''),
  };
}

function mapMemoryRow(row: Record<string, unknown>): MemoryNote {
  return {
    id: String(row.id),
    key: String(row.mem_key),
    title: String(row.title),
    content: String(row.content),
    category: String(row.category) as MemoryNote['category'],
    workspace: row.workspace ? String(row.workspace) : null,
    tags: safeParseStringArray(row.tags_json),
    sourceConversationId: row.source_conversation_id ? String(row.source_conversation_id) : null,
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    supersededBy: row.superseded_by ? String(row.superseded_by) : null,
    supersededAt: row.superseded_at ? Number(row.superseded_at) : null,
  };
}

export function normalizeMemoryKey(key: string): string {
  return key.trim().toLowerCase().replace(/[^a-z0-9._:/-]+/g, '-');
}

function passesFileBranchFilter(conv: ConversationRow, opts: SearchOptions): boolean {
  const allowed = opts.allowedIds;
  if (allowed && !allowed.has(conv.id)) return false;
  if (opts.branch?.trim() && (conv.gitBranch ?? '').toLowerCase() !== opts.branch.trim().toLowerCase()) return false;
  return true;
}

/** Lowercased forward-slash path + basename used for file lookups. */
export function normalizeFileKey(file: string): { path: string; base: string } | null {
  const p = file.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  if (!p) return null;
  const base = p.split('/').pop() || p;
  return { path: p, base };
}

function reverseString(s: string): string {
  return s.split('').reverse().join('');
}

function safeParseStringArray(val: unknown): string[] {
  if (typeof val !== 'string') return [];
  try {
    const arr = JSON.parse(val);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
