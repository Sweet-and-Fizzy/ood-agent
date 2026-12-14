// The runner with a catalog of models: each conversation is pinned to the
// model it started on, chosen again from the user's current groups on every
// turn, and moved only within its class or to a stricter one.
import assert from 'node:assert/strict';
import { userInfo } from 'node:os';
import { test } from 'node:test';
import { EventType } from '@ag-ui/core';
import type { AssistantMessage, Conversation } from '../shared/conversation.js';
import { OUT_OF_DATE } from '../server/agent/context.js';
import { aguiMessages } from '../server/agent/history.js';
import { FALLBACK_TOO_SMALL, GROUPS_UNAVAILABLE, readRunInput } from '../server/agent/run.js';
import { GroupsUnavailable } from '../server/models/groups.js';
import { randomId } from '../server/store/files.js';
import { finished, harness, interrupts, text, type CatalogOptions, type Harness } from './helpers/harness.js';
import type { FakeModel } from './helpers/fake-model.js';

const UNAVAILABLE = 'The model this conversation uses is unavailable right now. Try again later, or start a new conversation.';
const ACCESS_CHANGED = "Your access to models has changed, so this conversation can't continue. Start a new conversation.";
const CHOOSE_PROJECT = 'Choose which project to use for this conversation.';

const entry = (cls: 'general' | 'restricted', extra: Record<string, unknown> = {}) => ({ name: 'm', class: cls, window_tokens: 131072, ...extra });
const read = (path: string, size: number) => ({ name: 'read_file', arguments: JSON.stringify({ path, size }) });
const cancel = (job: string) => ({ name: 'cancel_job', arguments: JSON.stringify({ job_id: job }) });

/** The user's groups, which a test changes between turns. */
function groupsOf(initial: string[]): { set: (next: string[]) => void; fail: (on: boolean) => void; groups: () => Promise<string[]> } {
  let current = initial;
  let failing = false;
  return {
    set: (next) => (current = next),
    fail: (on) => (failing = on),
    groups: async () => {
      if (failing) throw new GroupsUnavailable('id: cannot find name for group ID 1234');
      return current;
    },
  };
}

/** Two general entries, a and b, for everyone. */
function generalPair(groups: () => Promise<string[]>, extra: Partial<CatalogOptions> = {}): CatalogOptions {
  return { entries: { a: entry('general'), b: entry('general') }, access: { rules: [{ use: ['a', 'b'] }] }, groups, ...extra };
}

/** General a and b for everyone, restricted r for the hipaa groups. */
function withRestricted(groups: () => Promise<string[]>): CatalogOptions {
  return {
    entries: { a: entry('general'), b: entry('general'), r: entry('restricted') },
    access: { restricted: [{ groups: ['hipaa-*'], use: ['r'] }], rules: [{ use: ['a', 'b'] }] },
    groups,
  };
}

function stored(h: Harness, id = h.conversation()): Conversation {
  return h.store.read(id);
}

function answers(c: Conversation): AssistantMessage[] {
  return c.messages.filter((m): m is AssistantMessage => m.role === 'assistant');
}

function requests(fake: FakeModel): number {
  return fake.conversation().length;
}

/** Runs `body` with stderr captured, returning what was written. */
async function stderrOf(body: () => Promise<void>): Promise<string> {
  const logged: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => (logged.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    await body();
  } finally {
    process.stderr.write = write;
  }
  return logged.join('');
}

test('policy run: first turn pins and records', async () => {
  const g = groupsOf([]);
  const h = await harness({}, undefined, { catalog: generalPair(g.groups) });
  h.fakes.a!.push({ text: 'From A.' });
  const events = await h.say('hello');
  assert.equal(text(events), 'From A.');
  const c = stored(h);
  assert.deepEqual(c.model, { entry: 'a', class: 'general' });
  const answer = answers(c).at(-1)!;
  assert.equal(answer.model?.entry, 'a');
  assert.equal(answer.model?.host, '127.0.0.1');
  assert.equal(answer.model?.moved_from, undefined);
  assert.equal(requests(h.fakes.b!), 0);
  await h.close();
});

test('policy run: a 5xx fails over once within the turn', async () => {
  const g = groupsOf([]);
  const h = await harness({}, undefined, { catalog: generalPair(g.groups) });
  h.fakes.a!.push({ status: 503, error: 'overloaded' });
  h.fakes.b!.push({ text: 'From B.' });
  let events: Awaited<ReturnType<Harness['say']>> = [];
  await stderrOf(async () => {
    events = await h.say('hello');
  });
  assert.equal(text(events), 'From B.');
  assert.deepEqual(finished(events).outcome, { type: 'success' });
  const answer = answers(stored(h)).at(-1)!;
  assert.deepEqual(answer.model, { entry: 'b', host: '127.0.0.1', moved_from: 'a', moved_why: 'unavailable' });
  assert.deepEqual(stored(h).model, { entry: 'a', class: 'general' }, 'a move within the class keeps the pin');

  h.fakes.b!.push({ text: 'B again.' });
  assert.equal(text(await h.say('and again')), 'B again.');
  assert.equal(requests(h.fakes.a!), 1, 'the next turn sent nothing to A while it is down');
  await h.close();
});

test('policy run: a turn moves at most once; the third entry gets nothing', async () => {
  const g = groupsOf([]);
  const h = await harness({}, undefined, {
    catalog: { entries: { a: entry('general'), b: entry('general'), c: entry('general') }, access: { rules: [{ use: ['a', 'b', 'c'] }] }, groups: g.groups },
  });
  h.fakes.a!.push({ status: 503, error: 'overloaded' });
  h.fakes.b!.push({ status: 503, error: 'overloaded' });
  h.fakes.c!.push({ text: 'From C.' });
  let events: Awaited<ReturnType<Harness['say']>> = [];
  await stderrOf(async () => {
    events = await h.say('hello');
  });
  assert.notEqual(text(events), 'From C.');
  assert.equal(requests(h.fakes.a!), 1);
  assert.equal(h.fakes.b!.received.length, 1, 'b was tried once');
  assert.equal(h.fakes.c!.received.length, 0, 'c was never asked');
  await h.close();
});

test('policy run: 408, 429 and a dropped connection each fail over', async () => {
  const failures: Array<[string, { status?: number; drop?: boolean; error?: string }]> = [
    ['408', { status: 408, error: 'timeout' }],
    ['429', { status: 429, error: 'slow down' }],
    ['network', { drop: true }],
  ];
  for (const [name, failure] of failures) {
    const g = groupsOf([]);
    const h = await harness({}, undefined, { catalog: generalPair(g.groups) });
    h.fakes.a!.push(failure);
    h.fakes.b!.push({ text: 'From B.' });
    let events: Awaited<ReturnType<Harness['say']>> = [];
    await stderrOf(async () => {
      events = await h.say('hello');
    });
    assert.equal(text(events), 'From B.', name);
    assert.deepEqual(answers(stored(h)).at(-1)!.model, { entry: 'b', host: '127.0.0.1', moved_from: 'a', moved_why: 'unavailable' }, name);
    await h.close();
  }
});

test('policy run: an unavailable entry never raises the conversation to a stricter class', async () => {
  const g = groupsOf([]);
  const h = await harness({}, undefined, {
    catalog: { entries: { a: entry('general'), s: entry('restricted') }, access: { rules: [{ use: ['a', 's'] }] }, groups: g.groups },
  });
  h.fakes.a!.push({ text: 'From A.' });
  await h.say('one');
  h.fakes.a!.push({ status: 503, error: 'overloaded' });
  let events: Awaited<ReturnType<Harness['say']>> = [];
  await stderrOf(async () => {
    events = await h.say('two');
  });
  assert.equal(h.fakes.s!.received.length, 0, 'nothing went to the stricter entry');
  assert.notEqual(text(events), 'From S.');
  assert.deepEqual(stored(h).model, { entry: 'a', class: 'general' }, 'the pin is unchanged');
  const next = await h.say('three');
  assert.equal(text(next), UNAVAILABLE);
  assert.equal(h.fakes.s!.received.length, 0);
  await h.close();
});

test('policy run: restricted by the process groups, or by case, reaches the restricted model', async () => {
  for (const [live, fixed] of [[['staff'], ['hipaa-x']], [['HIPAA-Users'], []]] as const) {
    const h = await harness({}, undefined, { catalog: { ...withRestricted(async () => [...live]), processGroups: async () => [...fixed] } });
    h.fakes.r!.push({ text: 'From R.' });
    assert.equal(text(await h.say('hello')), 'From R.', JSON.stringify([live, fixed]));
    assert.equal(h.fakes.a!.received.length + h.fakes.b!.received.length, 0);
    await h.close();
  }
});

test('policy run: a check-only entry is never chosen for chat, even when every use entry is down', async () => {
  const g = groupsOf([]);
  const h = await harness({}, undefined, {
    catalog: { entries: { a: entry('general', { check: 'guard' }), guard: entry('general', { name: 'guard-model' }) }, access: { rules: [{ use: ['a'], checks: ['guard'] }] }, groups: g.groups },
  });
  h.fakes.a!.push({ status: 503, error: 'overloaded' });
  let events: Awaited<ReturnType<Harness['say']>> = [];
  await stderrOf(async () => {
    events = await h.say('hello');
  });
  assert.notEqual(text(events), 'no step scripted');
  assert.equal(h.fakes.guard!.received.length, 0, 'the check-only entry got no chat turn');
  await h.close();
});

test('policy run: a 400 or 401 does not fail over', async () => {
  for (const status of [400, 401]) {
    const g = groupsOf([]);
    const h = await harness({}, undefined, { catalog: generalPair(g.groups) });
    h.fakes.a!.push({ status, error: 'no' });
    let events: Awaited<ReturnType<Harness['say']>> = [];
    await stderrOf(async () => {
      events = await h.say('hello');
    });
    const error = events.find((e) => e.type === EventType.RUN_ERROR) as { message?: string } | undefined;
    assert.match(error?.message ?? '', new RegExp(`answered ${status}`), `${status} fails the turn as before`);
    assert.equal(requests(h.fakes.b!), 0, `${status}: B got nothing`);

    h.fakes.a!.push({ text: 'A is back.' });
    assert.equal(text(await h.say('again')), 'A is back.', `${status}: the next turn tries A again`);
    assert.equal(requests(h.fakes.b!), 0);
    await h.close();
  }
});

test('policy run: no failover past the turn\'s time', async () => {
  const g = groupsOf([]);
  // Less of the turn is left than a whole request to another model may take.
  const h = await harness({ limits: { turn_seconds: 60, write_seconds: 30, model_seconds: 120 } }, undefined, { catalog: generalPair(g.groups) });
  h.fakes.a!.push({ status: 503, error: 'overloaded' });
  let events: Awaited<ReturnType<Harness['say']>> = [];
  await stderrOf(async () => {
    events = await h.say('hello');
  });
  assert.ok(events.some((e) => e.type === EventType.RUN_ERROR), 'the turn ends with the error');
  assert.equal(requests(h.fakes.b!), 0, 'B was not tried');
  await h.close();
});

test('policy run: groups unavailable', async () => {
  const g = groupsOf([]);
  g.fail(true);
  const h = await harness({}, undefined, { catalog: generalPair(g.groups) });
  let events: Awaited<ReturnType<Harness['say']>> = [];
  const logged = await stderrOf(async () => {
    events = await h.say('hello');
  });
  assert.equal(GROUPS_UNAVAILABLE, 'Your groups could not be checked, so no model was used. Try again in a moment.');
  assert.equal(text(events), GROUPS_UNAVAILABLE);
  assert.ok(!text(events).includes('1234'), 'the system\'s words are not shown');
  assert.match(logged, /cannot find name for group ID 1234/, 'they go to the log');
  assert.deepEqual(finished(events).outcome, { type: 'success' });
  assert.equal(h.fakes.a!.received.length + h.fakes.b!.received.length, 0, 'no model got a request');
  const c = stored(h);
  assert.equal(c.model, undefined, 'nothing is pinned');
  const note = c.messages.at(-1)!;
  assert.deepEqual([note.role, note.content, note.role === 'note' && note.refusal], ['note', GROUPS_UNAVAILABLE, 'groups']);
  const page = aguiMessages(c).at(-1) as { role: string; content: string; metadata?: { refusal?: string } };
  assert.deepEqual([page.role, page.content, page.metadata?.refusal], ['assistant', GROUPS_UNAVAILABLE, 'groups'], 'the page shows it after a reload');

  g.fail(false);
  h.fakes.a!.push({ text: 'Now.' });
  assert.equal(text(await h.say('again')), 'Now.');
  const sent = JSON.stringify(h.fakes.a!.received[0]!.messages);
  assert.ok(!sent.includes('Your groups could not be checked'), 'the model never sees the refusal');
  await h.close();
});

test('policy run: a move because access changed re-pins, so later answers do not repeat it', async () => {
  const g = groupsOf(['one']);
  const h = await harness({}, undefined, {
    catalog: { entries: { a: entry('general'), b: entry('general') }, access: { rules: [{ groups: ['one'], use: ['a', 'b'] }, { groups: ['two'], use: ['b'] }] }, groups: g.groups },
  });
  h.fakes.a!.push({ text: 'From A.' });
  await h.say('one');
  assert.deepEqual(stored(h).model, { entry: 'a', class: 'general' });

  g.set(['two']);
  h.fakes.b!.push({ text: 'From B.' });
  await h.say('two');
  assert.deepEqual(answers(stored(h)).at(-1)!.model, { entry: 'b', host: '127.0.0.1', moved_from: 'a', moved_why: 'access' });
  assert.deepEqual(stored(h).model, { entry: 'b', class: 'general' }, 'the pin follows the move');

  h.fakes.b!.push({ text: 'B again.' });
  await h.say('three');
  assert.deepEqual(answers(stored(h)).at(-1)!.model, { entry: 'b', host: '127.0.0.1' }, 'no moved line on the next answer');
  await h.close();
});

test('policy run: restricted wins end to end', async () => {
  const g = groupsOf(['staff', 'hipaa-x']);
  const h = await harness({}, undefined, { catalog: withRestricted(g.groups) });
  h.fakes.r!.push({ text: 'From R.' });
  assert.equal(text(await h.say('hello')), 'From R.');
  assert.equal(h.fakes.a!.received.length + h.fakes.b!.received.length, 0, 'no general model got a request');
  assert.deepEqual(stored(h).model, { entry: 'r', class: 'restricted' });
  await h.close();
});

test('policy run: newly restricted, never back', async () => {
  const g = groupsOf([]);
  const h = await harness({}, undefined, { catalog: withRestricted(g.groups) });
  h.fakes.a!.push({ text: 'From A.' });
  await h.say('one');
  assert.deepEqual(stored(h).model, { entry: 'a', class: 'general' });

  g.set(['hipaa-x']);
  h.fakes.r!.push({ text: 'From R.' });
  assert.equal(text(await h.say('two')), 'From R.');
  assert.deepEqual(stored(h).model, { entry: 'r', class: 'restricted' }, 'the class rose, so the pin follows');
  assert.deepEqual(answers(stored(h)).at(-1)!.model, { entry: 'r', host: '127.0.0.1', moved_from: 'a', moved_why: 'access' });

  g.set([]);
  const events = await h.say('three');
  assert.equal(text(events), ACCESS_CHANGED);
  assert.equal(requests(h.fakes.a!), 1, 'never back to a general model');
  assert.equal(requests(h.fakes.b!), 0);
  assert.equal(requests(h.fakes.r!), 1);
  await h.close();
});

test('policy run: projects', async () => {
  const g = groupsOf(['PZS0001', 'PZS0694']);
  const h = await harness({}, undefined, {
    catalog: {
      entries: {
        p: entry('general', { base_url: 'https://{project}.ai.example.edu/v1', project_groups: 'PZS[0-9]+' }),
        a: entry('general'),
      },
      access: { rules: [{ use: ['p', 'a'] }] },
      fakes: ['pzs0001', 'pzs0694'],
      groups: g.groups,
    },
  });
  const first = await h.say('hello');
  assert.equal(text(first), CHOOSE_PROJECT);
  const all = Object.values(h.fakes).reduce((n, fake) => n + fake.received.length, 0);
  assert.equal(all, 0, 'no request before a project is chosen');
  assert.equal(stored(h).model, undefined);

  h.fakes.pzs0694!.push({ text: 'From the project.' });
  const again = await h.run({ forwardedProps: { regenerate: true, project: 'pzs0694' } });
  assert.equal(text(again), 'From the project.');
  assert.deepEqual(stored(h).model, { entry: 'p', class: 'general', project: 'pzs0694' });
  assert.deepEqual(answers(stored(h)).at(-1)!.model, { entry: 'p', host: 'pzs0694.ai.example.edu', project: 'pzs0694' });
  assert.ok(!stored(h).messages.some((m) => m.role === 'note'), 'the request to choose went with the try-again');
  assert.equal(h.fakes.pzs0001!.received.length, 0);

  g.set(['PZS0001']);
  assert.equal(text(await h.say('later')), ACCESS_CHANGED, 'a project the user left is refused');
  assert.equal(h.fakes.pzs0694!.received.length, 1);
  assert.equal(h.fakes.a!.received.length, 0, 'a project conversation never moves');
  await h.close();
});

test('policy run: the project is read only when it is a safe name', () => {
  const base = { threadId: 't', runId: 'r', messages: [] };
  assert.equal(readRunInput({ ...base, forwardedProps: { project: 'pzs0694' } }).project, 'pzs0694');
  for (const bad of ['PZS0694', 'a.b', '', 'x'.repeat(64), 7, 'evil.example.com/'] as unknown[]) {
    assert.equal(readRunInput({ ...base, forwardedProps: { project: bad } }).project, undefined, `${String(bad)} is ignored`);
  }
});

test('policy run: a refusal does not replace an answer', async () => {
  const g = groupsOf([]);
  const h = await harness({}, undefined, { catalog: generalPair(g.groups) });
  h.fakes.a!.push({ text: 'The first answer.' });
  await h.say('hello');
  g.fail(true);
  await stderrOf(async () => {
    assert.equal(text(await h.run({ forwardedProps: { regenerate: true } })), GROUPS_UNAVAILABLE);
  });
  const c = stored(h);
  assert.equal(answers(c).at(-1)!.content, 'The first answer.', 'the earlier answer is back in place');
  assert.equal(c.replaced?.length ?? 0, 0, 'and not kept as replaced');
  assert.deepEqual(
    c.messages.map((m) => [m.role, m.role === 'note' ? m.refusal : undefined]),
    [['user', undefined], ['assistant', undefined], ['note', 'groups']],
    'the answer sits straight after its question, and the refusal note below it',
  );
  assert.deepEqual(aguiMessages(c).map((m) => m.role), ['user', 'assistant', 'assistant']);
  await h.close();
});

test('policy run: selection comes after approved writes', async () => {
  const g = groupsOf([]);
  const h = await harness({}, undefined, { catalog: generalPair(g.groups) });
  h.fakes.a!.push({ toolCalls: [cancel('7')] });
  const [card] = interrupts(await h.say('cancel job 7'));
  assert.ok(card);
  g.fail(true);
  let events: Awaited<ReturnType<Harness['answer']>> = [];
  await stderrOf(async () => {
    events = await h.answer([{ interruptId: card.id, approve: true }]);
  });
  assert.ok(h.calls().some((line) => line.startsWith('received cancel_job')), 'the approved change ran');
  assert.equal(text(events), GROUPS_UNAVAILABLE);
  const record = stored(h).calls[0]!;
  assert.equal(record.state, 'done');
  assert.equal(record.approved, true, 'approved, and run');
  assert.deepEqual(finished(events).outcome, { type: 'success' });
  assert.equal(requests(h.fakes.a!), 1, 'no request after the refusal');
  await h.close();
});

test('policy run: no model', async () => {
  const g = groupsOf(['chem101']);
  const none = 'No model is set up for your account. Contact research-computing@example.edu.';
  const h = await harness({}, undefined, {
    catalog: { entries: { a: entry('general') }, access: { rules: [{ groups: ['staff'], use: ['a'] }], none }, groups: g.groups },
  });
  let events: Awaited<ReturnType<Harness['say']>> = [];
  const logged = await stderrOf(async () => {
    events = await h.say('a private question');
  });
  assert.equal(text(events), none);
  assert.equal(h.fakes.a!.received.length, 0);
  const lines = logged.split('\n').filter((line) => line.includes('no model for'));
  assert.deepEqual(lines, [`ood-agent: no model for user=${userInfo().username} reason=no_model`]);
  assert.ok(!logged.includes('a private question'), 'no conversation text is logged');
  await h.close();
});

test('policy run: legacy conversation', async () => {
  const g = groupsOf([]);
  const h = await harness({}, undefined, { catalog: generalPair(g.groups) });
  const at = new Date().toISOString();
  await h.store.change(h.conversation(), (c) => {
    c.messages.push({ id: randomId(), role: 'user', content: 'before the catalog', createdAt: at }, { id: randomId(), role: 'assistant', content: 'an old answer', createdAt: at });
  });
  assert.equal(stored(h).model, undefined);
  h.fakes.a!.push({ text: 'Pinned now.' });
  assert.equal(text(await h.say('and now?')), 'Pinned now.');
  assert.deepEqual(stored(h).model, { entry: 'a', class: 'general' });
  assert.ok(JSON.stringify(h.fakes.a!.received[0]!.messages).includes('an old answer'), 'the history goes with it');
  await h.close();
});

/** The tool messages of a request, by the path their call named. */
function byPath(messages: Array<Record<string, unknown>>): Map<string, string> {
  const paths = new Map<string, string>();
  for (const m of messages) {
    for (const call of (m.tool_calls as Array<{ id: string; function: { arguments: string } }> | undefined) ?? []) paths.set(call.id, String(JSON.parse(call.function.arguments).path));
  }
  const out = new Map<string, string>();
  for (const m of messages) if (m.role === 'tool') out.set(paths.get(String(m.tool_call_id))!, String(m.content));
  return out;
}

/** About how many tokens a request's messages and tools take, as the runner estimates them, with ratio 1. */
function estimate(received: { messages: Array<Record<string, unknown>> }, bytesPerToken: number): number {
  const content = received.messages.reduce((sum, m) => sum + Buffer.byteLength(typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')) + Buffer.byteLength(JSON.stringify(m.tool_calls ?? '')), 0);
  return Math.ceil(content / bytesPerToken);
}

test('policy run: context per entry', async () => {
  const g = groupsOf([]);
  const h = await harness({ tools: { off: ['submit_job', 'check_submit_job', 'list_interactive_apps', 'unannotated', 'delete_x'] } }, undefined, {
    catalog: { entries: { small: entry('general', { window_tokens: 4096 }), big: entry('general') }, access: { rules: [{ use: ['small', 'big'] }] }, groups: g.groups },
  });
  const small = h.settings.source.kind === 'catalog' ? h.settings.source.catalog.entries.small!.context : undefined;
  assert.ok(small);
  h.fakes.small!.push({ toolCalls: [read('/a/1', 20000)] }, { text: 'Read.' });
  await h.say('read it');
  const room = small.window_tokens - small.reply_tokens;
  for (const request of h.fakes.small!.conversation()) assert.ok(estimate(request, small.bytes_per_token) <= room, 'each request fits the small entry');
  assert.ok(!byPath(h.fakes.small!.conversation()[1]!.messages).get('/a/1')!.includes('x'.repeat(19000)), 'the big read was cut to fit');
  await h.close();
});

test('policy run: after a move the first request is estimated afresh', async () => {
  const g = groupsOf([]);
  const sized = { window_tokens: 16384 };
  const h = await harness({ context: { keep_results: 1 }, tools: { off: ['submit_job', 'check_submit_job', 'list_interactive_apps', 'unannotated', 'delete_x'] } }, undefined, {
    catalog: { entries: { a: entry('general', sized), b: entry('general', sized) }, access: { rules: [{ use: ['a', 'b'] }] }, groups: g.groups },
  });
  // A reports a prompt far larger than estimated, so its correction for this conversation rises.
  h.fakes.a!.push({ toolCalls: [read('/b/1.log', 3000), read('/b/2.log', 3000)] }, { text: 'Read.', promptTokens: 1_000_000 });
  await h.say('read both');
  h.fakes.a!.push({ text: 'Still A.' });
  await h.say('what did they say?');
  const onA = byPath(h.fakes.a!.received.at(-1)!.messages);
  assert.match(onA.get('/b/1.log')!, /removed to save space/, 'on A the raised correction set the oldest aside');

  h.fakes.a!.push({ status: 503, error: 'overloaded' });
  h.fakes.b!.push({ text: 'From B.' });
  await stderrOf(async () => {
    assert.equal(text(await h.say('and now?')), 'From B.');
  });
  const onB = byPath(h.fakes.b!.received[0]!.messages);
  assert.ok(onB.get('/b/1.log')!.startsWith(OUT_OF_DATE), 'B starts from no correction, so the read is whole');
  assert.ok(!onB.get('/b/1.log')!.includes('removed to save space'));
  await h.close();
});

test('policy run: a fallback too small for the site\'s prompt says so', async () => {
  const g = groupsOf([]);
  const h = await harness({}, undefined, {
    catalog: { entries: { a: entry('general'), tiny: entry('general', { window_tokens: 1200 }) }, access: { rules: [{ use: ['a', 'tiny'] }] }, groups: g.groups },
  });
  h.fakes.a!.push({ status: 503, error: 'overloaded' });
  let events: Awaited<ReturnType<Harness['say']>> = [];
  await stderrOf(async () => {
    events = await h.say('hello');
  });
  assert.equal(text(events), FALLBACK_TOO_SMALL);
  assert.equal(h.fakes.tiny!.received.length, 0);
  await h.close();
});

test('policy run: injection check per entry', async () => {
  const g = groupsOf([]);
  const h = await harness({ approvals: { injection_check: 'all' } }, undefined, {
    catalog: {
      entries: { a: entry('general', { check: 'guard' }), guard: entry('general', { name: 'guard-model' }) },
      access: { rules: [{ use: ['a'], checks: ['guard'] }] },
      groups: g.groups,
    },
  });
  h.fakes.guard!.pushCheck({ status: 500, error: 'down' }, { status: 500, error: 'down' }, { status: 500, error: 'down' });
  h.fakes.a!.push({ toolCalls: [{ name: 'read_file', arguments: '{"path":"/notes.txt"}' }] }, { toolCalls: [cancel('7')] });
  const [card] = interrupts(await h.say('read my notes and cancel 7'));
  assert.ok(card);
  assert.equal(h.fakes.a!.checks().length, 0, 'A checks nothing itself');
  assert.ok(h.fakes.guard!.checks().length >= 1, 'the check went to A\'s check entry');
  assert.equal(h.fakes.guard!.conversation().length, 0);
  assert.equal(card.metadata.unchecked, true, 'the card says a read could not be checked');

  // Outside a turn there is no model, but the card still says what the check found.
  const waiting = h.runner.waiting(stored(h));
  assert.equal(waiting[0]!.metadata!.unchecked, true);
  await h.close();
});

test('policy run: two conversations at once', async () => {
  // The first turn to ask is restricted, the second general; which conversation asks first is up to the scheduler.
  const answersFor = [['hipaa-x'], [] as string[]];
  const groups = async (): Promise<string[]> => answersFor.shift() ?? [];
  const h = await harness({}, undefined, { catalog: withRestricted(groups) });
  h.fakes.r!.push({ text: 'From R.', delayMs: 200 });
  h.fakes.a!.push({ text: 'From A.', delayMs: 200 });
  const other = h.store.create().id;
  const [first, second] = await Promise.all([
    h.say('first question'),
    h.run({ threadId: other, messages: [{ id: randomId(), role: 'user', content: 'second question' }] }),
  ]);
  const pins = [stored(h).model?.entry, stored(h, other).model?.entry];
  assert.deepEqual([...pins].sort(), ['a', 'r'], 'one conversation is restricted and one general');
  const [restrictedText, restrictedQuestion, generalQuestion] = pins[0] === 'r' ? [text(first), 'first question', 'second question'] : [text(second), 'second question', 'first question'];
  assert.equal(restrictedText, 'From R.');
  assert.equal(text(pins[0] === 'r' ? second : first), 'From A.');
  assert.ok(JSON.stringify(h.fakes.r!.received).includes(restrictedQuestion));
  assert.ok(!JSON.stringify(h.fakes.r!.received).includes(generalQuestion), 'the restricted model saw only its own conversation');
  assert.ok(!JSON.stringify(h.fakes.a!.received).includes(restrictedQuestion), 'the general model never saw the restricted one');
  assert.equal(h.fakes.b!.received.length, 0);
  await h.close();
});

test('policy run: a pinned model that is down refuses with unavailable when nothing else may take it', async () => {
  const g = groupsOf(['hipaa-x']);
  const h = await harness({}, undefined, { catalog: withRestricted(g.groups) });
  h.fakes.r!.push({ status: 503, error: 'overloaded' });
  await stderrOf(async () => {
    await h.say('hello');
  });
  const events = await h.say('again');
  assert.equal(text(events), UNAVAILABLE);
  assert.equal(requests(h.fakes.r!), 1);
  await h.close();
});
