import { createHash } from 'node:crypto';

type Pending = Promise<Float32Array | null>;

/** Share identical model inputs, never search results. Keys retain no query text. */
export class QueryVectorCache {
  private readonly entries = new Map<string, Pending>();

  get(query: string, model: string, run: () => Pending): Pending {
    if (process.env.T3MEMORY_DISABLE_EMBEDDINGS === '1') return Promise.resolve(null);
    if (query.length > 512) return run();
    const key = createHash('sha256').update(JSON.stringify([model, query])).digest('hex');
    const prior = this.entries.get(key);
    if (prior) return prior;
    if (this.entries.size >= 16) this.entries.delete(this.entries.keys().next().value!);
    const pending = run();
    this.entries.set(key, pending);
    const discard = () => {
      if (this.entries.get(key) === pending) this.entries.delete(key);
    };
    pending.then(v => { if (!v) discard(); }, discard);
    return pending;
  }
}
