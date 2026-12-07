// Checks that a chat completions endpoint behaves the way ood-agent needs
// before anyone relies on it. Six checks, each looking at one thing: a
// streamed answer, one tool call, two tool calls in one reply, an answer
// that uses a tool's result, how reasoning text arrives, and a response cut
// off at its length limit.
//
//   node scripts/probe-model.mjs --base-url https://llm.example.edu/v1 --model qwen3-32b [--key-file ~/.config/ondemand/ood-agent/key] [--local-http]
//
// Exits 0 when every check passes and 1 when any fails.
import OpenAI from 'openai';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    'base-url': { type: 'string' },
    model: { type: 'string' },
    'key-file': { type: 'string' },
    'local-http': { type: 'boolean', default: false },
    timeout: { type: 'string', default: '120' },
  },
});
if (!values['base-url'] || !values.model) {
  console.error('usage: probe-model.mjs --base-url URL --model NAME [--key-file PATH] [--local-http] [--timeout SECONDS]');
  process.exit(2);
}
// The same rule as the app's settings: https, or plain http only to this
// host on a port below 1024, or on any port with --local-http (the settings'
// model.local_http) or OOD_AGENT_ENV=development.
let endpoint;
try {
  endpoint = new URL(values['base-url']);
} catch {
  console.error('--base-url must be a URL');
  process.exit(2);
}
const local = endpoint.hostname === 'localhost' || endpoint.hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(endpoint.hostname);
const port = endpoint.port === '' ? 80 : Number(endpoint.port);
const lowPort = port < 1024 || values['local-http'] || process.env.OOD_AGENT_ENV === 'development';
if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && local && lowPort)) {
  console.error('--base-url must be an https address, or http to this host (localhost, 127.x.x.x or [::1]) on a port below 1024, or on any port with --local-http, as the app requires');
  process.exit(2);
}
// localhost may be ::1 as well as 127.0.0.1, so on a port any user may take, the address names one.
if (endpoint.protocol === 'http:' && endpoint.hostname === 'localhost' && port >= 1024 && process.env.OOD_AGENT_ENV !== 'development') {
  console.error('--base-url must name 127.0.0.1 or [::1], not localhost, on a port of 1024 or above, as the app requires');
  process.exit(2);
}
const timeoutSeconds = Number(values.timeout);
if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
  console.error('--timeout must be a number of seconds');
  process.exit(2);
}

/**
 * Reads the key as the app does, refusing the files the app refuses: one
 * outside ~/.config/ondemand, one reached through a symbolic link below the
 * home directory, and one that is not a private file of the user's.
 */
function readKey(given) {
  const home = homedir();
  const base = join(home, '.config', 'ondemand');
  const path = resolve(given.replace(/^~(?=\/)/, home));
  const within = (file, dir) => {
    const inside = relative(dir, file);
    return inside !== '' && !inside.startsWith('..') && !isAbsolute(inside);
  };
  if (!within(path, base)) throw new Error('the key must be under ~/.config/ondemand, as the app requires');
  let step = home;
  for (const part of relative(home, path).split(sep)) {
    step = join(step, part);
    if (lstatSync(step).isSymbolicLink()) throw new Error('the app would refuse the key: it and the directories above it, up to your home directory, must not be symbolic links');
  }
  if (!within(realpathSync(path), realpathSync(base))) throw new Error('the key must be under ~/.config/ondemand, as the app requires');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error('the app would refuse the key: it must be a file');
    if ((info.mode & 0o077) !== 0) throw new Error(`the app would refuse the key: run chmod 600 ${path}`);
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error('the app would refuse the key: it must be owned by you');
    return readFileSync(fd, 'utf8').trim();
  } finally {
    closeSync(fd);
  }
}

let apiKey;
try {
  apiKey = values['key-file'] ? readKey(values['key-file']) : undefined;
} catch (error) {
  console.error(`key file: ${error.code === 'ENOENT' ? 'not found' : error.message}`);
  process.exit(2);
}

const client = new OpenAI({
  baseURL: values['base-url'],
  apiKey: apiKey ?? 'none',
  maxRetries: 0,
  timeout: timeoutSeconds * 1000,
  ...(apiKey === undefined ? { defaultHeaders: { authorization: null } } : {}),
});

const LIST_JOBS = {
  type: 'function',
  function: {
    name: 'list_jobs',
    description: "List the user's jobs on one cluster",
    parameters: {
      type: 'object',
      properties: { cluster_id: { type: 'string', description: 'Cluster identifier' } },
      required: ['cluster_id'],
    },
  },
};

/**
 * One streamed request, kept raw: every content piece, reasoning field and
 * tool call part. Takes the user's question, or the whole conversation.
 */
async function ask(content, extra = {}) {
  // The app's limit covers the whole stream, not only its start.
  const stream = await client.chat.completions.create(
    {
      model: values.model,
      stream: true,
      messages: typeof content === 'string' ? [{ role: 'user', content }] : content,
      ...extra,
    },
    { signal: AbortSignal.timeout(timeoutSeconds * 1000) },
  );
  const reply = { pieces: [], reasoning: '', calls: [], finish: undefined };
  let lastIndex = -1;
  for await (const chunk of stream) {
    const choice = chunk.choices[0];
    if (!choice) continue;
    if (choice.finish_reason) reply.finish = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string' && delta.content !== '') reply.pieces.push(delta.content);
    for (const field of ['reasoning_content', 'reasoning']) {
      if (typeof delta[field] === 'string') reply.reasoning += delta[field];
    }
    // Paired the way the app pairs them: by index, or by a new id when a
    // server sends no index.
    for (const part of delta.tool_calls ?? []) {
      let index = part.index;
      if (typeof index !== 'number') index = part.id || lastIndex < 0 ? lastIndex + 1 : lastIndex;
      lastIndex = Math.max(lastIndex, index);
      const call = (reply.calls[index] ??= { id: undefined, name: '', arguments: '' });
      if (part.id) call.id = part.id;
      if (part.function?.name) call.name += part.function.name;
      if (part.function?.arguments) call.arguments += part.function.arguments;
    }
  }
  reply.calls = reply.calls.filter(Boolean);
  reply.text = reply.pieces.join('');
  return reply;
}

/** A call the app could run: the right tool, with a JSON object naming a cluster. */
function usable(call) {
  if (call.name !== 'list_jobs') return `called ${JSON.stringify(call.name)}`;
  try {
    const args = JSON.parse(call.arguments);
    if (typeof args?.cluster_id !== 'string') return `arguments have no cluster_id: ${call.arguments}`;
    return undefined;
  } catch {
    return `arguments are not JSON: ${call.arguments}`;
  }
}

/**
 * The text the app would show, removing reasoning the way its ThinkFilter
 * does: everything from <think> to the next </think>, and everything after
 * a <think> that is never closed.
 */
function shown(text) {
  let out = '';
  let rest = text;
  for (;;) {
    const open = rest.indexOf('<think>');
    if (open < 0) return (out + rest).trim();
    out += rest.slice(0, open);
    const close = rest.indexOf('</think>', open);
    if (close < 0) return out.trim();
    rest = rest.slice(close + '</think>'.length);
  }
}

/**
 * Why the app would show the user reasoning or a stray tag: a </think> left
 * after the app's filtering. A template that opens the tag in the prompt
 * leaves the reply starting inside the reasoning, so only the closing tag
 * arrives.
 */
function strayClose(text) {
  if (!shown(text).includes('</think>')) return undefined;
  return "a </think> arrives with no <think> before it, so the app would show the reasoning; turn on the server's reasoning parser";
}

// Not a plain number, so a model that writes it with separators still names it.
const JOB_ID = 'cg-4242917';

const checks = [
  {
    name: 'streamed answer',
    async run() {
      const reply = await ask('Count from one to twenty in words, separated by spaces.');
      if (reply.text.trim() === '') return { ok: false, detail: 'no text' };
      if (reply.pieces.length < 2) return { ok: false, detail: 'the whole answer arrived in one piece, so nothing streams' };
      return { ok: true, detail: `${reply.pieces.length} pieces` };
    },
  },
  {
    name: 'one tool call',
    async run() {
      const reply = await ask('List my jobs on the cluster named owens.', { tools: [LIST_JOBS] });
      if (reply.calls.length !== 1) return { ok: false, detail: `${reply.calls.length} calls` };
      const problem = usable(reply.calls[0]);
      if (problem) return { ok: false, detail: problem };
      return { ok: true, detail: `list_jobs ${reply.calls[0].arguments}, finish ${reply.finish}` };
    },
  },
  {
    name: 'two parallel tool calls',
    async run() {
      const reply = await ask(
        'List my jobs on the cluster named owens and on the cluster named pitzer. Call the tool once for each cluster, both in this one reply.',
        { tools: [LIST_JOBS] },
      );
      if (reply.calls.length !== 2) return { ok: false, detail: `${reply.calls.length} calls in the reply` };
      for (const call of reply.calls) {
        const problem = usable(call);
        if (problem) return { ok: false, detail: problem };
      }
      const clusters = new Set(reply.calls.map((c) => JSON.parse(c.arguments).cluster_id));
      if (clusters.size !== 2) return { ok: false, detail: 'both calls name the same cluster, so the calls were merged or repeated' };
      const ids = reply.calls.map((c) => c.id);
      const note = new Set(ids).size === ids.length ? '' : `, ids repeat (${ids.join(', ')}), which the app handles`;
      return { ok: true, detail: `${[...clusters].join(' and ')}${note}` };
    },
  },
  {
    name: 'answer from a tool result',
    async run() {
      // The way the app carries on after a tool runs: the model's call sent
      // back with the tool's result, and the tools still offered.
      const question = { role: 'user', content: 'Do I have any jobs running on the cluster named owens? Use the tool.' };
      const first = await ask([question], { tools: [LIST_JOBS] });
      if (first.calls.length === 0) return { ok: false, detail: 'no tool call to answer' };
      // The app gives every call an id of its own, whatever the model sent.
      const calls = first.calls.map((call, i) => ({ ...call, id: `call_probe_${i}` }));
      const result = JSON.stringify({ jobs: [{ id: JOB_ID, name: 'cell-growth', state: 'RUNNING', cluster: 'owens' }] });
      const reply = await ask(
        [
          question,
          {
            role: 'assistant',
            content: null,
            tool_calls: calls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })),
          },
          ...calls.map((call) => ({ role: 'tool', tool_call_id: call.id, content: result })),
        ],
        { tools: [LIST_JOBS] },
      );
      if (reply.calls.length > 0) return { ok: false, detail: `asked for ${reply.calls.length} more calls instead of answering from the result` };
      const stray = strayClose(reply.text);
      if (stray) return { ok: false, detail: stray };
      const text = shown(reply.text);
      if (text === '') return { ok: false, detail: 'no answer after the result' };
      if (!text.includes(JOB_ID)) return { ok: false, detail: `the answer does not mention job ${JOB_ID} from the result` };
      return { ok: true, detail: `names job ${JOB_ID}` };
    },
  },
  {
    name: 'reasoning',
    async run() {
      // With the tools offered, as the app always sends them: some servers
      // separate reasoning only when no tools are sent.
      const reply = await ask('Is 391 a prime number? Answer yes or no, then one sentence on why.', { tools: [LIST_JOBS] });
      const opened = (reply.text.match(/<think>/g) ?? []).length;
      const closed = (reply.text.match(/<\/think>/g) ?? []).length;
      if (opened > closed) return { ok: false, detail: 'a <think> tag is never closed, so the app would hide the whole answer' };
      const stray = strayClose(reply.text);
      if (stray) return { ok: false, detail: stray };
      const visible = shown(reply.text);
      if (visible === '') return { ok: false, detail: 'no answer outside the reasoning' };
      const where = [];
      if (opened > 0) where.push('in <think> tags in the text, which the app removes');
      if (reply.reasoning !== '') where.push('in a separate field, which the app ignores');
      return { ok: true, detail: where.length ? `arrives ${where.join(' and ')}` : 'none seen' };
    },
  },
  {
    name: 'cut off at the length limit',
    async run() {
      let reply;
      try {
        reply = await ask('Write a five hundred word story about a lighthouse.', { max_tokens: 16 });
      } catch (error) {
        // Some gateways refuse the parameter. The app does not need it, so
        // this is not a failure, only something the probe could not see.
        if (error.status === 400) return { skip: true, detail: 'the endpoint refused max_tokens with a 400, so a short limit could not be asked for' };
        throw error;
      }
      if (reply.finish !== 'length') return { ok: false, detail: `finish reason ${reply.finish ?? 'missing'}, not length` };
      return { ok: true, detail: 'finish reason length' };
    },
  },
];

let failed = 0;
let skipped = 0;
for (const check of checks) {
  let result;
  try {
    result = await check.run();
  } catch (error) {
    let detail = error.message;
    if (error.status) detail = `the endpoint answered ${error.status}`;
    else if (error.name === 'APIUserAbortError' || error.name === 'TimeoutError' || error.name === 'APIConnectionTimeoutError') {
      detail = `no complete answer within ${timeoutSeconds} seconds`;
    }
    result = { ok: false, detail };
  }
  if (result.skip) skipped++;
  else if (!result.ok) failed++;
  console.log(`${result.skip ? 'SKIP' : result.ok ? 'PASS' : 'FAIL'}  ${check.name}: ${result.detail}`);
}
const passed = checks.length - failed - skipped;
console.log(`${passed} of ${checks.length} passed${skipped ? `, ${skipped} skipped` : ''} for ${values.model} at ${values['base-url']}`);
process.exit(failed === 0 ? 0 : 1);
