---
name: t3memory
description: Search and recall past coding conversations and durable project memories across T3 Code, Codex, Claude Code, Antigravity, OpenCode, Cursor, Windsurf, Gemini CLI, Cline, Roo Code, Aider, and Continue via the local `t3memory` MCP server. Use proactively when starting work in a repository or when the user mentions prior chats, setups, decisions, bugs, or preferences.
---

# t3Memory — Cross-Agent Conversation History & Memory

`t3memory` maintains a local, auto-synced SQLite FTS5 + Int8 semantic vector index (`~/.t3memory/memory.sqlite`) across all of the user's coding agents. All data stays 100% local with automatic secret redaction.

## When to use `t3memory`

- **Starting work in a repository:** Call `context({ workspace })` once to pull saved workspace memories and the most recent threads for that project.
- **User mentions a prior conversation, bug fix, config, or preference:** Call `search({ query, boostWorkspace?, when?, file?, branch? })` proactively instead of guessing or asking the user to re-explain.
- **Looking up chats by file or git branch:** Call `list({ file: "auth.ts" })` or `search({ query: "...", branch: "main" })`.
- **Durable decisions or preferences discovered:** Save them with `memory({ action: "save", key, title, content, category, workspace?, supersedes? })`. When a new decision replaces an older one, pass `supersedes: ["old-key"]` to retire the old memory cleanly while preserving its history.

## Progressive-disclosure workflow (keeps token use tiny)

1. **Discover first:** Use `context({ workspace })`, `search({ query })`, or `list({ when, source, file })`. Default responses stay under `4 KB`.
2. **Outline long threads before reading:** Call `read({ id: "c:a1b2c3d4", mode: "outline" })` to inspect turn numbers and short summaries.
3. **Jump directly to what matters:** Call `read({ id: "c:a1b2c3d4", focus: "<topic>" })` or `read({ id: "c:a1b2c3d4", around: <ordinal>, window: 4 })` instead of paging through an entire transcript.
4. **Never guess about freshness:** `t3memory` runs sub-millisecond stat-only dirty checks before every MCP call, so brand-new chats appear immediately without calling `memory({ action: "sync" })`.
5. **Respect privacy controls:** If the user asks to remove a thread permanently, call `memory({ action: "forget", id })`. Never attempt to read excluded workspaces or unredact `[REDACTED]` tokens.
