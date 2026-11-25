// Builds the server bundle and, with --tests, a per-file build of the
// server and tests that `node --test` runs.
import { build } from 'esbuild';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const withTests = process.argv.includes('--tests');

function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

rmSync('build', { recursive: true, force: true });

if (!withTests) await build({
  entryPoints: ['server/main.ts'],
  outfile: 'build/server.cjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: true,
  logLevel: 'warning',
});

if (withTests) {
  await build({
    entryPoints: [...sources('server'), ...sources('shared'), ...sources('test')],
    outdir: 'build',
    outbase: '.',
    bundle: false,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: 'inline',
    logLevel: 'warning',
  });
}
