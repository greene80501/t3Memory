import { redactSecrets } from './redact.js';
import type { ImportedMessage } from './types.js';

const NOISY_PREFIX_PATTERNS = [
  /^\[T3 Code:/i,
  /^Delegated task node:/i,
  /^\[User attached one or more files/i,
  /^#+\s*Files pasted/i,
  /^None selected\s+Skip to content/i,
  /^Skip to content/i,
  /^Using Gmail with screen readers/i,
  /^Base directory for this skill:/i,
  /^<send_user_message_question_reply>/i,
];

const NON_FILE_DOMAINS_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\//i;
const VALID_CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'c', 'cc', 'cpp', 'h', 'hpp',
  'cs', 'rb', 'php', 'swift', 'kt', 'sh', 'bash', 'ps1', 'cmd', 'bat', 'sql', 'sqlite', 'db',
  'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'env', 'md', 'mdx', 'txt', 'csv', 'tsv',
  'html', 'htm', 'css', 'scss', 'less', 'svg', 'png', 'jpg', 'jpeg', 'webp', 'pdf', 'docx',
  'tf', 'tfvars', 'hcl', 'dockerfile', 'lock', 'xml', 'proto', 'graphql', 'prisma',
]);

/**
 * Parse Codex's `<send_user_message_question_reply> [...] </send_user_message_question_reply>`
 * JSON payload into clean human-readable answer text.
 */
function formatCodexQuestionReply(raw: string): string {
  const match = raw.match(/<send_user_message_question_reply>\s*([\s\S]*?)(?:<\/send_user_message_question_reply>|$)/i);
  if (!match) return raw;
  const body = match[1].trim();
  try {
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed)) {
      const answers: string[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const q = typeof item.question === 'string' ? item.question.trim() : '';
        const a = Array.isArray(item.answers)
          ? item.answers.join(', ')
          : typeof item.answer === 'string'
            ? item.answer
            : typeof item.selectedOption === 'string'
              ? item.selectedOption
              : '';
        if (a) {
          answers.push(q ? `${truncate(q, 80)} -> ${a}` : a);
        }
      }
      if (answers.length > 0) {
        return `User answered: ${answers.join(' | ')}`;
      }
    }
  } catch {
    // fallback: strip raw XML/JSON block completely
  }
  return '';
}

/**
 * Strip noisy harness/system wrappers and redact secrets from user messages so titles,
 * summaries, and search indexes reflect actual human intent.
 */
export function cleanUserMessage(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(/\r\n/g, '\n');

  if (/<send_user_message_question_reply>/i.test(text)) {
    const formatted = formatCodexQuestionReply(text);
    const rest = text
      .replace(/<send_user_message_question_reply>[\s\S]*?(?:<\/send_user_message_question_reply>|$)/gi, '')
      .trim();
    text = [formatted, rest].filter(Boolean).join('\n').trim();
    if (!text) return '';
  }

  // Extract inner lowercase <user_request>...</user_request> from T3 Code / Antigravity wrappers first
  const innerUserReq = text.match(/<user_request>\s*([\s\S]*?)\s*<\/user_request>/);
  if (innerUserReq) {
    text = innerUserReq[1];
  } else {
    text = text
      .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, '')
      .replace(/<t3_code_instructions>[\s\S]*$/gi, '')
      .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, '')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
      .replace(/<\/?USER_REQUEST>/gi, '');
  }

  // Strip Claude Code / Codex XML wrapper noise
  text = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '')
    .replace(/<app-context>[\s\S]*?<\/app-context>/gi, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '')
    .replace(/<\/?pasted_content[^>]*>/gi, '');

  // Strip excessive whitespace & redact secrets
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return redactSecrets(text);
}

export function cleanAssistantMessage(raw: string): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/\r\n/g, '\n')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return redactSecrets(cleaned);
}

/**
 * Clean Codex's verbose WindowsApps PowerShell wrapper commands down to the actual inner command.
 */
export function cleanCommandSummary(rawCmd: string): string {
  let cmd = rawCmd.trim();
  if (!cmd) return '';
  // Strip `"C:\Program Files\WindowsApps\OpenAI.CodexPrimaryRuntime...\powershell.exe" -Command "..."`
  const psMatch = cmd.match(/(?:powershell|pwsh|cmd)(?:\.exe)?["']?\s+(?:-[A-Za-z]+\s+)*-?(?:Command|c)\s+["']?([\s\S]+)$/i);
  if (psMatch) {
    cmd = psMatch[1].replace(/^["']|["']$/g, '').trim();
  } else if (/WindowsApps\\OpenAI\.Codex/i.test(cmd)) {
    const afterExe = cmd.replace(/^["']?[^"']*OpenAI\.Codex[^"']*\.exe["']?\s*/i, '').trim();
    if (afterExe) cmd = afterExe;
  }
  cmd = redactSecrets(collapseWhitespace(cmd));
  return truncate(cmd, 80);
}

export function isNoisySystemLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  return NOISY_PREFIX_PATTERNS.some((re) => re.test(t));
}

export function deriveTitle(
  explicitTitle: string | null | undefined,
  messages: ImportedMessage[],
  fallback = 'Untitled conversation',
): string {
  const cleanExplicit = explicitTitle
    ? cleanTitleString(cleanUserMessage(explicitTitle))
    : '';
  if (cleanExplicit && !isGenericTitle(cleanExplicit)) {
    return truncate(cleanExplicit, 100);
  }

  for (const m of messages) {
    if (m.role !== 'user' || !m.content.trim()) continue;
    const lines = m.content
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('```') && !isNoisySystemLine(l));
    const candidate = lines[0];
    if (!candidate) continue;
    const cleaned = cleanTitleString(candidate);
    if (cleaned && !isGenericTitle(cleaned)) {
      return truncate(cleaned, 100);
    }
  }

  return truncate(cleanExplicit || fallback, 100);
}

function cleanTitleString(raw: string): string {
  let s = stripMarkdownLinks(raw)
    .replace(/^\\?#+\s*/, '')
    .replace(/\\([#*_`()[\]])/g, '$1')
    .replace(/^@["'][^"']+["']\s*/, '')
    .trim();
  // Shorten bare https:// URLs in titles to hostname/path when surrounded by real text
  const withoutUrls = s.replace(/https?:\/\/[^\s)]+/g, '').trim();
  if (withoutUrls.length >= 16) {
    s = s.replace(/https?:\/\/(?:www\.)?([^\s/)]+)(?:\/[^\s)]*)?/g, '$1');
  }
  return collapseWhitespace(s);
}

function stripMarkdownLinks(text: string): string {
  return text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

function isGenericTitle(title: string): boolean {
  const lower = title.toLowerCase().trim();
  return (
    lower.length < 4 ||
    lower === 'new chat' ||
    lower === 'new thread' ||
    lower === 'untitled' ||
    lower === 'untitled conversation' ||
    lower === 'continue' ||
    lower === 'contiue' ||
    lower.startsWith('<user_request>') ||
    isNoisySystemLine(title)
  );
}

/**
 * Deterministic extractive summary (~160-260 chars) combining:
 *  - User's primary goal (omitted if it mostly duplicates `title` to avoid wasting tokens!)
 *  - Follow-up topic shift (if multi-turn and meaningful)
 *  - Final assistant outcome
 *  - Top files touched
 */
export function buildExtractiveSummary(
  messages: ImportedMessage[],
  filesTouched: string[] = [],
  existingPreview?: string | null,
  title?: string | null,
): string {
  const userMsgs = messages.filter(
    (m) => m.role === 'user' && m.content.trim().length > 0 && !isNoisySystemLine(m.content),
  );
  const asstMsgs = messages.filter((m) => m.role === 'assistant' && m.content.trim().length > 0);

  if (userMsgs.length === 0 && asstMsgs.length === 0) {
    return existingPreview ? truncate(collapseWhitespace(cleanUserMessage(existingPreview)), 220) : '';
  }

  const parts: string[] = [];

  if (userMsgs.length > 0) {
    const goal = firstMeaningfulSentence(userMsgs[0].content, 130);
    if (goal && (!title || wordOverlapRatio(title, goal) < 0.55)) {
      parts.push(`Goal: ${goal}`);
    }
  }

  if (userMsgs.length > 2) {
    for (let i = userMsgs.length - 1; i >= 1; i--) {
      const cand = firstMeaningfulSentence(userMsgs[i].content, 90);
      if (
        cand &&
        cand.length >= 12 &&
        !cand.startsWith('User answered:') &&
        (!title || wordOverlapRatio(title, cand) < 0.6) &&
        (!parts[0] || !parts[0].toLowerCase().includes(cand.slice(0, 28).toLowerCase()))
      ) {
        parts.push(`Later: ${cand}`);
        break;
      }
    }
  }

  if (asstMsgs.length > 0) {
    const outcome = firstMeaningfulSentence(asstMsgs[asstMsgs.length - 1].content, 140);
    if (outcome) parts.push(`Outcome: ${outcome}`);
  }

  if (filesTouched.length > 0) {
    const seen = new Set<string>();
    const shortFiles: string[] = [];
    for (const f of filesTouched) {
      const base = (f.split('/').pop() || f).trim();
      const key = base.toLowerCase();
      if (base && !seen.has(key)) {
        seen.add(key);
        shortFiles.push(base);
        if (shortFiles.length >= 4) break;
      }
    }
    if (shortFiles.length > 0) {
      parts.push(`Files: ${shortFiles.join(', ')}`);
    }
  }

  return redactSecrets(truncate(parts.join(' | '), 280));
}

export function wordOverlapRatio(a: string, b: string): number {
  const wa = new Set((a.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []));
  const wb = new Set((b.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []));
  if (wa.size === 0 || wb.size === 0) return 0;
  let shared = 0;
  for (const w of wa) {
    if (wb.has(w)) shared++;
  }
  return shared / Math.min(wa.size, wb.size);
}

/**
 * Compact handle like `c:a1b2c3d4`. Codex ids are time-ordered UUIDv7s, so two threads created in
 * the same moment share the first 8 chars: `disambiguate` appends the id's last 4 chars as a tiebreak.
 */
export function makeShortId(source: string, externalId: string, disambiguate = false): string {
  const prefixMap: Record<string, string> = {
    codex: 'c',
    'claude-code': 'cc',
    t3code: 't3',
    antigravity: 'ag',
    opencode: 'oc',
    'gemini-cli': 'gm',
    cursor: 'cu',
    windsurf: 'ws',
    cline: 'cl',
    'roo-code': 'roo',
    aider: 'ai',
    continue: 'co',
    chatgpt: 'cg',
    custom: 'doc',
  };
  const prefix = prefixMap[source] ?? source.slice(0, 3);
  const cleaned = externalId.replace(/^ses_/, '').replace(/[^a-zA-Z0-9]/g, '');
  const base = cleaned.slice(0, 8).toLowerCase();
  if (!disambiguate || cleaned.length <= 8) return `${prefix}:${base}`;
  return `${prefix}:${base}${cleaned.slice(-4).toLowerCase()}`;
}

/**
 * Parse natural relative time ranges like "today", "yesterday", "this-week", "last-7d", "last-month", "3d".
 */
export function parseRelativeTimeRange(
  when: string | undefined,
  nowMs = Date.now(),
): { sinceMs?: number; untilMs?: number } {
  if (!when || !when.trim()) return {};
  const w = when.trim().toLowerCase().replace(/\s+/g, '-');
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const DAY = 86_400_000;

  if (w === 'today') return { sinceMs: startOfToday };
  if (w === 'yesterday') return { sinceMs: startOfToday - DAY, untilMs: startOfToday - 1 };
  if (w === 'this-week' || w === 'week' || w === 'last-7d' || w === '7d') return { sinceMs: nowMs - 7 * DAY };
  if (w === 'last-week') return { sinceMs: startOfToday - 14 * DAY, untilMs: startOfToday - 7 * DAY };
  if (w === 'this-month' || w === 'month' || w === 'last-30d' || w === '30d') return { sinceMs: nowMs - 30 * DAY };
  if (w === 'last-month') return { sinceMs: nowMs - 60 * DAY, untilMs: nowMs - 30 * DAY };

  const relMatch = w.match(/^(?:last-)?(\d+)(h|d|w|m)$/);
  if (relMatch) {
    const n = Number(relMatch[1]);
    const unit = relMatch[2];
    const mult = unit === 'h' ? 3_600_000 : unit === 'd' ? DAY : unit === 'w' ? 7 * DAY : 30 * DAY;
    return { sinceMs: nowMs - n * mult };
  }

  const parsed = parseTimestampMs(when);
  return parsed > 0 ? { sinceMs: parsed } : {};
}

export function extractFilePathsFromText(text: string): string[] {
  const seenLower = new Set<string>();
  const out: string[] = [];
  // Strip markdown URLs & bare URLs before matching local file paths so web domains aren't misclassified as files
  const stripped = text.replace(/https?:\/\/[^\s"'`<>)\]]+/gi, ' ');

  const regex = /(?:[A-Za-z]:[\\/][^\s"'`<>|)\]]+\.[A-Za-z][A-Za-z0-9]{0,9}|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,9})/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(stripped)) !== null) {
    let p = match[0].replace(/\\/g, '/').replace(/[.,;:]+$/, '');
    // Skip URL-like domain paths (e.g. cgi.njoyn.com/corp/xweb.asp) and temp attachment paths
    if (NON_FILE_DOMAINS_RE.test(p)) continue;
    if (p.includes('//') || p.includes('/.codex/attachments/') || p.includes('/node_modules/')) continue;

    // Normalize stray leading `Users/...` back to `C:/Users/...` on Windows
    if (/^Users\//.test(p)) p = `C:/${p}`;

    const ext = p.split('.').pop()?.toLowerCase() ?? '';
    if (!VALID_CODE_EXTS.has(ext)) continue;

    const key = p.toLowerCase();
    if (!seenLower.has(key) && p.length >= 5 && p.length <= 220) {
      seenLower.add(key);
      out.push(p);
      if (out.length >= 35) break;
    }
  }
  return out;
}

export function firstMeaningfulSentence(text: string, maxLen: number): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/`([^`]+)`/g, '$1');

  const lines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !isNoisySystemLine(l));
  const joined = collapseWhitespace(lines.slice(0, 4).join(' '));
  if (!joined) return '';
  if (joined.length <= maxLen) return joined;

  const sentenceEnd = joined.slice(0, maxLen).search(/[.!?]\s+[^.!?]*$/);
  if (sentenceEnd > maxLen * 0.45) {
    return joined.slice(0, sentenceEnd + 1).trim();
  }
  return truncate(joined, maxLen);
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1).trimEnd() + '…';
}

/**
 * Trim giant single messages (e.g. pasted build logs or minified bundles) while preserving
 * both the beginning (intent/context) and end (final error/outcome).
 */
export function trimOversizedMessage(text: string, maxChars: number): string {
  if (!maxChars || maxChars <= 0 || text.length <= maxChars) return text;
  if (maxChars < 80) return truncate(text, maxChars);
  const headLen = Math.floor(maxChars * 0.65);
  const approxMarkerLen = 36;
  const tailLen = Math.max(0, maxChars - headLen - approxMarkerLen);
  const trimmedCount = Math.max(1, text.length - headLen - tailLen);
  const marker = `\n…[trimmed ${trimmedCount} chars]…\n`;
  const availTail = Math.max(0, maxChars - headLen - marker.length);
  return availTail > 0 ? text.slice(0, headLen) + marker + text.slice(text.length - availTail) : text.slice(0, maxChars);
}

export function parseTimestampMs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) {
    if (val > 1e12) return Math.round(val);
    if (val > 1e9) return Math.round(val * 1000);
    return 0;
  }
  if (typeof val === 'string' && val.trim()) {
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 1e9) {
      return asNum > 1e12 ? Math.round(asNum) : Math.round(asNum * 1000);
    }
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function formatIsoDate(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return 'unknown';
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
}
