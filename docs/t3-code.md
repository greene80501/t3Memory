# Using t3Memory with T3 Code

> **Note:** `t3Memory` is an **unofficial** community MCP server built to pair with [T3 Code](https://github.com/pingdotgg/t3code). It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

T3 Code lets you run **Claude Code**, **Codex**, **Antigravity / Gemini**, **OpenCode**, and ACP agents side-by-side inside one app. **t3Memory** gives every one of those providers instant, shared, local recall over **all** your past coding conversations — whether they happened in T3 Code, Codex Desktop, Claude Code CLI, Cursor, Windsurf, or on another machine over SSH.

---

## Built-in Thread History vs. Manual Copy/Paste vs. t3Memory

| Capability | Built-in Per-Agent History | Copy/Pasting Old Chats | **t3Memory** |
| :--- | :--- | :--- | :--- |
| **Recall Codex chats inside Claude / Antigravity in T3 Code** | No (siloed per provider) | Manual & slow | **Yes — automatic across 12 agents** |
| **Search by meaning, typo, file touched, or git branch** | Title/keyword only | None | **Yes — confidence-gated FTS5 + Int8 vectors** |
| **Token cost on long threads** | N/A | Huge (blows context) | **< 4 KB default** (`outline` → `focus` / `around`) |
| **Freshness for chats finished seconds ago** | Single agent only | Manual | **Instant** (`<1 ms` stat-only dirty checks) |
| **Multi-thread RAM footprint in T3 Code** | N/A | N/A | **Shared local loopback ONNX daemon** (1 runtime for all threads) |
| **Durable cross-project memories & superseding** | Provider-specific | None | **Yes** (`MEMORY.md` + versioned `supersedes` history) |
| **Privacy & redaction** | Varies | Easy to leak keys | **100% local**, auto-redacted, `exclude` globs, `forget` tombstones, optional AES-256-GCM vault |

---

## Option A: One-command setup (recommended)

```bash
npm install -g https://github.com/greene80501/t3Memory/releases/download/v0.4.0/t3memory-0.4.0.tgz
t3memory init
```

*(On Windows PowerShell where `.ps1` scripts are restricted, run `npm.cmd` and `t3memory.cmd`.)*

What `t3memory init` does automatically:
1. Detects every installed coding agent on your machine (T3 Code, Codex, Claude Code, Antigravity, OpenCode, Cursor, Windsurf, Gemini CLI, Cline, Roo Code, Aider, Continue).
2. Syncs your existing conversations into `~/.t3memory/memory.sqlite` with secret redaction.
3. Builds local 384-dim Int8 semantic vectors (`Xenova/bge-small-en-v1.5`).
4. Writes `mcpServers.t3memory` directly into **`~/.t3/userdata/settings.json`** (honoring `T3CODE_HOME`) plus any other detected standalone agents (atomic write + automatic `.t3memory-backup`).
5. Installs lightweight global rules and the bundled **`t3memory` Agent Skill** (`skills/t3memory/SKILL.md`), plus the optional Claude Code `SessionStart` briefing hook.

T3 Code watches `~/.t3/userdata/settings.json` automatically — every **new** thread immediately gets `t3memory` across all providers.

Want to configure **T3 Code only** (without touching standalone CLIs)?

```bash
t3memory setup --t3 --skill
```

---

## Option B: Configure via T3 Code UI (`Settings → Tools`)

1. Open **Settings → Tools → Add MCP server** in T3 Code.
2. Enter:
   - **Name:** `t3memory`
   - **Command:** `node` (or full path to `node` / `node.exe`)
   - **Args:** `["<global-npm-root>/t3memory/dist/bin.mjs", "mcp"]` *(exact path printed by `t3memory init`)*

Or ask any running T3 Code agent directly:
> *"Register `t3memory` as an MCP server using `t3_mcp_server_update`."*

---

## Multi-provider handoffs & parallel worktrees

Because `t3Memory` uses SQLite WAL mode + a shared loopback embedding daemon (`t3memory embed-daemon`):
- **Mid-thread provider switches** (e.g., starting a thread in Codex and continuing in Claude Code or Antigravity) share the exact same indexed history, durable memories, and `MEMORY.md` mirror.
- **Parallel T3 Code worktrees & subagents** can query `t3memory` simultaneously without loading duplicate 150 MB ONNX runtimes — MCP servers automatically share one loopback daemon (auto-exits after 10 minutes idle).
- **Per-project overrides in T3 Code:** Disable `t3memory` for a sensitive workspace via **Settings → Tools** (`projectSettingsOverrides`), or exclude a folder permanently from indexing with `t3memory exclude add "~/work/client-x/**"`.

---

## Human-friendly browsing (`t3memory ui`)

Prefer browsing visually yourself? Run:

```bash
t3memory ui
```

Opens a fast, dark-mode local web browser at `http://127.0.0.1:3737` (loopback-only) where you can search all 12 agents, filter by source or timeframe, read redacted transcripts, forget individual threads, and create or edit durable memories.

---

## Troubleshooting

Run `t3memory doctor` — it verifies Node.js, SQLite + FTS5 integrity, Int8 vectors, MCP registrations across detected agents (including stale paths), global rules, skills, and config health.

- **T3 Code doesn't show `t3memory` yet:** Start a new thread/session (T3 Code loads updated MCP servers on the next session) and verify `t3memory` is enabled in **Settings → Tools**.
- **Want zero ML / ONNX dependencies:** Set `T3MEMORY_DISABLE_EMBEDDINGS=1` — lexical FTS5 + fuzzy + concept search runs in ~1 ms with zero ONNX memory.
- **Reclaim disk space:** Run `t3memory cleanup` (dry-run) or `t3memory cleanup --apply` to prune old backups, unused reranker models, oversized pasted logs, and run `VACUUM`.
