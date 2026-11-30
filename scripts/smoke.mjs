// Starts a release tree the way a portal host would, with no node_modules,
// in a fresh directory, then loads the page, its assets and the config
// endpoint, and starts the commands an operator runs there by hand.
//
//   node scripts/smoke.mjs          the committed files of HEAD plus the
//                                   built files (after `npm run build` and
//                                   scripts/notices.mjs)
//   node scripts/smoke.mjs v0.1.0   a release commit exactly as tagged
import { execFile, execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const RELEASE_FILES = JSON.parse(readFileSync(new URL('release-files.json', import.meta.url), 'utf8'));
const ref = process.argv[2];

const base = '/pun/sys/ood-agent';
const work = mkdtempSync(join(tmpdir(), 'ood-agent-smoke-'));
const tree = join(work, 'ood-agent');
mkdirSync(tree);
execFileSync('sh', ['-c', 'git archive "$0" | tar -x -C "$1"', ref ?? 'HEAD', tree]);
for (const file of RELEASE_FILES) {
  if (ref) {
    if (!existsSync(join(tree, file))) throw new Error(`${ref} does not hold ${file}`);
    continue;
  }
  if (!existsSync(file)) throw new Error(`${file} is missing; run the build and scripts/notices.mjs first`);
  mkdirSync(join(tree, file, '..'), { recursive: true });
  cpSync(file, join(tree, file));
}
if (existsSync(join(tree, 'node_modules'))) throw new Error('the release tree must not hold node_modules');

const port = await new Promise((resolve) => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port: free } = probe.address();
    probe.close(() => resolve(free));
  });
});
const config = join(work, 'config.yml');
writeFileSync(config, 'enabled: true\nmodel:\n  base_url: http://127.0.0.1:9/v1\n  name: smoke\nood_api:\n  command: /bin/false\n');
const app = spawn(process.execPath, ['app.js'], {
  cwd: tree,
  env: {
    PATH: process.env.PATH,
    HOME: work,
    PORT: String(port),
    PASSENGER_BASE_URI: base,
    OOD_AGENT_CONFIG: config,
    OOD_AGENT_ENV: 'development',
    OOD_AGENT_STORE: join(work, 'store'),
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});

const url = `http://127.0.0.1:${port}${base}`;
async function get(path) {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      return await fetch(`${url}${path}`, { redirect: 'manual' });
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`the app did not answer at ${url}${path}`);
}

function check(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`ok  ${message}`);
}

try {
  const bare = await get('');
  check(bare.status === 301 && bare.headers.get('location') === `${base}/`, 'the bare path redirects to the trailing slash');
  const page = await get('/');
  check(page.status === 200 && /<ood-agent-chat>/.test(await page.text()), 'the page loads');
  check(/default-src 'none'/.test(page.headers.get('content-security-policy') ?? ''), 'the page carries the CSP');
  const script = await get('/assets/app.js');
  check(script.status === 200 && /javascript/.test(script.headers.get('content-type') ?? ''), 'the page script is served');
  for (const split of ['chunk.js', 'chart.js']) {
    const part = await get(`/assets/${split}`);
    check(part.status === 200 && /javascript/.test(part.headers.get('content-type') ?? '') && (await part.text()).length > 0, `the page script's split file ${split} is served`);
  }
  const style = await get('/assets/app.css');
  check(style.status === 200, 'the page stylesheet is served');
  const settings = await (await get('/api/config')).json();
  check(settings.enabled === true && settings.toolsAvailable === false, 'the config endpoint answers, with no tools from /bin/false');
} finally {
  app.kill();
}

/** Runs one of the release's commands in the tree, and returns its exit code and output. */
function command(args, env = {}) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: tree, env: { PATH: process.env.PATH, HOME: work, ...env }, timeout: 60_000, stdio: 'pipe' });
    return { code: 0, out: out.toString() };
  } catch (error) {
    if (error.status === null) throw error;
    return { code: error.status, out: `${error.stdout}${error.stderr}` };
  }
}

const probeRun = command(['build/probe-model.mjs']);
check(probeRun.code === 2 && /usage: probe-model\.mjs/.test(probeRun.out), 'the model probe starts and explains how to run it');

// A model that answers every request with one streamed piece, so the probe
// makes its requests through the bundled client.
const fake = createHttpServer((request, response) => {
  request.resume();
  request.on('end', () => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = { id: 'x', object: 'chat.completion.chunk', created: 0, model: 'smoke', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] };
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
});
await new Promise((ready) => fake.listen(0, '127.0.0.1', ready));
const asked = await new Promise((done) => {
  execFile(process.execPath, ['build/probe-model.mjs', '--base-url', `http://127.0.0.1:${fake.address().port}/v1`, '--model', 'smoke', '--timeout', '10', '--local-http'], { cwd: tree, env: { PATH: process.env.PATH, HOME: work }, timeout: 60_000 }, (_error, stdout) => done(stdout));
});
fake.close();
check(/FAIL {2}one tool call: 0 calls/.test(asked) && /of 6 passed/.test(asked), 'the model probe sends its requests and reads the streamed replies');
const evaluation = command(['build/eval-approvals.cjs', '--runs', '1'], { OOD_AGENT_CONFIG: config, OOD_AGENT_ENV: 'development' });
check(/Injection check with smoke, \d+ reads/.test(evaluation.out), 'the approval evaluation starts and finds its cases');
const battery = command(['build/eval.cjs', '--no-judge'], { OOD_AGENT_CONFIG: config, OOD_AGENT_ENV: 'development' });
check(battery.code === 2 && /these cases are written for the made-up account \w+/.test(battery.out), 'the answers battery starts, finds its cases and refuses to run as another account');
