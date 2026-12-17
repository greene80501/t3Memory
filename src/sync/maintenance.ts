import type { T3MemoryDatabase } from '../db/database.js';
import type { MemoryNote } from '../shared/types.js';
import { runLocalDreamConsolidation } from './dream.js';

export interface MaintenanceReport {
  ranAt: number;
  duplicatesRetired: string[];
  dreamMemories: number;
}

function contentKey(m: MemoryNote): string {
  return `${m.category}|${m.workspace ?? ''}|${m.content.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
}

/**
 * Periodic memory hygiene:
 *  1. retire exact-duplicate active memories (same category, workspace, and normalized content),
 *     keeping the most recently updated one; retired copies stay in memory_history;
 *  2. refresh the deterministic auto-dream memories (projects, hosts, footprint).
 * User-written memories are never deleted.
 */
export function runMemoryMaintenance(db: T3MemoryDatabase): MaintenanceReport {
  const all = db.listMemories({ limit: 100 });
  const groups = new Map<string, MemoryNote[]>();
  for (const m of all) {
    const k = contentKey(m);
    groups.set(k, [...(groups.get(k) ?? []), m]);
  }
  const duplicatesRetired: string[] = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    for (const dup of list.slice(1)) {
      if (db.retireMemory(dup.key, list[0].key)) duplicatesRetired.push(dup.key);
    }
  }
  const dream = runLocalDreamConsolidation(db);
  const ranAt = Date.now();
  db.setMeta('last_maintenance_at', String(ranAt));
  return { ranAt, duplicatesRetired, dreamMemories: dream.memoriesSaved };
}

/** Run maintenance when the last run is older than `intervalHours` (0 disables). */
export function maybeRunMemoryMaintenance(db: T3MemoryDatabase, intervalHours: number): MaintenanceReport | null {
  if (!(intervalHours > 0)) return null;
  const last = Number(db.getMeta('last_maintenance_at') ?? 0);
  if (Date.now() - last < intervalHours * 3_600_000) return null;
  return runMemoryMaintenance(db);
}
