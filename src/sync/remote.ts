import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir, loadConfig, saveConfig } from '../shared/config.js';
import type { ExtraImportSource, RemoteHost } from '../shared/types.js';

export type RemoteAgent = 'codex' | 'claude-code' | 't3code';
export const ALL_REMOTE_AGENTS: RemoteAgent[] = ['codex', 'claude-code', 't3code'];

export interface RemotePullReport {
  host: string;
  label: string;
  agents: Record<string, { pulled: number; skipped: number; error?: string }>;
  sources: ExtraImportSource[];
}

const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];

export function remoteCacheDir(label: string): string {
  return path.join(getDataDir(), 'remotes', label);
}

export function sanitizeLabel(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]+/g, '-').toLowerCase() || 'remote';
}

type Exec = (cmd: string, args: string[], input?: string) => { status: number | null; stdout: string; stderr: string };

const defaultExec: Exec = (cmd, args, input) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024, timeout: 300_000 });
  return { status: r.status, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? r.error?.message ?? '') };
};

/** Copy single files with scp (paths relative to the remote home). Missing files are skipped. */
function scpFiles(host: string, relFiles: string[], destDir: string, exec: Exec): { pulled: number; skipped: number } {
  fs.mkdirSync(destDir, { recursive: true });
  let pulled = 0;
  let skipped = 0;
  for (const rel of relFiles) {
    const dest = path.join(destDir, ...rel.split('/').slice(1));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const r = exec('scp', [...SSH_OPTS, '-q', `${host}:${rel}`, dest]);
    if (r.status === 0) pulled++;
    else skipped++;
  }
  return { pulled, skipped };
}

/** Windows ships bsdtar in System32; a GNU tar from Git/MSYS earlier on PATH mangles C:\\ paths. */
function localTarBinary(): string {
  if (process.platform !== 'win32') return 'tar';
  const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(sys) ? sys : 'tar';
}

/** Stream a set of remote files (relative to remoteRoot) into localRoot via `tar` over ssh. */
function tarPull(host: string, remoteRoot: string, files: string[], localRoot: string): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(localRoot, { recursive: true });
    const ssh = spawn('ssh', [...SSH_OPTS, host, `tar -C ${remoteRoot} -czf - -T -`], { stdio: ['pipe', 'pipe', 'pipe'] });
    const tar = spawn(localTarBinary(), ['-xzf', '-', '-C', localRoot], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    ssh.stderr.on('data', (d) => (err += d));
    tar.stderr.on('data', (d) => (err += d));
    ssh.stdout.pipe(tar.stdin);
    ssh.stdin.end(files.join('\n') + '\n');
    let pending = 2;
    let failed = false;
    const done = (code: number | null) => {
      if (code !== 0) failed = true;
      if (--pending === 0) (failed ? reject(new Error(err.trim() || 'tar over ssh failed')) : resolve());
    };
    ssh.on('error', reject);
    tar.on('error', reject);
    ssh.on('close', done);
    tar.on('close', done);
  });
}

interface Manifest {
  [relPath: string]: string; // "<size>:<mtime>"
}

/**
 * Pull Claude Code transcripts incrementally: list remote files with size+mtime, transfer only
 * new/changed ones (subagent transcripts are skipped like locally).
 */
async function pullClaude(host: string, localDir: string, exec: Exec): Promise<{ pulled: number; skipped: number }> {
  const list = exec('ssh', [
    ...SSH_OPTS,
    host,
    // GNU find (Linux) first, BSD stat fallback (macOS). Needs a POSIX shell on the remote.
    "cd ~/.claude/projects 2>/dev/null && { find . -name '*.jsonl' -not -path '*/subagents/*' -printf '%P\\t%s\\t%T@\\n' 2>/dev/null || find . -name '*.jsonl' -not -path '*/subagents/*' -exec stat -f '%N%t%z%t%m' {} + ; }",
  ]);
  if (list.status !== 0) {
    const why = list.stderr.trim().split('\n')[0] || 'no ~/.claude/projects on remote';
    throw new Error(`${why} (listing Claude transcripts needs a POSIX shell on the remote: Linux, macOS, or Windows with Git Bash as the OpenSSH shell)`);
  }
  const manifestPath = path.join(localDir, '.t3memory-manifest.json');
  const prev: Manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};
  const next: Manifest = {};
  const changed: string[] = [];
  for (const line of list.stdout.split('\n')) {
    const [rawRel, size, mtime] = line.trim().split('\t');
    const rel = rawRel?.replace(/^\.\//, '');
    if (!rel || !size) continue;
    next[rel] = `${size}:${mtime}`;
    if (prev[rel] !== next[rel] || !fs.existsSync(path.join(localDir, 'projects', rel))) changed.push(rel);
  }
  // './' prefix: Claude project folders start with '-', which tar would read as options.
  if (changed.length > 0) await tarPull(host, '~/.claude/projects', changed.map((r) => `./${r}`), path.join(localDir, 'projects'));
  fs.mkdirSync(localDir, { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(next));
  return { pulled: changed.length, skipped: Object.keys(next).length - changed.length };
}

/**
 * Pull one host's agent histories into <T3MEMORY_HOME>/remotes/<label>/ and register them as extra
 * sources (labelled by host) plus the host in config.remotes, so later `sync-remote` runs need no args.
 */
export type { Exec as RemoteExec };

export async function pullRemoteHost(remote: RemoteHost, exec: Exec = defaultExec): Promise<RemotePullReport> {
  const label = sanitizeLabel(remote.label || remote.host);
  const agents = remote.agents?.length ? remote.agents : ALL_REMOTE_AGENTS;
  const base = remoteCacheDir(label);
  const report: RemotePullReport = { host: remote.host, label, agents: {}, sources: [] };

  if (agents.includes('codex')) {
    const files = ['thread_history_1.sqlite', 'state_5.sqlite', 'sqlite/codex.db'].flatMap((f) => [f, `${f}-wal`]);
    const r = scpFiles(remote.host, [...files, 'session_index.jsonl'].map((f) => `.codex/${f}`), path.join(base, 'codex'), exec);
    report.agents.codex = r;
    if (r.pulled > 0) report.sources.push({ id: `codex-dir-${label}`, kind: 'codex-dir', path: path.join(base, 'codex'), label });
  }
  if (agents.includes('t3code')) {
    const r = scpFiles(
      remote.host,
      ['.t3/userdata/statev2.sqlite', '.t3/userdata/statev2.sqlite-wal'],
      path.join(base, 't3'),
      exec,
    );
    report.agents.t3code = r;
    if (r.pulled > 0) report.sources.push({ id: `t3-dir-${label}`, kind: 't3-dir', path: path.join(base, 't3'), label });
  }
  if (agents.includes('claude-code')) {
    try {
      const r = await pullClaude(remote.host, path.join(base, 'claude'), exec);
      report.agents['claude-code'] = r;
      report.sources.push({ id: `claude-dir-${label}`, kind: 'claude-dir', path: path.join(base, 'claude'), label });
    } catch (err) {
      report.agents['claude-code'] = { pulled: 0, skipped: 0, error: (err as Error).message };
    }
  }

  const cfg = loadConfig();
  const ids = new Set(report.sources.map((s) => s.id));
  cfg.extraSources = [...cfg.extraSources.filter((s) => !ids.has(s.id)), ...report.sources];
  cfg.remotes = [...cfg.remotes.filter((r) => sanitizeLabel(r.label || r.host) !== label), { host: remote.host, label, agents: remote.agents }];
  saveConfig(cfg);
  return report;
}
