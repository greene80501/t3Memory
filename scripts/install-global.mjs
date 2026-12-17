// Installs t3memory as a self-contained global npm package (a copy, not a symlink),
// so the live MCP server never depends on this working tree.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (cmd, cwd = root) => execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', shell: true }).trim();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3memory-pack-'));
try {
  const out = run(`${npm} pack --pack-destination "${tmp}" --silent`);
  const tarball = path.join(tmp, out.split(/\r?\n/).pop());
  run(`${npm} install -g "${tarball}" --silent`);
  const prefix = run(`${npm} prefix -g`);
  const pkgDir =
    process.platform === 'win32'
      ? path.join(prefix, 'node_modules', 't3memory')
      : path.join(prefix, 'lib', 'node_modules', 't3memory');
  const bin = path.join(pkgDir, 'dist', 'bin.mjs');
  if (!fs.existsSync(bin)) throw new Error(`Install finished but ${bin} is missing`);
  console.log(`Installed t3memory globally.`);
  console.log(`MCP command: ${process.execPath}`);
  console.log(`MCP args:    ["${bin.replace(/\\/g, '\\\\')}", "mcp"]`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
