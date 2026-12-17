import os from 'node:os';
import path from 'node:path';
import type { T3MemoryDatabase } from '../db/database.js';
import { getDefaultAgentPaths } from '../shared/config.js';
import type { AgentSource } from '../shared/types.js';
import { syncAiderHistory } from './aider.js';
import { syncClineFamily } from './cline.js';
import { appDataDir, type AdapterOptions, type AdapterSyncResult } from './common.js';
import { syncContinueDir } from './continue.js';
import { syncCursorDir } from './cursor.js';
import { syncGeminiCliDir } from './gemini-cli.js';
import { syncWindsurfDir } from './windsurf.js';

/**
 * Additional coding agents beyond the five core adapters. Each entry syncs one agent from its
 * default on-disk location; engine.syncAll runs them all (or the ones named in `sources`).
 */
export const ADDITIONAL_AGENT_ADAPTERS: Array<{
  source: AgentSource;
  sync: (db: T3MemoryDatabase, opts: AdapterOptions) => AdapterSyncResult;
}> = [
  { source: 'gemini-cli', sync: (db, opts) => syncGeminiCliDir(db, getDefaultAgentPaths().geminiDir, opts) },
  { source: 'cursor', sync: (db, opts) => syncCursorDir(db, path.join(appDataDir(), 'Cursor', 'User'), opts) },
  { source: 'windsurf', sync: (db, opts) => syncWindsurfDir(db, opts) },
  { source: 'cline', sync: (db, opts) => syncClineFamily(db, 'cline', opts) },
  { source: 'roo-code', sync: (db, opts) => syncClineFamily(db, 'roo-code', opts) },
  { source: 'aider', sync: (db, opts) => syncAiderHistory(db, opts) },
  { source: 'continue', sync: (db, opts) => syncContinueDir(db, path.join(os.homedir(), '.continue'), opts) },
];
