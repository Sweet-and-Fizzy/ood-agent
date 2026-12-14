// Builds the server bundle and the page's script and stylesheet, or, with
// --tests, a per-file build of the server and tests that `node --test` runs.
// The bundles record what they contain in build/meta/, which
// scripts/notices.mjs reads to list the third-party code they carry.
import { build, transform } from 'esbuild';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const withTests = process.argv.includes('--tests');
// The package version, which the MCP client reports to its tool servers.
const define = { AGENT_VERSION: JSON.stringify(JSON.parse(readFileSync('package.json', 'utf8')).version) };

function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

rmSync('build', { recursive: true, force: true });

function keepMeta(name, result) {
  mkdirSync('build/meta', { recursive: true });
  writeFileSync(`build/meta/${name}.json`, JSON.stringify(result.metafile));
}

if (!withTests) keepMeta('server', await build({
  entryPoints: ['server/main.ts'],
  outfile: 'build/server.cjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  define,
  // The map is written beside the bundle with no reference from it, since
  // a release ships the bundle alone.
  sourcemap: 'external',
  metafile: true,
  logLevel: 'warning',
}));

// The approval checks' evaluation, the answers battery and the model probe,
// run by hand on the portal host against the site's model.
if (!withTests) keepMeta('eval', await build({
  entryPoints: ['server/eval/main.ts'],
  outfile: 'build/eval-approvals.cjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: 'external',
  metafile: true,
  logLevel: 'warning',
}));
if (!withTests) keepMeta('answers', await build({
  entryPoints: ['server/eval/answers-main.ts'],
  outfile: 'build/eval.cjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  define,
  sourcemap: 'external',
  metafile: true,
  logLevel: 'warning',
}));
if (!withTests) keepMeta('probe', await build({
  entryPoints: ['scripts/probe-model.mjs'],
  outfile: 'build/probe-model.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  metafile: true,
  logLevel: 'warning',
}));
if (!withTests) keepMeta('oauth-client', await build({
  entryPoints: ['scripts/oauth-client.mjs'],
  outfile: 'build/oauth-client.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  metafile: true,
  logLevel: 'warning',
}));

// The element's stylesheet is minified and bundled as text: the element's
// shadow root adopts it, so it needs no file of its own.
const cssText = {
  name: 'css-text',
  setup(context) {
    context.onLoad({ filter: /\.css$/ }, async (args) => {
      const result = await transform(readFileSync(args.path, 'utf8'), { loader: 'css', minify: true });
      return { contents: result.code, loader: 'text' };
    });
  },
};

if (!withTests) {
  rmSync('public', { recursive: true, force: true });
  keepMeta('web', await build({
    entryPoints: { app: 'web/chat.ts', widget: 'web/widget.ts' },
    outdir: 'public',
    bundle: true,
    format: 'esm',
    // The chart module (Plot and d3) is its own file, which the thread
    // imports the first time it shows a chart. Code it shares with the page
    // goes in one shared file. The names carry no hash, so the release's
    // file list stays fixed; the check below fails the build if the split
    // makes any file that list doesn't name.
    splitting: true,
    chunkNames: '[name]',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    plugins: [cssText],
    metafile: true,
    logLevel: 'warning',
  }));
  // Every file the page build wrote must ship in a release and be served.
  const released = new Set(JSON.parse(readFileSync('scripts/release-files.json', 'utf8')));
  const served = readFileSync('server/http/app.ts', 'utf8');
  for (const file of readdirSync('public')) {
    if (!released.has(`public/${file}`)) throw new Error(`the build wrote public/${file}, which scripts/release-files.json does not list`);
    if (!served.includes(`'${file}':`)) throw new Error(`the build wrote public/${file}, which ASSET_TYPES in server/http/app.ts does not serve`);
  }
  keepMeta('page-css', await build({
    entryPoints: { app: 'web/page.css' },
    outdir: 'public',
    bundle: true,
    minify: true,
    metafile: true,
    logLevel: 'warning',
  }));
}

if (withTests) {
  await build({
    entryPoints: [...sources('server'), ...sources('shared'), ...sources('test')],
    outdir: 'build',
    outbase: '.',
    bundle: false,
    define,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: 'inline',
    logLevel: 'warning',
  });
}
