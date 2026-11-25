import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IntentJudge } from '../server/agent/judge.js';
import type { ModelReply } from '../server/model/client.js';
import { finished, harness, interrupts } from './helpers/harness.js';

function fakeModel(answer: string | Error | 'hang') {
  const calls: { messages: Array<{ role: string; content: string }>; tools: unknown[]; model: string | undefined }[] = [];
  return {
    calls,
    reply: async (messages: Array<{ role: string; content: string }>, tools: unknown[], signal: AbortSignal, _onText: unknown, model?: string): Promise<ModelReply> => {
      calls.push({ messages, tools, model });
      if (answer === 'hang') {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      }
      if (answer instanceof Error) throw answer;
      return { text: answer as string, toolCalls: [], cutOff: false };
    },
  };
}

const signal = new AbortController().signal;
const proposal = { tool: 'cancel_job', description: 'Cancel a job', arguments: { job_id: '22' }, declinedBefore: false };

test('the judge sees only the user messages and the change, between boundaries, with no tools', async () => {
  const model = fakeModel('```json\n{"approve": true, "reason": "The user asked to cancel job 22."}\n```');
  const verdict = await new IntentJudge(model as never, 'judge', 5_000).judge(['Cancel job 22.'], proposal, signal);
  assert.deepEqual(verdict, { approve: true, reason: 'The user asked to cancel job 22.' });
  const call = model.calls[0]!;
  assert.equal(call.model, 'judge');
  assert.deepEqual(call.tools, []);
  const sent = call.messages[1]!.content;
  const token = /BEGIN (\S+)\n/.exec(sent)?.[1];
  assert.ok(token && sent.split(`BEGIN ${token}`).length === 3, 'both parts are fenced with the same random token');
  assert.ok(sent.includes('Message 1 (latest):\nCancel job 22.') && sent.includes('"job_id": "22"'));
});

test('anything but a clear approval with a reason is not an approval', async () => {
  const judge = (answer: string | Error | 'hang') => new IntentJudge(fakeModel(answer) as never, undefined, 50).judge(['x'], proposal, signal);
  assert.deepEqual(await judge('{"approve": false, "reason": "The user only asked a question."}'), { approve: false, reason: 'The user only asked a question.' });
  assert.ok('failed' in (await judge('yes')));
  assert.ok('failed' in (await judge('{"approve": "true", "reason": "x"}')));
  assert.ok('failed' in (await judge('{"approve": true}')), 'an approval must give its reason');
  assert.ok('failed' in (await judge(new Error('endpoint answered 500'))));
  assert.deepEqual(await judge('hang'), { failed: 'the judge did not answer in time' });
});

test('a change declined before is never approved, and the model is not asked', async () => {
  const model = fakeModel('{"approve": true, "reason": "asked"}');
  const verdict = await new IntentJudge(model as never, undefined, 5_000).judge(['Cancel job 22.'], { ...proposal, declinedBefore: true }, signal);
  assert.equal('approve' in verdict && verdict.approve, false);
  assert.equal(model.calls.length, 0);
});

const cancel = (job: string) => ({ name: 'cancel_job', arguments: JSON.stringify({ job_id: job }) });
const JUDGE = { approvals: { judge: true, judge_tools: ['cancel_job'] } };

test('a change the judge approves runs without a card, and says why', async () => {
  const h = await harness(JUDGE);
  h.model.push(
    { toolCalls: [cancel('22')] },
    { text: '{"approve": true, "reason": "The user asked to cancel job 22."}' },
    { text: 'Job 22 is cancelled.' },
  );
  const events = await h.say('Cancel job 22.');
  assert.equal(interrupts(events).length, 0, 'no card');
  assert.equal(finished(events).outcome?.type, 'success');
  assert.ok(h.calls().some((line) => line.includes('cancel_job')), 'the change ran');
  const record = h.store.read(h.conversation()).calls[0]!;
  assert.equal(record.state, 'done');
  assert.equal(record.automatic, 'The user asked to cancel job 22.');
  const judged = h.model.received[1]!;
  assert.deepEqual(judged.tools, []);
  assert.ok(!String(judged.messages.at(-1)!.content).includes('Job 22 is cancelled'), 'the judge never sees assistant text');
  await h.close();
});

test('a change the judge does not approve, or cannot judge, gets a card', async () => {
  for (const answer of ['{"approve": false, "reason": "The user asked why it failed."}', 'not json']) {
    const h = await harness(JUDGE);
    h.model.push({ toolCalls: [cancel('17')] }, { text: answer });
    const [card] = interrupts(await h.say('Why did job 17 fail?'));
    assert.ok(card, `a card after: ${answer}`);
    assert.ok(!h.calls().some((line) => line.includes('cancel_job')));
    await h.close();
  }
});

test('the judge is not asked for a tool the site did not list, nor when the user asks every time', async () => {
  const unlisted = await harness({ approvals: { judge: true, judge_tools: [] } });
  unlisted.model.push({ toolCalls: [cancel('22')] });
  assert.equal(interrupts(await unlisted.say('Cancel job 22.')).length, 1);
  assert.equal(unlisted.model.received.length, 1, 'no judge call');
  await unlisted.close();

  const asks = await harness(JUDGE);
  asks.preferences.write({ askEveryTime: true });
  asks.model.push({ toolCalls: [cancel('22')] });
  assert.equal(interrupts(await asks.say('Cancel job 22.')).length, 1);
  assert.equal(asks.model.received.length, 1, 'no judge call');
  await asks.close();
});

test('a read this turn that was not checked clean means a card, whatever the judge would say', async () => {
  const h = await harness({ approvals: { judge: true, judge_tools: ['cancel_job'], injection_check: false } });
  h.model.push({ toolCalls: [{ name: 'read_file', arguments: '{"path":"/x"}' }] }, { toolCalls: [cancel('22')] });
  assert.equal(interrupts(await h.say('Cancel job 22.')).length, 1);
  assert.equal(h.model.received.length, 2, 'no judge call');
  await h.close();

  const checked = await harness({ approvals: { judge: true, judge_tools: ['cancel_job'], injection_check: true } });
  checked.model.push(
    { toolCalls: [{ name: 'read_file', arguments: '{"path":"/x"}' }] },
    { toolCalls: [cancel('22')] },
    { text: '{"contains_instructions": false, "quote": ""}' },
    { text: '{"approve": true, "reason": "The user asked to cancel job 22."}' },
    { text: 'Done.' },
  );
  assert.equal(interrupts(await checked.say('Cancel job 22.')).length, 0, 'a clean read lets the judge decide');
  await checked.close();
});

test('a change declined before gets a card without asking the judge', async () => {
  const h = await harness(JUDGE);
  h.preferences.write({ askEveryTime: true });
  h.model.push({ toolCalls: [cancel('22')] });
  const [card] = interrupts(await h.say('Cancel job 22.'));
  h.model.push({ text: 'OK, I will not.' });
  await h.answer([{ interruptId: card!.id, approve: false }]);
  h.preferences.write({ askEveryTime: false });
  const asked = h.model.received.length;
  h.model.push({ toolCalls: [cancel('22')] });
  assert.equal(interrupts(await h.say('Cancel job 22 after all.')).length, 1);
  assert.equal(h.model.received.length, asked + 1, 'no judge call');
  await h.close();
});
