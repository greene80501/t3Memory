import type { T3MemoryDatabase } from '../db/database.js';
import { parseRelativeTimeRange } from '../shared/text.js';
import type { ConversationRow } from '../shared/types.js';

const MAX_SESSION_MINUTES = 120;

export interface UsageBucket {
  key: string;
  conversations: number;
  messages: number;
  estTokens: number;
  estActiveMinutes: number;
  agents?: string[];
}

export interface UsageStatsReport {
  windowLabel: string;
  totals: {
    conversations: number;
    messages: number;
    turns: number;
    chars: number;
    estTokens: number;
    estActiveMinutes: number;
    activeDays: number;
  };
  byAgent: UsageBucket[];
  byProject: UsageBucket[];
  byModel: UsageBucket[];
  topFiles: Array<{ file: string; conversations: number }>;
}

function clampMinutes(c: ConversationRow): number {
  if (!c.createdAt || !c.updatedAt || c.updatedAt <= c.createdAt) {
    return Math.min(MAX_SESSION_MINUTES, Math.max(1, Math.round(c.turnCount * 1.5)));
  }
  const mins = (c.updatedAt - c.createdAt) / 60_000;
  return Math.max(1, Math.min(MAX_SESSION_MINUTES, Math.round(mins)));
}

function estTokensFromChars(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

export function computeUsageStats(
  db: T3MemoryDatabase,
  opts?: { when?: string; limit?: number },
): UsageStatsReport {
  const limit = Math.max(1, Math.min(opts?.limit ?? 10, 50));
  const range = opts?.when ? parseRelativeTimeRange(opts.when) : null;
  const rows = db.listConversations({
    sinceMs: range?.sinceMs,
    untilMs: range?.untilMs,
    limit: 5000,
  });

  const agentMap = new Map<string, UsageBucket>();
  const projectMap = new Map<string, UsageBucket & { agentSet: Set<string> }>();
  const modelMap = new Map<string, UsageBucket>();
  const fileCounts = new Map<string, number>();
  const activeDays = new Set<string>();

  let totalMsgs = 0;
  let totalTurns = 0;
  let totalChars = 0;
  let totalMins = 0;

  for (const c of rows) {
    const tokens = estTokensFromChars(c.charCount);
    const mins = clampMinutes(c);
    totalMsgs += c.messageCount;
    totalTurns += c.turnCount;
    totalChars += c.charCount;
    totalMins += mins;
    if (c.updatedAt) activeDays.add(new Date(c.updatedAt).toISOString().slice(0, 10));

    // Agent bucket
    const a = agentMap.get(c.source) ?? { key: c.source, conversations: 0, messages: 0, estTokens: 0, estActiveMinutes: 0 };
    a.conversations++;
    a.messages += c.messageCount;
    a.estTokens += tokens;
    a.estActiveMinutes += mins;
    agentMap.set(c.source, a);

    // Project bucket
    const projKey = c.workspace || '(no workspace)';
    const p = projectMap.get(projKey) ?? {
      key: projKey,
      conversations: 0,
      messages: 0,
      estTokens: 0,
      estActiveMinutes: 0,
      agentSet: new Set<string>(),
    };
    p.conversations++;
    p.messages += c.messageCount;
    p.estTokens += tokens;
    p.estActiveMinutes += mins;
    p.agentSet.add(c.source);
    projectMap.set(projKey, p);

    // Model bucket
    const modelKey = c.model || '(unknown)';
    const m = modelMap.get(modelKey) ?? { key: modelKey, conversations: 0, messages: 0, estTokens: 0, estActiveMinutes: 0 };
    m.conversations++;
    m.messages += c.messageCount;
    m.estTokens += tokens;
    m.estActiveMinutes += mins;
    modelMap.set(modelKey, m);

    // Files touched
    const seenFiles = new Set<string>();
    for (const f of c.filesTouched) {
      const norm = f.replace(/\\/g, '/').trim();
      if (!norm || seenFiles.has(norm)) continue;
      seenFiles.add(norm);
      fileCounts.set(norm, (fileCounts.get(norm) ?? 0) + 1);
    }
  }

  const byTokensDesc = (x: UsageBucket, y: UsageBucket) => y.estTokens - x.estTokens || y.conversations - x.conversations;

  return {
    windowLabel: opts?.when ?? 'all-time',
    totals: {
      conversations: rows.length,
      messages: totalMsgs,
      turns: totalTurns,
      chars: totalChars,
      estTokens: estTokensFromChars(totalChars),
      estActiveMinutes: totalMins,
      activeDays: activeDays.size,
    },
    byAgent: Array.from(agentMap.values()).sort(byTokensDesc),
    byProject: Array.from(projectMap.values())
      .map(({ agentSet, ...rest }) => ({ ...rest, agents: Array.from(agentSet).sort() }))
      .sort(byTokensDesc)
      .slice(0, limit),
    byModel: Array.from(modelMap.values()).sort(byTokensDesc).slice(0, limit),
    topFiles: Array.from(fileCounts.entries())
      .map(([file, conversations]) => ({ file, conversations }))
      .sort((a, b) => b.conversations - a.conversations || a.file.localeCompare(b.file))
      .slice(0, limit),
  };
}

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function fmtDuration(mins: number): string {
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export function formatUsageStats(rep: UsageStatsReport): string {
  const lines: string[] = [
    `t3Memory Usage Stats (${rep.windowLabel})`,
    `Totals: ${rep.totals.conversations} chats | ${rep.totals.messages} msgs | ~${fmtNum(rep.totals.estTokens)} est. tokens | ~${fmtDuration(rep.totals.estActiveMinutes)} active | ${rep.totals.activeDays} active day(s)`,
    '',
    'By Agent:',
  ];
  if (rep.byAgent.length === 0) {
    lines.push('  (no readable conversations in this window)');
  } else {
    for (const a of rep.byAgent) {
      const pct = rep.totals.estTokens > 0 ? Math.round((a.estTokens / rep.totals.estTokens) * 100) : 0;
      lines.push(
        `  ${a.key.padEnd(14)} ${String(a.conversations).padStart(4)} chats | ${String(a.messages).padStart(6)} msgs | ~${fmtNum(a.estTokens).padStart(7)} tok (${String(pct).padStart(2)}%) | ~${fmtDuration(a.estActiveMinutes)}`,
      );
    }
  }

  if (rep.byProject.length > 0) {
    lines.push('', 'Top Projects:');
    for (const p of rep.byProject) {
      const shortKey = p.key.length > 42 ? `…${p.key.slice(-41)}` : p.key;
      lines.push(
        `  ${shortKey.padEnd(42)} ${String(p.conversations).padStart(3)} chats | ~${fmtNum(p.estTokens).padStart(7)} tok | ~${fmtDuration(p.estActiveMinutes).padStart(7)} | [${(p.agents ?? []).join(', ')}]`,
      );
    }
  }

  if (rep.topFiles.length > 0) {
    lines.push('', 'Most-Touched Files:');
    for (const f of rep.topFiles.slice(0, 8)) {
      lines.push(`  ${String(f.conversations).padStart(3)}x  ${f.file}`);
    }
  }

  return lines.join('\n');
}
