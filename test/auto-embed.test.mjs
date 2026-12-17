import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { disposeLocalEmbedder, embedQuery, getEmbedderStatus, isEmbedderLoaded, T3MemoryDatabase, T3MemoryEngine } from '../dist/lib.mjs';
import { cleanupTempDir, makeTempDir } from './helpers.mjs';

// Share the real model cache so tests never re-download the ONNX model into temp dirs.
const MODELS_DIR = process.env.T3MEMORY_MODELS_DIR || path.join(os.homedir(), '.t3memory', 'models');
const ENV_KEYS = ['T3MEMORY_MODELS_DIR', 'T3MEMORY_HOME', 'HOME', 'USERPROFILE', 'CODEX_HOME', 'T3CODE_HOME', 'T3MEMORY_DISABLE_EMBEDDINGS'];

function withHermeticProcessEnv(tmp, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    T3MEMORY_MODELS_DIR: MODELS_DIR,
    T3MEMORY_HOME: tmp,
    HOME: tmp,
    USERPROFILE: tmp,
    CODEX_HOME: path.join(tmp, '.codex'),
    T3CODE_HOME: path.join(tmp, '.t3'),
  });
  return Promise.resolve(fn()).finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function writeNotes(tmp) {
  const notes = path.join(tmp, 'notes');
  fs.mkdirSync(notes, { recursive: true });
  fs.writeFileSync(path.join(notes, 'a.md'), '# Grafana alerting setup\nConfigured Prometheus alert rules.');
  fs.writeFileSync(path.join(notes, 'b.md'), '# Rust borrow checker notes\nLifetimes and ownership.');
  fs.writeFileSync(
    path.join(tmp, 'config.json'),
    JSON.stringify({ extraSources: [{ id: 'md-notes', kind: 'markdown-dir', path: notes, label: 'notes' }] }),
  );
  return notes;
}

test('autoEmbed:false or unavailable embedder makes scheduleEmbeddings a no-op', async () => {
  const tmp = makeTempDir();
  try {
    await withHermeticProcessEnv(tmp, async () => {
      fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ autoEmbed: false }));
      const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
      const engine = new T3MemoryEngine(db);
      assert.equal(await engine.scheduleEmbeddings(), null);
      fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({}));
      process.env.T3MEMORY_DISABLE_EMBEDDINGS = '1';
      assert.equal(await engine.scheduleEmbeddings(), null);
      db.close();
    });
  } finally {
    cleanupTempDir(tmp);
  }
});

test('MCP-style auto-sync embeds newly imported chats in the background', { timeout: 180_000 }, async (t) => {
  if (process.env.T3MEMORY_DISABLE_EMBEDDINGS === '1' || !getEmbedderStatus().available) {
    t.skip('local embedder unavailable');
    return;
  }
  const tmp = makeTempDir();
  try {
    await withHermeticProcessEnv(tmp, async () => {
      const notes = writeNotes(tmp);
      const db = new T3MemoryDatabase(path.join(tmp, 'memory.sqlite'));
      const engine = new T3MemoryEngine(db);
      engine.ensureFresh(true);
      await engine.whenIdle();
      assert.equal(db.getStats().withBody, 2);
      assert.equal(db.getEmbeddingCount(), 2, 'both new chats embedded without a manual embed call');
      assert.equal(isEmbedderLoaded(), false, 'background worker kept ONNX out of the main MCP thread');

      // A newly added chat gets embedded on the next sync; unchanged ones are skipped by hash.
      fs.writeFileSync(path.join(notes, 'c.md'), '# Terraform state locking\nDynamoDB lock table.');
      const rep = engine.syncAll({ force: false });
      engine.afterSync(rep);
      await engine.whenIdle();
      assert.equal(db.getEmbeddingCount(), 3);
      assert.equal(engine.lastAutoEmbed.embedded, 1);
      assert.equal(engine.lastAutoEmbed.skipped, 2);

      // Verify explicit dispose / idle unload clears the in-process ONNX cache cleanly.
      process.env.T3MEMORY_EMBEDDER_IDLE_MS = '120';
      await embedQuery('grafana alerting');
      assert.equal(isEmbedderLoaded(), true);
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(isEmbedderLoaded(), false, 'idle timer unloaded ONNX embedder');
      delete process.env.T3MEMORY_EMBEDDER_IDLE_MS;
      await disposeLocalEmbedder();

      // CLI-style engines never queue background work.
      const cliEngine = new T3MemoryEngine(db, { backgroundEmbed: false });
      cliEngine.afterSync(rep);
      assert.equal(cliEngine['embedRun'], null);
      db.close();
    });
  } finally {
    cleanupTempDir(tmp);
  }
});
