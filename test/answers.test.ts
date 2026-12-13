import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { EventType } from '@ag-ui/core';
import type { Conversation } from '../shared/conversation.js';
import { exportMarkdown } from '../server/agent/export.js';
import { createApp } from '../server/http/app.js';
import { harness, type Harness } from './helpers/harness.js';

const BASE = '/pun/sys/ood-agent';

async function serve(h: Harness): Promise<{ url: string; origin: string; server: Server }> {
  const app = createApp({ base: BASE, publicDir: '/nonexistent', state: { enabled: true, settings: h.settings, store: h.store, runner: h.runner, connections: h.connections, probe: h.startServer } });
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url: `${origin}${BASE}`, origin, server };
}

const view = async (url: string, id: string) => (await (await fetch(`${url}/api/threads/${id}`)).json()) as { retry: boolean; ratings: Record<string, string> };

test('trying again replaces the last answer, keeps the old one aside, and the model does not see it', async () => {
  const h = await harness();
  const { url, server } = await serve(h);
  const id = h.conversation();
  h.model.push({ toolCalls: [{ name: 'list_jobs', arguments: '{}' }] }, { text: 'First answer.' });
  await h.say('what is running?');
  assert.equal((await view(url, id)).retry, true);

  h.model.push({ text: 'Second answer.' });
  const events = await h.run({ forwardedProps: { regenerate: true } });
  assert.ok(events.some((e) => e.type === EventType.TEXT_MESSAGE_CONTENT));

  const saved = h.store.read(id);
  assert.deepEqual(saved.messages.map((m) => [m.role, m.content]), [['user', 'what is running?'], ['assistant', 'Second answer.']]);
  assert.equal(saved.replaced?.length, 1);
  assert.equal(saved.replaced?.[0]?.after, saved.messages[0]?.id);
  assert.deepEqual(saved.replaced?.[0]?.messages.map((m) => m.role), ['assistant', 'tool', 'assistant']);
  const sent = h.model.received.at(-1)!.messages;
  assert.equal(sent.at(-1)?.role, 'user', 'the model sees the question again, not the replaced answer');
  assert.ok(!JSON.stringify(sent).includes('First answer.'));

  const exported = exportMarkdown(saved, 'Assistant');
  assert.match(exported, /### Earlier answer, tried again .*\n\nFirst answer\./);
  assert.ok(exported.indexOf('First answer.') < exported.indexOf('Second answer.'));
  server.close();
  await h.close();
});

test('an answer that asked for a change is never tried again', async () => {
  const h = await harness();
  const { url, server } = await serve(h);
  const id = h.conversation();
  h.model.push({ toolCalls: [{ name: 'cancel_job', arguments: '{"job_id":"5"}' }] });
  const asked = await h.say('cancel job 5');
  const card = (asked.at(-1) as unknown as { outcome: { interrupts: Array<{ id: string }> } }).outcome.interrupts[0]!;
  assert.equal((await view(url, id)).retry, false, 'not while its card waits');
  h.model.push({ text: 'Left it running.' });
  await h.answer([{ interruptId: card.id, approve: false }]);
  assert.equal((await view(url, id)).retry, false, 'not after the change was declined either');
  await assert.rejects(h.run({ forwardedProps: { regenerate: true } }), (error: Error & { status?: number }) => error.status === 409 && /asked for a change/.test(error.message));
  assert.equal(h.store.read(id).replaced, undefined);
  server.close();
  await h.close();
});

test('trying again takes no new message, and needs an answer to replace', async () => {
  const h = await harness();
  await assert.rejects(h.run({ forwardedProps: { regenerate: true } }), (error: Error & { status?: number }) => error.status === 409);
  await assert.rejects(
    h.say('hello', { forwardedProps: { regenerate: true } }),
    (error: Error & { status?: number }) => error.status === 400,
  );
  await h.close();
});

test('an answer is rated as in ACCESS, the rating replaces the last one, and nothing else moves', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const id = h.conversation();
  h.model.push({ toolCalls: [{ name: 'list_jobs', arguments: '{}' }] }, { text: 'An answer.' });
  await h.say('a question');
  const saved = h.store.read(id);
  const answer = saved.messages.filter((m) => m.role === 'assistant').at(-1)!.id;
  const step = saved.messages.find((m) => m.role === 'assistant')!.id;
  const question = saved.messages.find((m) => m.role === 'user')!.id;
  const rate = (mid: string, body: unknown, from = origin) =>
    fetch(`${url}/api/threads/${id}/messages/${mid}/rating`, { method: 'PUT', headers: { origin: from, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const first = await rate(answer, { rating: 'not_helpful', feedback: 'wrong queue' });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { message_id: answer, rating: 'not_helpful' });
  assert.equal((await rate(answer, { rating: 'not_helpful', feedback: 'x'.repeat(500) })).status, 200, 'up to 500 characters');
  assert.equal((await rate(answer, { rating: 'not_helpful', feedback: '🧪'.repeat(500) })).status, 200, 'an emoji is one character');
  assert.equal((await rate(answer, { rating: 'not_helpful', feedback: '🧪'.repeat(501) })).status, 400, 'and 501 of them are too many');
  for (const feedback of ['fine', 'x'.repeat(2001), 7]) assert.equal((await rate(answer, { rating: 'helpful', feedback })).status, 200, 'text on a helpful rating is ignored, not refused');
  assert.equal((await rate(answer, { rating: 'helpful' })).status, 200);
  assert.deepEqual((await (await fetch(`${url}/api/threads/${id}/ratings`)).json()), { ratings: { [answer]: 'helpful' } });
  assert.deepEqual((await view(url, id)).ratings, { [answer]: 'helpful' });
  const after = h.store.read(id);
  assert.equal(after.updatedAt, saved.updatedAt);
  assert.ok(!JSON.stringify(after).includes('wrong queue'), 'feedback text is not kept until it has somewhere to go');
  assert.doesNotMatch(exportMarkdown(after, 'Assistant'), /helpful/, 'ratings are for the site, not the export');

  for (const body of [{ rating: 'up' }, { rating: null }, {}, { rating: 'not_helpful', feedback: 7 }, { rating: 'not_helpful', feedback: 'x'.repeat(501) }]) {
    assert.equal((await rate(answer, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await rate(question, { rating: 'helpful' })).status, 404, 'only answers are rated');
  assert.equal((await rate(step, { rating: 'helpful' })).status, 404, 'only the answer that ends the exchange');
  assert.equal((await rate(answer, { rating: 'helpful' }, 'http://evil.example')).status, 403);
  server.close();
  await h.close();
});

test('a try-again that fails gives the question its earlier answer back', async () => {
  const h = await harness();
  const { url, server } = await serve(h);
  const id = h.conversation();
  h.model.push({ text: 'The answer to keep.' });
  await h.say('a question');
  h.model.push({ status: 500 });
  await h.run({ forwardedProps: { regenerate: true } });
  const saved = h.store.read(id);
  assert.deepEqual(saved.messages.map((m) => m.content), ['a question', 'The answer to keep.']);
  assert.equal(saved.replaced?.length ?? 0, 0);
  assert.equal((await view(url, id)).retry, true, 'and it can be tried again');
  server.close();
  await h.close();
});

test('an answer that reports a change approved under a later question is not tried again', async () => {
  const h = await harness();
  const { url, server } = await serve(h);
  const id = h.conversation();
  h.model.push({ toolCalls: [{ name: 'cancel_job', arguments: '{"job_id":"5"}' }] });
  const asked = await h.say('cancel job 5');
  const card = (asked.at(-1) as unknown as { outcome: { interrupts: Array<{ id: string }> } }).outcome.interrupts[0]!;
  h.model.push({ text: 'Jobs look fine.' });
  await h.say('how are my jobs?', { resume: [{ interruptId: card.id, status: 'cancelled' }] });
  h.model.push({ text: 'Cancelled job 5.' });
  await h.answer([{ interruptId: h.runner.waiting(h.store.read(id))[0]!.id, approve: true }]);
  assert.equal((await view(url, id)).retry, false);
  await assert.rejects(h.run({ forwardedProps: { regenerate: true } }), (error: Error & { status?: number }) => error.status === 409 && /reports on a change/.test(error.message));
  server.close();
  await h.close();
});

test('an export names the model that wrote an answer, and a move', () => {
  const at = new Date(0).toISOString();
  const conversation: Conversation = {
    id: 'AAAAAAAAAAAAAAAAAAAAAA', title: 'T', createdAt: at, updatedAt: at, runIds: [], turn: { steps: 0, elapsedMs: 0, declined: [] }, calls: [],
    messages: [
      { id: 'u1', role: 'user', content: 'one', createdAt: at },
      { id: 'a1', role: 'assistant', content: 'First.', createdAt: at, model: { entry: 'a', host: 'llm.example.edu', project: 'pzs0694' } },
      { id: 'u2', role: 'user', content: 'two', createdAt: at },
      { id: 'a2', role: 'assistant', content: 'Second.', createdAt: at, model: { entry: 'b', host: 'llm.example.edu', moved_from: 'a', moved_why: 'unavailable' } },
      { id: 'u3', role: 'user', content: 'three', createdAt: at },
      { id: 'a3', role: 'assistant', content: 'Third.', createdAt: at, model: { entry: 'b', host: 'llm.example.edu', moved_from: 'a', moved_why: 'access' } },
      { id: 'u4', role: 'user', content: 'four', createdAt: at },
      { id: 'a4', role: 'assistant', content: 'Fourth.', createdAt: at },
    ],
  };
  const text = exportMarkdown(conversation, 'Assistant', new Date(0));
  assert.match(text, /First\.\n\nModel: a \(llm\.example\.edu, project pzs0694\)\n/);
  assert.match(text, /Second\.\n\nModel: b \(llm\.example\.edu, after a was unavailable\)\n/);
  assert.match(text, /Third\.\n\nModel: b \(llm\.example\.edu, after access changed\)\n/);
  assert.equal((text.match(/^Model: /gm) ?? []).length, 3, 'an answer with no recorded model has no line');
});
