import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BIN_PATH = path.resolve(__dirname, '..', 'dist', 'bin.mjs');

export function makeTempDir(prefix = 't3memory-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // Best-effort cleanup on Windows
  }
}

/** Hermetic env: every agent home points inside `tmp`, embeddings off unless overridden. */
export function hermeticEnv(tmp, extra = {}) {
  return {
    ...process.env,
    T3MEMORY_HOME: tmp,
    T3MEMORY_DISABLE_EMBEDDINGS: '1',
    HOME: tmp,
    USERPROFILE: tmp,
    APPDATA: path.join(tmp, 'AppData', 'Roaming'),
    CODEX_HOME: path.join(tmp, '.codex'),
    T3CODE_HOME: path.join(tmp, '.t3'),
    ...extra,
  };
}

/** Synthetic conversation in the ImportedConversation shape. */
export function makeConv(source, externalId, over = {}) {
  const now = over.updatedAt ?? Date.now();
  return {
    id: `${source}:${externalId}`,
    source,
    externalId,
    hostId: 'local',
    title: `Conversation ${externalId}`,
    summary: '',
    workspace: null,
    gitBranch: null,
    model: null,
    filesTouched: [],
    tags: [source],
    hasBody: true,
    isSubagent: false,
    createdAt: now,
    updatedAt: now,
    sourcePath: '/synthetic',
    sourceMtimeMs: now,
    messages: [
      { ordinal: 0, role: 'user', content: `hello ${externalId}`, createdAt: now },
      { ordinal: 1, role: 'assistant', content: `reply ${externalId}`, createdAt: now + 1 },
    ],
    ...over,
  };
}

/** Run the CLI synchronously against a hermetic env. */
export async function runCli(args, env) {
  const { spawnSync } = await import('node:child_process');
  const res = spawnSync(process.execPath, [BIN_PATH, ...args], { env, encoding: 'utf8' });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

/** Start the stdio MCP server and return a tiny JSON-RPC client. */
export async function startMcp(env) {
  const child = spawn(process.execPath, [BIN_PATH, 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exitDone = new Promise((resolve) => child.once('exit', resolve));
  const pending = new Map();
  let buffer = '';
  let nextId = 1;
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = msg.id !== undefined ? pending.get(msg.id) : null;
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 15000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 't3memory-test', version: '1.0.0' },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return {
    init,
    rpc,
    call: async (name, args = {}) => {
      const res = await rpc('tools/call', { name, arguments: args });
      if (res.error) throw new Error(JSON.stringify(res.error));
      return res.result.content[0].text;
    },
    close: async () => {
      child.kill();
      await exitDone;
    },
  };
}
