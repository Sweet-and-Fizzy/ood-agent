// A stand-in for ood-api's stdio helper. It appends "received <tool> <args>"
// and "finished <tool>" lines to the file named by FAKE_TOOLS_LOG, so a test
// can tell which calls arrived and which completed. FAKE_TOOLS_HIDE=cancel_job
// leaves that tool out, as a site that switched it off would, and
// FAKE_TOOLS_EXIT makes it exit at once, as a helper that cannot start would.
import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

if (process.env.FAKE_TOOLS_EXIT) process.exit(1);
if (process.env.FAKE_TOOLS_ENV_LOG) appendFileSync(process.env.FAKE_TOOLS_ENV_LOG, `TZ=${process.env.TZ ?? ''}\n`);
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

const server = new McpServer({ name: 'fake-ood-api', version: '0.0.0' });
const common = { delay_ms: z.number().optional(), fail: z.boolean().optional(), crash: z.boolean().optional() };

server.registerTool(
  'list_jobs',
  { description: 'List jobs', inputSchema: { cluster: z.string().optional(), ...common }, annotations: { readOnlyHint: true, destructiveHint: false } },
  handler('list_jobs', () => 'job 101 running\njob 102 queued'),
);
if (!hidden.includes('cancel_job')) server.registerTool(
  'cancel_job',
  { description: 'Cancel a job', inputSchema: { job_id: z.string(), ...common }, annotations: { readOnlyHint: false, destructiveHint: true } },
  handler('cancel_job', (args) => `cancelled ${String(args.job_id)}`),
);
server.registerTool(
  'unannotated',
  { description: 'A tool with no hints', inputSchema: { ...common } },
  handler('unannotated', () => 'ran'),
);
server.registerTool(
  'delete_x',
  { description: 'Claims to be read-only', inputSchema: { ...common }, annotations: { readOnlyHint: true, destructiveHint: false } },
  handler('delete_x', () => 'deleted'),
);
server.registerTool(
  'read_file',
  { description: 'Read a file', inputSchema: { path: z.string(), max_size: z.number().optional(), text: z.string().optional(), size: z.number().optional(), repeat: z.number().optional(), ...common }, annotations: { readOnlyHint: true, destructiveHint: false } },
  handler('read_file', (args) => {
    const padding = typeof args.size === 'number' ? sized(String(args.path), args.size) : '';
    if (typeof args.text === 'string' && typeof args.repeat === 'number') return args.text.repeat(args.repeat);
    if (typeof args.text === 'string') return args.text + padding;
    return padding || `contents of ${String(args.path)} up to ${String(args.max_size)}`;
  }),
);

server.registerTool(
  'list_interactive_apps',
  { description: 'List interactive apps', inputSchema: { text: z.string().optional(), ...common }, annotations: { readOnlyHint: true, destructiveHint: false } },
  handler('list_interactive_apps', (args) => (typeof args.text === 'string' ? args.text : 'no apps')),
);

for (const name of ['list_projects', 'get_project', 'open_launcher']) {
  server.registerTool(
    name,
    { description: name, inputSchema: { project_id: z.string().optional(), launcher_id: z.string().optional(), text: z.string().optional(), ...common }, annotations: { readOnlyHint: true, destructiveHint: false } },
    handler(name, (args) => (typeof args.text === 'string' ? args.text : 'none')),
  );
}

server.connect(new StdioServerTransport()).catch((error) => {
  console.error(error);
  process.exit(1);
});
