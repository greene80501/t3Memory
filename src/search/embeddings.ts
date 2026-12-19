import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { T3MemoryDatabase } from '../db/database.js';
import { getDataDir, loadConfig } from '../shared/config.js';
import { truncate } from '../shared/text.js';
import type { ConversationRow } from '../shared/types.js';
import { ensureOnnxModelFiles, loadOrtModule, meanPoolAndNormalize, ORT_MODULE } from './onnx-runtime.js';
import { embedViaDaemon, maybeEnsureSharedDaemon } from './embed-daemon.js';
import { WordPieceTokenizer } from './tokenizer.js';

export const DEFAULT_EMBED_MODEL = 'Xenova/bge-small-en-v1.5';
const BGE_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';

type FeatureExtractor = ((
  input: string | string[],
  options?: { pooling?: string; normalize?: boolean },
) => Promise<{ data: Float32Array; dims: number[] }>) & {
  dispose?: () => Promise<void> | void;
};

let cachedExtractor: FeatureExtractor | null = null;
let loadingPromise: Promise<FeatureExtractor> | null = null;
let loadFailedReason: string | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function resolveIdleUnloadMs(): number {
  const envVal = process.env.T3MEMORY_EMBEDDER_IDLE_MS?.trim();
  if (envVal !== undefined && envVal !== '') {
    const n = Number(envVal);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return loadConfig().embedderIdleUnloadMs;
}

function touchIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const ms = resolveIdleUnloadMs();
  if (ms <= 0 || !cachedExtractor) return;
  idleTimer = setTimeout(() => {
    void disposeLocalEmbedder();
  }, ms);
  idleTimer.unref?.();
}

export function isEmbedderLoaded(): boolean {
  return cachedExtractor !== null;
}

/** Dispose the cached ONNX embedder to reclaim native memory when idle or exiting. */
export async function disposeLocalEmbedder(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const ext = cachedExtractor;
  cachedExtractor = null;
  loadingPromise = null;
  if (ext && typeof ext.dispose === 'function') {
    try {
      await ext.dispose();
    } catch {
      // best-effort native release
    }
  }
}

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
    import.meta.resolve(ORT_MODULE);
  } catch {
    return {
      available: false,
      reason: `optional package ${ORT_MODULE} is not installed (run: npm install ${ORT_MODULE})`,
    };
  }
  return { available: true, reason: null };
}

export function describeEmbedderStatus(status = getEmbedderStatus()): string {
  return status.available ? 'semantic search on' : `semantic search off: ${status.reason}`;
}

export async function getLocalEmbedder(modelName = DEFAULT_EMBED_MODEL): Promise<FeatureExtractor | null> {
  if (process.env.T3MEMORY_DISABLE_EMBEDDINGS === '1') return null;
  if (cachedExtractor) {
    touchIdleTimer();
    return cachedExtractor;
  }
  if (loadFailedReason) return null;

  if (!loadingPromise) {
    loadingPromise = (async () => {
      const ort = await loadOrtModule();
      const { tokenizerPath, modelPath } = await ensureOnnxModelFiles(modelName, getModelsCacheDir());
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
      const outputName = session.outputNames[0] ?? 'last_hidden_state';

      const ext: FeatureExtractor = Object.assign(
        async (input: string | string[]) => {
          const text = Array.isArray(input) ? input[0] ?? '' : input;
          const batch = tokenizer.encodeSingle(text, 512);
          const feeds: Record<string, unknown> = {
            input_ids: new ort.Tensor('int64', batch.inputIds, [1, batch.seqLen]),
            attention_mask: new ort.Tensor('int64', batch.attentionMask, [1, batch.seqLen]),
          };
          if (needsTypeIds) {
            feeds.token_type_ids = new ort.Tensor('int64', batch.tokenTypeIds, [1, batch.seqLen]);
          }
          const res = await session.run(feeds);
          const tensor = res[outputName];
          const hidden = tensor.data as Float32Array;
          const dim = Number(tensor.dims[tensor.dims.length - 1] ?? 384);
          const vec = meanPoolAndNormalize(hidden, batch.attentionMask, batch.seqLen, dim);
          return { data: vec, dims: [1, dim] };
        },
        {
          dispose: async () => {
            await session.release();
          },
        },
      );
      cachedExtractor = ext;
      touchIdleTimer();
      return ext;
    })().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      loadFailedReason = msg.startsWith('optional package') ? msg : `embedding model failed to load: ${msg}`;
      loadingPromise = null;
      return null as unknown as FeatureExtractor;
    });
  }

  const ext = await loadingPromise;
  if (ext !== null) touchIdleTimer();
  return ext || null;
}

export async function embedQueryInProcess(
  query: string,
  modelName = DEFAULT_EMBED_MODEL,
): Promise<Float32Array | null> {
  const ext = await getLocalEmbedder(modelName);
  if (!ext) return null;
  const text = modelName.toLowerCase().includes('bge') ? `${BGE_QUERY_PREFIX}${query}` : query;
  const out = await ext(text, { pooling: 'mean', normalize: true });
  return new Float32Array(out.data);
}

export async function embedDocumentInProcess(
  text: string,
  modelName = DEFAULT_EMBED_MODEL,
): Promise<Float32Array | null> {
  const ext = await getLocalEmbedder(modelName);
  if (!ext) return null;
  const out = await ext(truncate(text, 1600), { pooling: 'mean', normalize: true });
  return new Float32Array(out.data);
}

export async function embedQuery(query: string, modelName = DEFAULT_EMBED_MODEL): Promise<Float32Array | null> {
  if (process.env.T3MEMORY_DISABLE_EMBEDDINGS === '1') return null;
  if (process.env.T3MEMORY_IS_EMBED_DAEMON !== '1' && process.env.T3MEMORY_DISABLE_EMBED_DAEMON !== '1') {
    const viaDaemon = await embedViaDaemon(query, 'query', modelName);
    if (viaDaemon) return viaDaemon;
    if (process.env.T3MEMORY_MCP_SERVER === '1' && (await maybeEnsureSharedDaemon())) {
      const retry = await embedViaDaemon(query, 'query', modelName);
      if (retry) return retry;
    }
  }
  return embedQueryInProcess(query, modelName);
}

export async function embedDocument(text: string, modelName = DEFAULT_EMBED_MODEL): Promise<Float32Array | null> {
  if (process.env.T3MEMORY_DISABLE_EMBEDDINGS === '1') return null;
  if (process.env.T3MEMORY_IS_EMBED_DAEMON !== '1' && process.env.T3MEMORY_DISABLE_EMBED_DAEMON !== '1') {
    const viaDaemon = await embedViaDaemon(text, 'document', modelName);
    if (viaDaemon) return viaDaemon;
    if (process.env.T3MEMORY_MCP_SERVER === '1' && (await maybeEnsureSharedDaemon())) {
      const retry = await embedViaDaemon(text, 'document', modelName);
      if (retry) return retry;
    }
  }
  return embedDocumentInProcess(text, modelName);
}

// Both indexing builders already cap their output at 1600 characters. The
// document endpoint preserves these inputs without the query prefix.
export async function embedBackgroundDocument(text: string, model: string): Promise<Float32Array | null> {
  if (model === DEFAULT_EMBED_MODEL && text.length <= 1600) return embedDocument(text, model);
  const ext = await getLocalEmbedder(model);
  if (!ext) return null;
  return (await ext(text, { pooling: 'mean', normalize: true })).data;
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

/** Threads longer than this many dialogue messages also get per-window chunk vectors. */
export const CHUNK_MIN_MESSAGES = 25;
const CHUNK_TARGET_MESSAGES = 6;
const MAX_CHUNKS_PER_CONVERSATION = 200;

export interface ConversationChunk {
  startOrdinal: number;
  endOrdinal: number;
  text: string;
}

/**
 * Split a long conversation into consecutive dialogue windows. Window size grows for mega-threads
 * so no conversation produces more than MAX_CHUNKS_PER_CONVERSATION vectors.
 */
export function buildConversationChunks(
  dialogue: Array<{ ordinal: number; role: string; content: string }>,
): ConversationChunk[] {
  if (dialogue.length <= CHUNK_MIN_MESSAGES) return [];
  const size = Math.max(CHUNK_TARGET_MESSAGES, Math.ceil(dialogue.length / MAX_CHUNKS_PER_CONVERSATION));
  const perMsg = Math.max(120, Math.floor(1500 / size));
  const chunks: ConversationChunk[] = [];
  for (let i = 0; i < dialogue.length; i += size) {
    const win = dialogue.slice(i, i + size);
    const text = win
      .map((m) => `${m.role === 'user' ? 'U' : 'A'}: ${truncate(m.content.replace(/\s+/g, ' '), perMsg)}`)
      .join('\n');
    chunks.push({ startOrdinal: win[0].ordinal, endOrdinal: win[win.length - 1].ordinal, text: truncate(text, 1600) });
  }
  return chunks;
}

/** Semantic fallback for read({focus}): start ordinal of the best-matching window, if any. */
export async function findSemanticFocusOrdinal(
  db: T3MemoryDatabase,
  conversationId: string,
  focus: string,
): Promise<number | null> {
  if (!getEmbedderStatus().available) return null;
  const conv = db.getConversation(conversationId);
  if (!conv) return null;
  const q = await embedQuery(focus);
  if (!q) return null;
  const best = db.bestChunkMatches(q, conv.id).get(conv.id);
  return best && best.sim >= 0.45 ? best.startOrdinal : null;
}

export function hashEmbedText(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

export interface EmbedSyncReport {
  model: string;
  totalEligible: number;
  embedded: number;
  skipped: number;
  /** Chunk vectors (re)computed for long threads in this pass. */
  chunksEmbedded: number;
  durationMs: number;
  error?: string;
}

/**
 * Incrementally compute and persist local ONNX embeddings for all readable canonical conversations.
 * Unchanged conversations are skipped via text_hash.
 */
export async function syncConversationEmbeddings(
  db: T3MemoryDatabase,
  opts?: { force?: boolean; model?: string; lease?: string },
): Promise<EmbedSyncReport> {
  const started = Date.now();
  const model = opts?.model ?? DEFAULT_EMBED_MODEL;
  const totalEligible = db.countEmbeddingCandidates();
  let embedded = 0;
  let chunksEmbedded = 0;
  const report = (error?: string): EmbedSyncReport => ({
    model, totalEligible, embedded, skipped: Math.max(0, totalEligible - embedded), chunksEmbedded,
    durationMs: Date.now() - started, ...(error ? { error } : {}),
  });
  if (!opts?.lease && !opts?.force && !db.hasPendingEmbeddings(model)) return report();
  const owner = opts?.lease ?? db.acquireEmbeddingLease();
  if (!owner) return report('Another embedding pass is running');
  let lostLease = false;
  const heartbeat = setInterval(() => {
    try {
      db.renewEmbeddingLease(owner);
    } catch {
      lostLease = true;
    }
  }, 20_000);
  heartbeat.unref();
  const infer = async (text: string) => {
    if (lostLease) throw new Error('Embedding lease lost');
    if (process.env.T3MEMORY_EMBED_WORKER === '1') return embedBackgroundDocument(text, model);
    const ext = await getLocalEmbedder(model);
    if (!ext) return null;
    const out = await ext(text, { pooling: 'mean', normalize: true });
    return new Float32Array(out.data);
  };
  const disabled = () => report(loadFailedReason || 'Local embedder disabled or unavailable');
  try {
    db.prepareEmbeddingQueue(owner, model, !!opts?.force);
    while (true) {
      if (lostLease) throw new Error('Embedding lease lost');
      const jobs = db.nextEmbeddingBatch(owner, model);
      if (!jobs.length) return report();
      const unchanged: Array<[string, string]> = [];
      for (const job of jobs) {
        const conv = db.getConversation(job.id);
        if (!conv) continue; // Forget cascades to the queue.
        const text = buildConversationEmbedText(db, conv);
        const hash = hashEmbedText(text);
        const changed = opts?.force || job.hash !== hash;
        const vector = changed ? await infer(text) : null;
        if (changed && !vector) return disabled();

        let saved: Array<{ startOrdinal: number; endOrdinal: number; textHash: string; vector: Float32Array }> | undefined;
        let computed = 0;
        if (conv.messageCount > CHUNK_MIN_MESSAGES) {
          const chunks = buildConversationChunks(db.getDialogue(conv.id));
          const hashes = chunks.map((c) => hashEmbedText(c.text));
          const prev = db.getChunkHashes(conv.id, model);
          if (opts?.force || prev.length !== hashes.length || prev.some((h, i) => h !== hashes[i])) {
            const reuse = new Map(prev.map((h, i) => [h, i]));
            const prevVecs = reuse.size > 0 && !opts?.force ? db.getChunkVectors(conv.id) : [];
            saved = [];
            for (let i = 0; i < chunks.length; i++) {
              const idx = reuse.get(hashes[i]);
              let vec = idx !== undefined ? prevVecs[idx] : undefined;
              if (!vec) {
                const out = await infer(chunks[i].text);
                if (!out) return disabled();
                vec = out;
                computed++;
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
              saved.push({ startOrdinal: chunks[i].startOrdinal, endOrdinal: chunks[i].endOrdinal, textHash: hashes[i], vector: vec });
            }
          }
        }
        if (!vector && !saved) {
          unchanged.push([job.id, job.revision]);
          continue;
        }
        // All input writes change the revision. Never publish a stale inference result.
        if (db.commitEmbeddingJob(owner, job.id, job.revision, () => {
          if (vector) db.saveEmbedding(conv.id, model, hash, vector);
          if (saved) db.saveChunkEmbeddings(conv.id, model, saved);
        })) {
          if (vector) embedded++;
          chunksEmbedded += computed;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (unchanged.length) {
        db.acknowledgeUnchanged(owner, unchanged);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
  } finally {
    clearInterval(heartbeat);
    db.releaseEmbeddingLease(owner);
  }
}

export interface QuantizedVector {
  scale: number;
  data: Int8Array;
}

const INT8_HEADER_BYTES = 4;
const INT8_MAGIC_DIM_MAX = 4096;

/**
 * Symmetric per-vector Int8 quantization: 4-byte Float32 scale + N Int8 components.
 * Shrinks 384-dim vectors from 1,536 B -> 388 B (3.96x smaller) with <0.002 cosine error.
 */
export function quantizeVectorInt8(vec: Float32Array): Uint8Array {
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i++) {
    const a = Math.abs(vec[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const invScale = maxAbs > 0 ? 127 / maxAbs : 0;
  const out = new Uint8Array(INT8_HEADER_BYTES + vec.length);
  new DataView(out.buffer, out.byteOffset, INT8_HEADER_BYTES).setFloat32(0, scale, true);
  const dst = new Int8Array(out.buffer, out.byteOffset + INT8_HEADER_BYTES, vec.length);
  for (let i = 0; i < vec.length; i++) {
    const q = Math.round(vec[i] * invScale);
    dst[i] = q > 127 ? 127 : q < -127 ? -127 : q;
  }
  return out;
}

/** True when a SQLite BLOB is already encoded as Int8 (4-byte scale + dim bytes). */
export function isInt8VectorBlob(blob: Uint8Array, expectedDim?: number): boolean {
  if (expectedDim !== undefined) {
    return blob.byteLength === expectedDim + INT8_HEADER_BYTES;
  }
  // Legacy Float32 blobs are multiples of 4 with typical dim >= 64 (>= 256 bytes); 384-dim Int8 is 388 bytes (not 1536).
  // Specifically, for any standard transformer dim (128, 256, 384, 512, 768, 1024, 1536), dim+4 is divisible by 4,
  // while dim*4 is 4x larger. Use 4-byte magic check via scale sanity when expectedDim is omitted:
  // A normalized unit vector has maxAbs <= 1.0, so scale = maxAbs / 127 <= 0.0085.
  if (blob.byteLength < 68 || blob.byteLength > INT8_MAGIC_DIM_MAX + INT8_HEADER_BYTES) return false;
  const view = new DataView(blob.buffer, blob.byteOffset, INT8_HEADER_BYTES);
  const scale = view.getFloat32(0, true);
  return Number.isFinite(scale) && scale > 0 && scale <= 0.02 && blob.byteLength !== 384 * 4 && blob.byteLength !== 768 * 4;
}

/** Decode either a quantized Int8 blob or a legacy Float32 blob into an in-memory QuantizedVector. */
export function decodeVectorToQuantized(blob: Uint8Array, expectedDim?: number): QuantizedVector {
  if (isInt8VectorBlob(blob, expectedDim)) {
    const scale = new DataView(blob.buffer, blob.byteOffset, INT8_HEADER_BYTES).getFloat32(0, true);
    const dim = blob.byteLength - INT8_HEADER_BYTES;
    const data = new Int8Array(dim);
    data.set(new Int8Array(blob.buffer, blob.byteOffset + INT8_HEADER_BYTES, dim));
    return { scale, data };
  }
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  const f32 = new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
  const qBytes = quantizeVectorInt8(f32);
  const scale = new DataView(qBytes.buffer, 0, INT8_HEADER_BYTES).getFloat32(0, true);
  return { scale, data: new Int8Array(qBytes.buffer, INT8_HEADER_BYTES, f32.length) };
}

/** Decode either Int8 or legacy Float32 blob back into a Float32Array. */
export function decodeVectorToFloat32(blob: Uint8Array, expectedDim?: number): Float32Array {
  if (isInt8VectorBlob(blob, expectedDim)) {
    const q = decodeVectorToQuantized(blob, expectedDim);
    const out = new Float32Array(q.data.length);
    for (let i = 0; i < q.data.length; i++) out[i] = q.data[i] * q.scale;
    return out;
  }
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

export function dotProductQuantized(query: Float32Array, q: QuantizedVector): number {
  const n = Math.min(query.length, q.data.length);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += query[i] * q.data[i];
  }
  return sum * q.scale;
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}
