# Contributing to t3Memory

Thanks for wanting to improve **t3Memory**! This guide covers local development, testing expectations, and how to add a new coding-agent adapter cleanly.

## Local Development

Requirements: **Node.js >= 22.15.0** (uses built-in `node:sqlite`, `node:test`, and `zlib.zstdDecompressSync`).

```bash
npm install
npm run typecheck
npm run build
npm test
npm run bench -- --assert
```

On Windows PowerShell where script execution policies restrict `npm.ps1`, invoke `npm.cmd` instead.

### Repo Layout

- `src/adapters/` — One file per coding agent (`codex.ts`, `claude.ts`, `t3code.ts`, `antigravity.ts`, `opencode.ts`, `cursor.ts`, `windsurf.ts`, `cline.ts`, `gemini-cli.ts`, `aider.ts`, `continue.ts`, `extra.ts`) plus shared helpers in `common.ts` and registration in `registry.ts`.
- `src/db/database.ts` — SQLite WAL schema, external-content `messages_fts` (`prefix='2 3'`), contentless `conversations_fts`, Int8 vector storage, reversed-path file index, hybrid RRF search, memory superseding, and tombstones.
- `src/search/` — Lexical query parsing/fuzzy/concepts & confidence gate (`ranking.ts`), direct `onnxruntime-node` loader (`onnx-runtime.ts`), pure-JS BERT WordPiece tokenizer (`tokenizer.ts`), Int8 embeddings & worker thread (`embeddings.ts`, `embed-worker.ts`), shared loopback embedding daemon (`embed-daemon.ts`), and opt-in cross-encoder re-ranking (`rerank.ts`).
- `src/sync/` — Sync orchestration (`engine.ts`), stat-only dirty checks (`fingerprint.ts`), dream consolidation (`dream.ts`), daily maintenance (`maintenance.ts`), workspace briefings (`brief.ts`), SSH remote sync (`remote.ts`), export (`export.ts`), and usage analytics (`stats.ts`).
- `src/mcp/server.ts` — MCP stdio server (5 tools, resources, and `brief` prompt).
- `src/web/server.ts` — Zero-dependency `127.0.0.1` local web UI.
- `src/shared/` — Config/exclude globs (`config.ts`), secret redaction (`redact.ts`), AES-256-GCM vault (`vault.ts`), global rules (`rules.ts`), streaming JSONL reader (`stream-jsonl.ts`), and text cleaners (`text.ts`).
- `test/` — Hermetic `node:test` suites using synthetic fixtures in temp directories (never touch real user homes!).

## Adding a New Coding-Agent Adapter

Most adapters take **80–150 lines** using the shared helpers in `src/adapters/common.ts`:

1. **Add the source ID** in three places:
   - `AgentSource` union in `src/shared/types.ts`
   - Short-ID prefix map in `src/shared/text.ts` (`makeShortId`)
   - `VALID_SOURCES` in `src/mcp/server.ts`
2. **Create `src/adapters/<agent>.ts`**:
   - Accept `(db: T3MemoryDatabase, dirOrOpts, opts?: AdapterOptions): AdapterSyncResult`.
   - Use `openExternalSqliteReadOnly()` from `src/db/database.ts` if reading an external SQLite DB (so you never lock a running IDE).
   - Use `isUnchanged(db, id, mtimeMs, opts?.force)` to skip unchanged sessions on incremental syncs.
   - Clean messages with `cleanUserMessage()` / `cleanAssistantMessage()` and assemble each thread with `buildImportedConversation()`.
   - Batch-write via `db.upsertConversations(batch)` (secret redaction, `exclude` globs, and `forget` tombstones are enforced automatically inside `upsertConversations`).
3. **Register & export it**:
   - Add an entry to `ADDITIONAL_AGENT_ADAPTERS` in `src/adapters/registry.ts`.
   - Export the sync function from `src/index.ts`.
   - Add a stat-only fingerprint helper in `src/sync/fingerprint.ts` so warm syncs stay `<1 ms` when untouched.
   - Add detection in `detectInstalledAgents()` inside `src/cli/lifecycle.ts`.
4. **Add a synthetic fixture test**:
   - Never commit real personal chat logs, UUIDs, usernames, IPs, or local home paths.
   - Write a hermetic test in `test/` that creates a small fake on-disk fixture in a temp dir, runs your adapter twice (verifying both import and incremental skip), and confirms search finds the imported thread.

## Pull Request Checklist

- [ ] `npm run typecheck`, `npm run build`, `npm test`, and `npm run bench -- --assert` all pass.
- [ ] All tests are hermetic (use `hermeticEnv(tmp)` from `test/helpers.mjs` and never read or write the developer's real `~/.t3memory` or `~/.claude` / `~/.codex`).
- [ ] Zero personal data, secrets, or real local paths in code, tests, or fixtures.
- [ ] Default MCP tool responses remain under the 4.5 KB inline budget.
