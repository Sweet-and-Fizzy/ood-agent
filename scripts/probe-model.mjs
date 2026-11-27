// Checks that a chat completions endpoint behaves the way ood-agent needs
// before anyone relies on it. Six checks, each looking at one thing: a
// streamed answer, one tool call, two tool calls in one reply, an answer
// that uses a tool's result, how reasoning text arrives, and a response cut
// off at its length limit.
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

/**
 * One streamed request, kept raw: every content piece, reasoning field and
 * tool call part. Takes the user's question, or the whole conversation.
 */
async function ask(content, extra = {}) {
  const stream = await client.chat.completions.create({
    model: values.model,
    stream: true,
    messages: typeof content === 'string' ? [{ role: 'user', content }] : content,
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

/** The text the app would show: reasoning in <think> tags removed. */
function shown(text) {
  return text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

const JOB_ID = '4242917';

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
      const text = shown(reply.text);
      if (text === '') return { ok: false, detail: 'no answer after the result' };
      if (!text.includes(JOB_ID)) return { ok: false, detail: `the answer does not mention job ${JOB_ID} from the result` };
      return { ok: true, detail: `names job ${JOB_ID}` };
    },
  },
  {
    name: 'reasoning',
    async run() {
      const reply = await ask('Is 391 a prime number? Answer yes or no, then one sentence on why.');
      const opened = (reply.text.match(/<think>/g) ?? []).length;
      const closed = (reply.text.match(/<\/think>/g) ?? []).length;
      if (opened > closed) return { ok: false, detail: 'a <think> tag is never closed, so the app would hide the whole answer' };
      // A template that opens the tag in the prompt leaves the reply starting
      // inside the reasoning, so only the closing tag arrives.
      if (closed > 0 && (opened === 0 || reply.text.indexOf('</think>') < reply.text.indexOf('<think>'))) {
        return {
          ok: false,
          detail: "a </think> arrives with no <think> before it, so the app would show the reasoning; turn on the server's reasoning parser",
        };
      }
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
