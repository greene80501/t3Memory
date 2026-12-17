import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { T3MemoryConfig } from './types.js';

export const APP_NAME = 't3memory';
export const APP_VERSION = '0.3.0';

export function getHomeDir(): string {
  return os.homedir();
}

export function getDataDir(): string {
  const env = process.env.T3MEMORY_HOME?.trim();
  if (env) return path.resolve(env);
  return path.join(getHomeDir(), '.t3memory');
}

export function getDbPath(): string {
  return path.join(getDataDir(), 'memory.sqlite');
}

export function getConfigPath(): string {
  return path.join(getDataDir(), 'config.json');
}

export function getMemoryMarkdownPath(): string {
  return path.join(getDataDir(), 'MEMORY.md');
}

export function ensureDataDir(): string {
  const dir = getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadConfig(): T3MemoryConfig {
  const defaults: T3MemoryConfig = {
    extraSources: [],
    remotes: [],
    exclude: [],
    includeSubagents: false,
    autoSyncMinIntervalMs: 8000,
    autoEmbed: true,
    freshCheckMinIntervalMs: 750,
    rerank: false,
    alwaysVectorSearch: false,
    embedderIdleUnloadMs: 300_000,
    autoMaintainHours: 24,
    maxStoredMessageChars: 32_000,
  };
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) return defaults;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return {
      extraSources: Array.isArray(parsed.extraSources) ? parsed.extraSources : [],
      remotes: Array.isArray(parsed.remotes)
        ? parsed.remotes.filter((r: unknown) => r && typeof (r as { host?: unknown }).host === 'string')
        : [],
      exclude: Array.isArray(parsed.exclude)
        ? parsed.exclude.filter((p: unknown): p is string => typeof p === 'string' && p.trim().length > 0)
        : [],
      includeSubagents: Boolean(parsed.includeSubagents),
      autoSyncMinIntervalMs:
        typeof parsed.autoSyncMinIntervalMs === 'number' && parsed.autoSyncMinIntervalMs >= 1000
          ? parsed.autoSyncMinIntervalMs
          : defaults.autoSyncMinIntervalMs,
      freshCheckMinIntervalMs:
        typeof parsed.freshCheckMinIntervalMs === 'number' && parsed.freshCheckMinIntervalMs >= 0
          ? parsed.freshCheckMinIntervalMs
          : defaults.freshCheckMinIntervalMs,
      rerank: Boolean(parsed.rerank),
      alwaysVectorSearch: Boolean(parsed.alwaysVectorSearch),
      embedderIdleUnloadMs:
        typeof parsed.embedderIdleUnloadMs === 'number' && parsed.embedderIdleUnloadMs >= 0
          ? parsed.embedderIdleUnloadMs
          : defaults.embedderIdleUnloadMs,
      autoMaintainHours:
        typeof parsed.autoMaintainHours === 'number' && parsed.autoMaintainHours >= 0
          ? parsed.autoMaintainHours
          : defaults.autoMaintainHours,
      maxStoredMessageChars:
        typeof parsed.maxStoredMessageChars === 'number' && parsed.maxStoredMessageChars >= 0
          ? Math.round(parsed.maxStoredMessageChars)
          : defaults.maxStoredMessageChars,
      autoEmbed: parsed.autoEmbed === undefined ? defaults.autoEmbed : Boolean(parsed.autoEmbed),
    };
  } catch {
    return defaults;
  }
}

export function saveConfig(cfg: T3MemoryConfig): void {
  ensureDataDir();
  fs.writeFileSync(getConfigPath(), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

export function normalizeWorkspacePath(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  // Strip Windows extended-length prefix \\?\ or \\?\UNC\
  if (cleaned.startsWith('\\\\?\\UNC\\')) {
    cleaned = '\\\\' + cleaned.slice(8);
  } else if (cleaned.startsWith('\\\\?\\')) {
    cleaned = cleaned.slice(4);
  }
  // Convert file:/// URI to local path (Windows drive URIs have no leading slash; POSIX paths do)
  if (cleaned.startsWith('file:///')) {
    cleaned = decodeURIComponent(cleaned.slice('file:///'.length));
    if (!cleaned.startsWith('/') && !/^[a-zA-Z]:(?:[\\/]|$)/.test(cleaned)) {
      cleaned = '/' + cleaned;
    }
  }
  // Normalize slashes consistently for matching
  cleaned = cleaned.replace(/\\/g, '/').replace(/\/+$/, '');
  // Normalize Windows drive letter to uppercase for consistent grouping
  if (/^[a-z]:\//.test(cleaned) || /^[a-z]:$/.test(cleaned)) {
    cleaned = cleaned[0].toUpperCase() + cleaned.slice(1);
  }
  return cleaned || null;
}

function globToRegExp(glob: string, caseInsensitive: boolean): RegExp {
  let re = '^';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // `**/` matches zero or more directories; trailing `**` matches anything
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  re += '$';
  return new RegExp(re, caseInsensitive ? 'i' : '');
}

function normalizeExcludePattern(raw: string): string {
  let p = raw.trim();
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) {
    p = path.join(getHomeDir(), p.slice(1));
  }
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * Match a normalized path or conversation ID against user-configured `exclude` globs.
 * Supports `~/` expansion, `*`, `**`, `?`, exact ID matches, and directory prefix matches.
 */
export function matchesExcludePattern(target: string | null | undefined, patterns: string[]): boolean {
  if (!target || patterns.length === 0) return false;
  const normTarget = normalizeWorkspacePath(target) ?? target.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normTarget) return false;
  const ci = process.platform === 'win32';
  const targetCmp = ci ? normTarget.toLowerCase() : normTarget;

  for (const rawPat of patterns) {
    const pat = normalizeExcludePattern(rawPat);
    if (!pat) continue;
    const patCmp = ci ? pat.toLowerCase() : pat;
    if (!/[*?]/.test(pat)) {
      if (targetCmp === patCmp || targetCmp.startsWith(`${patCmp}/`)) return true;
      continue;
    }
    if (globToRegExp(pat, ci).test(normTarget)) return true;
    // Allow `~/work/client-x/**` to also exclude the exact `~/work/client-x` directory itself
    if (pat.endsWith('/**')) {
      const base = pat.slice(0, -3);
      const baseCmp = ci ? base.toLowerCase() : base;
      if (targetCmp === baseCmp || globToRegExp(base, ci).test(normTarget)) return true;
    }
  }
  return false;
}

export function isConversationExcluded(
  c: { id?: string; shortId?: string | null; workspace?: string | null; sourcePath?: string | null },
  patterns: string[],
): boolean {
  if (patterns.length === 0) return false;
  return (
    matchesExcludePattern(c.id, patterns) ||
    matchesExcludePattern(c.shortId, patterns) ||
    matchesExcludePattern(c.workspace, patterns) ||
    matchesExcludePattern(c.sourcePath, patterns)
  );
}

export function getDefaultAgentPaths() {
  const home = getHomeDir();
  return {
    codexDir: process.env.CODEX_HOME?.trim() || path.join(home, '.codex'),
    claudeDir: path.join(home, '.claude'),
    t3Dir: process.env.T3CODE_HOME?.trim() || path.join(home, '.t3'),
    geminiDir: path.join(home, '.gemini'),
    opencodeDb: path.join(home, '.local', 'share', 'opencode', 'opencode.db'),
  };
}
