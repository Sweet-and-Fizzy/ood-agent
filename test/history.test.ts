import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aguiMessages } from '../server/agent/history.js';
import { readItems } from '../server/agent/reads.js';
import { exportMarkdown } from '../server/agent/export.js';
import { newTurn, type Conversation, type Message } from '../shared/conversation.js';
import { aggregateChart } from './helpers/chart.js';
import { harness } from './helpers/harness.js';

const at = '2026-11-28T12:00:00.000Z';
const instance = { name: 'XDMoD', url: 'https://xdmod.example.edu' };
const chart = (name: string) => aggregateChart({ instance, categories: [{ name, value: 2 }, { name: `${name}-2`, value: 1 }] }) as never;

function conversation(messages: Message[]): Conversation {
  return { id: 'c', title: 't', createdAt: at, updatedAt: at, messages, calls: [], runIds: [], turn: newTurn() };
}

type Charted = { id: string; metadata?: { charts?: { toolCallId: string; chart: { categories: { name: string }[] }; instance: unknown }[]; incomplete?: string } };

test('replay puts the turn\'s charts on the turn\'s last assistant message, with toolCallId', () => {
  const call = (id: string) => ({ id, name: 'xdmod__usage_chart', arguments: '{}' });
  const replayed = aguiMessages(conversation([
    { id: 'u1', role: 'user', content: 'q1', createdAt: at },
    { id: 'a1', role: 'assistant', content: '', toolCalls: [call('t1'), call('t2')], createdAt: at },
    { id: 'm1', role: 'tool', toolCallId: 't1', content: 'one', chart: chart('one'), createdAt: at },
    { id: 'm2', role: 'tool', toolCallId: 't2', content: 'two', createdAt: at },
    { id: 'a2', role: 'assistant', content: '', toolCalls: [call('t3')], createdAt: at },
    { id: 'm3', role: 'tool', toolCallId: 't3', content: 'three', chart: chart('three'), createdAt: at },
    { id: 'a3', role: 'assistant', content: 'Answer one.', incomplete: 'stopped', createdAt: at },
    { id: 'u2', role: 'user', content: 'q2', createdAt: at },
    { id: 'a4', role: 'assistant', content: 'Answer two.', createdAt: at },
  ])) as unknown as Charted[];
  const byId = Object.fromEntries(replayed.map((m) => [m.id, m]));
  const charts = byId.a3?.metadata?.charts ?? [];
  assert.deepEqual(charts.map((c) => [c.toolCallId, c.chart.categories[0]!.name]), [['t1', 'one'], ['t3', 'three']]);
  assert.deepEqual(charts.map((c) => c.instance), [instance, instance]);
  assert.equal(byId.a3?.metadata?.incomplete, 'stopped', 'other metadata stays');
  for (const id of ['a1', 'a2', 'a4', 'm1', 'm3']) assert.equal(byId[id]?.metadata?.charts, undefined, id);
  assert.ok(!JSON.stringify(byId.m1).includes('categories'), 'the tool message carries no chart');
});

test('after regenerate, the replaced answer\'s chart is not replayed, and restoring it brings it back', async () => {
  const h = await harness({}, undefined, { servers: { xdmod: { display: 'XDMoD', chart: aggregateChart(), charts: { origin: 'https://xdmod.example.edu' } } } });
  try {
    const id = h.conversation();
    const chartsNow = () => (aguiMessages(h.store.read(id)) as unknown as Charted[]).flatMap((m) => m.metadata?.charts ?? []);
    h.model.push({ toolCalls: [{ name: 'xdmod__usage_chart', arguments: '{}' }] }, { text: 'See the chart.' });
    await h.say('jobs by resource');
    assert.equal(chartsNow().length, 1);

    // A try-again that fails gives the earlier answer back, chart and all.
    h.model.push({ status: 500 });
    await h.run({ forwardedProps: { regenerate: true } });
    assert.equal(chartsNow().length, 1);

    h.model.push({ text: 'No chart this time.' });
    await h.run({ forwardedProps: { regenerate: true } });
    assert.deepEqual(chartsNow(), []);
    const kept = h.store.read(id).replaced?.at(-1)?.messages.find((m) => m.role === 'tool');
    assert.ok(kept?.role === 'tool' && kept.chart, 'the chart is kept with the replaced answer');
  } finally {
    await h.close();
  }
});

/** A turn whose answer has text, a read and a host call beside it, and the host call's answer. */
function withHostCall(): Conversation {
  return conversation([
    { id: 'u1', role: 'user', content: 'what is in jira?', createdAt: at },
    { id: 'a0', role: 'assistant', content: '', toolCalls: [{ id: 'h0', name: 'suggest_connect', arguments: '{"server":"jira"}', host: true }], createdAt: at },
    { id: 'm0', role: 'tool', toolCallId: 'h0', content: 'Seen by the model alone.', host: true, createdAt: at },
    { id: 'a1', role: 'assistant', content: 'Let me look.', toolCalls: [{ id: 't1', name: 'list_jobs', arguments: '{}' }], createdAt: at },
    { id: 'm1', role: 'tool', toolCallId: 't1', content: 'no jobs', createdAt: at },
    { id: 'a2', role: 'assistant', content: 'You need Jira for that.', toolCalls: [{ id: 'h1', name: 'suggest_connect', arguments: '{"server":"jira"}', host: true }], createdAt: at },
    { id: 'm2', role: 'tool', toolCallId: 'h1', content: 'A Connect Jira button is shown under the answer.', host: true, createdAt: at },
  ]);
}

test('replay leaves out a host call and its tool message', () => {
  const replayed = aguiMessages(withHostCall()) as unknown as { id: string; role: string; toolCalls?: { id: string }[] }[];
  assert.deepEqual(replayed.map((m) => m.id), ['u1', 'a1', 'm1', 'a2'], 'no empty entry for a step of host calls alone');
  assert.deepEqual(replayed.find((m) => m.id === 'a1')?.toolCalls?.map((c) => c.id), ['t1']);
  assert.equal(replayed.find((m) => m.id === 'a2')?.toolCalls, undefined, 'no tool row for the host call');
});

test('readItems skips a host call\'s tool message', () => {
  assert.deepEqual(readItems(withHostCall()).map((item) => item.toolCallId), ['t1']);
});

test('the export leaves out host calls and their results', () => {
  const exported = exportMarkdown(withHostCall(), 'Assistant', new Date(0));
  assert.match(exported, /### Tool: .*\(`list_jobs`\)/);
  assert.doesNotMatch(exported, /suggest_connect|Suggest connecting/);
  assert.doesNotMatch(exported, /Connect Jira button|Seen by the model alone/);
  assert.match(exported, /You need Jira for that\./);
});

test('aguiMessages carries connectNeeded on the user message', () => {
  const needed = [{ server: 'jira', reason: 'broken' as const }];
  const replayed = aguiMessages(conversation([
    { id: 'u1', role: 'user', content: 'q1', connectNeeded: needed, createdAt: at },
    { id: 'a1', role: 'assistant', content: 'Answer one.', createdAt: at },
    { id: 'u2', role: 'user', content: 'q2', createdAt: at },
  ])) as unknown as { id: string; metadata?: { connectNeeded?: unknown } }[];
  const byId = Object.fromEntries(replayed.map((m) => [m.id, m]));
  assert.deepEqual(byId.u1?.metadata, { connectNeeded: needed });
  assert.equal(byId.u2?.metadata, undefined);
  assert.equal(byId.a1?.metadata, undefined);
});
