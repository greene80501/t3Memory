import { parentPort, workerData } from 'node:worker_threads';
import { T3MemoryDatabase } from '../db/database.js';
import { disposeLocalEmbedder, syncConversationEmbeddings } from './embeddings.js';

async function run(): Promise<void> {
  const { dbPath, force } = (workerData ?? {}) as { dbPath?: string; force?: boolean };
  const db = new T3MemoryDatabase(dbPath);
  try {
    const rep = await syncConversationEmbeddings(db, { force });
    parentPort?.postMessage({ ok: true, report: rep });
  } finally {
    db.close();
    await disposeLocalEmbedder();
  }
}

run().catch((err) => {
  parentPort?.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
});
