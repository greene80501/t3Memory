import fs from 'node:fs';
import path from 'node:path';
import { getDefaultAgentPaths, getHomeDir } from '../shared/config.js';

export type McpClientName = 't3code' | 'claude' | 'codex' | 'antigravity' | 'opencode' | 'cursor';
export type SkillTargetName = 'agents' | 'claude' | 'codex' | 'opencode';

export const ALL_MCP_CLIENTS: McpClientName[] = ['t3code', 'claude', 'codex', 'antigravity', 'opencode', 'cursor'];
export const ALL_SKILL_TARGETS: SkillTargetName[] = ['agents', 'claude', 'codex', 'opencode'];

export interface McpSetupResult {
  client: McpClientName;
  filePath: string;
  status: 'updated' | 'unchanged' | 'removed' | 'skipped' | 'error';
  detail?: string;
}

export interface McpStatusEntry {
  client: McpClientName;
  filePath: string;
  detected: boolean;
  configured: boolean;
  enabled: boolean;
  stalePath: boolean;
}

export interface SkillInstallResult {
  target: SkillTargetName;
  filePath: string;
  status: 'installed' | 'unchanged' | 'removed' | 'skipped';
}

export const T3MEMORY_SKILL_CONTENT = `---
name: t3memory
description: Search and recall past coding conversations and durable project memories across T3 Code, Codex, Claude Code, Antigravity, OpenCode, Cursor, Windsurf, Gemini CLI, Cline, Roo Code, Aider, and Continue via the local \`t3memory\` MCP server. Use proactively when starting work in a repository or when the user mentions prior chats, setups, decisions, bugs, or preferences.
---

# t3Memory — Cross-Agent Conversation History & Memory

\`t3memory\` maintains a local, auto-synced SQLite FTS5 + Int8 semantic vector index (\`~/.t3memory/memory.sqlite\`) across all of the user's coding agents. All data stays 100% local with automatic secret redaction.

## When to use \`t3memory\`

- **Starting work in a repository:** Call \`context({ workspace })\` once to pull saved workspace memories and the most recent threads for that project.
- **User mentions a prior conversation, bug fix, config, or preference:** Call \`search({ query, boostWorkspace?, when?, file?, branch? })\` proactively instead of guessing or asking the user to re-explain.
- **Looking up chats by file or git branch:** Call \`list({ file: "auth.ts" })\` or \`search({ query: "...", branch: "main" })\`.
- **Durable decisions or preferences discovered:** Save them with \`memory({ action: "save", key, title, content, category, workspace?, supersedes? })\`. When a new decision replaces an older one, pass \`supersedes: ["old-key"]\` to retire the old memory cleanly while preserving its history.

## Progressive-disclosure workflow (keeps token use tiny)

1. **Discover first:** Use \`context({ workspace })\`, \`search({ query })\`, or \`list({ when, source, file })\`. Default responses stay under \`4 KB\`.
2. **Outline long threads before reading:** Call \`read({ id: "c:a1b2c3d4", mode: "outline" })\` to inspect turn numbers and short summaries.
3. **Jump directly to what matters:** Call \`read({ id: "c:a1b2c3d4", focus: "<topic>" })\` or \`read({ id: "c:a1b2c3d4", around: <ordinal>, window: 4 })\` instead of paging through an entire transcript.
4. **Never guess about freshness:** \`t3memory\` runs sub-millisecond stat-only dirty checks before every MCP call, so brand-new chats appear immediately without calling \`memory({ action: "sync" })\`.
5. **Respect privacy controls:** If the user asks to remove a thread permanently, call \`memory({ action: "forget", id })\`. Never attempt to read excluded workspaces or unredact \`[REDACTED]\` tokens.
`;

function resolveBinScript(override?: string): string {
  if (override) return path.resolve(override);
  if (process.argv[1]) return path.resolve(process.argv[1]);
  return 't3memory';
}

function getClientConfigInfo(client: McpClientName): { filePath: string; detectDir: string } {
  const home = getHomeDir();
  const defaults = getDefaultAgentPaths();
  switch (client) {
    case 't3code':
      return {
        filePath: path.join(defaults.t3Dir, 'userdata', 'settings.json'),
        detectDir: defaults.t3Dir,
      };
    case 'claude':
      return {
        filePath: path.join(home, '.claude.json'),
        detectDir: defaults.claudeDir,
      };
    case 'codex':
      return {
        filePath: path.join(defaults.codexDir, 'config.toml'),
        detectDir: defaults.codexDir,
      };
    case 'antigravity':
      return {
        filePath: path.join(defaults.geminiDir, 'config', 'mcp_config.json'),
        detectDir: defaults.geminiDir,
      };
    case 'opencode': {
      const dir = path.join(home, '.config', 'opencode');
      const jsonc = path.join(dir, 'opencode.jsonc');
      const json = path.join(dir, 'opencode.json');
      return {
        filePath: !fs.existsSync(jsonc) && fs.existsSync(json) ? json : jsonc,
        detectDir: dir,
      };
    }
    case 'cursor': {
      const dir = path.join(home, '.cursor');
      return {
        filePath: path.join(dir, 'mcp.json'),
        detectDir: dir,
      };
    }
  }
}

function stripJsonComments(raw: string): string {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function writeAtomicWithBackup(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    try {
      fs.copyFileSync(filePath, `${filePath}.t3memory-backup`);
    } catch {
      // non-fatal backup
    }
  }
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

function updateJsonMcpConfig(
  client: Exclude<McpClientName, 'codex'>,
  filePath: string,
  nodeCmd: string,
  binScript: string,
  uninstall: boolean,
): McpSetupResult {
  const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  let obj: Record<string, unknown> = {};
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(client === 'opencode' ? stripJsonComments(raw) : raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch (err) {
      return { client, filePath, status: 'error', detail: `Invalid JSON: ${(err as Error).message}` };
    }
  }

  const rootKey = client === 'opencode' ? 'mcp' : 'mcpServers';
  const map =
    obj[rootKey] && typeof obj[rootKey] === 'object' && !Array.isArray(obj[rootKey])
      ? { ...(obj[rootKey] as Record<string, unknown>) }
      : {};

  if (uninstall) {
    if (!('t3memory' in map)) return { client, filePath, status: 'unchanged' };
    delete map.t3memory;
    obj[rootKey] = map;
    writeAtomicWithBackup(filePath, JSON.stringify(obj, null, 2) + '\n');
    return { client, filePath, status: 'removed' };
  }

  let entry: Record<string, unknown>;
  if (client === 't3code') {
    entry = {
      enabled: true,
      transport: {
        type: 'stdio',
        command: nodeCmd,
        args: [binScript, 'mcp'],
        env: [],
      },
    };
  } else if (client === 'opencode') {
    entry = {
      type: 'local',
      command: [nodeCmd, binScript, 'mcp'],
      enabled: true,
    };
  } else if (client === 'claude') {
    entry = {
      type: 'stdio',
      command: nodeCmd,
      args: [binScript, 'mcp'],
    };
  } else {
    entry = {
      command: nodeCmd,
      args: [binScript, 'mcp'],
    };
  }

  if (JSON.stringify(map.t3memory) === JSON.stringify(entry)) {
    return { client, filePath, status: 'unchanged' };
  }

  map.t3memory = entry;
  obj[rootKey] = map;
  writeAtomicWithBackup(filePath, JSON.stringify(obj, null, 2) + '\n');
  return { client, filePath, status: 'updated' };
}

function updateCodexToml(filePath: string, nodeCmd: string, binScript: string, uninstall: boolean): McpSetupResult {
  const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const sectionRe = /(?:^|\r?\n)\[mcp_servers\.t3memory\][\s\S]*?(?=\r?\n\[|$)/;
  const hasSection = sectionRe.test(raw);

  if (uninstall) {
    if (!hasSection) return { client: 'codex', filePath, status: 'unchanged' };
    const next = raw.replace(sectionRe, '').trimEnd() + '\n';
    writeAtomicWithBackup(filePath, next);
    return { client: 'codex', filePath, status: 'removed' };
  }

  const block = [
    '[mcp_servers.t3memory]',
    `command = ${JSON.stringify(nodeCmd)}`,
    `args = [${JSON.stringify(binScript)}, "mcp"]`,
  ].join('\n');

  const rawNext = hasSection
    ? raw.replace(sectionRe, (m) => (m.startsWith('\n') || m.startsWith('\r') ? `\n${block}` : block))
    : `${raw.trimEnd()}${raw.trim() ? '\n\n' : ''}${block}`;
  const next = rawNext.trimEnd() + '\n';

  if (next === raw) return { client: 'codex', filePath, status: 'unchanged' };
  writeAtomicWithBackup(filePath, next);
  return { client: 'codex', filePath, status: 'updated' };
}

/**
 * Automatically register (or remove) `t3memory` as an MCP server in T3 Code and detected coding agents.
 */
export function setupMcpClients(opts?: {
  clients?: McpClientName[] | 'detected' | 'all';
  uninstall?: boolean;
  binScript?: string;
  nodeCmd?: string;
}): McpSetupResult[] {
  const nodeCmd = opts?.nodeCmd ?? process.execPath;
  const binScript = resolveBinScript(opts?.binScript);
  const mode = opts?.clients ?? 'detected';
  const uninstall = Boolean(opts?.uninstall);

  const selected: McpClientName[] =
    mode === 'all' || mode === 'detected' ? [...ALL_MCP_CLIENTS] : mode;

  const results: McpSetupResult[] = [];
  for (const client of selected) {
    const info = getClientConfigInfo(client);
    const detected = fs.existsSync(info.detectDir) || fs.existsSync(info.filePath);
    if (mode === 'detected' && !detected) {
      results.push({ client, filePath: info.filePath, status: 'skipped', detail: 'agent not detected' });
      continue;
    }
    if (client === 'codex') {
      results.push(updateCodexToml(info.filePath, nodeCmd, binScript, uninstall));
    } else {
      results.push(updateJsonMcpConfig(client, info.filePath, nodeCmd, binScript, uninstall));
    }
  }
  return results;
}

/** Inspect whether `t3memory` is configured, enabled, and pointing to an existing binary in each agent. */
export function getMcpInstallStatus(): McpStatusEntry[] {
  const out: McpStatusEntry[] = [];
  for (const client of ALL_MCP_CLIENTS) {
    const info = getClientConfigInfo(client);
    const detected = fs.existsSync(info.detectDir) || fs.existsSync(info.filePath);
    let configured = false;
    let enabled = true;
    let stalePath = false;

    if (fs.existsSync(info.filePath)) {
      try {
        const raw = fs.readFileSync(info.filePath, 'utf8');
        if (client === 'codex') {
          const m = raw.match(/\[mcp_servers\.t3memory\]([\s\S]*?)(?=\r?\n\[|$)/);
          if (m) {
            configured = true;
            const argsMatch = m[1].match(/args\s*=\s*\[\s*"([^"]+)"/);
            if (argsMatch) {
              const p = argsMatch[1].replace(/\\\\/g, '\\');
              if (path.isAbsolute(p) && !fs.existsSync(p)) stalePath = true;
            }
          }
        } else {
          const parsed = JSON.parse(client === 'opencode' ? stripJsonComments(raw) : raw) as Record<string, unknown>;
          const rootKey = client === 'opencode' ? 'mcp' : 'mcpServers';
          const map = parsed[rootKey] as Record<string, Record<string, unknown>> | undefined;
          const entry = map?.t3memory;
          if (entry && typeof entry === 'object') {
            configured = true;
            if (entry.enabled === false) enabled = false;
            let scriptArg: string | undefined;
            if (client === 't3code') {
              const tr = entry.transport as { args?: string[] } | undefined;
              scriptArg = tr?.args?.[0];
            } else if (client === 'opencode') {
              const cmdArr = entry.command as string[] | undefined;
              scriptArg = cmdArr?.[1];
            } else {
              const argsArr = entry.args as string[] | undefined;
              scriptArg = argsArr?.[0];
            }
            if (scriptArg && path.isAbsolute(scriptArg) && !fs.existsSync(scriptArg)) {
              stalePath = true;
            }
          }
        }
      } catch {
        // leave unconfigured
      }
    }

    out.push({ client, filePath: info.filePath, detected, configured, enabled, stalePath });
  }
  return out;
}

function getSkillPath(target: SkillTargetName): { filePath: string; detectDir: string } {
  const home = getHomeDir();
  const defaults = getDefaultAgentPaths();
  switch (target) {
    case 'agents':
      return { filePath: path.join(home, '.agents', 'skills', 't3memory', 'SKILL.md'), detectDir: path.join(home, '.agents') };
    case 'claude':
      return { filePath: path.join(defaults.claudeDir, 'skills', 't3memory', 'SKILL.md'), detectDir: defaults.claudeDir };
    case 'codex':
      return { filePath: path.join(defaults.codexDir, 'skills', 't3memory', 'SKILL.md'), detectDir: defaults.codexDir };
    case 'opencode': {
      const dir = path.join(home, '.config', 'opencode');
      return { filePath: path.join(dir, 'skills', 't3memory', 'SKILL.md'), detectDir: dir };
    }
  }
}

export function installSkills(opts?: {
  targets?: SkillTargetName[] | 'detected' | 'all';
  uninstall?: boolean;
}): SkillInstallResult[] {
  const mode = opts?.targets ?? 'detected';
  const uninstall = Boolean(opts?.uninstall);
  const selected: SkillTargetName[] = mode === 'all' || mode === 'detected' ? [...ALL_SKILL_TARGETS] : mode;

  const results: SkillInstallResult[] = [];
  for (const target of selected) {
    const info = getSkillPath(target);
    if (uninstall) {
      if (!fs.existsSync(info.filePath)) {
        results.push({ target, filePath: info.filePath, status: 'unchanged' });
      } else {
        fs.rmSync(path.dirname(info.filePath), { recursive: true, force: true });
        results.push({ target, filePath: info.filePath, status: 'removed' });
      }
      continue;
    }

    if (mode === 'detected' && !fs.existsSync(info.detectDir)) {
      results.push({ target, filePath: info.filePath, status: 'skipped' });
      continue;
    }

    const prev = fs.existsSync(info.filePath) ? fs.readFileSync(info.filePath, 'utf8') : null;
    if (prev === T3MEMORY_SKILL_CONTENT) {
      results.push({ target, filePath: info.filePath, status: 'unchanged' });
      continue;
    }
    fs.mkdirSync(path.dirname(info.filePath), { recursive: true });
    fs.writeFileSync(info.filePath, T3MEMORY_SKILL_CONTENT, 'utf8');
    results.push({ target, filePath: info.filePath, status: 'installed' });
  }
  return results;
}

export function getSkillStatus(): Array<{ target: SkillTargetName; filePath: string; detected: boolean; installed: boolean }> {
  return ALL_SKILL_TARGETS.map((target) => {
    const info = getSkillPath(target);
    return {
      target,
      filePath: info.filePath,
      detected: fs.existsSync(info.detectDir),
      installed: fs.existsSync(info.filePath),
    };
  });
}
