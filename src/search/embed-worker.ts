import { T3MemoryEngine } from '../sync/engine.js';
import { parentPort, workerData } from 'node:worker_threads';
import { T3MemoryDatabase } from '../db/database.js';
import { disposeLocalEmbedder, syncConversationEmbeddings } from './embeddings.js';

async function run(): Promise<void> {
  process.env.T3MEMORY_EMBED_WORKER = '1';
  const { dbPath, force, lease } = (workerData ?? {}) as { dbPath?: string; force?: boolean; lease?: string };
  const db = new T3MemoryDatabase(dbPath);
  try {
    const rep = workerData.scan
      ? new T3MemoryEngine(db, { backgroundEmbed: false }).syncAllTracked()
      : await syncConversationEmbeddings(db, { force, lease });
    parentPort?.postMessage({ ok: true, report: rep });
  } finally {
    db.close();
    await disposeLocalEmbedder();
  }
}

run().catch((err) => {
  parentPort?.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
});
