<p align="center">
  <a href="https://github.com/greene80501/t3Memory">
    <img src="./assets/icon.svg" width="80" height="80" alt="t3Memory icon" />
  </a>
</p>

<h1 align="center">t3Memory</h1>

<p align="center">Fast, token-efficient, 100% local cross-agent memory &amp; chat history for T3 Code and MCP coding agents.</p>

<p align="center">
  <a href="https://github.com/greene80501/t3Memory/actions/workflows/ci.yml"><img src="https://github.com/greene80501/t3Memory/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/greene80501/t3Memory/releases/latest"><img src="https://img.shields.io/github/v/release/greene80501/t3Memory?label=release" alt="Latest Release" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22.15-339933?logo=node.js&logoColor=white" alt="Node >= 22.15" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="./docs/t3-code.md">T3 Code Guide</a> ·
  <a href="#measured-performance">Benchmarks</a> ·
  <a href="#mcp-tool-surface">MCP Tools</a> ·
  <a href="#privacy--security">Privacy</a> ·
  <a href="#cli-reference">CLI</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/hero-light.png" />
    <img src="./assets/hero-light.png" width="100%" alt="T3 Code desktop recalling a past Codex thread via t3Memory MCP alongside the t3Memory local browser UI" />
  </picture>
</p>

> **Unofficial community project:** `t3Memory` is an independent, open-source MCP companion built to work alongside [T3 Code](https://github.com/pingdotgg/t3code) and other MCP coding agents. It is **not** affiliated with, endorsed by, or maintained by T3 Tools, Inc.

Switch between **T3 Code**, **Codex**, **Claude Code**, **Antigravity**, **Cursor**, **OpenCode**, **Windsurf**, **Gemini CLI**, **Cline**, **Roo Code**, **Aider**, and **Continue** without ever re-explaining your setup, decisions, or last week's bug fix.

**t3Memory** unifies all of your local (and SSH remote) coding-agent histories into one fast SQLite WAL + FTS5 + Int8 vector index (`~/.t3memory/memory.sqlite`). Configure it once in T3 Code (`~/.t3/userdata/settings.json`), and every provider T3 Code runs immediately shares the same memory — with **100% Recall@1**, **~1.5 ms** hybrid search, **< 4 KB** default payloads, and **zero cloud dependencies**.

---

## Why t3Memory with T3 Code?

| | Built-in Per-Agent History | Copy/Pasting Old Threads | **t3Memory** |
| :--- | :--- | :--- | :--- |
| **Recall Codex / Claude / Cursor chats inside T3 Code** | No (siloed per agent) | Manual & slow | **Yes — 12 coding agents + SSH remotes + ChatGPT** |
| **Works across every T3 Code provider** | Single provider only | Manual | **Yes — Claude, Codex, Antigravity, OpenCode & ACP** |
| **Search by meaning, typo, file touched, or git branch** | Basic title/keyword | None | **Yes — confidence-gated FTS5 + Int8 ONNX vectors** |
| **Token budget** | N/A | Huge transcript dumps | **~757 schema tok** · **< 4 KB** progressive reads |
| **Freshness** | Current agent only | Manual | **Instant** (`<1 ms` stat-only dirty checks before every call) |
| **Human-friendly UI & CLI** | Inside each app | None | **Built-in local Web UI** (`t3memory ui` at `127.0.0.1:3737`) |
| **Privacy & redaction** | Varies | Easy to leak secrets | **100% local**, auto-redacted, `exclude`, `forget`, AES-256-GCM vault |

See the **[T3 Code Integration Guide](./docs/t3-code.md)** for `Settings → Tools` setup, per-project overrides, multi-provider handoffs, and the bundled `t3memory` Agent Skill.

---

## What you get

- **2-command setup for T3 Code & all detected agents.** `t3memory init` auto-detects your coding agents, syncs & embeds your history, writes directly to **`~/.t3/userdata/settings.json`** (honoring `T3CODE_HOME`) plus standalone Claude Code, Codex, Antigravity, OpenCode, and Cursor, and installs global rules + the `t3memory` skill.
- **Confidence-gated hybrid search (100% Recall@1).** Combines SQLite FTS5 (`prefix='2 3'`), fuzzy typo recovery, concept expansion, and 384-dim Int8-quantized ONNX vectors (`Xenova/bge-small-en-v1.5`) + long-thread chunk vectors — skipping ONNX inference on clear lexical winners so everyday searches return in **~1.5–4.5 ms**.
- **Built for small token budgets.** Only **5 compact MCP tools** (~757 tokens total schema overhead), static-only `resources/list` (~73 tokens), and progressive disclosure (`search` → `read(outline)` → `read(focus/around)`) capped under **4 KB** by default.
- **Zero-bloat runtime & shared RAM.** Uses direct `onnxruntime-node` + a zero-dependency pure-JS BERT WordPiece tokenizer (no `@huggingface/transformers`, `onnxruntime-web`, or `@img/sharp`), runs background embeds in a short-lived worker thread, unloads idle models automatically, and shares one loopback embedding daemon across concurrent T3 Code threads.
- **Temporal memories & consolidation.** Save durable decisions with `supersedes` to retire outdated facts cleanly while keeping version history (`memory-history`), synced to human-readable `~/.t3memory/MEMORY.md`.
- **Built-in local Web UI for humans.** Run `t3memory ui` to browse and search all 12 agents, filter by agent or timeframe, inspect redacted transcripts, forget threads, and edit memories at `http://127.0.0.1:3737`.
- **100% local & privacy-first.** Automatic secret redaction on ingest and read (`t3memory rescrub` cleans legacy rows too), workspace `exclude` globs, `forget <id>` tombstones, `t3memory cleanup` disk hygiene, and optional AES-256-GCM database encryption at rest.

---

## Measured performance

Benchmarked on real multi-agent corpora and enforced in cross-platform CI (`npm run bench -- --assert`, Windows/macOS/Linux × Node 22 & 24):

| Metric | Result (`v0.4.0`) | Notes |
| :--- | :--- | :--- |
| **Synthetic Recall@1 / MRR** | **12/12 (100.0%) · 1.000** | Includes 500-msg mega-thread, typos, paraphrases & mid-thread topics |
| **Hybrid Search P50 (synthetic)** | **~1.5 ms** | Down from `8.6 ms` via confidence-gated RRF + Int8 vectors |
| **MCP `search()` Latency** | **~4.5 ms** | Down from `332 ms` on decisive lexical hits |
| **MCP Cold Startup** | **~215 ms** | 2× faster after direct `onnxruntime-node` + pure-JS tokenizer |
| **Warm Incremental Sync** | **~32 ms** | Stat-only dirty checks across all 12 adapters (10.8× faster) |
| **Per-Turn Tool Schema Tax** | **757 tok** | All 5 tools combined (`resources/list` is just **73 tok**) |
| **Default MCP Response Cap** | **< 4.0 KB** | Enforced in CI (`< 4.5 KB` gate) |
| **Vector Storage Size** | **388 B / vector** | 3.96× smaller than Float32 via symmetric Int8 quantization |

---

## Install

Requirement: **Node.js >= 22.15.0** (uses built-in `node:sqlite` and `zlib.zstdDecompressSync`). `onnxruntime-node` is optional — if absent or offline, lexical FTS5 + fuzzy + concept search still works out of the box.

### 1. Install globally (pre-built, no build step or npm login needed)

```bash
npm install -g https://github.com/greene80501/t3Memory/releases/download/v0.4.0/t3memory-0.4.0.tgz
```

*(On Windows PowerShell where `.ps1` scripts are restricted, run `npm.cmd` and `t3memory.cmd`.)*

### 2. Initialize & wire up T3 Code (and any other detected agents)

```bash
t3memory init
t3memory doctor
```

That's it! `t3memory init` syncs your existing agent histories, builds Int8 semantic vectors, registers `t3memory` directly in **T3 Code** (`~/.t3/userdata/settings.json`) and every detected standalone agent, and installs global rules + the `t3memory` skill. Start a new thread in T3 Code and ask about any past chat!

<details>
<summary>Alternative install & targeted setup flags</summary>

```bash
# Install directly from GitHub main (npm 11 requires --allow-scripts for build)
npm install -g --allow-scripts=t3memory github:greene80501/t3Memory

# Or clone and install globally
git clone https://github.com/greene80501/t3Memory.git
cd t3Memory && npm install && npm run install-global

# Wire T3 Code only (+ Agent Skill), or select specific agents
t3memory setup --t3 --skill
t3memory setup --agents t3code,claude,codex,antigravity,opencode,cursor
t3memory skill status | install | uninstall
```

You can also open this repo directly in T3 Code — [`t3.json`](./t3.json) pre-configures Init, Build, Typecheck, Test, Doctor, Benchmark, and Local Web UI scripts.

</details>

---

## MCP Tool Surface

| Tool | Purpose |
| :--- | :--- |
| **`list`** | Browse recent chats across agents (`source`, `workspace`, `when`, `file`, `branch`, `limit`, `detail`). |
| **`search`** | Confidence-gated hybrid FTS5 + Int8 vector RRF search (`query`, `source`, `workspace`, `boostWorkspace`, `when`, `file`, `branch`, `rerank`, `limit`). |
| **`read`** | Progressive-disclosure reader (`id` like `c:a1b2c3d4`, `mode: "outline" \| "messages"`, `around`, `focus`, `fromEnd`, `turnLimit`). |
| **`context`** | One-shot project/topic briefing combining saved memories + relevant past chats (`workspace`, `topic`, `limit`). |
| **`memory`** | `get`, `save` (with `supersedes`), `history`, `delete`, `forget` (tombstone), `dream` (`--llm`), `embed`, `sync`, `status`. |

Also exposes native MCP **Resources** (`t3memory://memory.md`, `t3memory://recent`, `t3memory://workspace/{workspace}`, `t3memory://conversation/{id}`) and the **`brief`** MCP Prompt.

---

## Supported Agents (12 + Archives)

| Agent | Source ID | On-Disk Location(s) |
| :--- | :--- | :--- |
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
| **Archives & Remotes** | `chatgpt`, `custom` | ChatGPT `conversations.json`, local Markdown folders, SSH `sync-remote` |

---

## Architecture

```mermaid
flowchart LR
  subgraph Agents["12 Local Agents + SSH Remotes + Archives"]
    A1["T3 Code · Codex · Claude Code"]
    A2["Antigravity · OpenCode · Gemini CLI"]
    A3["Cursor · Windsurf · Cline · Roo · Aider · Continue"]
    A4["SSH Remotes · ChatGPT Export · Markdown"]
  end

  subgraph Pipeline["Sync, Redaction & Background Embedding"]
    D["Stat-Only Dirty Check (<1 ms)"]
    R["Secret Redactor + Exclude / Tombstone Filter"]
    W["Worker-Thread Embedder + Shared Loopback ONNX Daemon"]
  end

  subgraph Store["~/.t3memory/ (Optional AES-256-GCM Vault)"]
    DB["SQLite WAL\nconversations · messages · memories\nconversation_files · memory_history"]
    FTS["External-Content messages_fts +\nContentless conversations_fts"]
    VEC["Conv + Chunk Vectors (384-dim Int8)"]
    MD["MEMORY.md Mirror"]
  end

  subgraph Surface["Agent & Human Interfaces"]
    MCP["MCP stdio Server (5 tools · resources · prompt)"]
    CLI["CLI (init · setup · search · read · cleanup · doctor)"]
    WEB["Local Web UI (127.0.0.1:3737)"]
  end

  Agents --> D --> R --> DB
  DB --> FTS
  DB --> W --> VEC
  DB --> MD
  Store --> Surface
```

---

## Privacy & Security

- **100% local by default** — no telemetry, no cloud vector DBs, no hosted embeddings. Local ONNX models download once to `~/.t3memory/models` and run completely offline.
- **Defense-in-depth secret redaction** — scrubs PEM/OpenSSH/PGP/PuTTY private keys, API keys (`sk-`, `ghp_`, `glpat-`, `AIza`, `AKIA`, `xox*`, `npm_`, `pypi-`, `hf_`, `whsec_`, `tskey-`), JWTs, `Authorization` headers, `Cookie`/`Set-Cookie`, DB connection passwords, `sshpass`, and `.env` secret values before storing and on read/export.
- **Exclusions & forgetting** — exclude folders (`t3memory exclude add "~/work/client-x/**"`) or permanently remove & tombstone individual threads (`t3memory forget <id>`).
- **Optional encryption at rest** — `t3memory encrypt` (AES-256-GCM + `scrypt` KDF) replaces `memory.sqlite` with `memory.sqlite.enc` unlocked via `T3MEMORY_KEY` or `T3MEMORY_KEY_FILE`.
- **Loopback-only services** — both `t3memory ui` and the Bearer-token-authenticated `t3memory embed-daemon` bind strictly to `127.0.0.1`.

See [SECURITY.md](./SECURITY.md) for vulnerability reporting.

---

## CLI Reference

```bash
# Onboarding, agent wiring & health
t3memory init [--no-embed] [--no-mcp] [--no-rules] [--no-skill] [--no-hooks]
t3memory setup [--t3 | --agents t3code,claude,codex,antigravity,opencode,cursor|all|detected] [--skill] [--uninstall]
t3memory skill [status | install | uninstall] [--targets agents,claude,codex,opencode|all|detected]
t3memory doctor [--json]
t3memory status

# Search, browse, read & project briefings
t3memory search "auth middleware" --when this-week --file auth.ts
t3memory list --source codex --branch main --limit 15
t3memory read c:a1b2c3d4 --mode outline
t3memory read c:a1b2c3d4 --focus "rate limiter"
t3memory context --workspace . --topic "deployment"

# Durable memories & consolidation
t3memory remember arch/db "Primary DB" "Switched to SQLite WAL + FTS5" --category decision --supersedes arch/old-db
t3memory memory-history arch/old-db
t3memory dream [--llm]               # clean messy titles + distill durable memories
t3memory maintain                    # retire duplicates & refresh auto-dream

# Multi-machine SSH sync, local Web UI, export & stats
t3memory sync-remote my-dev-server --label dev-server
t3memory ui [--port 3737]            # browse/search chats & edit memories at http://127.0.0.1:3737
t3memory export --format md --out ./archive --include-memories
t3memory stats --when 30d

# Privacy, disk hygiene & lifecycle
t3memory exclude add "~/work/client-x/**"
t3memory forget c:a1b2c3d4
t3memory rescrub                     # re-run secret redaction over existing SQLite + FTS5 rows
t3memory cleanup [--apply]           # inspect or reclaim backups, unused models, oversized logs & VACUUM
t3memory embed-daemon [start|stop|status]
t3memory encrypt --key-file ~/.t3memory.key
t3memory uninstall [--purge]
```

---

## Companion Projects

- **[t3Browse](https://github.com/greene80501/t3Browse)** — Fast, token-efficient real-Chrome control (Hybrid Quiet Mode, live logins, named tab groups, Protected Sites) for T3 Code and MCP coding agents.

---

## Development & Verification

```bash
npm run typecheck           # TypeScript strict check
npm run build               # Bundles dist/bin.mjs, dist/lib.mjs, dist/embed-worker.mjs
npm test                    # 75+ hermetic unit & E2E tests (temp dirs only)
npm run bench -- --assert   # Synthetic Recall@1, FTS5 integrity & <4.5 KB MCP payload gate
npm run bench:real          # Private Recall@1/@3 & MRR tracker against ~/.t3memory/bench/queries.json
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines and a step-by-step guide to adding new coding-agent adapters.

---

## License

MIT License — see [LICENSE](./LICENSE).

## Unofficial Project & Trademarks

`t3Memory` is an **unofficial** community project maintained by **Wyatt Greene (`greene80501`)** and is not affiliated with, sponsored by, or endorsed by T3 Tools, Inc. **T3 Code**, **T3 Connect**, **T3 Tools**, and the **T3** logo/wordmark are trademarks of T3 Tools, Inc. The official T3 Code project lives at [github.com/pingdotgg/t3code](https://github.com/pingdotgg/t3code) and [t3.codes](https://t3.codes).
