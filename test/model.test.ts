import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MAX_CALLS, MAX_REPLY_BYTES, ModelClient, ModelError } from '../server/model/client.js';
import { ThinkFilter } from '../server/model/think.js';
import { startFakeModel } from './helpers/fake-model.js';

function filtered(chunks: string[]): string {
  const filter = new ThinkFilter();
  return chunks.map((c) => filter.push(c)).join('') + filter.end();
}

test('reasoning in think tags is dropped, even when a tag is split across chunks', () => {
  assert.equal(filtered(['<think>plan</think>\n\nHello']), 'Hello');
  assert.equal(filtered(['<thi', 'nk>plan</th', 'ink>Hi ', 'there']), 'Hi there');
  assert.equal(filtered(['a < b and <t', 'able>']), 'a < b and <table>');
  assert.equal(filtered(['no tags at all']), 'no tags at all');
  assert.equal(filtered(['<think>never closed']), '');
  assert.equal(filtered(['ends with <thi']), 'ends with <thi');
});

test('text streams, reasoning is hidden, and parallel tool calls with repeated ids stay apart', async () => {
  const model = await startFakeModel();
  model.push({
    think: 'let me think',
    reasoning: 'hidden',
    text: 'Checking.',
    toolCalls: [
      { name: 'list_jobs', arguments: '{"cluster":"a"}' },
      { name: 'list_jobs', arguments: '{"cluster":"b"}' },
    ],
  });
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 });
  const seen: string[] = [];
  const reply = await client.reply([{ role: 'user', content: 'hi' }], [{ name: 'list_jobs', parameters: { type: 'object' } }], new AbortController().signal, (t) => seen.push(t));
  assert.equal(reply.text, 'Checking.');
  assert.equal(seen.join(''), 'Checking.');
  assert.ok(seen.length > 1, 'text arrives in pieces');
  assert.deepEqual(reply.toolCalls, [
    { name: 'list_jobs', arguments: '{"cluster":"a"}' },
    { name: 'list_jobs', arguments: '{"cluster":"b"}' },
  ]);
  assert.equal(reply.cutOff, false);
  assert.deepEqual(model.received[0]?.tools, ['list_jobs']);
  assert.equal(model.received[0]?.authorization, undefined, 'no key, no authorization header');
  await model.close();
});

test('a response cut off at its length limit is reported', async () => {
  const model = await startFakeModel();
  model.push({ toolCalls: [{ name: 'cancel_job', arguments: '{"job_id":"1' }], finish: 'length' });
  const client = new ModelClient({ baseURL: model.url, model: 'm', apiKey: 'k', timeoutMs: 5000 });
  const reply = await client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {});
  assert.equal(reply.cutOff, true);
  assert.equal(model.received[0]?.authorization, 'Bearer k');
  await model.close();
});

test('the client makes no retries and obeys its limit, including mid-stream', async () => {
  const model = await startFakeModel();
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 300 });
  model.push({ status: 500 });
  await assert.rejects(client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {}), (e: ModelError) => e.kind === 'failed' && /500/.test(e.message));
  assert.equal(model.received.length, 1, 'no retry after a 500');

  model.push({ text: 'partial', hang: true });
  const started = Date.now();
  await assert.rejects(client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {}), (e: ModelError) => e.kind === 'timeout');
  assert.ok(Date.now() - started < 2000);
  assert.equal(model.received.length, 2);
  await model.close();
});

test('stopping aborts the model request', async () => {
  const model = await startFakeModel();
  model.push({ text: 'partial', hang: true });
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 10_000 });
  const stop = new AbortController();
  const pending = client.reply([{ role: 'user', content: 'x' }], [], stop.signal, () => stop.abort());
  await assert.rejects(pending, (e: ModelError) => e.kind === 'stopped');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(model.received[0]?.aborted, true);
  await model.close();
});

test('the fake model refuses a tool call with no tool message', async () => {
  const model = await startFakeModel();
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 });
  const history = [
    { role: 'user' as const, content: 'x' },
    { role: 'assistant' as const, content: null, tool_calls: [{ id: 'a', type: 'function' as const, function: { name: 'list_jobs', arguments: '{}' } }] },
    { role: 'user' as const, content: 'y' },
  ];
  await assert.rejects(client.reply(history, [], new AbortController().signal, () => {}), (e: ModelError) => /400/.test(e.message));
  await model.close();
});

test('the reply carries the prompt size when the endpoint reports usage, and max_tokens is sent only when given', async () => {
  const model = await startFakeModel();
  model.push({ text: 'hi', promptTokens: 1234 }, { text: 'again' }, { text: 'plain' });
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000, maxTokens: 8192 });
  const reply = await client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {});
  assert.equal(reply.text, 'hi');
  assert.equal(reply.promptTokens, 1234);
  assert.equal(model.received[0]?.askedUsage, true);
  assert.equal(model.received[0]?.maxTokens, 8192);
  const plain = await client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {});
  assert.equal(plain.promptTokens, undefined, 'an endpoint that sends no usage leaves it out');
  await new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 }).reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {});
  assert.equal(model.received[2]?.maxTokens, undefined, 'no max_tokens unless given');
  await model.close();
});

test('an endpoint that refuses stream_options is asked again without it, and that model is not asked for usage after', async () => {
  const model = await startFakeModel({ refuseStreamOptions: true });
  model.push({ text: 'first' }, { text: 'second' }, { text: 'other' });
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 });
  const first = await client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {});
  assert.equal(first.text, 'first');
  assert.equal(first.promptTokens, undefined);
  const second = await client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {});
  assert.equal(second.text, 'second');
  assert.deepEqual(model.received.map((r) => r.askedUsage), [true, false, false]);
  const other = await client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {}, 'checker');
  assert.equal(other.text, 'other');
  assert.deepEqual(model.received.slice(3).map((r) => r.askedUsage), [true, false], 'another model on the endpoint is asked first');
  await model.close();
});

test('an unrelated 400 is sent once and fails, and usage is still asked for', async () => {
  const model = await startFakeModel();
  model.push({ status: 400, error: 'bad request' }, { text: 'ok' });
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 });
  await assert.rejects(client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {}), (e: ModelError) => /400/.test(e.message) && !e.tooLong);
  assert.equal(model.received.length, 1, 'sent once');
  await client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {});
  assert.deepEqual(model.received.map((r) => r.askedUsage), [true, true]);
  await model.close();
});

test('a refusal as too long for the context is reported as such', async () => {
  const model = await startFakeModel();
  model.push({ status: 400, error: "This model's maximum context length is 32768 tokens. However, your messages resulted in 40000 tokens." });
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 });
  await assert.rejects(client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {}), (e: ModelError) => e.tooLong && e.kind === 'failed');
  assert.equal(model.received.length, 1);
  await model.close();
});

test('only a refusal about the prompt or context length counts as too long, and the endpoint\'s words are kept on one line', async () => {
  const model = await startFakeModel();
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 });
  const refusal = async (error: string): Promise<ModelError> => {
    model.push({ status: 400, error });
    try {
      await client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {});
    } catch (e) {
      return e as ModelError;
    }
    throw new Error('the request did not fail');
  };
  const tooLong = [
    "This model's maximum context length is 32768 tokens. However, your messages resulted in 40000 tokens.",
    'Input is too long: context length exceeded',
    'prompt is too long: 210000 tokens > 200000 maximum',
    'The request exceeds the context window of this model',
    'Requested 40000 tokens, but the maximum is 32768',
  ];
  for (const error of tooLong) assert.equal((await refusal(error)).tooLong, true, error);
  const other = [
    'max_tokens is too large: 10000. This model supports at most 4096 completion tokens, whereas you provided 10000.',
    "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
    'max_tokens must be at least 1, got 0.',
    "Invalid 'messages[2].tool_calls': each tool call needs an id; 3 tokens could not be parsed.",
  ];
  for (const error of other) assert.equal((await refusal(error)).tooLong, false, error);

  const long = await refusal(`first line\nsecond line ${'z'.repeat(1000)}`);
  assert.ok(long.detail!.startsWith('400 first line second line z'));
  assert.ok(!long.detail!.includes('\n') && long.detail!.length <= 301);
  await model.close();
});

test('tool calls numbered out of order come back in order, and one numbered outside the allowed range is refused at once', async () => {
  const model = await startFakeModel();
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 });
  const ask = () => client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {});
  model.push({
    deltas: [
      { tool_calls: [{ index: 5, id: 'b', type: 'function', function: { name: 'second', arguments: '{}' } }] },
      { tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'first', arguments: '{"n":' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '1}' } }] },
    ],
  });
  assert.deepEqual((await ask()).toolCalls, [
    { name: 'first', arguments: '{"n":1}' },
    { name: 'second', arguments: '{}' },
  ]);

  for (const index of [MAX_CALLS, 4294967294, -1, 1.5]) {
    model.push({ deltas: [{ tool_calls: [{ index, id: 'a', type: 'function', function: { name: 'x', arguments: '{}' } }] }] });
    const started = Date.now();
    await assert.rejects(ask(), (e: ModelError) => e instanceof ModelError && e.kind === 'failed' && /malformed/.test(e.message), String(index));
    assert.ok(Date.now() - started < 1000, `index ${index} is refused quickly`);
  }
  model.push({ deltas: [{ tool_calls: [{ index: MAX_CALLS - 1, id: 'a', type: 'function', function: { name: 'last', arguments: '{}' } }] }] });
  assert.deepEqual((await ask()).toolCalls, [{ name: 'last', arguments: '{}' }]);
  await model.close();
});

test('a reply longer than the limit ends as a failure, whether the excess is text or tool arguments', async () => {
  const model = await startFakeModel();
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 });
  const ask = () => client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {});
  const third = 'a'.repeat(Math.ceil(MAX_REPLY_BYTES / 3) + 1);

  model.push({ deltas: [{ content: third }, { content: third }, { content: third }, { content: 'never seen' }] });
  await assert.rejects(ask(), (e: ModelError) => e instanceof ModelError && e.kind === 'failed' && /longer than/.test(e.message));

  model.push({
    text: 'some text',
    deltas: [
      { tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'write_file', arguments: third } }] },
      { tool_calls: [{ index: 0, function: { arguments: third } }] },
      { tool_calls: [{ index: 1, id: 'b', type: 'function', function: { name: 'write_file', arguments: third } }] },
    ],
  });
  await assert.rejects(ask(), (e: ModelError) => e instanceof ModelError && e.kind === 'failed' && /longer than/.test(e.message));

  const half = 'é'.repeat(Math.floor(MAX_REPLY_BYTES / 4) - 8);
  model.push({ deltas: [{ content: half }, { tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'n', arguments: half } }] }] });
  const ok = await ask();
  assert.equal(ok.text.length, half.length, 'a reply just under the limit, counted in bytes, is kept whole');
  await model.close();
});

test('a redirect from the model endpoint is a failure and is not followed', async () => {
  const model = await startFakeModel();
  model.push({ text: 'should not be reached' });
  const redirector = createServer((request, response) => {
    response.writeHead(307, { location: `${model.url}/chat/completions` });
    response.end();
  });
  await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
  const { port } = redirector.address() as AddressInfo;
  const client = new ModelClient({ baseURL: `http://127.0.0.1:${port}/v1`, model: 'm', apiKey: 'k', timeoutMs: 5000 });
  await assert.rejects(client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {}), (e: ModelError) => e instanceof ModelError && e.kind === 'failed');
  assert.equal(model.received.length, 0, 'the other server got no request');
  redirector.closeAllConnections();
  await new Promise((resolve) => redirector.close(resolve));
  await model.close();
});

test('a refusal carries its status, and an unreachable endpoint is marked as a network failure', async () => {
  const model = await startFakeModel();
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 });
  model.push({ status: 503 });
  await assert.rejects(client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {}), (e: ModelError) => e.status === 503 && e.network !== true);
  await model.close();
  const gone = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 });
  await assert.rejects(gone.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, () => {}), (e: ModelError) => e.network === true && e.status === undefined);
});

test('only a failure to connect is a network failure', async () => {
  const model = await startFakeModel();
  const ask = (client: ModelClient, onText: (t: string) => void = () => {}) =>
    client.reply([{ role: 'user', content: 'x' }], [], new AbortController().signal, onText).then(
      () => assert.fail('expected a failure'),
      (e: unknown) => e as ModelError,
    );
  const client = new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 5000 });
  model.push({ text: 'hello' });
  const thrown = await ask(client, () => {
    throw new Error('callback broke');
  });
  assert.notEqual(thrown.network, true, 'an exception from the text callback');
  await model.close();

  const consoleError = console.error;
  console.error = () => {}; // the library reports the unparsable chunk
  const broken = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: {not json\n\n');
  });
  await new Promise<void>((resolve) => broken.listen(0, '127.0.0.1', resolve));
  const { port } = broken.address() as AddressInfo;
  const malformed = await ask(new ModelClient({ baseURL: `http://127.0.0.1:${port}/v1`, model: 'm', timeoutMs: 5000 }));
  console.error = consoleError;
  assert.notEqual(malformed.network, true, 'a malformed stream');
  broken.closeAllConnections();
  await new Promise((resolve) => broken.close(resolve));

  const redirector = createServer((_request, response) => {
    response.writeHead(307, { location: 'http://127.0.0.1:1/' });
    response.end();
  });
  await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
  const redirected = await ask(new ModelClient({ baseURL: `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/v1`, model: 'm', timeoutMs: 5000 }));
  assert.notEqual(redirected.network, true, 'a redirect refusal');
  redirector.closeAllConnections();
  await new Promise((resolve) => redirector.close(resolve));

  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const closedPort = (closed.address() as AddressInfo).port;
  await new Promise((resolve) => closed.close(resolve));
  const refused = await ask(new ModelClient({ baseURL: `http://127.0.0.1:${closedPort}/v1`, model: 'm', timeoutMs: 5000 }));
  assert.equal(refused.network, true, 'a closed port');
});
