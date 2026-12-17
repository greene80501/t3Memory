import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

async function main() {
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

  console.log(`Built t3Memory -> ${distDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
