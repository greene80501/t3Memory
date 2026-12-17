// Private retrieval benchmark against YOUR real indexed history (never committed data).
//
//   node bench/real-history.mjs [--queries <file>] [--fail-under 0.8] [--no-record] [--rerank]
//
// Queries live outside the repo, by default in <T3MEMORY_HOME>/bench/queries.json:
//   [{ "cat": "paraphrase", "query": "control my agent from my phone", "expected": "t3code:<uuid>", "alsoAccept": [] }]
// Each run is appended to <T3MEMORY_HOME>/bench/history.jsonl and compared with the previous run.
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { getDataDir, T3MemoryDatabase, T3MemoryEngine } from '../dist/lib.mjs';

function parseArgs(argv) {
  const out = { queries: null, failUnder: null, record: true };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--queries') out.queries = argv[++i];
    else if (argv[i] === '--fail-under') out.failUnder = Number(argv[++i]);
    else if (argv[i] === '--no-record') out.record = false;
    else if (argv[i] === '--rerank') out.rerank = true;
  }
  return out;
}

async function evaluate(engine, suite, useVectors) {
  let r1 = 0, r3 = 0, r5 = 0, mrr = 0;
  const lat = [];
  const misses = [];
  const byCat = {};
  for (const tc of suite) {
    const t0 = performance.now();
    const hits =
      useVectors === 'rerank'
        ? await engine.searchHybrid({ query: tc.query, useVectors: true, rerank: true, limit: 10 })
        : useVectors
          ? await engine.searchHybrid({ query: tc.query, useVectors: true, rerank: false, limit: 10 })
          : engine.db.searchConversations({ query: tc.query, limit: 10 });
    lat.push(performance.now() - t0);
    const ok = new Set([tc.expected, ...(tc.alsoAccept ?? [])]);
    const rank = hits.findIndex((h) => ok.has(h.conversation.id)) + 1;
    const cat = (byCat[tc.cat] ??= { n: 0, r1: 0 });
    cat.n++;
    if (rank === 1) { r1++; cat.r1++; }
    if (rank >= 1 && rank <= 3) r3++;
    if (rank >= 1 && rank <= 5) r5++;
    if (rank >= 1) mrr += 1 / rank;
    if (rank !== 1) misses.push({ query: tc.query, rank: rank || 'MISS', top: hits[0]?.conversation.title?.slice(0, 60) ?? null });
  }
  lat.sort((a, b) => a - b);
  const n = suite.length;
  return {
    n,
    recallAt1: Number((r1 / n).toFixed(3)),
    recallAt3: Number((r3 / n).toFixed(3)),
    recallAt5: Number((r5 / n).toFixed(3)),
    mrr: Number((mrr / n).toFixed(3)),
    p50Ms: Number(lat[Math.floor(n * 0.5)].toFixed(1)),
    p95Ms: Number(lat[Math.min(n - 1, Math.floor(n * 0.95))].toFixed(1)),
    byCategory: Object.fromEntries(Object.entries(byCat).map(([k, v]) => [k, `${v.r1}/${v.n}`])),
    misses,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const benchDir = path.join(getDataDir(), 'bench');
  const queriesPath = args.queries ?? path.join(benchDir, 'queries.json');
  if (!fs.existsSync(queriesPath)) {
    console.error(`No query set at ${queriesPath}. Create one (see header of bench/real-history.mjs).`);
    process.exit(2);
  }
  const suite = JSON.parse(fs.readFileSync(queriesPath, 'utf8'));
  const db = new T3MemoryDatabase();
  const engine = new T3MemoryEngine(db, { backgroundEmbed: false });
  const missing = suite.filter((tc) => !db.getConversation(tc.expected));
  if (missing.length) console.warn(`warning: ${missing.length} expected conversation(s) not in the index`);

  const lexical = await evaluate(engine, suite, false);
  const hybrid = db.getEmbeddingCount() > 0 ? await evaluate(engine, suite, true) : null;
  const reranked = args.rerank && hybrid ? await evaluate(engine, suite, 'rerank') : null;
  db.close();

  const run = { at: new Date().toISOString(), queries: suite.length, lexical, hybrid, ...(reranked ? { reranked } : {}) };
  const histPath = path.join(benchDir, 'history.jsonl');
  let prev = null;
  if (fs.existsSync(histPath)) {
    const lines = fs.readFileSync(histPath, 'utf8').trim().split('\n').filter(Boolean);
    if (lines.length) prev = JSON.parse(lines[lines.length - 1]);
  }
  if (args.record) {
    fs.mkdirSync(benchDir, { recursive: true });
    fs.appendFileSync(histPath, JSON.stringify(run) + '\n');
  }

  const fmt = (cur, old) => (old === undefined || old === null ? `${cur}` : `${cur} (${cur - old >= 0 ? '+' : ''}${(cur - old).toFixed(3)})`);
  const best = hybrid ?? lexical;
  const prevBest = prev ? (prev.hybrid ?? prev.lexical) : null;
  console.log(`Real-history benchmark: ${suite.length} queries${prev ? ` (vs ${prev.at})` : ''}`);
  for (const [label, r, p] of [['lexical', lexical, prev?.lexical], ['hybrid', hybrid, prev?.hybrid], ['reranked', reranked, prev?.reranked]]) {
    if (!r) continue;
    console.log(
      `  ${label.padEnd(8)} R@1 ${fmt(r.recallAt1, p?.recallAt1)} | R@3 ${fmt(r.recallAt3, p?.recallAt3)} | R@5 ${r.recallAt5} | MRR ${fmt(r.mrr, p?.mrr)} | p50 ${r.p50Ms}ms p95 ${r.p95Ms}ms`,
    );
    console.log(`           by category R@1: ${JSON.stringify(r.byCategory)}`);
  }
  if (best.misses.length) {
    console.log('  not rank 1 (best mode):');
    for (const m of best.misses) console.log(`    - [${m.rank}] "${m.query}" -> top: ${m.top}`);
  }
  if (prevBest && best.recallAt1 < prevBest.recallAt1) console.log('  REGRESSION: Recall@1 dropped vs previous run');
  if (args.failUnder !== null && best.recallAt1 < args.failUnder) {
    console.error(`FAIL: Recall@1 ${best.recallAt1} < ${args.failUnder}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
