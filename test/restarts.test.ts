import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { Refusal } from '../server/agent/run.js';
import { randomId } from '../server/store/files.js';
import { harness, interrupts, type Harness } from './helpers/harness.js';

const cancel = (job: string, extra: Record<string, unknown> = {}) => ({ name: 'cancel_job', arguments: JSON.stringify({ job_id: job, ...extra }) });

/** Runs one request in another process that kills itself at `point`. */
function crashAt(h: Harness, point: string, body: Record<string, unknown>): Promise<NodeJS.Signals | null> {
  const worker = spawn(process.execPath, [join(__dirname, 'helpers', 'run-worker.js')], {
    env: {
      ...process.env,
      WORKER: JSON.stringify({
        root: h.store.root,
        thread: h.conversation(),
        modelUrl: h.model.url,
        command: h.settings.ood_api.command,
        log: h.log,
        crashAt: point,
        body: { threadId: h.conversation(), runId: randomId(), messages: [], ...body },
      }),
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  return new Promise((resolve) => worker.on('exit', (_code, signal) => resolve(signal)));
}

function approve(ids: string[]): Record<string, unknown> {
  return { resume: ids.map((interruptId) => ({ interruptId, status: 'resolved', payload: { approve: true } })) };
}

const count = (h: Harness, line: string): number => h.calls().filter((l) => l === line).length;

for (const [point, sent] of [
  ['claim-file', false],
  ['claimed', false],
  ['sent', true],
  ['result', true],
] as const) {
  test(`a process killed at "${point}" leaves the write unknown and it is never sent again`, async () => {
    const h = await harness();
    h.model.push({ toolCalls: [cancel('7', { delay_ms: 200 })] });
    const [card] = interrupts(await h.say('cancel job 7'));
    assert.equal(await crashAt(h, point, approve([card!.id])), 'SIGKILL');
    // The helper runs in its own process group, so a call it received finishes.
    await new Promise((r) => setTimeout(r, 400));
    h.model.push({ text: 'It may have gone through.' });
    await h.say('did it work?');
    const record = h.store.read(h.conversation()).calls[0]!;
    assert.equal(record.state, 'unknown');
    assert.equal(count(h, 'received cancel_job {"job_id":"7","delay_ms":200}'), sent ? 1 : 0);
    assert.ok(h.model.received.at(-1)!.messages.some((m) => /may have gone through/.test(String(m.content))));
    await h.close();
  });
}

test('a process killed between two approved writes leaves the second waiting, and it runs once later', async () => {
  const h = await harness();
  h.model.push({ toolCalls: [cancel('1'), cancel('2')] });
  const cards = interrupts(await h.say('cancel both'));
  assert.equal(await crashAt(h, 'between-writes', approve(cards.map((c) => c.id))), 'SIGKILL');
  const calls = h.store.read(h.conversation()).calls;
  assert.deepEqual(calls.map((c) => c.state), ['done', 'pending']);
  h.model.push({ text: 'One is done; the other still needs you.' });
  const [again] = interrupts(await h.say('status?', { resume: [{ interruptId: cards[1]!.id, status: 'cancelled' }] }));
  assert.equal(again?.toolCallId, cards[1]!.toolCallId, 'the second card came back');
  h.model.push({ text: 'Done.' });
  await h.answer([{ interruptId: again!.id, approve: true }]);
  assert.equal(count(h, 'received cancel_job {"job_id":"1"}'), 1);
  assert.equal(count(h, 'received cancel_job {"job_id":"2"}'), 1);
  await h.close();
});

test('a process killed after saving read calls leaves a history the model accepts', async () => {
  const h = await harness();
  h.model.push({ toolCalls: [{ name: 'list_jobs', arguments: '{}' }] });
  assert.equal(await crashAt(h, 'calls-saved', { messages: [{ id: randomId(), role: 'user', content: 'list' }] }), 'SIGKILL');
  h.model.push({ text: 'Let me try again.' });
  await h.say('again');
  const last = h.model.received.at(-1)!;
  assert.ok(last.messages.some((m) => m.role === 'tool' && /did not complete/.test(String(m.content))));
  await h.close();
});

test('a run lock held by another process refuses a run with 409', async () => {
  const h = await harness();
  const holder = spawn(process.execPath, [join(__dirname, 'helpers', 'hold-run-lock.js'), h.store.root, h.conversation()], { stdio: ['pipe', 'pipe', 'inherit'] });
  const first = await new Promise<string>((resolve) => holder.stdout.once('data', (d: Buffer) => resolve(d.toString().trim())));
  assert.equal(first, 'held');
  await assert.rejects(h.say('hello'), (e: Refusal) => e.status === 409);
  holder.stdin.end();
  await new Promise((r) => holder.on('exit', r));
  h.model.push({ text: 'hi' });
  await h.say('hello');
  await h.close();
});
