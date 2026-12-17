# Changelog

All notable changes to **t3Memory** are documented here.

## [0.4.0] - 2026-12-17

### Performance, Token Efficiency & Footprint
- **Direct `onnxruntime-node` + pure-JS BERT WordPiece tokenizer:** Dropped `@huggingface/transformers`, `onnxruntime-web`, and `@img/sharp` (23 packages removed, ~168 MB smaller global install) and halved MCP cold startup latency (~425 ms -> ~210 ms).
- **Confidence-gated hybrid search:** Skips ONNX query inference when lexical FTS5 already has a decisive rank-1 winner (`alwaysVectorSearch: false` default) while preserving 100% Recall@1 on both synthetic and real-history benchmarks (MCP `search` drops from ~330 ms to ~4 ms; synthetic hybrid P50 drops from ~8.6 ms to ~1.3 ms).
- **Shared local embedding daemon (`t3memory embed-daemon`):** Loopback-only, Bearer-token-authenticated HTTP daemon auto-spawned by MCP servers so multiple concurrent threads share a single ONNX runtime instead of loading N × 150 MB copies.
- **Worker-thread background embeddings & idle ONNX unload:** Offloads `scheduleEmbeddings()` to a short-lived `worker_threads` worker (eliminating main-thread `read()` stalls and permanent ONNX RAM retention), caps ONNX intra-op threads to `min(2, cpus)`, and auto-unloads idle in-process ONNX sessions after 5 minutes (`embedderIdleUnloadMs`).
- **Int8 symmetric vector quantization:** Compresses 384-dim conversation and chunk vectors from 1,536 B to 388 B (3.96× smaller on disk and in RAM) with automatic one-time migration and direct SQLite filtering for `bestChunkMatches()`.
- **Per-turn MCP token reduction:** Slimmed `tools/list` JSON schemas (`1,072 -> 757 tok`), switched `resources/list` to advertise only static resources (`2,612 -> ~95 tok`, `-96%`), and deduplicated the global agent rule block (`293 -> ~90 tok`).
- **Stat-only dirty checks across all 12 adapters + Codex watermark fix:** Eliminated redundant directory walks on warm sync (~348 ms -> ~32 ms, 10.8× faster).
- **SQLite index & FTS5 optimizations:** Dropped duplicate `idx_msg_conv_ord`, added reversed-path B-tree index (`idx_conv_files_rev`) for suffix file queries, and switched `conversations_fts` to contentless mode (`content='', contentless_delete=1`).

### Added
- **Database hygiene (`t3memory cleanup` & `maxStoredMessageChars`):** Dry-run / `--apply` command to reclaim disk space from stale backups, unused cached reranker models, oversized pasted messages (trimmed with head+tail preservation, default 32,000 chars), and SQLite `VACUUM`.
- **Retroactive secret rescrub (`t3memory rescrub`):** Automatic one-time migration (`REDACTOR_VERSION = 2`) and CLI command to scrub legacy unredacted secrets from existing SQLite + FTS5 rows.

### Fixed
- Fixed cross-platform `file:///C:/...` URI normalization on macOS/Linux in `normalizeWorkspacePath()`.
- Updated GitHub Actions CI to Node 24-native action versions (`checkout@v7`, `setup-node@v7`, `cache@v6`).

## [0.3.0] - 2026-12-17

### Added
- **7 new coding-agent adapters:** Gemini CLI, Cursor, Windsurf, Cline, Roo Code, Aider, and Continue (12 coding agents total).
- **Self-contained global install:** `npm run install-global` packs and installs an independent global copy so MCP servers never depend on a working tree.
- **Instant freshness & background auto-embedding:** Stat-only dirty checks (`<1 ms`) sync changed files before the first tool call; newly synced chats embed automatically in the background; Codex adapter skips unchanged threads (~13x faster).
- **Chunk-level semantic vectors & optional cross-encoder re-ranking:** Sliding-window chunks for long threads power mid-thread `search` and semantic `read({ focus })`; opt-in local cross-encoder (`rerank: true`).
- **File & git-branch lookup:** Indexed `conversation_files` table and `file` / `branch` filters on `list` and `search`.
- **Temporal memory superseding & daily maintenance:** `supersedes` retires contradicting memories while preserving audit history (`memory-history`); daily maintenance deduplicates memories and refreshes auto-dream.
- **Native MCP Resources & automatic workspace briefings:** Exposes `t3memory://memory.md`, `t3memory://recent`, `t3memory://workspace/{path}`, `t3memory://conversation/{id}`, the `brief` prompt, and Claude Code `SessionStart` hook (`setup-hooks`).
- **Multi-agent SSH remote sync:** `t3memory sync-remote` pulls Codex, Claude Code (incremental tar stream), and T3 Code histories from saved remotes and drops catalog-only placeholders once full transcripts arrive.
- **Privacy & security controls:** `exclude` glob rules (`t3memory exclude`), `forget <id>` with tombstones (CLI + MCP), expanded secret redaction (`.env` dumps, DB/service connection passwords, cookies, `sshpass`, PGP/PuTTY keys, provider tokens), and optional AES-256-GCM database encryption at rest (`t3memory encrypt` / `decrypt`).
- **Developer & user tools:** `t3memory init`, `t3memory doctor`, `t3memory uninstall`, local web UI (`t3memory ui`), Markdown/JSON export (`t3memory export`), and usage analytics (`t3memory stats`).
- **Testing, CI & repo hygiene:** Cross-platform GitHub Actions CI (Windows, macOS, Linux × Node 22 & 24), per-agent fixture tests (63 tests), synthetic benchmark regression gate (`--assert`), private real-history benchmark (`bench:real`), architecture docs, `CONTRIBUTING.md`, issue templates, Dependabot, and `SECURITY.md`.

### Fixed
- `@huggingface/transformers` is now an `optionalDependency`; lexical FTS5 + fuzzy + concept search degrades cleanly when unavailable or offline.
- `dream --llm` validates model output strictly and prevents t3Memory's own LLM sessions from polluting the conversation index.
- Disambiguated colliding UUIDv7 short IDs (preserving existing short IDs for oldest threads).
- `setup-rules` now discovers and updates T3 Code's isolated Antigravity provider `config/AGENTS.md` files alongside standalone Antigravity, Claude Code, Codex, Gemini CLI, and OpenCode.

## [0.2.0] - 2026-12-17

### Added
- Initial public release: unified SQLite WAL + external-content FTS5 (`prefix='2 3'`) database, hybrid RRF search with local ONNX `bge-small-en-v1.5` embeddings, 5 inline-budgeted (<4 KB) MCP tools, core adapters (Codex, Claude Code, Antigravity, T3 Code, OpenCode, ChatGPT export, Markdown), and secret redaction.
