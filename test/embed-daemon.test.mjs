import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  disposeLocalEmbedder,
  embedQuery,
  embedViaDaemon,
  getEmbedderStatus,
  isEmbedderLoaded,
  readEmbedDaemonInfo,
  startEmbedDaemon,
  stopRunningEmbedDaemon,
} from '../dist/lib.mjs';
import { cleanupTempDir, makeTempDir } from './helpers.mjs';

const MODELS_DIR = process.env.T3MEMORY_MODELS_DIR || path.join(os.homedir(), '.t3memory', 'models');
const BIN = path.resolve('dist/bin.mjs');

test('shared local embed daemon authenticates requests and serves embeddings over loopback', async (t) => {
  if (process.env.T3MEMORY_DISABLE_EMBEDDINGS === '1' || !getEmbedderStatus().available) {
    t.skip('local embedder unavailable');
    return;
  }
  const tmp = makeTempDir();
  const prevHome = process.env.T3MEMORY_HOME;
  const prevModels = process.env.T3MEMORY_MODELS_DIR;
  process.env.T3MEMORY_HOME = tmp;
  process.env.T3MEMORY_MODELS_DIR = MODELS_DIR;

  const daemon = await startEmbedDaemon({ idleMs: 30_000 });
  try {
    // Unauthorized request must be rejected with 401
    const unauth = await fetch(`http://127.0.0.1:${daemon.info.port}/health`);
    assert.equal(unauth.status, 401);

    // Authorized health check passes
    const health = await fetch(`http://127.0.0.1:${daemon.info.port}/health`, {
      headers: { Authorization: `Bearer ${daemon.info.token}` },
    });
    assert.equal(health.status, 200);

    // embedViaDaemon returns a 384-dim unit vector
    const vec = await embedViaDaemon('kubernetes ingress controller', 'query');
    assert.ok(vec instanceof Float32Array);
    assert.equal(vec.length, 384);

    // Shutdown via helper stops the daemon cleanly
    const stopped = await stopRunningEmbedDaemon();
    assert.equal(stopped, true);
    await daemon.closed;
    await disposeLocalEmbedder();
    assert.equal(isEmbedderLoaded(), false);
  } finally {
    await daemon.close();
    if (prevHome === undefined) delete process.env.T3MEMORY_HOME;
    else process.env.T3MEMORY_HOME = prevHome;
    if (prevModels === undefined) delete process.env.T3MEMORY_MODELS_DIR;
    else process.env.T3MEMORY_MODELS_DIR = prevModels;
    cleanupTempDir(tmp);
  }
});

test('embedQuery offloads to external embed-daemon without loading ONNX in the client process', async (t) => {
  if (process.env.T3MEMORY_DISABLE_EMBEDDINGS === '1' || !getEmbedderStatus().available) {
    t.skip('local embedder unavailable');
    return;
  }
  const tmp = makeTempDir();
  const prevHome = process.env.T3MEMORY_HOME;
  const prevModels = process.env.T3MEMORY_MODELS_DIR;
  process.env.T3MEMORY_HOME = tmp;
  process.env.T3MEMORY_MODELS_DIR = MODELS_DIR;

  await disposeLocalEmbedder();
  assert.equal(isEmbedderLoaded(), false);

  const child = spawn(process.execPath, [BIN, 'embed-daemon', '--idle-ms', '20000'], {
    env: { ...process.env, T3MEMORY_HOME: tmp, T3MEMORY_MODELS_DIR: MODELS_DIR, T3MEMORY_QUIET: '1' },
    stdio: 'ignore',
    windowsHide: true,
  });

  try {
    // Wait up to 4s for child daemon to write embed-daemon.json
    let info = null;
    for (let i = 0; i < 80; i++) {
      info = readEmbedDaemonInfo();
      if (info) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(info, 'daemon should publish embed-daemon.json');

    const vec = await embedQuery('postgres connection pooling');
    assert.ok(vec instanceof Float32Array);
    assert.equal(vec.length, 384);
    assert.equal(isEmbedderLoaded(), false, 'client process must NOT load ONNX when daemon serves embeddings');

    const stopped = await stopRunningEmbedDaemon();
    assert.equal(stopped, true);
    await new Promise((resolve) => {
      if (child.exitCode !== null) resolve();
      else {
        child.once('exit', () => resolve());
        setTimeout(() => resolve(), 3000);
      }
    });
    assert.equal(fs.existsSync(path.join(tmp, 'embed-daemon.json')), false, 'info file should be cleaned up on exit');
  } finally {
    try {
      child.kill();
    } catch {
      // ignore
    }
    if (prevHome === undefined) delete process.env.T3MEMORY_HOME;
    else process.env.T3MEMORY_HOME = prevHome;
    if (prevModels === undefined) delete process.env.T3MEMORY_MODELS_DIR;
    else process.env.T3MEMORY_MODELS_DIR = prevModels;
    cleanupTempDir(tmp);
  }
});
