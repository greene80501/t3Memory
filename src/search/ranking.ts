/**
 * Query processing, stopword filtering, fuzzy typo expansion (trigram Dice + Levenshtein),
 * and general coding/workflow concept expansion for hybrid RRF ranking.
 */

export const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'than', 'so', 'as', 'at', 'by', 'for',
  'from', 'in', 'into', 'of', 'off', 'on', 'onto', 'out', 'over', 'to', 'up', 'with', 'without',
  'about', 'after', 'before', 'between', 'during', 'through', 'under', 'above', 'below',
  'i', 'me', 'my', 'we', 'us', 'our', 'you', 'your', 'he', 'she', 'it', 'its', 'they', 'them', 'their',
  'this', 'that', 'these', 'those', 'here', 'there', 'where', 'when', 'why', 'how', 'what', 'which', 'who',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
  'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must',
  'make', 'get', 'got', 'set', 'put', 'use', 'using', 'used', 'want', 'need', 'just', 'also',
  'very', 'more', 'most', 'some', 'any', 'all', 'other', 'another', 'different', 'instead', 'built',
  'new', 'old', 'still', 'back', 'like', 'help', 'please', 'find', 'show', 'tell', 'give',
]);

// General software-engineering & personal-workflow concept clusters (used ONLY as low-weight OR expansion)
const CONCEPT_GROUPS: string[][] = [
  ['move', 'transfer', 'migrate', 'copy', 'port', 'export', 'import', 'sync'],
  ['computer', 'pc', 'laptop', 'desktop', 'machine', 'workstation', 'server', 'host'],
  ['chat', 'chats', 'conversation', 'conversations', 'session', 'sessions', 'thread', 'threads', 'convo'],
  ['remote', 'remotely', 'tailscale', 'ssh', 'tunnel', 'phone', 'mobile', 'manage', 'control'],
  ['browser', 'chrome', 'extension', 'tabs', 'tab', 'web', 'automation', 'playwright', 'cdp', 'links', 'link'],
  ['seo', 'indexing', '404', 'sitemap', 'search', 'google', 'meta', 'crawl', 'pages'],
  ['virus', 'malware', 'cleanup', 'bloat', 'debloat', 'audit', 'processes', 'cpu', 'spike', 'disk', 'storage'],
  ['profile', 'bio', 'banner', 'header', 'handle', 'twitter', 'x', 'linkedin', 'social'],
  ['math', 'mathematics', 'theorem', 'proof', 'conjecture', 'discovery', 'research'],
  ['quantum', 'qubit', 'circuit', 'qiskit', 'transpiler', 'factoring', 'encryption'],
  ['memory', 'context', 'history', 'recall', 'rag', 'embeddings', 'fts', 'mcp'],
  ['hire', 'hiring', 'vetting', 'candidate', 'resume', 'interview', 'job', 'application'],
  ['proxmox', 'vm', 'homelab', 'docker', 'ansible', 'opentofu', 'terraform', 'infra', 'infrastructure'],
  ['redesign', 'overhaul', 'landing', 'hero', 'website', 'site', 'frontend', 'ui', 'tailwind'],
  ['update', 'upgrade', 'install', 'setup', 'configure', 'version'],
  ['bug', 'error', 'fix', 'debug', 'crash', 'issue', 'broken', 'failing', 'fail'],
  ['auth', 'login', 'oauth', 'token', 'password', 'secret', 'key', '1password', 'credential'],
  ['github', 'repo', 'repository', 'org', 'organization', 'member', 'invite', 'pr', 'git', 'branch'],
  ['study', 'tutor', 'handout', 'infographic', 'bibliography', 'course', 'class', 'quiz', 'assignment'],
  ['inventory', 'database', 'sqlite', 'postgres', 'schema', 'table', 'migration'],
];

const CONCEPT_LOOKUP = new Map<string, string[]>();
for (const group of CONCEPT_GROUPS) {
  for (const word of group) {
    const existing = CONCEPT_LOOKUP.get(word) ?? [];
    for (const peer of group) {
      if (peer !== word && !existing.includes(peer)) existing.push(peer);
    }
    CONCEPT_LOOKUP.set(word, existing);
  }
}

export interface ParsedQuery {
  raw: string;
  phrases: string[];
  terms: string[];       // meaningful non-stopword terms (or raw terms if all were stopwords)
  allTerms: string[];    // all extracted terms before stopword removal
}

export function parseSearchQuery(raw: string): ParsedQuery {
  const trimmed = raw.trim();
  const phrases: string[] = [];
  const allTerms: string[] = [];

  const regex = /"([^"]+)"|([^\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(trimmed)) !== null) {
    if (match[1]) {
      const phrase = match[1].replace(/"/g, ' ').trim();
      if (phrase) phrases.push(phrase);
    } else if (match[2]) {
      const cleaned = match[2].replace(/["*^():,;?]/g, ' ').trim();
      if (!cleaned) continue;
      if (/^(AND|OR|NOT|NEAR)$/i.test(cleaned)) continue;
      allTerms.push(cleaned);
    }
  }

  const filtered = allTerms.filter((t) => {
    const lower = t.toLowerCase();
    // Always keep technical tokens containing digits/dots/slashes/hyphens or short acronyms like T3, AI, UI, X
    if (/[\d./\\:@_-]/.test(lower)) return true;
    if (lower.length === 1 && lower !== 'x') return false;
    return !STOPWORDS.has(lower);
  });

  const terms = filtered.length > 0 ? filtered : allTerms;
  return { raw: trimmed, phrases, terms, allTerms };
}

export function formatFtsToken(term: string): string {
  const safe = term.replace(/"/g, '').trim();
  if (!safe) return '';
  if (/[-./\\:@]/.test(safe)) {
    return `"${safe}"`;
  }
  return safe.length >= 4 ? `(${safe} OR ${safe}*)` : safe;
}

export function buildFtsExprFromTerms(
  phrases: string[],
  terms: string[],
  combinator: 'AND' | 'OR',
): string {
  const parts: string[] = [];
  for (const p of phrases) {
    const clean = p.replace(/"/g, '').trim();
    if (clean) parts.push(`"${clean}"`);
  }
  for (const t of terms) {
    const tok = formatFtsToken(t);
    if (tok) parts.push(tok);
  }
  if (parts.length === 0) return '';
  return parts.join(` ${combinator} `);
}

export function expandConceptTerms(terms: string[]): string[] {
  const expanded = new Set<string>();
  const lowerInput = new Set(terms.map((t) => t.toLowerCase()));
  for (const t of terms) {
    const lower = t.toLowerCase();
    const peers = CONCEPT_LOOKUP.get(lower);
    if (!peers) continue;
    for (const p of peers) {
      if (!lowerInput.has(p)) expanded.add(p);
    }
  }
  return Array.from(expanded).slice(0, 18);
}

/**
 * Character 3-gram Dice similarity (fast typo/misspelling matcher).
 */
export function trigramDice(a: string, b: string): number {
  const sa = a.toLowerCase();
  const sb = b.toLowerCase();
  if (sa === sb) return 1;
  if (sa.length < 3 || sb.length < 3) return 0;

  const gramsA = new Map<string, number>();
  let totalA = 0;
  for (let i = 0; i <= sa.length - 3; i++) {
    const g = sa.slice(i, i + 3);
    gramsA.set(g, (gramsA.get(g) ?? 0) + 1);
    totalA++;
  }

  let overlap = 0;
  let totalB = 0;
  for (let i = 0; i <= sb.length - 3; i++) {
    const g = sb.slice(i, i + 3);
    totalB++;
    const cnt = gramsA.get(g) ?? 0;
    if (cnt > 0) {
      overlap++;
      gramsA.set(g, cnt - 1);
    }
  }
  return (2 * overlap) / (totalA + totalB);
}

/**
 * Bounded Levenshtein distance (returns maxDist + 1 early if exceeded).
 */
export function boundedLevenshtein(a: string, b: string, maxDist = 2): number {
  const sa = a.toLowerCase();
  const sb = b.toLowerCase();
  if (sa === sb) return 0;
  if (Math.abs(sa.length - sb.length) > maxDist) return maxDist + 1;

  const prev = new Array<number>(sb.length + 1);
  const curr = new Array<number>(sb.length + 1);
  for (let j = 0; j <= sb.length; j++) prev[j] = j;

  for (let i = 1; i <= sa.length; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= sb.length; j++) {
      const cost = sa[i - 1] === sb[j - 1] ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    for (let j = 0; j <= sb.length; j++) prev[j] = curr[j];
  }
  return prev[sb.length];
}

/**
 * Find fuzzy vocabulary matches (edit distance <= 2 or high trigram Dice) for typo-tolerant search.
 * Catches typos in BOTH the user's query AND the user's past conversation text.
 */
export function findFuzzyVocabMatches(queryTerms: string[], vocab: Iterable<string>): string[] {
  const candidates = queryTerms
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= 4 && /^[a-z0-9]+$/i.test(t));
  if (candidates.length === 0) return [];

  const matched = new Set<string>();
  const exactSet = new Set(candidates);

  for (const word of vocab) {
    if (word.length < 4 || exactSet.has(word)) continue;
    for (const q of candidates) {
      if (Math.abs(word.length - q.length) > 2) continue;
      // Fast first/last char or length filter
      const maxDist = q.length >= 6 ? 2 : 1;
      const dist = boundedLevenshtein(q, word, maxDist);
      if (dist <= maxDist) {
        const dice = trigramDice(q, word);
        if (dice >= 0.38 || dist === 1) {
          matched.add(word);
          break;
        }
      }
    }
    if (matched.size >= 24) break;
  }
  return Array.from(matched);
}

/**
 * Extract normalized searchable words from text for coverage / vocabulary building.
 */
export function extractVocabWords(text: string): string[] {
  const m = text.toLowerCase().match(/[a-z0-9]{4,}/g);
  return m ?? [];
}

/**
 * Count how many distinct query terms match in a given text (exact substring, prefix, or fuzzy).
 */
export function countTermCoverage(queryTerms: string[], text: string, allowFuzzy = true): number {
  if (queryTerms.length === 0 || !text) return 0;
  const lower = text.toLowerCase();
  const words = allowFuzzy ? Array.from(new Set(extractVocabWords(lower))) : [];
  let hits = 0;
  for (const rawTerm of queryTerms) {
    const t = rawTerm.toLowerCase();
    if (lower.includes(t)) {
      hits++;
      continue;
    }
    // Stem-like prefix check for words >= 5 chars
    if (t.length >= 5 && lower.includes(t.slice(0, t.length - 2))) {
      hits++;
      continue;
    }
    if (allowFuzzy && t.length >= 4 && /^[a-z0-9]+$/.test(t)) {
      const maxDist = t.length >= 6 ? 2 : 1;
      if (words.some((w) => Math.abs(w.length - t.length) <= maxDist && boundedLevenshtein(t, w, maxDist) <= maxDist)) {
        hits += 0.85;
      }
    }
  }
  return hits;
}

/**
 * Decide whether lexical FTS5 + fuzzy + concept search already found a decisive winner,
 * allowing hybrid search to skip loading/invoking the ONNX embedder on straightforward lookups.
 */
export function isLexicalResultDecisive(
  query: string,
  hits: Array<{
    score: number;
    conversation: { title: string; cleanTitle?: string | null; summary: string; cleanSummary?: string | null };
    snippets?: Array<{ snippet: string }>;
  }>,
): boolean {
  if (hits.length === 0) return false;
  const parsed = parseSearchQuery(query);
  if (parsed.terms.length === 0) return false;

  const top = hits[0];
  if (top.score < 7.0) return false;

  const secondScore = hits[1]?.score ?? 0;
  const marginRatio = secondScore > 0 ? top.score / secondScore : 99;
  if (marginRatio < 1.4) return false;

  const evidence = [
    top.conversation.cleanTitle || top.conversation.title,
    top.conversation.cleanSummary || top.conversation.summary,
    top.snippets?.[0]?.snippet || '',
  ].join(' ');
  const covRatio = countTermCoverage(parsed.terms, evidence) / parsed.terms.length;
  return covRatio >= 0.65;
}
