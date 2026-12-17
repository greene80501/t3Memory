import fs from 'node:fs';
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getMemoryMarkdownPath } from '../shared/config.js';
import { redactSecrets } from '../shared/redact.js';
import { formatIsoDate, truncate } from '../shared/text.js';
import type { T3MemoryEngine } from '../sync/engine.js';
import { formatConversationList, formatMemories, formatSearchHits } from './server.js';

/**
 * Native MCP resources: clients that support resource attachment can pull memory/context with zero
 * tool calls. URIs:
 *   t3memory://memory.md                  curated cross-agent memories (MEMORY.md)
 *   t3memory://recent                     the 15 most recent conversations across agents
 *   t3memory://workspace/{workspace}      briefing for one workspace (URL-encoded path)
 *   t3memory://conversation/{id}          last turns of one conversation (short or full id)
 */
export function registerT3MemoryResources(server: McpServer, engine: T3MemoryEngine): void {
  const md = (uri: string, text: string) => ({
    contents: [{ uri, mimeType: 'text/markdown', text: redactSecrets(text) }],
  });

  server.registerResource(
    'memory',
    't3memory://memory.md',
    { title: 'Cross-agent memory (MEMORY.md)', description: 'Curated durable memories shared by all agents.', mimeType: 'text/markdown' },
    async (uri) => {
      engine.db.exportMemoryMarkdown();
      const p = getMemoryMarkdownPath();
      const text = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : formatMemories(engine.db.listMemories({ limit: 50 }), 12000);
      return md(uri.href, text);
    },
  );

  server.registerResource(
    'recent',
    't3memory://recent',
    { title: 'Recent conversations', description: 'Latest chats across Codex, Claude Code, Antigravity, T3 Code, OpenCode.', mimeType: 'text/markdown' },
    async (uri) => {
      engine.ensureFresh();
      return md(uri.href, formatConversationList(engine.db.listConversations({ limit: 15 }), '# Recent conversations'));
    },
  );

  server.registerResource(
    'workspace',
    new ResourceTemplate('t3memory://workspace/{workspace}', {
      list: async () => ({
        resources: engine.db.listWorkspaces(20).map((w) => ({
          uri: `t3memory://workspace/${encodeURIComponent(w.workspace)}`,
          name: `Workspace ${w.workspace.split('/').slice(-2).join('/')}`,
          description: `${w.count} conversation(s), latest ${formatIsoDate(w.latestAt)}`,
          mimeType: 'text/markdown',
        })),
      }),
    }),
    { title: 'Workspace briefing', description: 'Memories and past chats for one workspace path.', mimeType: 'text/markdown' },
    async (uri, vars) => {
      const ws = decodeURIComponent(String(vars.workspace ?? ''));
      const ctx = await engine.getProjectContext({ workspace: ws, limit: 6 });
      const parts = [`# Briefing for ${ctx.workspace ?? ws}`, ''];
      if (ctx.memories.length) parts.push('## Memories', formatMemories(ctx.memories, 2500), '');
      if (ctx.workspaceConversations.length) parts.push(formatConversationList(ctx.workspaceConversations, '## Conversations in this workspace'), '');
      if (ctx.topicMatches.length) parts.push(formatSearchHits(ctx.topicMatches, ws.split('/').pop() ?? ws, { maxChars: 2000 }));
      if (parts.length === 2) parts.push('No memories or conversations for this workspace yet.');
      return md(uri.href, parts.join('\n'));
    },
  );

  server.registerResource(
    'conversation',
    new ResourceTemplate('t3memory://conversation/{id}', {
      list: async () => ({
        resources: engine.db.listConversations({ limit: 20 }).map((c) => ({
          uri: `t3memory://conversation/${encodeURIComponent(c.shortId)}`,
          name: `[${c.source}] ${truncate(c.cleanTitle || c.title, 70)}`,
          description: `${c.messageCount} messages, updated ${formatIsoDate(c.updatedAt)}`,
          mimeType: 'text/markdown',
        })),
      }),
    }),
    { title: 'Conversation', description: 'The latest turns of one past conversation.', mimeType: 'text/markdown' },
    async (uri, vars) => {
      const id = decodeURIComponent(String(vars.id ?? ''));
      const res = engine.db.readConversation({ conversationId: id, fromEnd: true, turnLimit: 6, maxCharsPerMessage: 1200 });
      if (!res) return md(uri.href, `Conversation "${id}" not found.`);
      const c = res.conversation;
      const lines = [
        `# [${c.source}] ${c.cleanTitle || c.title}`,
        `${c.shortId} | ${formatIsoDate(c.updatedAt)} | ${c.workspace ?? 'no workspace'} | ${res.totalMessages} messages`,
        '',
      ];
      for (const m of res.messages) lines.push(`### [${m.ordinal}] ${m.role.toUpperCase()}`, m.content, '');
      if (res.totalMessages > res.messages.length) lines.push(`…earlier turns: read({ id: "${c.shortId}", mode: "outline" })`);
      return md(uri.href, lines.join('\n'));
    },
  );
}
