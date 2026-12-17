import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { T3MemoryDatabase } from '../db/database.js';
import { getDataDir } from '../shared/config.js';
import { truncate } from '../shared/text.js';
import type { ConversationRow } from '../shared/types.js';

export const DEFAULT_EMBED_MODEL = 'Xenova/bge-small-en-v1.5';
const TRANSFORMERS_MODULE = '@huggingface/transformers';
const BGE_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

type FeatureExtractor = (
  input: string | string[],
  options?: { pooling?: string; normalize?: boolean },
) => Promise<{ data: Float32Array; dims: number[] }>;

let cachedExtractor: FeatureExtractor | null = null;
let loadingPromise: Promise<FeatureExtractor> | null = null;
let loadFailedReason: string | null = null;

export function getModelsCacheDir(): string {
  const override = process.env.T3MEMORY_MODELS_DIR?.trim();
  const dir = override ? path.resolve(override) : path.join(getDataDir(), 'models');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export interface EmbedderStatus {
  available: boolean;
  reason: string | null;
}

/**
 * Cheap availability check that never loads the ONNX runtime: semantic search is optional,
 * so a missing package, disabled env flag, or failed model load only turns vectors off.
 */
export function getEmbedderStatus(): EmbedderStatus {
  if (process.env.T3MEMORY_DISABLE_EMBEDDINGS === '1') {
    return { available: false, reason: 'disabled by T3MEMORY_DISABLE_EMBEDDINGS=1' };
  }
  if (loadFailedReason) return { available: false, reason: loadFailedReason };
  try {
    import.meta.resolve(TRANSFORMERS_MODULE);
  } catch {
    return {
      available: false,
      reason: `optional package ${TRANSFORMERS_MODULE} is not installed (run: npm install ${TRANSFORMERS_MODULE})`,
    };
  }
  return { available: true, reason: null };
}

export function describeEmbedderStatus(status = getEmbedderStatus()): string {
  return status.available ? 'semantic search on' : `semantic search off: ${status.reason}`;
}

export async function getLocalEmbedder(modelName = DEFAULT_EMBED_MODEL): Promise<FeatureExtractor | null> {
  if (process.env.T3MEMORY_DISABLE_EMBEDDINGS === '1') return null;
  if (cachedExtractor) return cachedExtractor;
  if (loadFailedReason) return null;

  if (!loadingPromise) {
    loadingPromise = (async () => {
      let transformers: typeof import('@huggingface/transformers');
      try {
        transformers = await import(TRANSFORMERS_MODULE);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
        throw new Error(
          `optional package ${TRANSFORMERS_MODULE} is not installed (run: npm install ${TRANSFORMERS_MODULE})`,
        );
      }
      transformers.env.cacheDir = getModelsCacheDir();
      // Keep stdout 100% clean for MCP JSON-RPC!
      const ext = (await transformers.pipeline('feature-extraction', modelName, {
        dtype: 'q8',
      })) as unknown as FeatureExtractor;
      cachedExtractor = ext;
      return ext;
    })().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      loadFailedReason = msg.startsWith('optional package') ? msg : `embedding model failed to load: ${msg}`;
      loadingPromise = null;
      return null as unknown as FeatureExtractor;
    });
  }

  const ext = await loadingPromise;
  return ext || null;
}

export async function embedQuery(query: string, modelName = DEFAULT_EMBED_MODEL): Promise<Float32Array | null> {
  const ext = await getLocalEmbedder(modelName);
  if (!ext) return null;
  const text = modelName.toLowerCase().includes('bge') ? `${BGE_QUERY_PREFIX}${query}` : query;
  const out = await ext(text, { pooling: 'mean', normalize: true });
  return new Float32Array(out.data);
}

export async function embedDocument(text: string, modelName = DEFAULT_EMBED_MODEL): Promise<Float32Array | null> {
  const ext = await getLocalEmbedder(modelName);
  if (!ext) return null;
  const out = await ext(truncate(text, 1600), { pooling: 'mean', normalize: true });
  return new Float32Array(out.data);
}

/**
 * Build the semantic text representation of a conversation for embedding:
 * title + summary + workspace + files + key user turns + final assistant outcome.
 */
export function buildConversationEmbedText(db: T3MemoryDatabase, conv: ConversationRow): string {
  const displayTitle = conv.cleanTitle || conv.title;
  const displaySummary = conv.cleanSummary || conv.summary;
  const outline = db.getConversationOutline(conv.id, 6);
  const parts = [
    `Title: ${displayTitle}`,
    displaySummary ? `Summary: ${displaySummary}` : null,
    conv.workspace ? `Workspace: ${conv.workspace.split('/').slice(-2).join('/')}` : null,
    conv.filesTouched.length > 0
      ? `Files: ${conv.filesTouched.slice(0, 8).map((f) => f.split('/').pop()).join(', ')}`
      : null,
    outline.length > 0 ? `Turns: ${outline.map((o) => o.userPreview).join(' | ')}` : null,
  ].filter(Boolean);
  return truncate(parts.join('\n'), 1500);
}

export function hashEmbedText(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

export interface EmbedSyncReport {
  model: string;
  totalEligible: number;
  embedded: number;
  skipped: number;
  durationMs: number;
  error?: string;
}

/**
 * Incrementally compute and persist local ONNX embeddings for all readable canonical conversations.
 * Unchanged conversations are skipped via text_hash.
 */
export async function syncConversationEmbeddings(
  db: T3MemoryDatabase,
  opts?: { force?: boolean; model?: string },
): Promise<EmbedSyncReport> {
  const started = Date.now();
  const model = opts?.model ?? DEFAULT_EMBED_MODEL;
  const ext = await getLocalEmbedder(model);
  if (!ext) {
    return {
      model,
      totalEligible: 0,
      embedded: 0,
      skipped: 0,
      durationMs: Date.now() - started,
      error: loadFailedReason || 'Local embedder disabled or unavailable',
    };
  }

  const convs: ConversationRow[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = db.listConversations({ limit: 1000, offset, includeCatalogOnly: false });
    convs.push(...page);
    if (page.length < 1000) break;
  }
  const existingHashes = db.getEmbeddingHashes(model);
  let embedded = 0;
  let skipped = 0;

  for (const conv of convs) {
    const text = buildConversationEmbedText(db, conv);
    const hash = hashEmbedText(text);
    if (!opts?.force && existingHashes.get(conv.id) === hash) {
      skipped++;
      continue;
    }
    const out = await ext(text, { pooling: 'mean', normalize: true });
    const vec = new Float32Array(out.data);
    db.saveEmbedding(conv.id, model, hash, vec);
    embedded++;
  }

  return {
    model,
    totalEligible: convs.length,
    embedded,
    skipped,
    durationMs: Date.now() - started,
  };
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}
