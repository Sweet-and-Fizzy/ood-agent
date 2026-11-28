import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aguiMessages } from '../server/agent/history.js';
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
