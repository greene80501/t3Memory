# t3Memory

Unified, local-first cross-agent conversation history & memory MCP server for **T3 Code**, **Codex**, **Claude Code**, **Antigravity**, and **OpenCode**.

## Why t3Memory?

Inspired by how Codex Desktop effortlessly recalls prior chats (live per-thread summaries + budgeted `read_thread`) combined with 2025–2026 agent-memory research (verbatim storage, SQLite FTS5 hybrid ranking, and progressive disclosure):

- **Auto-ingests all your local coding agents** into one unified SQLite FTS5 database (`~/.t3memory/memory.sqlite`):
  - **OpenAI Codex** (`~/.codex/thread_history_1.sqlite`, `state_5.sqlite`, `session_index.jsonl`, `sqlite/codex.db`, plus `.jsonl` and `.jsonl.zst` rollouts via Node 24's built-in zstd)
  - **Claude Code** (`~/.claude/projects/**/*.jsonl`, streaming line reader handles multi-hundred-MB logs safely)
  - **Antigravity** (standalone `~/.gemini/antigravity*` and T3 Code Antigravity ACP brains)
  - **T3 Code** (`~/.t3/userdata/statev2.sqlite`, automatically deduplicating T3-hosted provider mirrors)
  - **OpenCode** (`~/.local/share/opencode/opencode.db`)
- **Zero-effort incremental auto-sync:** Every MCP call checks file watermarks in milliseconds and only re-indexes changed sessions.
- **5 clean MCP tools (inline-budgeted <4 KB by default, short IDs like `c:a1b2c3d4`, forgiving aliases):**
  1. `list` — Recent conversations across all agents with deduplicated summaries and relative `when` filters (`today`, `yesterday`, `this-week`, `7d`)
  2. `search` — Hybrid multi-channel RRF search (external-content FTS5 `prefix='2 3'` + fuzzy typo matching + concept expansion + local ONNX `bge-small-en-v1.5` semantic vectors + length normalization)
  3. `read` — Token-budgeted dialogue reader supporting `mode:"outline"` (table of contents), `around:<ordinal>`, `focus:"<terms>"`, and `fromEnd` with automatic secret redaction
  4. `context` — One-shot project/topic briefing (saved memories + hybrid-matched past chats)
  5. `memory` — Save/recall/delete durable cross-agent memories (mirrored to `~/.t3memory/MEMORY.md`), plus `dream` (local or `--llm`), `embed`, `sync`, and `status`
- **Built-in secret redaction:** Strips API keys (`sk-`, `ghp_`, `AIza`, `AKIA`, JWTs, Bearer tokens, PEM private keys) both on ingest and on read/snippet output.
- **Extensible imports & remote sync:** Bring in synced remote-machine `~/.codex` / `~/.claude` directories (`t3memory sync-remote <ssh-host>`), ChatGPT Data Exports (`conversations.json`), or local Markdown folders.

## Quick Start

```bash
npm install
npm run build
npm test

# Sync all local agent histories
node dist/bin.mjs sync

# Check stats
node dist/bin.mjs status

# Search & read from CLI (short IDs, outline, focus jump, relative time filters)
node dist/bin.mjs search "quantum" --when this-week
node dist/bin.mjs list --source codex --limit 15
node dist/bin.mjs read c:a1b2c3d4 --mode outline
node dist/bin.mjs read c:a1b2c3d4 --focus "auth middleware"

# Build local ONNX semantic vectors (~768 KB in SQLite, 100% offline)
node dist/bin.mjs embed

# Consolidate active projects, hosts, and footprint into MEMORY.md (--llm uses local Codex/Claude/Ollama to clean messy titles/summaries)
node dist/bin.mjs dream --llm

# Pull & index a remote machine's Codex, Claude Code, and T3 Code history over SSH/Tailscale
# (Claude transcripts transfer incrementally; the host is remembered in config.json)
node dist/bin.mjs sync-remote my-dev-server --label dev-server
node dist/bin.mjs sync-remote            # re-sync every saved host

# Import extra sources (saved to ~/.t3memory/config.json for future syncs)
node dist/bin.mjs import codex-dir /path/to/remote-codex --label home-pc
node dist/bin.mjs import chatgpt-export /path/to/conversations.json
node dist/bin.mjs import markdown-dir /path/to/notes --label vault

# Install global agent rules (Claude Code, Codex, Antigravity)
node dist/bin.mjs setup-rules
```

## Install

Install a self-contained global copy, so the MCP server never depends on your working tree:

```bash
npm install
npm run install-global   # packs the repo and runs `npm install -g <tarball>` (a copy, not a symlink)
t3memory --version
```

The script prints the exact MCP `command` and `args` to register.

## T3 Code MCP Setup

Register `t3memory` globally in T3 Code (either via `t3_mcp_server_update` or Settings → MCP Servers):

- **Command:** `node` (e.g. `C:\Program Files\nodejs\node.exe`)
- **Args:** `["<npm global prefix>/node_modules/t3memory/dist/bin.mjs", "mcp"]` (printed by `npm run install-global`)

Every model in T3 Code (Antigravity/Gemini, Claude Code, Codex) immediately receives the `t3memory` tools automatically.
Re-run `npm run install-global` after pulling updates.

## Benchmarks

- `npm run bench` — hermetic synthetic corpus (zero personal data); `-- --assert` fails on Recall@1 or MCP payload-budget regressions (used in CI).
- `npm run bench:real` — **private** benchmark against your own indexed history. Put queries in
  `~/.t3memory/bench/queries.json` (never in the repo):

  ```json
  [{ "cat": "paraphrase", "query": "control my agent from my phone", "expected": "t3code:<full-id>", "alsoAccept": [] }]
  ```

  Each run appends to `~/.t3memory/bench/history.jsonl` and prints the change in Recall@1/@3 and MRR since the previous run.
  `--fail-under 0.9` exits non-zero below a threshold.

## Environment Variables

- `T3MEMORY_HOME` — Override data directory (default: `~/.t3memory`)
- `T3MEMORY_MODELS_DIR` — Override local ONNX embedding model cache directory (default: `<T3MEMORY_HOME>/models`)
- `T3MEMORY_DISABLE_EMBEDDINGS` — Set to `1` to disable local ONNX semantic search (lexical FTS5 + fuzzy + concepts only)
- `CODEX_HOME` — Override Codex directory (default: `~/.codex`)
- `T3CODE_HOME` — Override T3 Code directory (default: `~/.t3`)
