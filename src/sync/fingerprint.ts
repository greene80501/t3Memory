import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { discoverAntigravityRoots } from '../adapters/antigravity.js';
import { appDataDir } from '../adapters/common.js';
import { getDefaultAgentPaths, loadConfig } from '../shared/config.js';
import type { AgentSource } from '../shared/types.js';

/**
 * Cheap per-source change fingerprints (stat calls only, no file reads) used to decide which
 * sources must be re-synced *before* answering a tool call, so a chat finished seconds ago is
 * visible on the very first search/list across all 12 supported coding agents.
 */
export type FingerprintSource = Extract<
  AgentSource,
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
>;

export const FINGERPRINT_SOURCES: FingerprintSource[] = [
  't3code',
  'codex',
  'claude-code',
  'antigravity',
  'opencode',
  'gemini-cli',
  'cursor',
  'windsurf',
  'cline',
  'roo-code',
  'aider',
  'continue',
];

class Acc {
  private parts: string[] = [];
  file(p: string): void {
    try {
      const st = fs.statSync(p, { throwIfNoEntry: false });
      if (!st) {
        this.parts.push('-');
        return;
      }
      this.parts.push(`${Math.round(st.mtimeMs)}:${st.size}`);
    } catch {
      this.parts.push('-');
    }
  }
  sqlite(p: string): void {
    this.file(p);
    this.file(`${p}-wal`);
  }
  dir(p: string): void {
    try {
      this.parts.push(`d${Math.round(fs.statSync(p).mtimeMs)}`);
    } catch {
      this.parts.push('d-');
    }
  }
  value(): string {
    return this.parts.join('|');
  }
}

function listDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

function listFiles(dir: string, test: (name: string) => boolean): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && test(e.name))
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

/** Newest leaf directory of a sorted date tree like sessions/YYYY/MM/DD. */
function newestLeaf(dir: string, depth: number): string | null {
  let cur = dir;
  for (let i = 0; i < depth; i++) {
    const kids = listDirs(cur).sort();
    if (kids.length === 0) return null;
    cur = kids[kids.length - 1];
  }
  return cur;
}

function codexFingerprint(codexDir: string): string {
  const acc = new Acc();
  for (const f of ['thread_history_1.sqlite', 'state_5.sqlite', path.join('sqlite', 'codex.db')]) {
    acc.sqlite(path.join(codexDir, f));
  }
  acc.file(path.join(codexDir, 'session_index.jsonl'));
  const sessions = path.join(codexDir, 'sessions');
  const leaf = newestLeaf(sessions, 3);
  if (leaf) {
    acc.dir(leaf);
    for (const f of listFiles(leaf, (n) => n.endsWith('.jsonl') || n.endsWith('.jsonl.zst'))) acc.file(f);
  }
  return acc.value();
}

function claudeFingerprint(claudeDir: string): string {
  const acc = new Acc();
  const projects = path.join(claudeDir, 'projects');
  for (const proj of listDirs(projects).sort()) {
    acc.dir(proj);
    for (const f of listFiles(proj, (n) => n.endsWith('.jsonl')).sort()) acc.file(f);
  }
  return acc.value();
}

function antigravityFingerprint(t3Dir: string, geminiDir: string): string {
  const acc = new Acc();
  for (const root of discoverAntigravityRoots(t3Dir, geminiDir)) {
    acc.sqlite(path.join(root, 'conversation_summaries.db'));
    const brain = path.join(root, 'brain');
    acc.dir(brain);
    for (const conv of listDirs(brain).sort()) {
      const logs = path.join(conv, '.system_generated', 'logs');
      acc.file(path.join(logs, 'transcript_full.jsonl'));
      acc.file(path.join(logs, 'transcript.jsonl'));
    }
  }
  return acc.value();
}

function geminiCliFingerprint(geminiDir: string): string {
  const acc = new Acc();
  const tmpDir = path.join(geminiDir, 'tmp');
  acc.dir(tmpDir);
  for (const proj of listDirs(tmpDir).sort()) {
    const chats = path.join(proj, 'chats');
    acc.dir(chats);
    for (const f of listFiles(chats, (n) => n.endsWith('.json')).sort()) acc.file(f);
    acc.file(path.join(proj, 'logs.json'));
  }
  return acc.value();
}

function cursorFingerprint(): string {
  const acc = new Acc();
  const userDir = path.join(appDataDir(), 'Cursor', 'User');
  if (!fs.existsSync(userDir)) return '-';
  acc.sqlite(path.join(userDir, 'globalStorage', 'state.vscdb'));
  const wsRoot = path.join(userDir, 'workspaceStorage');
  acc.dir(wsRoot);
  for (const ws of listDirs(wsRoot).sort()) {
    acc.sqlite(path.join(ws, 'state.vscdb'));
  }
  return acc.value();
}

function windsurfFingerprint(): string {
  const acc = new Acc();
  const cascadeDir = path.join(os.homedir(), '.codeium', 'windsurf', 'cascade');
  if (fs.existsSync(cascadeDir)) {
    acc.dir(cascadeDir);
    for (const f of listFiles(cascadeDir, (n) => n.endsWith('.json')).sort()) acc.file(f);
  }
  const wsRoot = path.join(appDataDir(), 'Windsurf', 'User', 'workspaceStorage');
  if (fs.existsSync(wsRoot)) {
    acc.dir(wsRoot);
    for (const ws of listDirs(wsRoot).sort()) acc.sqlite(path.join(ws, 'state.vscdb'));
  }
  return acc.value() || '-';
}

function clineFamilyFingerprint(extId: string): string {
  const acc = new Acc();
  const base = appDataDir();
  for (const editor of ['Code', 'Cursor', 'Windsurf', 'Code - Insiders', 'VSCodium']) {
    const tasksDir = path.join(base, editor, 'User', 'globalStorage', extId, 'tasks');
    if (!fs.existsSync(tasksDir)) continue;
    acc.dir(tasksDir);
    for (const task of listDirs(tasksDir).sort().slice(-20)) {
      acc.file(path.join(task, 'api_conversation_history.json'));
    }
  }
  return acc.value() || '-';
}

function aiderFingerprint(): string {
  const acc = new Acc();
  acc.file(path.join(os.homedir(), '.aider.chat.history.md'));
  const envPaths = process.env.AIDER_HISTORY_PATHS?.trim();
  if (envPaths) {
    for (const p of envPaths.split(path.delimiter).filter(Boolean)) acc.file(p);
  }
  return acc.value();
}

function continueFingerprint(): string {
  const acc = new Acc();
  const sessionsDir = path.join(os.homedir(), '.continue', 'sessions');
  if (!fs.existsSync(sessionsDir)) return '-';
  acc.dir(sessionsDir);
  for (const f of listFiles(sessionsDir, (n) => n.endsWith('.json')).sort()) acc.file(f);
  return acc.value();
}

export function computeSourceFingerprint(source: FingerprintSource): string {
  const p = getDefaultAgentPaths();
  switch (source) {
    case 'codex':
      return codexFingerprint(p.codexDir);
    case 'claude-code':
      return claudeFingerprint(p.claudeDir);
    case 'antigravity':
      return antigravityFingerprint(p.t3Dir, p.geminiDir);
    case 't3code': {
      const acc = new Acc();
      acc.sqlite(path.join(p.t3Dir, 'userdata', 'statev2.sqlite'));
      return acc.value();
    }
    case 'opencode': {
      const acc = new Acc();
      acc.sqlite(p.opencodeDb);
      return acc.value();
    }
    case 'gemini-cli':
      return geminiCliFingerprint(p.geminiDir);
    case 'cursor':
      return cursorFingerprint();
    case 'windsurf':
      return windsurfFingerprint();
    case 'cline':
      return clineFamilyFingerprint('saoudrizwan.claude-dev');
    case 'roo-code':
      return clineFamilyFingerprint('rooveterinaryinc.roo-cline');
    case 'aider':
      return aiderFingerprint();
    case 'continue':
      return continueFingerprint();
  }
}

export function computeFingerprints(): Record<FingerprintSource, string> {
  const out = {} as Record<FingerprintSource, string>;
  for (const s of FINGERPRINT_SOURCES) out[s] = computeSourceFingerprint(s);
  return out;
}

type MonitorDatabase = Pick<import('../db/database.js').T3MemoryDatabase,
  'getMeta' | 'setMeta' | 'claimPeriodicScan' | 'releasePeriodicScan'>;

const monitors = new WeakMap<MonitorDatabase, SourceMonitor>();

/** Share completed periodic scans only between clients indexing the same sources.
 * Never use this timestamp to skip a foreground fingerprint check.
 */
function fullSyncKey(): string {
  const cfg = loadConfig();
  const scope = [
    getDefaultAgentPaths(), appDataDir(), process.env.AIDER_HISTORY_PATHS,
    cfg.extraSources, cfg.exclude, cfg.includeSubagents, cfg.maxStoredMessageChars,
  ];
  return 'last_full_sync:' + createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

class SourceMonitor {
  private readonly watchers: fs.FSWatcher[] = [];
  private pending = false;
  private lastHint = 0;
  private claim?: { key: string; token: string };

  constructor(private readonly db: MonitorDatabase) {
    if (!isMainThread || process.env.T3MEMORY_MCP_SERVER !== '1') return;
    const p = getDefaultAgentPaths();
    // Linux recursive watches allocate one handle per subdirectory. Use a
    // shallow hint there and keep regular verification on every platform.
    const recursive = process.platform === 'win32' || process.platform === 'darwin';
    const roots = [
      path.join(p.claudeDir, 'projects'),
      ...discoverAntigravityRoots(p.t3Dir, p.geminiDir).map((root) => path.join(root, 'brain')),
    ];
    for (const dir of roots) {
      try {
        // Normalize Windows short paths before libuv matches native change events.
        const watcher = fs.watch(fs.realpathSync.native(dir), { persistent: false, recursive }, (kind, file) => {
          if (!file || kind === 'rename' || file.endsWith('.jsonl')) this.pending = true;
        });
        watcher.on('error', () => {
          watcher.close();
          this.pending = true;
        });
        this.watchers.push(watcher);
      } catch {
        // Missing paths, unsupported filesystems and watch limits use polling.
      }
    }
  }

  changed(): boolean {
    if (!this.pending) return false;
    const now = Date.now();
    // Coalesce bursts of transcript writes into at most two extra checks per second.
    if (now - this.lastHint < 500) return false;
    this.pending = false;
    this.lastHint = now;
    return true;
  }

  recentFullSync(now: number, interval: number): boolean {
    try {
      const last = Number(this.db.getMeta(fullSyncKey()));
      return last > 0 && now >= last && now - last < interval;
    } catch {
      return false;
    }
  }

  claimFullSync(now: number, interval: number): boolean {
    if (this.claim || this.recentFullSync(now, interval)) return false;
    const key = 'lease:' + fullSyncKey();
    const token = String(now + 120_000) + ':' + randomUUID();
    if (!this.db.claimPeriodicScan(key, token, now)) return false;
    this.claim = { key, token };
    // Another client can finish between the initial read and the claim.
    if (this.recentFullSync(Date.now(), interval)) {
      this.releaseFullSync();
      return false;
    }
    return true;
  }

  releaseFullSync(): void {
    if (!this.claim) return;
    const { key, token } = this.claim;
    this.claim = undefined;
    try {
      this.db.releasePeriodicScan(key, token);
    } catch {
      // A process exit or busy database leaves a bounded lease.
    }
  }

  recordFullSync(startedAt: number): void {
    try {
      this.db.setMeta(fullSyncKey(), String(startedAt));
    } catch {
      // A busy database can cause a redundant scan, never a missed scan.
    }
  }

  close(): void {
    for (const watcher of this.watchers) watcher.close();
  }
}

export function sourceMonitor(db: MonitorDatabase): SourceMonitor {
  let monitor = monitors.get(db);
  if (!monitor) {
    monitor = new SourceMonitor(db);
    monitors.set(db, monitor);
  }
  return monitor;
}

export function closeSourceMonitor(db: MonitorDatabase): void {
  monitors.get(db)?.close();
  monitors.delete(db);
}
