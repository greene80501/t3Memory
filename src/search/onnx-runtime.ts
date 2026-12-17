import fs from 'node:fs';
import path from 'node:path';

export const ORT_MODULE = 'onnxruntime-node';

export interface OrtTensorLike {
  data: Float32Array | BigInt64Array;
  dims: readonly number[];
}

export interface OrtSessionLike {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensorLike>>;
  release(): Promise<void>;
}

export interface OrtModuleLike {
  InferenceSession: {
    create(modelPath: string, options?: Record<string, unknown>): Promise<OrtSessionLike>;
  };
  Tensor: new (type: string, data: BigInt64Array | Float32Array, dims: readonly number[]) => unknown;
}

export async function loadOrtModule(): Promise<OrtModuleLike> {
  try {
    const mod = (await import(ORT_MODULE)) as unknown as { default?: OrtModuleLike } & Partial<OrtModuleLike>;
    const ort = mod.InferenceSession ? (mod as OrtModuleLike) : mod.default;
    if (!ort?.InferenceSession || !ort?.Tensor) {
      throw new Error(`${ORT_MODULE} did not expose InferenceSession/Tensor`);
    }
    return ort;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error(`optional package ${ORT_MODULE} is not installed (run: npm install ${ORT_MODULE})`);
    }
    throw err;
  }
}

async function downloadFileAtomically(url: string, destPath: string): Promise<void> {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, bytes);
  fs.renameSync(tmpPath, destPath);
}

/**
 * Ensure `tokenizer.json` and `onnx/model_quantized.onnx` exist in `<cacheDir>/<modelName>/`,
 * reusing any already-cached HuggingFace files or downloading them once via built-in `fetch`.
 */
export async function ensureOnnxModelFiles(
  modelName: string,
  cacheDir: string,
): Promise<{ tokenizerPath: string; modelPath: string }> {
  const modelDir = path.join(cacheDir, ...modelName.split('/'));
  const tokenizerPath = path.join(modelDir, 'tokenizer.json');
  const modelPath = path.join(modelDir, 'onnx', 'model_quantized.onnx');
  const baseUrl = (process.env.HF_ENDPOINT?.trim() || 'https://huggingface.co').replace(/\/+$/, '');

  if (!fs.existsSync(tokenizerPath)) {
    await downloadFileAtomically(`${baseUrl}/${modelName}/resolve/main/tokenizer.json`, tokenizerPath);
  }
  if (!fs.existsSync(modelPath)) {
    await downloadFileAtomically(`${baseUrl}/${modelName}/resolve/main/onnx/model_quantized.onnx`, modelPath);
  }
  return { tokenizerPath, modelPath };
}

/** Mean-pool `[1, seqLen, dim]` hidden states over attentionMask===1 and L2-normalize to a unit vector. */
export function meanPoolAndNormalize(
  hidden: Float32Array,
  attentionMask: BigInt64Array,
  seqLen: number,
  dim: number,
): Float32Array {
  const out = new Float32Array(dim);
  let active = 0;
  for (let t = 0; t < seqLen; t++) {
    if (attentionMask[t] === 0n) continue;
    active++;
    const off = t * dim;
    for (let d = 0; d < dim; d++) {
      out[d] += hidden[off + d];
    }
  }
  if (active > 0) {
    const inv = 1 / active;
    for (let d = 0; d < dim; d++) out[d] *= inv;
  }
  let normSq = 0;
  for (let d = 0; d < dim; d++) normSq += out[d] * out[d];
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    const invNorm = 1 / norm;
    for (let d = 0; d < dim; d++) out[d] *= invNorm;
  }
  return out;
}
