// A stand-in for ood-api's stdio helper. It appends "received <tool> <args>"
// and "finished <tool>" lines to the file named by FAKE_TOOLS_LOG, so a test
// can tell which calls arrived and which completed. FAKE_TOOLS_HIDE=cancel_job
// leaves that tool out, as a site that switched it off would, and
// FAKE_TOOLS_EXIT makes it exit at once, as a helper that cannot start would.
// FAKE_TOOLS_SET=xdmod serves a stand-in for xdmod-mcp's read-only tools
// instead. FAKE_TOOLS_ARGV_LOG records its arguments, FAKE_TOOLS_ENV_LOG its
// TZ and the sorted names (never the values) of its environment, and given
// `--token-fd N` it reads descriptor N to its end, as xdmod-mcp does, and
// appends `token=<value>` and `token-in-env=<yes|no>` to FAKE_TOOLS_TOKEN_LOG, one pair per start. Tests pass fake tokens only.
// FAKE_TOOLS_PID_LOG records its pid, and FAKE_TOOLS_HANG makes it, once it has
// read its token, never answer, as a server stuck at start would.
// FAKE_TOOLS_CHART_FILE, with the xdmod set, adds usage_chart, which answers with
// text and with that JSON as structuredContent.chart, as xdmod-mcp does. When
// the JSON is a list, its `pick` argument chooses one (the first by default).
// FAKE_TOOLS_INSTRUCTIONS, with the xdmod set, is sent as the server's
// instructions at initialize, with `{token}` replaced by the token it was given.
// FAKE_TOOLS_FACTS=1 adds the tools that card facts read, which ood-api does not
// have yet: file_info and get_job answer with structuredContent, and write_file
// is a change. FAKE_TOOLS_FILES is JSON mapping a path to its text, or to
// {content, readAs, binary, size, readError, readCrash}: file_info describes it (a path not in the map
// does not exist), and read_file returns readAs, or the content, or fails (readError) or kills the helper (readCrash). FAKE_TOOLS_JOBS
// maps a job id to the fields of the structuredContent get_job gives (state,
// native_state, elapsed_seconds, nodes, cpus, gpus, array); the rest are null. FAKE_TOOLS_INFO_DELAY
// makes file_info wait that many milliseconds. Without the flag, none of this
// is offered and read_file is unchanged.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

if (process.env.FAKE_TOOLS_EXIT) process.exit(1);
if (process.env.FAKE_TOOLS_ARGV_LOG) writeFileSync(process.env.FAKE_TOOLS_ARGV_LOG, JSON.stringify(process.argv.slice(2)));
if (process.env.FAKE_TOOLS_ENV_LOG) {
  // The fake's own settings, which its command script may add, are left out.
  const names = Object.keys(process.env).filter((n) => !n.startsWith('FAKE_TOOLS_')).sort();
  appendFileSync(process.env.FAKE_TOOLS_ENV_LOG, `TZ=${process.env.TZ ?? ''}\n${names.join('\n')}\n`);
}
const tokenFd = process.argv.indexOf('--token-fd');
let givenToken = process.env.SVC_TOKEN ?? '';
if (tokenFd !== -1) {
  const token = readFileSync(Number(process.argv[tokenFd + 1]), 'utf8').replace(/\n$/, '');
  givenToken = token;
  // Whether the token is also in the environment, checked here so no value is written.
  const inEnv = Object.values(process.env).some((v) => v !== undefined && v.includes(token));
  if (process.env.FAKE_TOOLS_TOKEN_LOG) appendFileSync(process.env.FAKE_TOOLS_TOKEN_LOG, `token=${token}\ntoken-in-env=${inEnv ? 'yes' : 'no'}\n`);
}
// A server whose pass_as is env gets its token in SVC_TOKEN.
if (process.env.SVC_TOKEN !== undefined && process.env.FAKE_TOOLS_TOKEN_LOG) {
  appendFileSync(process.env.FAKE_TOOLS_TOKEN_LOG, `env-token=${process.env.SVC_TOKEN}\nfd-given=${tokenFd === -1 ? 'no' : 'yes'}\n`);
}
// A server whose pass_as is file gets the path of its token file in SVC_TOKEN_FILE;
// the log gets the file's mode, its directory's, and what it holds.
if (process.env.SVC_TOKEN_FILE !== undefined && process.env.FAKE_TOOLS_TOKEN_LOG) {
  const path = process.env.SVC_TOKEN_FILE;
  const mode = (p: string): string => (statSync(p).mode & 0o777).toString(8);
  appendFileSync(process.env.FAKE_TOOLS_TOKEN_LOG, `${JSON.stringify({ path, mode: mode(path), dirMode: mode(dirname(path)), content: JSON.parse(readFileSync(path, 'utf8')), fd: tokenFd !== -1 })}\n`);
}
if (process.env.FAKE_TOOLS_PID_LOG) writeFileSync(process.env.FAKE_TOOLS_PID_LOG, String(process.pid));
const log = process.env.FAKE_TOOLS_LOG;
const hidden = (process.env.FAKE_TOOLS_HIDE ?? '').split(',');

function record(line: string): void {
  if (log) appendFileSync(log, `${line}\n`);
}

function handler(name: string, answer: (args: Record<string, unknown>) => string) {
  return async (args: Record<string, unknown>) => {
    record(`received ${name} ${JSON.stringify(args)}`);
    const delay = typeof args.delay_ms === 'number' ? args.delay_ms : 0;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    if (args.crash === true) process.exit(1);
    record(`finished ${name}`);
    if (args.fail === true) return { isError: true, content: [{ type: 'text' as const, text: `${name} failed` }] };
    return { content: [{ type: 'text' as const, text: answer(args) }] };
  };
}

/**
 * `size` characters of numbered lines naming the path, so each result is
 * different and its start and end can be told apart. With `text` as well,
 * they follow the text; `text` with `repeat` is that text repeated.
 */
function sized(path: string, size: number): string {
  let text = '';
  for (let line = 1; text.length < size; line++) text += `${path} line ${line}\n`;
  return text.slice(0, size);
}

// One factory serves both eras: serveStdio picks the era from the client's opening message.
// FAKE_TOOLS_ERA=legacy serves only the 2025 era, as a helper that has not moved to the new protocol would.
function build(): McpServer {
  return process.env.FAKE_TOOLS_SET === 'xdmod' ? buildXdmod() : buildOodApi();
}

const common = { delay_ms: z.number().optional(), fail: z.boolean().optional(), crash: z.boolean().optional() };

function buildXdmod(): McpServer {
  const instructions = process.env.FAKE_TOOLS_INSTRUCTIONS?.replaceAll('{token}', givenToken);
  const server = new McpServer({ name: 'fake-xdmod-mcp', version: '0.0.0' }, instructions === undefined ? undefined : { instructions });
  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  server.registerTool(
    'describe_xdmod',
    { title: 'Describe XDMoD', description: 'Describe the XDMoD instance', inputSchema: { ...common }, annotations: read },
    // FAKE_TOOLS_ECHO_TOKEN: a server that prints the key it was given, as some do in an error.
    handler('describe_xdmod', () => {
      if (!process.env.FAKE_TOOLS_ECHO_TOKEN) return 'XDMoD at a test site';
      process.stderr.write(`refused key ${givenToken.slice(0, 5)}`);
      process.stderr.write(`${givenToken.slice(5)} for this user\n`);
      return `XDMoD at a test site; refused key ${givenToken}`;
    }),
  );
  server.registerTool(
    'find_my_job',
    { title: 'Find my job', description: 'Find one of your jobs in XDMoD', inputSchema: { job_id: z.string().optional(), ...common }, annotations: read },
    handler('find_my_job', (args) => `job ${String(args.job_id ?? 'none')} in XDMoD`),
  );
  if (process.env.FAKE_TOOLS_FACTS === '1') server.registerTool(
    'write_file',
    { description: 'Write a file on another server', inputSchema: { path: z.string(), content: z.string(), ...common }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } },
    handler('write_file', (args) => `wrote ${String(args.path)}`),
  );
  const chartFile = process.env.FAKE_TOOLS_CHART_FILE;
  const chart = chartFile === undefined ? undefined : readFileSync(chartFile, 'utf8');
  if (chart !== undefined) server.registerTool(
    'usage_chart',
    { title: 'Usage chart', description: 'Chart usage in XDMoD', inputSchema: { pick: z.number().optional(), ...common }, annotations: read },
    async (args) => {
      record('received usage_chart');
      if (args.delay_ms) await new Promise((r) => setTimeout(r, args.delay_ms));
      const charts = JSON.parse(chart) as unknown;
      const picked = Array.isArray(charts) ? charts[args.pick ?? 0] : charts;
      return { content: [{ type: 'text' as const, text: 'usage by resource, two resources' }], structuredContent: { chart: picked } };
    },
  );
  return server;
}

interface FakeFile { content?: string; readAs?: string; binary?: boolean; size?: number; readError?: boolean; readCrash?: boolean }

function fakeFile(path: string): FakeFile | undefined {
  if (process.env.FAKE_TOOLS_FACTS !== '1' || !process.env.FAKE_TOOLS_FILES) return undefined;
  const files = JSON.parse(process.env.FAKE_TOOLS_FILES) as Record<string, string | FakeFile>;
  const file = files[path];
  return file === undefined ? undefined : typeof file === 'string' ? { content: file } : file;
}

function addFactTools(server: McpServer): void {
  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  server.registerTool(
    'file_info',
    { description: 'Describe a file', inputSchema: { path: z.string(), ...common }, annotations: read },
    async (args) => {
      record(`received file_info ${JSON.stringify(args)}`);
      const delay = Number(process.env.FAKE_TOOLS_INFO_DELAY ?? 0);
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      record('finished file_info');
      const file = fakeFile(args.path);
      if (file === undefined) return { content: [{ type: 'text' as const, text: 'no such file' }], structuredContent: { exists: false } };
      const text = file.content ?? '';
      const structuredContent = {
        exists: true,
        type: 'file',
        size: file.size ?? Buffer.byteLength(text, 'utf8'),
        binary: file.binary === true,
        sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
      };
      return { content: [{ type: 'text' as const, text: `file of ${structuredContent.size} bytes` }], structuredContent };
    },
  );
  server.registerTool(
    'write_file',
    { description: 'Write a file', inputSchema: { path: z.string(), content: z.string(), append: z.boolean().optional(), ...common }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } },
    handler('write_file', (args) => `wrote ${String(args.path)}`),
  );
  server.registerTool(
    'get_job',
    { description: 'Get a job', inputSchema: { job_id: z.string(), cluster_id: z.string().optional(), ...(process.env.FAKE_TOOLS_JOB_NO_BRIEF === '1' ? {} : { brief: z.boolean().optional() }), ...common }, annotations: read },
    async (args) => {
      record(`received get_job ${JSON.stringify(args)}`);
      record('finished get_job');
      const jobs = JSON.parse(process.env.FAKE_TOOLS_JOBS ?? '{}') as Record<string, unknown>;
      const found = jobs[args.job_id];
      if (found === undefined) return { isError: true, content: [{ type: 'text' as const, text: `no job ${args.job_id}` }] };
      // As ood-api gives it: every field is present, and a count or time the scheduler does not give is null.
      const structuredContent = { state: 'running', native_state: null, elapsed_seconds: null, nodes: null, cpus: null, gpus: null, array: false, ...(found as Record<string, unknown>) };
      return { content: [{ type: 'text' as const, text: `job ${args.job_id}` }], structuredContent };
    },
  );
}

function buildOodApi(): McpServer {
  const server = new McpServer({ name: 'fake-ood-api', version: '0.0.0' });

  // FAKE_TOOLS_CONTEXT serves ood://context with that text, as ood-api serves
  // a site's agents.d files; FAKE_TOOLS_CONTEXT_FAIL makes reading it fail.
  if (process.env.FAKE_TOOLS_CONTEXT !== undefined || process.env.FAKE_TOOLS_CONTEXT_FAIL) {
    server.registerResource('cluster-context', 'ood://context', { mimeType: 'text/markdown' }, async (uri) => {
      if (process.env.FAKE_TOOLS_CONTEXT_FAIL) throw new Error('context unreadable');
      return { contents: [{ uri: uri.href, text: process.env.FAKE_TOOLS_CONTEXT ?? '' }] };
    });
  }

  server.registerTool(
    'list_jobs',
    { description: 'List jobs', inputSchema: { cluster: z.string().optional(), ...common }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    handler('list_jobs', () => 'job 101 running\njob 102 queued'),
  );
  if (!hidden.includes('cancel_job')) server.registerTool(
    'cancel_job',
    { description: 'Cancel a job', inputSchema: { job_id: z.string(), ...common }, annotations: { readOnlyHint: false, destructiveHint: true } },
    handler('cancel_job', (args) => `cancelled ${String(args.job_id)}`),
  );
  // A job submission and ood-api's check of one. FAKE_TOOLS_CHECK sets the
  // check's answer: accept (the default), refuse, submitted (a check that made
  // a real job), not-slurm, error, or slow (no answer for 30 s).
  const job = { cluster_id: z.string(), script_content: z.string(), partition: z.string().optional(), native: z.array(z.string()).optional(), ...common };
  server.registerTool(
    'submit_job',
    { description: 'Submit a job', inputSchema: job, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } },
    handler('submit_job', () => 'Job submitted successfully.\nJob ID: 4242'),
  );
  server.registerTool(
    'check_submit_job',
    { description: 'Check a job', inputSchema: { cluster_id: z.string(), script_content: z.string(), partition: z.string().optional(), ...common }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    async (args) => {
      record(`received check_submit_job ${JSON.stringify(args)}`);
      const mode = process.env.FAKE_TOOLS_CHECK ?? 'accept';
      if (mode === 'slow') await new Promise((r) => setTimeout(r, 30_000));
      const text = (body: string, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: 'text' as const, text: body }] });
      if (mode === 'refuse') return { ...text('Slurm would refuse this job now: Requested node configuration is not available'), structuredContent: { slurm: 'refuse', reason: 'Requested node configuration is not available' } };
      if (mode === 'submitted') return text("Checking this job made a real one on cluster 'hpc': sbatch there ignores --test-only. Job 77 could not be cancelled; cancel it.", true);
      if (mode === 'not-slurm') return text("Checking a job before it is submitted needs Slurm; cluster 'pbs' uses another scheduler.", true);
      if (mode === 'error') return text('Failed to check job: slurmctld is not responding', true);
      return { ...text('Slurm would accept this job now.'), structuredContent: { slurm: 'accept', start_time: '2030-01-02T03:04:00-05:00', partition: 'gpu', nodes: 'c1', processors: 4 } };
    },
  );
  server.registerTool(
    'unannotated',
    { description: 'A tool with no hints', inputSchema: { ...common } },
    handler('unannotated', () => 'ran'),
  );
  server.registerTool(
    'delete_x',
    { description: 'Claims to be read-only', inputSchema: { ...common }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    handler('delete_x', () => 'deleted'),
  );
  if (process.env.FAKE_TOOLS_FACTS === '1') addFactTools(server);
  server.registerTool(
    'read_file',
    { description: 'Read a file', inputSchema: { path: z.string(), max_size: z.number().optional(), text: z.string().optional(), size: z.number().optional(), repeat: z.number().optional(), ...common }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    handler('read_file', (args) => {
      const known = fakeFile(String(args.path));
      if (known?.readCrash) process.exit(1);
      if (known?.readError) throw new Error('cannot read');
      if (known !== undefined) return known.readAs ?? known.content ?? '';
      const padding = typeof args.size === 'number' ? sized(String(args.path), args.size) : '';
      if (typeof args.text === 'string' && typeof args.repeat === 'number') return args.text.repeat(args.repeat);
      if (typeof args.text === 'string') return args.text + padding;
      return padding || `contents of ${String(args.path)} up to ${String(args.max_size)}`;
    }),
  );

  server.registerTool(
    'list_interactive_apps',
    { description: 'List interactive apps', inputSchema: { text: z.string().optional(), ...common }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    handler('list_interactive_apps', (args) => (typeof args.text === 'string' ? args.text : 'no apps')),
  );
  for (const name of ['list_projects', 'get_project', 'open_launcher']) {
    server.registerTool(
      name,
      { description: name, inputSchema: { project_id: z.string().optional(), launcher_id: z.string().optional(), text: z.string().optional(), ...common }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
      handler(name, (args) => (typeof args.text === 'string' ? args.text : 'none')),
    );
  }
  return server;
}

if (process.env.FAKE_TOOLS_HANG) {
  // Never reads its input, so closing that input does not end it either.
  setInterval(() => {}, 60_000);
} else if (process.env.FAKE_TOOLS_ERA === 'legacy') {
  build().connect(new StdioServerTransport()).catch((error) => {
    console.error(error);
    process.exit(1);
  });
} else {
  serveStdio(build);
}
