import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ModelClient, ModelError } from '../server/model/client.js';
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
