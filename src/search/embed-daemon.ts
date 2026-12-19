import { QueryVectorCache } from './query-cache.js';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { ensureDataDir, getDataDir } from '../shared/config.js';
import {
  DEFAULT_EMBED_MODEL,
  disposeLocalEmbedder,
  embedDocumentInProcess,
  embedQueryInProcess,
} from './embeddings.js';

export interface EmbedDaemonInfo {
  pid: number;
  port: number;
  token: string;
  startedAt: number;
}

export interface EmbedDaemonHandle {
  info: EmbedDaemonInfo;
  close: () => Promise<void>;
  closed: Promise<void>;
}

const DEFAULT_DAEMON_IDLE_MS = 10 * 60_000;

export function getEmbedDaemonInfoPath(): string {
  return path.join(getDataDir(), 'embed-daemon.json');
}

export function readEmbedDaemonInfo(): EmbedDaemonInfo | null {
  const p = getEmbedDaemonInfoPath();
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<EmbedDaemonInfo>;
    if (typeof parsed.port === 'number' && typeof parsed.token === 'string' && typeof parsed.pid === 'number') {
      return parsed as EmbedDaemonInfo;
    }
  } catch {
    // ignore corrupt/stale file
  }
  return null;
}

function removeInfoIfOwned(token: string): void {
  const cur = readEmbedDaemonInfo();
  if (cur && cur.token === token) {
    try {
      fs.unlinkSync(getEmbedDaemonInfoPath());
    } catch {
      // ignore
    }
  }
}

/**
 * Start a loopback-only, token-authenticated local embedding daemon so multiple concurrent
 * `t3memory mcp` processes share a single ONNX runtime (~150 MB) instead of loading N copies.
 */
export async function startEmbedDaemon(opts?: {
  idleMs?: number;
  writeInfoFile?: boolean;
}): Promise<EmbedDaemonHandle> {
  const idleMs = opts?.idleMs ?? DEFAULT_DAEMON_IDLE_MS;
  const writeInfo = opts?.writeInfoFile !== false;
  const token = crypto.randomBytes(24).toString('hex');

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((r) => {
    resolveClosed = r;
  });

  // A single inference at a time bounds CPU use. Allow interactive queries
  // to run before the next document, without preempting an active request.
  const vectors = new QueryVectorCache();
  const queries: Array<() => void> = [];
  const documents: Array<() => void> = [];
  let busy = false;
  const infer = async (text: string, model: string, document: boolean) => {
    if (busy) await new Promise<void>((resolve) => (document ? documents : queries).push(resolve));
    busy = true;
    try {
      return await (document ? embedDocumentInProcess(text, model) : embedQueryInProcess(text, model));
    } finally {
      const next = queries.shift() ?? documents.shift();
      if (next) next();
      else busy = false;
    }
  };

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    resetIdle();

    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid, model: DEFAULT_EMBED_MODEL }));
      return;
    }

    if (req.method === 'POST' && req.url === '/shutdown') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      void close();
      return;
    }

    if (req.method === 'POST' && req.url === '/embed') {
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          text?: string;
          mode?: 'query' | 'document';
          model?: string;
        };
        const text = typeof body.text === 'string' ? body.text : '';
        const model = typeof body.model === 'string' ? body.model : DEFAULT_EMBED_MODEL;
        const vec = body.mode === 'document'
          ? await infer(text, model, true)
          : await vectors.get(text, model, () => infer(text, model, false));
        if (!vec) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'embedder unavailable' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ vector: Array.from(vec) }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (writeInfo) removeInfoIfOwned(token);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await disposeLocalEmbedder();
    resolveClosed();
  };

  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleMs > 0) {
      idleTimer = setTimeout(() => {
        void close();
      }, idleMs);
      idleTimer.unref?.();
    }
  };

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const port = (server.address() as AddressInfo).port;
  const info: EmbedDaemonInfo = { pid: process.pid, port, token, startedAt: Date.now() };
  if (writeInfo) {
    ensureDataDir();
    const p = getEmbedDaemonInfoPath();
    const tmp = `${p}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
    fs.renameSync(tmp, p);
  }
  resetIdle();
  return { info, close, closed: closedPromise };
}

/** Query an already-running local embedding daemon (returns null if none is reachable). */
export async function embedViaDaemon(
  text: string,
  mode: 'query' | 'document',
  model = DEFAULT_EMBED_MODEL,
  timeoutMs = 15_000,
): Promise<Float32Array | null> {
  const info = readEmbedDaemonInfo();
  if (!info) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/embed`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${info.token}`,
      },
      body: JSON.stringify({ text, mode, model }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { vector?: number[] };
    if (!Array.isArray(data.vector) || data.vector.length === 0) return null;
    return new Float32Array(data.vector);
  } catch (err) {
    if ((err as { name?: string })?.name !== 'AbortError') {
      removeInfoIfOwned(info.token);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function stopRunningEmbedDaemon(): Promise<boolean> {
  const info = readEmbedDaemonInfo();
  if (!info) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch {
    // Stale info file; clean it up
    try {
      fs.unlinkSync(getEmbedDaemonInfoPath());
    } catch {
      // ignore
    }
    return false;
  }
}

let starting: Promise<boolean> | undefined;

/** Best-effort spawn of a detached shared embed-daemon when running inside an MCP server. */
export async function maybeEnsureSharedDaemon(): Promise<boolean> {
  if (process.env.T3MEMORY_DISABLE_EMBED_DAEMON === '1') return false;
  if (readEmbedDaemonInfo()) return true;
  starting ??= startSharedDaemon().finally(() => { starting = undefined; });
  return starting;
}

async function startSharedDaemon(): Promise<boolean> {
  // Worker threads have a different argv[1] than their parent MCP server.
  const binScript = process.env.T3MEMORY_EMBED_WORKER === '1'
    ? process.env.T3MEMORY_PARENT_BIN : process.argv[1];
  if (!binScript || !fs.existsSync(binScript)) return false;
  const lock = getEmbedDaemonInfoPath() + '.starting';
  let owner = false;
  try {
    ensureDataDir();
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      owner = true;
    } catch {
      if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) fs.unlinkSync(lock);
    }
    if (readEmbedDaemonInfo()) return true;
    if (owner) {
      const child = spawn(process.execPath, [binScript, 'embed-daemon'], {
        env: { ...process.env, T3MEMORY_IS_EMBED_DAEMON: '1', T3MEMORY_QUIET: '1' },
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });
      child.unref();
    }
    // Wait up to 800ms for daemon to publish its loopback port
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 50));
      if (readEmbedDaemonInfo()) return true;
    }
  } catch {
    // Fall back to in-process inference.
  } finally {
    if (owner) {
      try { fs.unlinkSync(lock); } catch { /* lock already removed */ }
    }
  }
  return false;
}
