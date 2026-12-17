import type { T3MemoryDatabase } from '../db/database.js';
import { normalizeWorkspacePath } from '../shared/config.js';
import { redactSecrets } from '../shared/redact.js';
import { formatIsoDate, truncate } from '../shared/text.js';

/**
 * Compact start-of-session briefing for one workspace (≤ ~1.8 KB): memories scoped to the
 * workspace, global preferences, and the latest chats there. Empty string when there is nothing
 * relevant, so hooks never inject noise into unrelated sessions.
 */
export function buildWorkspaceBriefing(db: T3MemoryDatabase, workspace: string | null | undefined, maxChars = 1800): string {
  const ws = normalizeWorkspacePath(workspace);
  const wsMemories = ws ? db.listMemories({ workspace: ws, limit: 20 }).filter((m) => m.workspace) : [];
  const prefs = db.listMemories({ category: 'preference', limit: 5 }).filter((m) => !m.workspace);
  const chats = ws ? db.listConversations({ workspace: ws, limit: 4 }) : [];
  if (wsMemories.length === 0 && chats.length === 0 && prefs.length === 0) return '';

  const lines: string[] = [`# t3Memory briefing${ws ? ` for ${ws.split('/').slice(-2).join('/')}` : ''}`];
  if (wsMemories.length) {
    lines.push('Project memories:');
    for (const m of wsMemories.slice(0, 5)) lines.push(`- ${m.title}: ${truncate(m.content, 180)}`);
  }
  if (prefs.length) {
    lines.push('User preferences:');
    for (const m of prefs) lines.push(`- ${m.title}: ${truncate(m.content, 140)}`);
  }
  if (chats.length) {
    lines.push('Recent chats in this workspace (open with t3memory read({id})):');
    for (const c of chats) {
      const summary = c.cleanSummary || c.summary;
      lines.push(`- ${c.shortId} [${c.source}] ${formatIsoDate(c.updatedAt).slice(0, 10)} ${truncate(c.cleanTitle || c.title, 70)}${summary ? ` — ${truncate(summary, 110)}` : ''}`);
    }
  }
  return truncate(redactSecrets(lines.join('\n')), maxChars);
}
