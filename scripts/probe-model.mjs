// Checks that a chat completions endpoint behaves the way ood-agent needs
// before anyone relies on it. Five requests, each looking at one thing:
// a streamed answer, one tool call, two tool calls in one reply, how
// reasoning text arrives, and a response cut off at its length limit.
//
//   node scripts/probe-model.mjs --base-url https://llm.example.edu/v1 --model qwen3-32b [--key-file ~/key]
//
// Exits 0 when every check passes and 1 when any fails.
import OpenAI from 'openai';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    'base-url': { type: 'string' },
    model: { type: 'string' },
    'key-file': { type: 'string' },
    timeout: { type: 'string', default: '120' },
  },
});
if (!values['base-url'] || !values.model) {
  console.error('usage: probe-model.mjs --base-url URL --model NAME [--key-file PATH] [--timeout SECONDS]');
  process.exit(2);
}
const keyFile = values['key-file']?.replace(/^~(?=\/)/, homedir());
const apiKey = keyFile ? readFileSync(keyFile, 'utf8').trim() : undefined;

const client = new OpenAI({
  baseURL: values['base-url'],
  apiKey: apiKey ?? 'none',
  maxRetries: 0,
  timeout: Number(values.timeout) * 1000,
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

/** One streamed request, kept raw: every content piece, reasoning field and tool call part. */
async function ask(content, extra = {}) {
  const stream = await client.chat.completions.create({
    model: values.model,
    stream: true,
    messages: [{ role: 'user', content }],
    ...extra,
  });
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
    name: 'reasoning',
    async run() {
      const reply = await ask('Is 391 a prime number? Answer yes or no, then one sentence on why.');
      const opened = (reply.text.match(/<think>/g) ?? []).length;
      const closed = (reply.text.match(/<\/think>/g) ?? []).length;
      if (opened > closed) return { ok: false, detail: 'a <think> tag is never closed, so the app would hide the whole answer' };
      const visible = reply.text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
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
      const reply = await ask('Write a five hundred word story about a lighthouse.', { max_tokens: 16 });
      if (reply.finish !== 'length') return { ok: false, detail: `finish reason ${reply.finish ?? 'missing'}, not length` };
      return { ok: true, detail: 'finish reason length' };
    },
  },
];

let failed = 0;
for (const check of checks) {
  let result;
  try {
    result = await check.run();
  } catch (error) {
    result = { ok: false, detail: error.status ? `the endpoint answered ${error.status}` : error.message };
  }
  if (!result.ok) failed++;
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${check.name}: ${result.detail}`);
}
console.log(`${checks.length - failed} of ${checks.length} passed for ${values.model} at ${values['base-url']}`);
process.exit(failed === 0 ? 0 : 1);
