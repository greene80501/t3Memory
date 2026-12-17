<div align="center">

# t3Memory

**Give every agent in T3 Code instant, local memory across all your past coding chats.**

Switch between **T3 Code**, **Codex**, **Claude Code**, **Antigravity**, **Cursor**, **OpenCode**, **Windsurf**, **Gemini CLI**, **Cline**, **Roo Code**, **Aider**, and **Continue** without ever re-explaining your setup, decisions, or last week's bug fix.

[![CI](https://github.com/greene80501/t3Memory/actions/workflows/ci.yml/badge.svg)](https://github.com/greene80501/t3Memory/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/greene80501/t3Memory?label=release)](https://github.com/greene80501/t3Memory/releases/latest)
[![Node](https://img.shields.io/badge/node-%3E%3D22.15-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Local Only](https://img.shields.io/badge/privacy-100%25%20local-success)](#privacy--security)

[60-Second T3 Code Setup](#-60-second-setup-for-t3-code) · [How It Feels](#-how-it-feels-in-t3-code) · [Supported Agents](#-supported-agents-12--archives) · [Benchmarks](#-benchmarks-v040) · [CLI Reference](#-cli-reference) · [Privacy & Security](#-privacy--security)

</div>

---

## Why t3Memory?

If you use **T3 Code** alongside **Codex**, **Claude Code**, **Cursor**, or **Antigravity**, your best context is trapped in 12 incompatible local folders and SQLite files. Every time you open a fresh thread — or switch providers inside T3 Code — you waste minutes re-explaining what you already solved yesterday.

**t3Memory** indexes all of your local (and SSH remote) coding-agent histories into a single, blazing-fast local SQLite + FTS5 + Int8 vector index (`~/.t3memory/memory.sqlite`) and exposes it over **MCP** so any agent can recall past chats as effortlessly as Codex recalls its own threads:

- **Zero-effort recall inside T3 Code:** Register `t3memory` once in T3 Code and every provider you use (**Claude**, **Codex**, **Antigravity / Gemini**, **OpenCode**) immediately shares the same unified memory.
- **Sub-15 ms confidence-gated hybrid search:** Combines SQLite FTS5 (`prefix='2 3'`), fuzzy typo recovery, concept expansion, and local Int8-quantized ONNX semantic vectors (`bge-small-en-v1.5`) — skipping ONNX inference on clear lexical matches while holding **100% Recall@1** on paraphrase queries.
- **Built to respect your token budget:** Only **5 compact MCP tools** (~757 tokens total schema overhead), static-only `resources/list` (~73 tokens), and progressive disclosure (`search` → `read(outline)` → `read(around/focus)`) capped under **4 KB** by default so huge threads never blow up your context window.
- **Instant freshness:** Stat-only dirty checks (`<1 ms` per source) sync brand-new or just-finished chats automatically before answering your very first MCP call.
- **Light on RAM, CPU & disk:** Uses direct `onnxruntime-node` (no `@huggingface/transformers` or `onnxruntime-web` bloat), runs background embeddings in a short-lived worker thread, unloads idle models automatically, and shares a single local embedding daemon across concurrent T3 Code threads.
- **100% local & private:** Zero cloud DBs, zero telemetry, automatic secret redaction before write & on read, workspace `exclude` globs, `forget <id>` tombstones, and optional AES-256-GCM database encryption at rest.

---

## ✨ How It Feels in T3 Code

Open any brand-new thread in **T3 Code** (even in a blank workspace) and just ask naturally:

> **You:** *"How did we fix that Stripe webhook signature bug in Codex last week, and what port did we put the staging DB on?"*
>
> **Agent** *(calls `t3memory.search` in ~4 ms → `t3memory.read({ id: "c:a1b2c3d4", focus: "webhook" })` in ~2 ms)*:
> *"In your Codex chat on Tuesday (`c:a1b2c3d4`), you switched `src/billing/webhook.ts` to pass the raw `Buffer` into `stripe.webhooks.constructEvent` before Express JSON parsing. Your staging Postgres instance is on port `5433` (saved in your workspace memory)."*

No copy-pasting transcripts. No digging through `~/.codex` or `~/.claude`. No huge token dumps.

---

## ⚡ 60-Second Setup for T3 Code

**Requirement:** **Node.js >= 22.15.0** (uses Node's built-in `node:sqlite` and `zlib.zstdDecompressSync`). `onnxruntime-node` is optional — if absent or offline, lexical FTS5 + fuzzy + concept search still works out of the box.

### 1. Install globally (pre-built, no build step or npm login needed)

```bash
npm install -g https://github.com/greene80501/t3Memory/releases/download/v0.4.0/t3memory-0.4.0.tgz
```

<details>
<summary>Alternative install methods (from GitHub main or local clone)</summary>

```bash
# Install directly from GitHub main (npm 11 requires --allow-scripts for build)
npm install -g --allow-scripts=t3memory github:greene80501/t3Memory

# Or clone and install globally
git clone https://github.com/greene80501/t3Memory.git
cd t3Memory
npm install && npm run install-global
```

</details>

### 2. Run one-command onboarding

```bash
t3memory init
```

`t3memory init` automatically:
1. Detects every installed coding agent on your machine
2. Syncs your existing conversations into `~/.t3memory/memory.sqlite` (with secret redaction)
3. Builds local Int8 semantic vectors (`Xenova/bge-small-en-v1.5`)
4. Installs lightweight global rules for T3 Code, Claude Code, Codex, Antigravity, Gemini CLI, and OpenCode (+ optional Claude Code `SessionStart` briefing hook)
5. Prints the exact MCP config snippets for your machine

### 3. Add `t3memory` to T3 Code

Open **T3 Code → Settings → MCP Servers** and add `t3memory` using the exact path printed by `t3memory init`:

**macOS / Linux:**
```json
{
  "mcpServers": {
    "t3memory": {
      "command": "node",
      "args": ["/usr/local/lib/node_modules/t3memory/dist/bin.mjs", "mcp"]
    }
  }
}
```

**Windows:**
```json
{
  "mcpServers": {
    "t3memory": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\<you>\\AppData\\Roaming\\npm\\node_modules\\t3memory\\dist\\bin.mjs", "mcp"]
    }
  }
}
```

> **Tip:** You can also ask any agent inside T3 Code *"Add t3memory as a global MCP server using `t3_mcp_server_update`"* and it will configure T3 Code for you automatically.

### 4. Verify everything is green

```bash
t3memory doctor
```

<details>
<summary>Using t3Memory with standalone Claude Code, Codex, Cursor, Antigravity, or OpenCode</summary>

- **Claude Code:** `claude mcp add --scope user t3memory -- node "$(npm root -g)/t3memory/dist/bin.mjs" mcp`
- **Codex (`~/.codex/config.toml`):**
  ```toml
  [mcp_servers.t3memory]
  command = "node"
  args = ["/path/to/global/node_modules/t3memory/dist/bin.mjs", "mcp"]
  ```
- **Antigravity (`~/.gemini/config/mcp_config.json`) / Cursor:** Same `mcpServers.t3memory` JSON block as T3 Code above.
- **OpenCode (`~/.config/opencode/opencode.jsonc`):**
  ```jsonc
  "mcp": {
    "t3memory": {
      "type": "local",
      "command": ["node", "/path/to/global/node_modules/t3memory/dist/bin.mjs", "mcp"],
      "enabled": true
    }
  }
  ```

</details>

---

## 🧩 Supported Agents (12 + Archives)

| Agent | Source ID | On-Disk Location(s) |
|---|---|---|
| **T3 Code** | `t3code` | `~/.t3/userdata/statev2.sqlite` *(auto-deduplicates provider mirrors)* |
| **OpenAI Codex** | `codex` | `~/.codex/{state_5.sqlite,thread_history_1.sqlite,session_index.jsonl,sessions/**/*.jsonl(.zst)}` |
| **Claude Code** | `claude-code` | `~/.claude/projects/**/*.jsonl` *(streaming reader, skips `isMeta` & sidechains)* |
| **Antigravity** | `antigravity` | `~/.gemini/antigravity*` & T3 Code Antigravity ACP brains |
| **OpenCode** | `opencode` | `~/.local/share/opencode/opencode.db` |
| **Cursor** | `cursor` | `<AppData>/Cursor/User/{globalStorage,workspaceStorage}/state.vscdb` |
| **Windsurf** | `windsurf` | `~/.codeium/windsurf/cascade/*.json` & `<AppData>/Windsurf/User/workspaceStorage/*/state.vscdb` |
| **Gemini CLI** | `gemini-cli` | `~/.gemini/tmp/<hash>/{chats/session-*.json,logs.json}` |
| **Cline** | `cline` | `<AppData>/<Editor>/User/globalStorage/saoudrizwan.claude-dev/tasks/*` |
| **Roo Code** | `roo-code` | `<AppData>/<Editor>/User/globalStorage/rooveterinaryinc.roo-cline/tasks/*` |
| **Aider** | `aider` | `<workspace>/.aider.chat.history.md` & `~/.aider.chat.history.md` |
| **Continue** | `continue` | `~/.continue/sessions/*.json` |
| **Archives & Remotes** | `chatgpt`, `custom` | ChatGPT `conversations.json` export, local Markdown folders, multi-machine SSH `sync-remote` |

---

## 🏗 Architecture

```mermaid
flowchart LR
  subgraph Agents["12 Local Agents + SSH Remotes + Archives"]
    A1["T3 Code · Codex · Claude Code"]
    A2["Antigravity · OpenCode · Gemini CLI"]
    A3["Cursor · Windsurf · Cline · Roo · Aider · Continue"]
    A4["SSH Remotes · ChatGPT Export · Markdown"]
  end

  subgraph Pipeline["Sync, Redaction & Background Embedding"]
    D["Stat-Only Dirty Check\n(<1 ms per adapter)"]
    R["Secret Redactor +\nExclude / Tombstone Filter +\nHead+Tail Message Trimmer"]
    W["Worker-Thread Embedder +\nShared Loopback ONNX Daemon\n(direct onnxruntime-node)"]
  end

  subgraph Store["~/.t3memory/ (Optional AES-256-GCM Vault)"]
    DB["SQLite WAL\nconversations · messages · memories\nconversation_files · memory_history"]
    FTS["External-Content messages_fts +\nContentless conversations_fts\n(Porter + prefix='2 3')"]
    VEC["Conv + Long-Thread Chunk Vectors\n(384-dim Int8 Quantized)"]
    MD["MEMORY.md Mirror"]
  end

  subgraph Surface["Agent & Human Interfaces"]
    MCP["MCP stdio Server\n(5 tools · resources · brief prompt)"]
    CLI["CLI (search · read · dream · cleanup · stats)"]
    WEB["Local Web UI (127.0.0.1:3737)"]
  end

  Agents --> D --> R --> DB
  DB --> FTS
  DB --> W --> VEC
  DB --> MD
  Store --> Surface
```

---

## 🛠 MCP Surface (Tools, Resources & Prompts)

### 5 Inline-Budgeted Tools (`< 4 KB` default response)

| Tool | Purpose | Key Arguments |
|---|---|---|
| `list` | Browse recent chats across all agents | `source`, `workspace`, `when` (`today`, `7d`, `this-week`), `file`, `branch`, `limit`, `detail` |
| `search` | Confidence-gated hybrid FTS5 + semantic RRF search | `query`, `source`, `workspace`, `boostWorkspace`, `when`, `file`, `branch`, `rerank`, `limit` |
| `read` | Progressive-disclosure thread reader | `id` (short ID like `c:a1b2c3d4`), `mode` (`outline` \| `messages`), `around`, `focus`, `fromEnd`, `turnLimit` |
| `context` | One-shot repo/topic briefing (memories + recent chats) | `workspace`, `topic`, `limit` |
| `memory` | Save, supersede, inspect history, forget, dream, embed, sync, status | `action`: `get` \| `save` \| `delete` \| `forget` \| `history` \| `dream` \| `embed` \| `sync` \| `status` |

### Native MCP Resources & Prompts

- **Static resources:** `t3memory://memory.md`, `t3memory://recent`
- **URI templates:** `t3memory://workspace/{workspace}`, `t3memory://conversation/{id}`
- **Prompt:** `brief` — injects a concise workspace briefing at session start

---

## 📊 Benchmarks (`v0.4.0`)

Measured across our cross-platform CI benchmark (`npm run bench -- --assert`, including a 500-message mega-thread) and real multi-agent corpora:

| Metric | `v0.4.0` Result | Notes |
|---|---:|---|
| **Synthetic Recall@1 / MRR** | **12/12 (100.0%) / 1.000** | Enforced in CI on Windows, macOS & Linux (Node 22 & 24) |
| **Hybrid Search P50 (synthetic)** | **~1.5 ms** | Down from `8.6 ms` via confidence-gated hybrid RRF + Int8 vectors |
| **MCP `search()` Latency** | **~4.5 ms** | Down from `332 ms` on decisive lexical hits |
| **MCP Cold Startup** | **~215 ms** | 2× faster after dropping `@huggingface/transformers` |
| **Per-Turn Tool Schema Overhead** | **~757 tokens** | All 5 tools combined; `resources/list` is just **~73 tokens** |
| **Default MCP Response Cap** | **< 4.0 KB** | Enforced in CI (`< 4.5 KB` gate) |
| **Vector Storage Size** | **388 B / vector** | 3.96× smaller than Float32 via symmetric Int8 quantization |
| **Warm Incremental Sync** | **~32 ms** | Stat-only dirty checks across all 12 adapters |

- Run `npm run bench -- --assert` to verify Recall@1, FTS5 integrity, and payload budgets locally.
- Run `npm run bench:real` to track private Recall@1/@3 and MRR against your own `~/.t3memory/bench/queries.json` (never committed).

---

## 💻 CLI Reference

```bash
# Search, browse, read, and project briefings
t3memory search "auth middleware" --when this-week --file auth.ts
t3memory list --source codex --branch main --limit 15
t3memory read c:a1b2c3d4 --mode outline
t3memory read c:a1b2c3d4 --focus "rate limiter"
t3memory context --workspace . --topic "deployment"

# Durable memories with temporal superseding & consolidation
t3memory remember arch/db "Primary DB" "Switched to SQLite WAL + FTS5" --category decision --supersedes arch/old-db
t3memory memory-history arch/old-db
t3memory dream --llm                 # clean messy titles + distill durable memories via local CLI LLM
t3memory maintain                    # retire duplicates & refresh auto-dream

# Multi-machine SSH sync (Codex, Claude Code, T3 Code)
t3memory sync-remote my-dev-server --label dev-server
t3memory sync-remote                 # re-sync all saved remotes

# Local web UI, exports & analytics
t3memory ui                          # browse/search history & edit memories at http://127.0.0.1:3737
t3memory export --format md --out ./archive --include-memories
t3memory stats --when 30d

# Privacy, disk hygiene & diagnostics
t3memory exclude add "~/work/client-x/**"
t3memory forget c:a1b2c3d4           # deletes from DB + FTS + vectors & tombstones against re-import
t3memory rescrub                     # re-run secret redaction over existing SQLite + FTS5 rows
t3memory cleanup                     # dry-run disk bloat report (pass --apply to reclaim & VACUUM)
t3memory embed-daemon status         # inspect or stop the shared local ONNX embedding daemon
t3memory encrypt --key-file ~/.t3memory.key
t3memory doctor --json
t3memory uninstall                   # removes rules & hooks (--purge also deletes ~/.t3memory)
```

---

## 🔒 Privacy & Security

- **100% local by default:** No external servers, no hosted vector databases, no telemetry. The local ONNX model (`Xenova/bge-small-en-v1.5`) downloads once to `~/.t3memory/models` and runs completely offline.
- **Defense-in-depth secret redaction:** Automatically scrubs PEM/OpenSSH/PGP/PuTTY private keys, API keys (`sk-`, `ghp_`, `glpat-`, `AIza`, `AKIA`, `xox*`, `npm_`, `pypi-`, `hf_`, `whsec_`, `tskey-`), JWTs, `Authorization` headers, `Cookie` / `Set-Cookie` values, database connection passwords (`postgres://user:pass@host`), `sshpass`, and `.env` secret assignments — before writing to SQLite and again on read/export.
- **Granular exclusions & forgetting:** Exclude entire folders with `t3memory exclude add "~/work/client-x/**"` or delete individual chats permanently with `t3memory forget <id>` (tombstoned so future syncs never re-import them).
- **Optional encryption at rest:** Run `t3memory encrypt` (AES-256-GCM + `scrypt` KDF) to replace `memory.sqlite` with `memory.sqlite.enc`. Unlock transparently via `T3MEMORY_KEY` or `T3MEMORY_KEY_FILE`.
- **Loopback-only services:** Both the local web UI (`t3memory ui`) and the Bearer-token-authenticated embedding daemon (`t3memory embed-daemon`) bind strictly to `127.0.0.1`.

See [SECURITY.md](SECURITY.md) for vulnerability reporting.

---

## ❓ FAQ & Configuration

<details>
<summary><strong>Does t3Memory ever send my chats to the cloud?</strong></summary>

No. All parsing, SQLite FTS5 indexing, Int8 vector embedding, and search happen strictly on your local machine. The only optional feature that calls an external model is `t3memory dream --llm` (which you invoke explicitly and which redacts secrets before calling your local `claude` / `codex` / `ollama` CLI).

</details>

<details>
<summary><strong>Can I run t3Memory without ONNX / semantic embeddings?</strong></summary>

Yes. Set `T3MEMORY_DISABLE_EMBEDDINGS=1` (or install with `--omit=optional`). Lexical FTS5 + fuzzy typo matching + concept expansion still works cleanly with ~1 ms queries and zero ML dependencies.

</details>

<details>
<summary><strong>How do I upgrade to a newer release?</strong></summary>

Close any active MCP processes if on Windows, then run the latest release tarball install command:
```bash
npm install -g https://github.com/greene80501/t3Memory/releases/download/v0.4.0/t3memory-0.4.0.tgz
t3memory setup-rules
t3memory doctor
```

</details>

### Environment Variables

| Variable | Description |
|---|---|
| `T3MEMORY_HOME` | Override data directory (default: `~/.t3memory`) |
| `T3MEMORY_MODELS_DIR` | Override local ONNX model cache directory (default: `<T3MEMORY_HOME>/models`) |
| `T3MEMORY_DISABLE_EMBEDDINGS` | Set to `1` to disable local ONNX semantic search |
| `T3MEMORY_DISABLE_EMBED_DAEMON` | Set to `1` to disable the shared local embedding daemon |
| `T3MEMORY_EMBEDDER_IDLE_MS` | Idle ONNX unload timeout in ms (default: `300000` = 5 min; `0` disables) |
| `T3MEMORY_KEY` / `T3MEMORY_KEY_FILE` | Passphrase (or file path) for an encrypted `memory.sqlite.enc` vault |
| `CODEX_HOME` / `T3CODE_HOME` | Override default `~/.codex` or `~/.t3` paths |
| `AIDER_HISTORY_PATHS` | Optional path-delimited list of extra `.aider.chat.history.md` files |

---

## 🤝 Contributing & License

Contributions and new coding-agent adapters are very welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for a step-by-step adapter guide and dev checklist.

Built by **[Wyatt Greene (@greene80501)](https://github.com/greene80501)** · Released under the **[MIT License](LICENSE)**.
