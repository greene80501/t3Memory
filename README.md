# t3Memory

Unified, local-first cross-agent conversation history & memory MCP server for **T3 Code**, **Codex**, **Claude Code**, **Antigravity**, **OpenCode**, **Cursor**, **Windsurf**, **Gemini CLI**, **Cline**, **Roo Code**, **Aider**, and **Continue**.

## Why t3Memory?

Inspired by how Codex Desktop effortlessly recalls prior chats (live per-thread summaries + budgeted reads) combined with modern agent-memory research (verbatim storage, hybrid FTS5 + semantic RRF, temporal memory superseding, and progressive disclosure):

- **12 coding agents + extensible archives** unified into one local SQLite FTS5 + vector database (`~/.t3memory/memory.sqlite`).
- **Instant freshness:** Stat-only dirty checks detect brand-new chats in <1 ms and incrementally sync changed files before answering your very first MCP call.
- **5 inline-budgeted MCP tools (<4 KB default) + native MCP Resources & Prompts:**
  - `list`, `search`, `read` (`mode:"outline"|"messages"`, `around`, `focus`, `fromEnd`), `context`, `memory` (save/supersede/history/forget/dream/embed/sync/status)
  - Resources: `t3memory://memory.md`, `t3memory://recent`, `t3memory://workspace/{path}`, `t3memory://conversation/{id}`
  - Prompt: `brief` (one-shot workspace briefing)
- **Zero-cloud privacy by default:** Everything stays on your machine, with automatic secret redaction on ingest & read, `exclude` glob rules, `forget <id>` tombstones, and optional AES-256-GCM encryption at rest.

## Architecture

```mermaid
flowchart LR
  subgraph Agents["Local & Remote Coding Agents"]
    A1["Codex / Claude Code / T3 Code"]
    A2["Antigravity / OpenCode / Gemini CLI"]
    A3["Cursor / Windsurf / Cline / Roo / Aider / Continue"]
    A4["SSH Remotes / ChatGPT Export / Markdown"]
  end

  subgraph Engine["t3Memory Sync & Redaction Pipeline"]
    D["Stat-Only Dirty Check (<1 ms)"]
    R["Secret Redactor + Exclude / Tombstone Filter"]
    E["Background Local ONNX Embedder\n(bge-small-en-v1.5, optional)"]
  end

  subgraph Store["~/.t3memory/ (Optional AES-256-GCM Vault)"]
    DB["SQLite WAL\nconversations · messages · memories\nconversation_files · memory_history"]
    FTS["External-Content FTS5\n(Porter + prefix='2 3')"]
    VEC["Conv + Chunk Vectors\n(384-dim Int8 Quantized)"]
    MD["MEMORY.md Mirror"]
  end

  subgraph Surface["Agent & Human Interfaces"]
    MCP["MCP stdio Server\n(5 tools · resources · prompt)"]
    CLI["CLI (search · read · stats · export · doctor)"]
    WEB["Local Web UI (127.0.0.1:3737)"]
  end

  Agents --> D --> R --> DB
  DB --> FTS
  DB --> E --> VEC
  DB --> MD
  Store --> Surface
```

## Supported Agents

| Agent | Source ID | On-Disk Location(s) |
|---|---|---|
| OpenAI Codex | `codex` | `~/.codex/{state_5.sqlite,thread_history_1.sqlite,session_index.jsonl,sessions/**/*.jsonl(.zst)}` |
| Claude Code | `claude-code` | `~/.claude/projects/**/*.jsonl` (streaming reader, skips `isMeta` & sidechains) |
| T3 Code | `t3code` | `~/.t3/userdata/statev2.sqlite` (auto-deduplicates provider mirrors) |
| Antigravity | `antigravity` | `~/.gemini/antigravity*` and T3 Code Antigravity ACP brains |
| OpenCode | `opencode` | `~/.local/share/opencode/opencode.db` |
| Gemini CLI | `gemini-cli` | `~/.gemini/tmp/<hash>/{chats/session-*.json,logs.json}` |
| Cursor | `cursor` | `<AppData>/Cursor/User/{globalStorage,workspaceStorage}/state.vscdb` |
| Windsurf | `windsurf` | `~/.codeium/windsurf/cascade/*.json` & `<AppData>/Windsurf/User/workspaceStorage/*/state.vscdb` |
| Cline | `cline` | `<AppData>/<Editor>/User/globalStorage/saoudrizwan.claude-dev/tasks/*` |
| Roo Code | `roo-code` | `<AppData>/<Editor>/User/globalStorage/rooveterinaryinc.roo-cline/tasks/*` |
| Aider | `aider` | `<workspace>/.aider.chat.history.md` & `~/.aider.chat.history.md` |
| Continue | `continue` | `~/.continue/sessions/*.json` |
| Archives | `chatgpt`, `custom` | ChatGPT `conversations.json`, local Markdown folders, SSH remote hosts |

## Quick Start & Install

Requires **Node.js >= 22.15.0** (uses built-in `node:sqlite` and `zlib.zstdDecompressSync`). `onnxruntime-node` is an optional dependency — if absent or offline, lexical FTS5 + fuzzy + concept search keeps working cleanly.

```bash
# 1. Install globally directly from GitHub Releases (pre-built, no npmjs account or build step needed)
npm install -g https://github.com/greene80501/t3Memory/releases/download/v0.4.0/t3memory-0.4.0.tgz

# 2. One-command onboarding: detect agents, sync, embed, install rules/hooks, print MCP configs
t3memory init

# 3. Verify everything is healthy
t3memory doctor
```

Or install from `main` / a local clone:

```bash
npm install -g --allow-scripts=t3memory github:greene80501/t3Memory
# or from a local clone:
npm install && npm run install-global
```

## T3 Code & MCP Client Setup

Register `t3memory` globally in T3 Code (Settings → MCP Servers, or `t3_mcp_server_update`):

- **Command:** `node` (e.g. `C:\Program Files\nodejs\node.exe`)
- **Args:** `["<npm global prefix>/node_modules/t3memory/dist/bin.mjs", "mcp"]` *(exact snippet printed by `t3memory init` and `npm run install-global`)*

Every provider inside T3 Code (Antigravity/Gemini, Claude Code, Codex) immediately receives the `t3memory` tools and resources. Re-run `npm run install-global` after pulling updates.

## Common Commands

```bash
# Search, list, read, and project briefings
t3memory search "auth middleware" --when this-week --file auth.ts
t3memory list --source codex --branch main --limit 15
t3memory read c:a1b2c3d4 --mode outline
t3memory read c:a1b2c3d4 --focus "rate limiter"
t3memory context --workspace . --topic "deployment"

# Durable memories (with temporal superseding & history)
t3memory remember arch/db "Primary DB" "Migrated to SQLite FTS5" --category decision --supersedes arch/old-db
t3memory memory-history arch/old-db
t3memory dream --llm                 # consolidate memories + clean messy titles via local CLI LLM
t3memory maintain                    # retire duplicates & refresh auto-dream

# Multi-machine SSH sync (Codex, Claude Code, T3 Code)
t3memory sync-remote my-dev-server --label dev-server
t3memory sync-remote                 # re-sync all saved remotes

# Local web UI, exports, and usage analytics
t3memory ui                          # http://127.0.0.1:3737
t3memory export --format md --out ./archive --include-memories
t3memory stats --when 30d

# Privacy, maintenance & lifecycle
t3memory exclude add "~/work/client-x/**"
t3memory forget c:a1b2c3d4           # deletes from DB & FTS + tombstones against re-import
t3memory rescrub                     # re-run secret redaction across existing SQLite + FTS5 rows
t3memory cleanup                     # dry-run disk bloat check (pass --apply to reclaim)
t3memory embed-daemon status         # inspect/stop shared local ONNX embedding daemon
t3memory encrypt --key-file ~/.t3memory.key
t3memory doctor --json
t3memory uninstall                   # removes rules & hooks (--purge also deletes ~/.t3memory)
```

## Privacy & Security

- **100% local by default:** No telemetry, no cloud vector DB, no hosted embeddings. Local ONNX models (`Xenova/bge-small-en-v1.5`) download once to `~/.t3memory/models` and run offline.
- **Defense-in-depth secret redaction:** Scrubs PEM/OpenSSH/PGP/PuTTY private keys, API keys (`sk-`, `ghp_`, `glpat-`, `AIza`, `AKIA`, `xox*`, `npm_`, `pypi-`, `hf_`, `whsec_`, `tskey-`), JWTs, `Authorization` headers, `Cookie` / `Set-Cookie` values, database connection passwords (`postgres://user:pass@host`), `sshpass`, and `.env` secret assignments — both before writing to SQLite and on read/export output.
- **Exclusions & forgetting:** Configure `exclude` globs (`t3memory exclude add`) to skip and purge sensitive workspaces, or run `t3memory forget <id>` to delete a conversation from SQLite + FTS5 + vectors and record a tombstone so future syncs never re-import it.
- **Optional encryption at rest:** Run `t3memory encrypt` (AES-256-GCM + `scrypt` KDF) to replace `memory.sqlite` with `memory.sqlite.enc`. Unlock transparently via `T3MEMORY_KEY` or `T3MEMORY_KEY_FILE`; temp files are securely overwritten before unlinking on close.
- **Local-only web UI:** `t3memory ui` binds strictly to `127.0.0.1` unless you explicitly pass `--host`.

## Benchmarks

Synthetic CI benchmark (`npm run bench`, 10-thread corpus including a 500-message mega-thread, 12 queries across exact, typo, paraphrase, and mid-thread topics):

| Mode | Recall@1 | Recall@3 | MRR | P50 Latency | Max Default MCP Payload |
|---|---:|---:|---:|---:|---:|
| Lexical (FTS5 + fuzzy + concepts) | 100.0% | 100.0% | 1.000 | ~1.0 ms | < 4.0 KB |
| Hybrid (confidence-gated + Int8 ONNX `bge-small-en-v1.5` + chunks) | 100.0% | 100.0% | 1.000 | ~1.3 ms | < 4.0 KB |

- Cold MCP init: ~210 ms | `tools/list` schema footprint: ~757 tokens | `resources/list`: ~95 tokens.

- `npm run bench -- --assert` enforces Recall@1, FTS5 integrity, and <4.5 KB inline MCP payload budgets in CI.
- `npm run bench:real` runs a **private** benchmark against your own indexed history using `~/.t3memory/bench/queries.json` (never committed) and tracks Recall@1/@3 and MRR deltas in `~/.t3memory/bench/history.jsonl`.

## Environment Variables

- `T3MEMORY_HOME` — Override data directory (default: `~/.t3memory`)
- `T3MEMORY_MODELS_DIR` — Override local ONNX model cache directory (default: `<T3MEMORY_HOME>/models`)
- `T3MEMORY_DISABLE_EMBEDDINGS` — Set to `1` to disable local ONNX semantic search
- `T3MEMORY_DISABLE_EMBED_DAEMON` — Set to `1` to disable the shared local embedding daemon
- `T3MEMORY_EMBEDDER_IDLE_MS` — Override idle ONNX unload timeout in ms (default: `300000` = 5m; `0` disables)
- `T3MEMORY_KEY` / `T3MEMORY_KEY_FILE` — Passphrase (or path to passphrase file) for an encrypted `memory.sqlite.enc` vault
- `CODEX_HOME` — Override Codex directory (default: `~/.codex`)
- `T3CODE_HOME` — Override T3 Code directory (default: `~/.t3`)
- `AIDER_HISTORY_PATHS` — Optional path-delimited list of extra `.aider.chat.history.md` files

## Contributing & License

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and a step-by-step guide to adding new coding-agent adapters. Released under the [MIT License](LICENSE).
