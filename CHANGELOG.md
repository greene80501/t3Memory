# Changelog

All notable changes to **t3Memory** are documented here.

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
