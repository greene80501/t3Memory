import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

async function loadEsbuild() {
  try {
    return await import('esbuild');
  } catch {
    // Work around npm inheriting npm_config_global=true during `npm install -g github:...`,
    // which causes devDependencies not to land inside the temporary git-clone directory.
    const env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === 'npm_config_global' || k.toLowerCase() === 'npm_config_prefix') {
        delete env[k];
      }
    }
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const res = spawnSync(
      npm,
      ['install', '--no-save', '--no-audit', '--no-fund', '--package-lock=false', 'esbuild@^0.25.4'],
      {
        cwd: rootDir,
        env,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      },
    );
    if (res.status !== 0) {
      throw new Error(`Failed to bootstrap esbuild for git install (exit ${res.status})`);
    }
    return await import(pathToFileURL(path.join(rootDir, 'node_modules', 'esbuild', 'lib', 'main.js')).href);
  }
}

async function main() {
  const esbuild = await loadEsbuild();
  fs.mkdirSync(distDir, { recursive: true });

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'bin.ts')],
    outfile: path.join(distDir, 'bin.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    sourcemap: true,
    banner: {
      js: '#!/usr/bin/env node',
    },
  });

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'index.ts')],
    outfile: path.join(distDir, 'lib.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    sourcemap: true,
  });

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'search', 'embed-worker.ts')],
    outfile: path.join(distDir, 'embed-worker.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    sourcemap: true,
  });

  console.log(`Built t3Memory -> ${distDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
