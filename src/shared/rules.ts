import fs from 'node:fs';
import path from 'node:path';
import { getDefaultAgentPaths, getHomeDir } from './config.js';

export const RULE_START = '<!-- t3memory:start -->';
export const RULE_END = '<!-- t3memory:end -->';

export const GLOBAL_RULE_BLOCK = `${RULE_START}
## Cross-Agent History & Memory (t3Memory)

You have the \`t3memory\` MCP server with unified, auto-synced access to the user's previous conversations across **Codex, Claude Code, Antigravity, T3 Code, OpenCode**, and imported chat archives, plus persistent cross-agent memory.

- When you start working in a repo, call \`context({ workspace: <cwd> })\` once to load what was decided there before.
- Whenever the user references prior chats, past projects, machine setups, preferences, or "what we did before", call \`t3memory\` proactively instead of guessing or asking them to repeat context.
- Fast lookup pattern (1–2 calls):
  1. \`search({ query, boostWorkspace })\` or \`list({ source?, workspace?, limit? })\` to scan titles, summaries, and highlighted snippets.
  2. \`read({ id, turnLimit, fromEnd, maxCharsPerMessage })\` to pull clean dialogue from the best match.
  3. \`context({ workspace, topic })\` for a one-shot project/topic briefing (saved memories + past threads).
  4. \`memory({ action: "save", ... })\` when you discover durable preferences, architecture decisions, or machine setups worth remembering across agents.
${RULE_END}`;

export interface RuleTarget {
  agent: string;
  filePath: string;
}

/**
 * Discover every global rule file across Claude Code, Codex, standalone Antigravity / Gemini CLI,
 * OpenCode (if present), and every T3 Code isolated Antigravity provider instance (`config/AGENTS.md`).
 */
export function discoverRuleTargets(opts?: { home?: string; t3Dir?: string }): RuleTarget[] {
  const home = opts?.home ?? getHomeDir();
  const defaults = getDefaultAgentPaths();
  const t3Dir = opts?.t3Dir ?? defaults.t3Dir;

  const targets: RuleTarget[] = [
    { agent: 'claude-code', filePath: path.join(home, '.claude', 'CLAUDE.md') },
    { agent: 'codex', filePath: path.join(home, '.codex', 'AGENTS.md') },
    { agent: 'antigravity-cli', filePath: path.join(home, '.gemini', 'config', 'AGENTS.md') },
    { agent: 'gemini-cli', filePath: path.join(home, '.gemini', 'config', 'GEMINI.md') },
  ];

  // OpenCode global rules if OpenCode config dir exists
  const opencodeDir = path.join(home, '.config', 'opencode');
  if (fs.existsSync(opencodeDir)) {
    targets.push({ agent: 'opencode', filePath: path.join(opencodeDir, 'AGENTS.md') });
  }

  // T3 Code runs Antigravity with an isolated GEMINI_HOME per provider instance whose rules live in
  // `<t3Dir>/userdata/providers/antigravity/<hash>/config/AGENTS.md` (not ~/.gemini/config/GEMINI.md).
  const t3AgyRoot = path.join(t3Dir, 'userdata', 'providers', 'antigravity');
  if (fs.existsSync(t3AgyRoot)) {
    try {
      for (const entry of fs.readdirSync(t3AgyRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const cfgDir = path.join(t3AgyRoot, entry.name, 'config');
        if (fs.existsSync(cfgDir)) {
          targets.push({
            agent: `t3-antigravity(${entry.name.slice(0, 8)})`,
            filePath: path.join(cfgDir, 'AGENTS.md'),
          });
        }
      }
    } catch {
      // ignore unreadable provider dir
    }
  }

  return targets;
}

export function upsertMarkedBlock(
  filePath: string,
  block = GLOBAL_RULE_BLOCK,
  remove = false,
): 'updated' | 'removed' | 'unchanged' {
  const exists = fs.existsSync(filePath);
  const current = exists ? fs.readFileSync(filePath, 'utf8') : '';
  const startIdx = current.indexOf(RULE_START);
  const endIdx = current.indexOf(RULE_END);

  if (remove) {
    if (startIdx === -1 || endIdx === -1) return 'unchanged';
    const next = (
      current.slice(0, startIdx).trimEnd() +
      '\n\n' +
      current.slice(endIdx + RULE_END.length).trimStart()
    ).trim();
    if (!next) {
      fs.unlinkSync(filePath);
    } else {
      fs.writeFileSync(filePath, next + '\n', 'utf8');
    }
    return 'removed';
  }

  let next: string;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    next = current.slice(0, startIdx) + block + current.slice(endIdx + RULE_END.length);
  } else {
    next = current.trim() ? `${current.trimEnd()}\n\n${block}\n` : `${block}\n`;
  }

  if (next === current) return 'unchanged';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, next, 'utf8');
  return 'updated';
}

export function hasInstalledRule(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    return text.includes(RULE_START) && text.includes(RULE_END);
  } catch {
    return false;
  }
}

export function installGlobalRules(
  remove = false,
  opts?: { home?: string; t3Dir?: string },
): Array<{ agent: string; filePath: string; status: 'updated' | 'removed' | 'unchanged' }> {
  return discoverRuleTargets(opts).map((t) => ({
    ...t,
    status: upsertMarkedBlock(t.filePath, GLOBAL_RULE_BLOCK, remove),
  }));
}
