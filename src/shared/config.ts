import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { T3MemoryConfig } from './types.js';

export const APP_NAME = 't3memory';
export const APP_VERSION = '0.2.0';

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
    includeSubagents: false,
    autoSyncMinIntervalMs: 8000,
    autoEmbed: true,
    freshCheckMinIntervalMs: 750,
    rerank: false,
    autoMaintainHours: 24,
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
      autoMaintainHours:
        typeof parsed.autoMaintainHours === 'number' && parsed.autoMaintainHours >= 0
          ? parsed.autoMaintainHours
          : defaults.autoMaintainHours,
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
  // Convert file:/// URI to local path
  if (cleaned.startsWith('file:///')) {
    cleaned = decodeURIComponent(cleaned.slice('file:///'.length));
    if (process.platform !== 'win32' && !cleaned.startsWith('/')) {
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
