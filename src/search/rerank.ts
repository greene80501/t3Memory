import os from 'node:os';
import type { SearchHit } from '../shared/types.js';
import { getEmbedderStatus, getModelsCacheDir } from './embeddings.js';
import { ensureOnnxModelFiles, loadOrtModule } from './onnx-runtime.js';
import { WordPieceTokenizer } from './tokenizer.js';

/**
 * Optional local cross-encoder re-ranking of the top hybrid results using direct `onnxruntime-node`
 * and our zero-dependency WordPiece tokenizer. Off by default (`rerank: true` turns it on).
 */
export const DEFAULT_RERANK_MODEL = 'Xenova/ms-marco-MiniLM-L-6-v2';

type Scorer = (query: string, docs: string[]) => Promise<number[]>;

let cached: Scorer | null = null;
let loading: Promise<Scorer | null> | null = null;
let failed: string | null = null;

async function loadScorer(model: string): Promise<Scorer | null> {
  if (cached) return cached;
  if (failed || !getEmbedderStatus().available) return null;
  loading ??= (async () => {
    const ort = await loadOrtModule();
    const { tokenizerPath, modelPath } = await ensureOnnxModelFiles(model, getModelsCacheDir());
    const tokenizer = WordPieceTokenizer.fromFile(tokenizerPath);
    const threads = Math.min(2, Math.max(1, os.cpus().length));
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      intraOpNumThreads: threads,
      interOpNumThreads: 1,
      graphOptimizationLevel: 'all',
      logSeverityLevel: 3,
    });
    const needsTypeIds = session.inputNames.includes('token_type_ids');
    const outputName = session.outputNames[0] ?? 'logits';

    const scorer: Scorer = async (query, docs) => {
      const batch = tokenizer.encodePairs(
        docs.map((d) => [query, d] as [string, string]),
        512,
      );
      const feeds: Record<string, unknown> = {
        input_ids: new ort.Tensor('int64', batch.inputIds, [batch.batchSize, batch.seqLen]),
        attention_mask: new ort.Tensor('int64', batch.attentionMask, [batch.batchSize, batch.seqLen]),
      };
      if (needsTypeIds) {
        feeds.token_type_ids = new ort.Tensor('int64', batch.tokenTypeIds, [batch.batchSize, batch.seqLen]);
      }
      const res = await session.run(feeds);
      const logits = res[outputName].data as Float32Array;
      return Array.from(logits);
    };
    cached = scorer;
    return scorer;
  })().catch((err) => {
    failed = err instanceof Error ? err.message : String(err);
    loading = null;
    return null;
  });
  return loading;
}

export function rerankStatus(): string | null {
  return failed;
}

/** Text the cross-encoder judges for one hit: title, summary, and best snippet. */
export function rerankDocText(h: SearchHit): string {
  const c = h.conversation;
  return [c.cleanTitle || c.title, c.cleanSummary || c.summary, h.snippets[0]?.snippet ?? '']
    .filter(Boolean)
    .join('. ')
    .slice(0, 700);
}

/**
 * Re-order the first `topK` hits by blending normalized fused score with the cross-encoder score.
 * Hits past topK keep their order. Returns the input unchanged if the model is unavailable.
 */
export async function rerankHits(
  query: string,
  hits: SearchHit[],
  opts?: { topK?: number; weight?: number; model?: string; scorer?: Scorer },
): Promise<SearchHit[]> {
  const topK = Math.min(hits.length, opts?.topK ?? 10);
  if (topK < 2 || !query.trim()) return hits;
  const scorer = opts?.scorer ?? (await loadScorer(opts?.model ?? DEFAULT_RERANK_MODEL));
  if (!scorer) return hits;
  const head = hits.slice(0, topK);
  const ce = await scorer(query, head.map(rerankDocText));
  const maxFused = Math.max(...head.map((h) => h.score)) || 1;
  const w = opts?.weight ?? 0.5;
  const sig = (x: number) => 1 / (1 + Math.exp(-x));
  const blended = head.map((h, i) => ({ h, s: (1 - w) * (h.score / maxFused) + w * sig(ce[i] ?? 0) }));
  blended.sort((a, b) => b.s - a.s);
  return [...blended.map((b) => b.h), ...hits.slice(topK)];
}
