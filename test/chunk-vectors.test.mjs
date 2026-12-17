import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildConversationChunks,
  decodeVectorToQuantized,
  dotProduct,
  dotProductQuantized,
  getEmbedderStatus,
  quantizeVectorInt8,
  T3MemoryDatabase,
  T3MemoryEngine,
} from '../dist/lib.mjs';
import { cleanupTempDir, makeConv, makeTempDir } from './helpers.mjs';

test('buildConversationChunks windows long threads and caps mega-threads at 200 chunks', () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ ordinal: i, role: i % 2 ? 'assistant' : 'user', content: `m${i}` }));
  assert.equal(buildConversationChunks(mk(25)).length, 0, 'short threads get no chunks');
  const c = buildConversationChunks(mk(60));
  assert.equal(c.length, 10);
  assert.deepEqual([c[0].startOrdinal, c[0].endOrdinal, c[9].endOrdinal], [0, 5, 59]);
  const mega = buildConversationChunks(mk(5888));
  assert.ok(mega.length <= 200, `mega produced ${mega.length}`);
  assert.equal(mega[mega.length - 1].endOrdinal, 5887, 'covers the whole thread');
});

test('chunk vectors find a topic buried mid-thread for search and read(focus)', { timeout: 180_000 }, async (t) => {
  if (process.env.T3MEMORY_DISABLE_EMBEDDINGS === '1' || !getEmbedderStatus().available) {
    t.skip('local embedder unavailable');
    return;
  }
  const prevModels = process.env.T3MEMORY_MODELS_DIR;
  process.env.T3MEMORY_MODELS_DIR = prevModels || path.join(os.homedir(), '.t3memory', 'models');
  const tmp = makeTempDir();
  try {
    const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
    const now = Date.now();
    const messages = [];
    for (let i = 0; i < 120; i++) {
      let content = `Backend rewrite step ${i}: arena allocator tuning and epoll event loop refactor.`;
      if (i >= 70 && i <= 73) {
        content =
          i % 2 === 0
            ? 'Set up certbot so the TLS certificates for nginx get renewed by a cron job every night.'
            : 'Done: certbot renew runs nightly via cron and nginx reloads with the new TLS certificates.';
      }
      messages.push({ ordinal: i, role: i % 2 ? 'assistant' : 'user', content, createdAt: now - (120 - i) * 1000 });
    }
    db.upsertConversations([
      makeConv('claude-code', 'mega', { title: 'Backend rewrite session', summary: 'Allocator and event loop work.', messages }),
      makeConv('codex', 'd1', { title: 'React table pagination bug' }),
      makeConv('codex', 'd2', { title: 'Python pandas groupby performance' }),
    ]);
    const engine = new T3MemoryEngine(db, { backgroundEmbed: false });
    const rep = await engine.syncEmbeddings();
    assert.equal(rep.chunksEmbedded, 20);
    assert.equal(db.getChunkCount(), 20);

    const query = 'automatically refreshing https security credentials';
    assert.equal(db.findBestOrdinalInConversation('claude-code:mega', query), null, 'no lexical overlap by design');
    const hits = await engine.searchHybrid({ query, limit: 3 });
    assert.equal(hits[0]?.conversation.id, 'claude-code:mega');
    assert.match(hits[0].snippets[0]?.snippet ?? '', /^~ .*certbot/);

    const ord = await engine.resolveFocusOrdinal('claude-code:mega', query);
    assert.ok(ord >= 66 && ord <= 73, `focus landed at ${ord}`);

    // Appending to the thread re-embeds only the changed tail window.
    db.upsertConversations([
      makeConv('claude-code', 'mega', {
        title: 'Backend rewrite session',
        summary: 'Allocator and event loop work.',
        messages: [...messages, { ordinal: 120, role: 'user', content: 'One more allocator tweak.', createdAt: now }],
      }),
    ]);
    const rep2 = await engine.syncEmbeddings();
    assert.equal(rep2.chunksEmbedded, 1);
    db.close();
  } finally {
    if (prevModels === undefined) delete process.env.T3MEMORY_MODELS_DIR;
    else process.env.T3MEMORY_MODELS_DIR = prevModels;
    cleanupTempDir(tmp);
  }
});

test('Int8 vector quantization is ~4x smaller and preserves cosine similarity within 0.005', () => {
  const mkUnit = (seed) => {
    const v = new Float32Array(384);
    let norm = 0;
    for (let i = 0; i < 384; i++) {
      v[i] = Math.sin((i + 1) * seed) * Math.cos((i + 3) * (seed * 0.7));
      norm += v[i] * v[i];
    }
    norm = Math.sqrt(norm);
    for (let i = 0; i < 384; i++) v[i] /= norm;
    return v;
  };
  const a = mkUnit(1.3);
  const b = mkUnit(1.4);
  const exact = dotProduct(a, b);
  const blob = quantizeVectorInt8(b);
  assert.equal(blob.byteLength, 388, '384-dim Int8 vector + 4-byte scale = 388 bytes (vs 1536 bytes Float32)');
  const approx = dotProductQuantized(a, decodeVectorToQuantized(blob, 384));
  assert.ok(Math.abs(exact - approx) < 0.005, `diff too large: ${Math.abs(exact - approx)}`);
});
