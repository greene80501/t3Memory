import fs from 'node:fs';
import path from 'node:path';
import { discoverAntigravityRoots } from '../adapters/antigravity.js';
import { getDefaultAgentPaths } from '../shared/config.js';
import type { AgentSource } from '../shared/types.js';

/**
 * Cheap per-source change fingerprints (stat calls only, no file reads) used to decide which
 * sources must be re-synced *before* answering a tool call, so a chat finished seconds ago is
 * visible on the very first search/list.
 */
export type FingerprintSource = Extract<AgentSource, 'codex' | 'claude-code' | 'antigravity' | 't3code' | 'opencode'>;

export const FINGERPRINT_SOURCES: FingerprintSource[] = ['t3code', 'codex', 'claude-code', 'antigravity', 'opencode'];

class Acc {
  private parts: string[] = [];
  file(p: string): void {
    try {
      const st = fs.statSync(p);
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
  // New rollouts change their day directory; active ones grow inside the newest day.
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
  }
}

export function computeFingerprints(): Record<FingerprintSource, string> {
  const out = {} as Record<FingerprintSource, string>;
  for (const s of FINGERPRINT_SOURCES) out[s] = computeSourceFingerprint(s);
  return out;
}
