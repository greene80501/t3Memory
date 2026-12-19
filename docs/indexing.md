# Incremental indexing

SQLite records a revision for each eligible conversation in the same transaction as its import or metadata edit. Imports replace the full message list through upsertConversations. Code that adds or deletes individual messages outside that method must also queue the conversation. A trigger handles direct edits to existing message text, role or position.

The first pass after installation checks all readable canonical conversations. A change of embedding model or input format also requires a full check. Bump the version in hasPendingEmbeddings and prepareEmbeddingQueue together when the input builders change. A forced pass recomputes every eligible vector.

One database lease permits one indexing worker at a time. Its owner renews the lease every 20 seconds. A new worker can reclaim it after 60 seconds without renewal. The worker commits vector changes and removes the pending revision in one transaction. A newer revision or lease prevents stale writes. A crash leaves unfinished work queued for a later request.

The shared local embedding daemon processes one inference at a time. Queries take priority over the next document. The existing CPU model, token limit, chunk boundaries and quantization stay the same. Encrypted databases keep background indexing in process. A failed daemon connection allows local inference.

Claude Code and Antigravity file events can trigger an early freshness check. Periodic verification still runs when events are unavailable. Clients with the same database and source configuration share periodic scan ownership. Explicit sync and foreground checks remain independent. The periodic worker releases its scan lease on completion. The lease expires after two minutes if the owner exits.

## Compare two builds

1. Build the original revision with npm run build. Copy dist/lib.mjs to dist/baseline.mjs.
2. Build the candidate with npm run build. Run npm run typecheck and npm test.
3. Run node bench/compare-index.mjs with a populated unencrypted local database and the model cache available.

The benchmark uses SQLite backup to create temporary copies of the same snapshot. It runs each build in a separate process. It disables external source refresh and shared inference so each process measures the same inputs and owns its model. It removes the copies after the comparison.

The benchmark compares ordered search results, context, focus, outlines, embedding counts, and stored vector bytes. It excludes vector write timestamps and fixes the clock for ranking. It reports median elapsed time, average process CPU time, resident memory after unchanged checks and peak resident memory. Short and long edits change cleaned metadata. The append test writes a synthetic conversation and extends it over five passes. Timings cover the library calls and exclude MCP transport. CPU timers can report zero for short samples. Repeat the comparison on an idle machine before drawing conclusions about small differences.

## Agent requests

The MCP server keeps up to eight formatted list and memory responses. Each database connection keeps the last lexical ranking and up to four sets of snippets. SQLite data_version detects commits by other clients. SQLite total_changes detects local writes. A changed revision prevents reuse. Queries still apply filters and time-dependent scoring on every search.

The engine and shared daemon each keep up to 16 query vectors. Identical concurrent requests share a promise. Failed or unavailable inference is retried on the next request. The cache uses a digest of the model and exact input. Document indexing bypasses this cache.

Message reads count the visible rows and fetch the requested page in a SQLite snapshot. This preserves offsets when hidden tool calls or gaps separate messages. Long outlines select the user and reply positions before fetching their content.

To benchmark repeated requests, copy the reference build's dist/lib.mjs to dist/before-queries.mjs. Build the candidate and run node bench/compare-queries.mjs. The benchmark connects a real MCP client to each server through the SDK in-memory transport. It uses separate copies of a single SQLite snapshot. It fixes the ranking clock and runs inside the freshness interval to exclude unrelated imports. It checks response hashes and reports average elapsed and CPU time after one warmup per request. The measurements exclude client startup, external transport, source scans and model startup.
