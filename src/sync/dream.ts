import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { T3MemoryDatabase } from '../db/database.js';
import { T3MEMORY_INTERNAL_MARKER } from '../shared/internal.js';
import { containsPotentialSecret, redactSecrets } from '../shared/redact.js';
import { formatIsoDate, truncate } from '../shared/text.js';
import type { ConversationRow, MemoryNote } from '../shared/types.js';

export interface DreamReport {
  mode: 'local' | 'llm';
  backend?: string;
  memoriesSaved: number;
  conversationsCleaned: number;
  keys: string[];
  projectsDetected: number;
  remoteHostsDetected: number;
  warnings: string[];
}

const IGNORED_PROJECT_SLUGS = new Set([
  'help-i-am-not-an-org-member',
  'instructure.com',
  'linkedin.com',
  'x.com',
  'google.com',
  'github.com',
  'chatgpt.com',
  'openai.com',
  'scratch',
  'no-project',
  'documents',
]);

/**
 * Local zero-API consolidation ("dream") pass:
 * Cleans stale auto-dream entries, clusters active projects/repos, detects remote hosts,
 * and summarizes cross-agent footprint into ~/.t3memory/MEMORY.md.
 */
export function runLocalDreamConsolidation(db: T3MemoryDatabase): DreamReport {
  // Replace stale auto-dream notes cleanly so noisy slugs don't linger
  db.deleteMemoriesByTag('auto-dream');

  const saved: MemoryNote[] = [];
  const allReadable = db.listConversations({ limit: 200, includeCatalogOnly: false });
  const allCatalog = db.listConversations({ limit: 500, includeCatalogOnly: true });
  const stats = db.getStats();

  const projectClusters = new Map<
    string,
    {
      name: string;
      workspaces: Set<string>;
      sources: Set<string>;
      count: number;
      latestAt: number;
      titles: string[];
      files: Set<string>;
    }
  >();

  for (const c of allReadable) {
    const key = inferProjectKey(c.workspace, c.cleanTitle || c.title, c.cleanSummary || c.summary);
    if (!key) continue;
    const entry = projectClusters.get(key) ?? {
      name: key,
      workspaces: new Set<string>(),
      sources: new Set<string>(),
      count: 0,
      latestAt: 0,
      titles: [],
      files: new Set<string>(),
    };
    entry.count++;
    entry.sources.add(c.source);
    if (c.workspace) entry.workspaces.add(c.workspace);
    if (c.updatedAt > entry.latestAt) entry.latestAt = c.updatedAt;
    const dispTitle = c.cleanTitle || c.title;
    if (entry.titles.length < 4 && !entry.titles.includes(dispTitle)) {
      entry.titles.push(truncate(dispTitle, 68));
    }
    for (const f of c.filesTouched.slice(0, 6)) entry.files.add(path.basename(f));
    projectClusters.set(key, entry);
  }

  const topProjects = Array.from(projectClusters.values())
    .filter((p) => p.count >= 2)
    .sort((a, b) => b.latestAt - a.latestAt || b.count - a.count)
    .slice(0, 8);

  for (const p of topProjects) {
    const slug = p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!slug) continue;
    const wsSample = Array.from(p.workspaces).slice(0, 2).join(', ');
    const fileSample = Array.from(p.files).slice(0, 6).join(', ');
    const content = [
      `${p.count} conversations across ${Array.from(p.sources).join(', ')} (latest: ${formatIsoDate(p.latestAt)}).`,
      `Threads: ${p.titles.join(' ; ')}.`,
      fileSample ? `Files: ${fileSample}.` : null,
    ]
      .filter(Boolean)
      .join(' ');

    saved.push(
      db.saveMemory({
        key: `project/${slug}`,
        title: `Project: ${p.name}`,
        content: truncate(content, 440),
        category: 'project',
        workspace: wsSample || null,
        tags: ['auto-dream', slug, ...Array.from(p.sources)],
      }),
    );
  }

  // Detect remote/cloud hosts from catalog
  const hostCounts = new Map<string, number>();
  for (const c of allCatalog) {
    if (!c.hasBody && c.hostId && c.hostId !== 'local') {
      const shortHost = c.hostId.startsWith('chatgpt:') ? 'chatgpt-cloud' : c.hostId;
      hostCounts.set(shortHost, (hostCounts.get(shortHost) ?? 0) + 1);
    }
  }

  if (hostCounts.size > 0) {
    const hostSummary = Array.from(hostCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([h, cnt]) => `${h} (${cnt} catalog titles)`)
      .join(', ');
    saved.push(
      db.saveMemory({
        key: 'machine/remote-codex-hosts',
        title: 'Remote & Cloud Conversation Hosts',
        content: `Additional hosts in Codex catalog: ${hostSummary}. Sync remote machines with \`t3memory sync-remote <ssh-host>\` or import ChatGPT data with \`t3memory import chatgpt-export <conversations.json>\`.`,
        category: 'machine',
        tags: ['auto-dream', 'hosts', 'remote'],
      }),
    );
  }

  const sourceParts = Object.entries(stats.bySource)
    .filter(([, info]) => info.withBody > 0)
    .map(([src, info]) => `${src}: ${info.withBody} chats (latest ${formatIsoDate(info.latestAt)})`);

  saved.push(
    db.saveMemory({
      key: 'workflow/cross-agent-footprint',
      title: 'Indexed Coding Agent History Overview',
      content: `Unified local history spans ${stats.withBody} readable conversations (${stats.messages} messages, ${stats.embeddings} semantic vectors) across ${sourceParts.join('; ')}.`,
      category: 'workflow',
      tags: ['auto-dream', 'overview', ...Object.keys(stats.bySource)],
    }),
  );

  return {
    mode: 'local',
    memoriesSaved: saved.length,
    conversationsCleaned: 0,
    keys: saved.map((m) => m.key),
    projectsDetected: topProjects.length,
    remoteHostsDetected: hostCounts.size,
    warnings: [],
  };
}

/**
 * LLM-powered "dream" consolidation pass:
 *  1. Cleans messy raw/typo titles & summaries into crisp semantic `clean_title` + `clean_summary`.
 *  2. Synthesizes high-signal durable memories (projects, machines, preferences, decisions) into MEMORY.md.
 * Automatically picks an authenticated local CLI (`codex exec --ephemeral`, `claude -p`, or local Ollama).
 */
const VALID_CATEGORIES = new Set(['preference', 'project', 'machine', 'decision', 'fact', 'workflow']);
const URL_RE = /https?:\/\/\S+/gi;

function cleanLine(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(URL_RE, '').replace(/\s+/g, ' ').trim();
  if (!s || s.length > max) return null;
  if (/^[\[{]/.test(s) || /```/.test(s)) return null; // nested JSON / markdown leaking through
  return s;
}

/**
 * Validate LLM title/summary rewrites. Only ids that were actually sent are accepted, so a
 * hallucinated or injected id can never rewrite an unrelated conversation.
 */
export function validateCleanItems(
  parsed: unknown,
  allowedIds: Iterable<string>,
): Array<{ id: string; title: string; summary: string }> {
  if (!Array.isArray(parsed)) return [];
  const allowed = new Set(allowedIds);
  const seen = new Set<string>();
  const out: Array<{ id: string; title: string; summary: string }> = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== 'string' || !allowed.has(r.id) || seen.has(r.id)) continue;
    const title = cleanLine(r.title, 100);
    const summary = cleanLine(r.summary, 400);
    if (!title || title.length < 3 || !summary || summary.length < 10) continue;
    if (containsPotentialSecret(title) || containsPotentialSecret(summary)) continue;
    seen.add(r.id);
    out.push({ id: r.id, title, summary });
  }
  return out;
}

export interface ValidatedMemoryItem {
  key: string;
  title: string;
  content: string;
  category: MemoryNote['category'];
  tags: string[];
}

/** Validate LLM-distilled memories: strict key slugs, bounded lengths, known categories, no secrets. */
export function validateMemoryItems(parsed: unknown, max = 12): ValidatedMemoryItem[] {
  if (!Array.isArray(parsed)) return [];
  const out: ValidatedMemoryItem[] = [];
  const keys = new Set<string>();
  for (const item of parsed) {
    if (out.length >= max) break;
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const key = typeof r.key === 'string' ? r.key.trim().toLowerCase() : '';
    if (!/^[a-z]+\/[a-z0-9][a-z0-9._-]{1,60}$/.test(key) || keys.has(key)) continue;
    const title = cleanLine(r.title, 100);
    const content = cleanLine(r.content, 400);
    if (!title || !content || content.length < 10) continue;
    if (containsPotentialSecret(title) || containsPotentialSecret(content)) continue;
    const category = VALID_CATEGORIES.has(String(r.category)) ? (String(r.category) as MemoryNote['category']) : 'fact';
    const tags = Array.isArray(r.tags)
      ? r.tags
          .filter((t): t is string => typeof t === 'string')
          .map((t) => t.trim().toLowerCase())
          .filter((t) => /^[a-z0-9._-]{1,30}$/.test(t))
          .slice(0, 8)
      : [];
    keys.add(key);
    out.push({ key, title, content, category, tags });
  }
  return out;
}

/** Minimum valid distilled memories required before replacing the previous LLM-dream set. */
const MIN_MEMORY_REPLACEMENT = 3;

export async function runLlmDreamConsolidation(
  db: T3MemoryDatabase,
  opts?: {
    backend?: 'auto' | 'codex' | 'claude' | 'ollama';
    maxClean?: number;
    /** Test hook / custom backend: receives the prompt, returns raw model text. */
    invoke?: (prompt: string) => Promise<string>;
  },
): Promise<DreamReport> {
  const localRep = runLocalDreamConsolidation(db);
  const warnings: string[] = [];
  const candidates: Array<'codex' | 'claude' | 'ollama'> = opts?.invoke
    ? ['custom' as 'codex']
    : resolveAvailableLlmBackends(opts?.backend ?? 'auto');
  if (candidates.length === 0) {
    warnings.push('No local LLM backend available (codex/claude/ollama); kept deterministic consolidation.');
    return { ...localRep, warnings };
  }

  let activeBackend: 'codex' | 'claude' | 'ollama' | null = null;
  const invokeWithFallback = async (prompt: string): Promise<string> => {
    const order = activeBackend ? [activeBackend, ...candidates.filter((c) => c !== activeBackend)] : candidates;
    for (const b of order) {
      // Payloads leave the machine for hosted backends: redact secrets before sending.
      const safePrompt = redactSecrets(prompt);
      const out = opts?.invoke ? await opts.invoke(safePrompt) : await invokeLocalLlm(b, safePrompt);
      if (out && !/hit your usage limit|rate limit|not logged in|authentication/i.test(out) && extractJsonArray(out)) {
        activeBackend = b;
        return out;
      }
      if (out && /hit your usage limit|rate limit/i.test(out)) {
        warnings.push(`${b} hit usage/rate limit; trying next backend.`);
      }
    }
    return '';
  };

  const maxClean = Math.max(5, Math.min(opts?.maxClean ?? 35, 80));
  const allReadable = db.listConversations({ limit: 150, includeCatalogOnly: false });

  // 1. Pick conversations that need clean titles/summaries (missing clean_title, or raw messy/typo prompt titles)
  const needsCleaning = allReadable
    .filter((c) => !c.cleanTitle && looksMessyForDream(c))
    .slice(0, maxClean);

  let cleanedCount = 0;
  if (needsCleaning.length > 0) {
    const batchPayload = needsCleaning.map((c) => {
      const outline = db.getConversationOutline(c.id, 4);
      return {
        id: c.shortId,
        source: c.source,
        rawTitle: c.title,
        workspace: c.workspace ? c.workspace.split('/').slice(-2).join('/') : null,
        summary: truncate(c.summary, 220),
        turns: outline.map((o) => o.userPreview).slice(0, 3),
      };
    });

    const cleanPrompt = [
      T3MEMORY_INTERNAL_MARKER,
      'You are cleaning conversation metadata for a local coding-agent search index.',
      'For each input conversation below, return a clean JSON array (ONLY valid JSON, no markdown fences, no commentary) of objects:',
      '[{"id":"<exact input id>","title":"<clean 4-9 word descriptive title fixing spelling, removing URLs/filler>","summary":"<concise 1-2 sentence summary (max 190 chars) of the actual goal and outcome>"}]',
      'Rules: Do NOT include secrets or raw URLs. Preserve exact project, repository, and tool names.',
      '',
      JSON.stringify(batchPayload),
    ].join('\n');

    const rawResp = await invokeWithFallback(cleanPrompt);
    const parsed = extractJsonArray(rawResp);
    if (Array.isArray(parsed)) {
      const valid = validateCleanItems(parsed, needsCleaning.map((c) => c.shortId));
      if (valid.length < parsed.length) {
        warnings.push(`Rejected ${parsed.length - valid.length} invalid title/summary rewrite(s).`);
      }
      for (const it of valid) {
        if (db.setCleanMetadata(it.id, it.title, it.summary)) cleanedCount++;
      }
    } else {
      warnings.push('LLM title/summary cleanup skipped (all tried backends unavailable or rate-limited).');
    }
  }

  // 2. Synthesize curated durable user/project/machine/preference memories
  const refreshed = db.listConversations({ limit: 80, includeCatalogOnly: false });
  const digestInput = refreshed.slice(0, 60).map((c) => ({
    id: c.shortId,
    source: c.source,
    date: formatIsoDate(c.updatedAt).slice(0, 10),
    title: c.cleanTitle || c.title,
    summary: truncate(c.cleanSummary || c.summary, 160),
    ws: c.workspace ? c.workspace.split('/').slice(-2).join('/') : null,
  }));

  const profilePrompt = [
    T3MEMORY_INTERNAL_MARKER,
    'Distill durable long-term memories from this user’s recent coding-agent conversations.',
    'Return ONLY a valid JSON array (no markdown fences, no prose) of 5 to 9 high-signal memory items:',
    '[{"key":"<category/slug>","title":"<short title>","category":"project|machine|preference|decision|workflow|fact","content":"<concise 1-2 sentence durable fact, max 240 chars>","tags":["tag1","tag2"]}]',
    'Focus on: real active projects/repos, machines/servers/homelab setup, recurring tool/workflow preferences, and important technical decisions. Ignore one-off school homework/quizzes or sensitive secrets.',
    '',
    JSON.stringify(digestInput),
  ].join('\n');

  const savedKeys = [...localRep.keys];
  let llmMemCount = 0;
  const memResp = await invokeWithFallback(profilePrompt);
  const memArr = extractJsonArray(memResp);
  const validMems = validateMemoryItems(memArr);
  if (memArr && validMems.length < memArr.length) {
    warnings.push(`Rejected ${memArr.length - validMems.length} invalid distilled memor${memArr.length - validMems.length === 1 ? 'y' : 'ies'}.`);
  }
  if (validMems.length >= MIN_MEMORY_REPLACEMENT) {
    // Only replace the previous LLM-distilled set when the new one is usable: a malformed or
    // truncated response must never wipe good memories.
    db.deleteMemoriesByTag('llm-dream');
    for (const m of validMems) {
      const note = db.saveMemory({
        key: m.key,
        title: m.title,
        content: m.content,
        category: m.category,
        tags: ['llm-dream', ...m.tags],
      });
      if (!savedKeys.includes(note.key)) savedKeys.push(note.key);
      llmMemCount++;
    }
  } else if (memArr) {
    warnings.push(`Kept previous distilled memories (only ${validMems.length} valid item(s) returned).`);
  }

  return {
    mode: 'llm',
    backend: opts?.invoke ? 'custom' : (activeBackend ?? candidates[0]),
    memoriesSaved: localRep.memoriesSaved + llmMemCount,
    conversationsCleaned: cleanedCount,
    keys: savedKeys,
    projectsDetected: localRep.projectsDetected,
    remoteHostsDetected: localRep.remoteHostsDetected,
    warnings,
  };
}

function looksMessyForDream(c: ConversationRow): boolean {
  const t = c.title;
  return (
    t.length > 62 ||
    t.length < 14 ||
    /https?:\/\/|\.com\b|\.org\b/i.test(t) ||
    /^(okay|i need|i want|do a quick|open this|complete this|look into|where do|when codex|for some reason|downlaod|contiue|1\.)/i.test(t) ||
    c.summary.length < 25
  );
}

function resolveAvailableLlmBackends(requested: 'auto' | 'codex' | 'claude' | 'ollama'): Array<'codex' | 'claude' | 'ollama'> {
  const order: Array<'codex' | 'claude' | 'ollama'> =
    requested === 'auto' ? ['codex', 'claude', 'ollama'] : [requested];
  const found: Array<'codex' | 'claude' | 'ollama'> = [];
  for (const b of order) {
    const r = spawnSync(b, b === 'ollama' ? ['list'] : ['--version'], {
      stdio: 'pipe',
      timeout: 4000,
    });
    if (r.status === 0 && (b !== 'ollama' || String(r.stdout).trim().split('\n').length > 1)) {
      found.push(b);
    }
  }
  return found;
}

async function invokeLocalLlm(backend: 'codex' | 'claude' | 'ollama', prompt: string): Promise<string> {
  if (backend === 'codex') {
    const tmpOut = path.join(os.tmpdir(), `t3mem-dream-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    try {
      const res = spawnSync(
        'codex',
        [
          'exec',
          '--ephemeral',
          '--skip-git-repo-check',
          '-s',
          'read-only',
          '-c',
          'model_reasoning_effort="low"',
          '-o',
          tmpOut,
          '-',
        ],
        {
          cwd: os.tmpdir(),
          input: prompt,
          encoding: 'utf8',
          timeout: 120_000,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      if (fs.existsSync(tmpOut)) {
        return fs.readFileSync(tmpOut, 'utf8');
      }
      return `${String(res.stdout || '')}\n${String(res.stderr || '')}`;
    } finally {
      try {
        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
      } catch {
        // ignore
      }
    }
  }

  if (backend === 'claude') {
    // No tools, no MCP servers, neutral cwd: the model only transforms the JSON it is given.
    const res = spawnSync('claude', ['-p', '--output-format', 'text', '--tools', '', '--strict-mcp-config'], {
      cwd: os.tmpdir(),
      input: prompt,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return `${String(res.stdout || '')}\n${String(res.stderr || '')}`;
  }

  if (backend === 'ollama') {
    try {
      const listRes = await fetch('http://127.0.0.1:11434/api/tags');
      const tags = (await listRes.json()) as { models?: Array<{ name: string }> };
      const model = tags.models?.[0]?.name;
      if (!model) return '';
      const genRes = await fetch('http://127.0.0.1:11434/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, prompt, stream: false }),
      });
      const data = (await genRes.json()) as { response?: string };
      return data.response ?? '';
    } catch {
      return '';
    }
  }

  return '';
}

function extractJsonArray(raw: string): unknown[] | null {
  if (!raw) return null;
  const cleaned = raw.replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function inferProjectKey(workspace: string | null, title: string, summary: string): string | null {
  const combined = `${workspace ?? ''} ${title} ${summary}`.toLowerCase();

  // Explicit GitHub repo name (skip one-off help/issue repos)
  const ghMatch = combined.match(/github\.com[/-]([a-z0-9_.-]+)[/-]([a-z0-9_.-]+)/);
  if (ghMatch && ghMatch[2] && ghMatch[2].length >= 3) {
    const slug = `${ghMatch[1]}/${ghMatch[2]}`.replace(/\.git$/, '');
    if (!IGNORED_PROJECT_SLUGS.has(slug) && !IGNORED_PROJECT_SLUGS.has(ghMatch[2])) {
      return slug;
    }
  }

  // Real project workspace folder names (skip Codex/T3/Claude auto-generated dated scratch folders)
  if (workspace) {
    const isAutoScratch = /\/(?:Documents\/Codex\/20\d\d-\d\d-\d\d|\.t3\/scratch\/|scratch-workspaces\/)/i.test(workspace);
    const base = workspace.split('/').pop() || '';
    const lowerBase = base.toLowerCase();
    if (
      !isAutoScratch &&
      base.length >= 3 &&
      !IGNORED_PROJECT_SLUGS.has(lowerBase) &&
      !/^20\d\d-\d\d-\d\d/.test(base) &&
      !/^scratch-/.test(lowerBase)
    ) {
      return base;
    }
  }

  // Prominent owned domains only
  const domainMatch = combined.match(/\b([a-z0-9-]+\.(?:com|dev|ai|org|io))\b/);
  if (domainMatch) {
    const d = domainMatch[1];
    if (!IGNORED_PROJECT_SLUGS.has(d)) {
      return d;
    }
  }

  return null;
}
