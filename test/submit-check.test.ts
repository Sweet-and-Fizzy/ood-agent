import assert from 'node:assert/strict';
import { test } from 'node:test';
import { submitCheck } from '../server/agent/run.js';
import { harness, interrupts } from './helpers/harness.js';

const submit = (extra: Record<string, unknown> = {}) => ({
  name: 'submit_job',
  arguments: JSON.stringify({ cluster_id: 'hpc', script_content: '#!/bin/bash\n#SBATCH -p gpu\nsrun hostname', partition: 'gpu', ...extra }),
});
const checks = (calls: string[]) => calls.filter((line) => line.startsWith('received check_submit_job'));

test('a job proposed for submission is checked with Slurm first, and its card says Slurm would take it, with the estimate', async () => {
  const h = await harness();
  try {
    h.model.push({ toolCalls: [submit()] });
    const [card] = interrupts(await h.say('submit my gpu job'));
    assert.equal(checks(h.calls()).length, 1);
    assert.doesNotMatch(checks(h.calls())[0]!, /native/);
    const check = card!.metadata.check;
    assert.equal(check.status, 'accept');
    assert.equal(check.partition, 'gpu');
    assert.equal(check.startTime, '2030-01-02T03:04:00-05:00');
    assert.ok(!Number.isNaN(Date.parse(check.checkedAt)));
    assert.ok(!h.calls().some((line) => line.startsWith('received submit_job')), 'nothing was submitted');
  } finally {
    await h.close();
  }
});

test('a job Slurm would refuse shows the reason on its card, and declining it tells the model why, in the call\'s own message', async () => {
  const h = await harness();
  try {
    h.toolEnv.FAKE_TOOLS_CHECK = 'refuse';
    h.model.push({ toolCalls: [submit()] });
    const [card] = interrupts(await h.say('submit my gpu job'));
    assert.deepEqual([card!.metadata.check.status, card!.metadata.check.reason], ['refuse', 'Requested node configuration is not available']);
    h.model.push({ text: 'I will ask for a different partition.' });
    await h.answer([{ interruptId: card!.id, approve: false }]);
    const sent = h.model.received.at(-1)!.messages;
    const own = sent.find((m) => m.role === 'tool' && /Slurm would have refused this job, and said:\n\[Start of data from tool check_submit_job, call [^\]]+\]\nRequested node configuration is not available\n\[End of data from tool check_submit_job/.test(String(m.content)));
    assert.ok(own, 'the reason is in the tool message, marked as data from the check');
    const stored = h.store.read(h.store.list()[0]!.id).messages.find((m) => m.role === 'tool' && /Slurm would have refused/.test(m.content));
    assert.ok(stored?.role === 'tool' && stored.returned !== true, 'not marked as the result of a change, since nothing ran');
    assert.ok(!sent.some((m) => m.role === 'user' && /Requested node configuration/.test(String(m.content))), 'and not in a note in the host\'s voice');
  } finally {
    await h.close();
  }
});

test('a check that made a real job says so on the card; a cluster that is not Slurm shows nothing; another failure says it could not check', async () => {
  for (const [mode, expected] of [['submitted', 'submitted'], ['not-slurm', undefined], ['error', 'unknown']] as const) {
    const h = await harness();
    try {
      h.toolEnv.FAKE_TOOLS_CHECK = mode;
      h.model.push({ toolCalls: [submit()] });
      const [card] = interrupts(await h.say('submit my job'));
      assert.equal(card!.metadata.check?.status, expected, mode);
      if (mode === 'submitted') assert.match(card!.metadata.check.message, /Job 77 could not be cancelled; cancel it/);
    } finally {
      await h.close();
    }
  }
});

test('no check for a job with native options, for the same job twice in a reply, past three jobs in a reply, or when the site makes the check a change', async () => {
  const h = await harness();
  try {
    h.model.push({ toolCalls: [submit({ native: ['--exclusive'] })] });
    const [native] = interrupts(await h.say('submit it exclusive'));
    assert.equal(native!.metadata.check, undefined);
    assert.equal(checks(h.calls()).length, 0, 'native options are not checked');
  } finally {
    await h.close();
  }
  const many = await harness();
  try {
    many.model.push({ toolCalls: [submit({ partition: 'a' }), submit({ partition: 'a' }), submit({ partition: 'b' })] });
    await many.say('submit two jobs');
    assert.equal(checks(many.calls()).length, 2, 'the same job is checked once');
  } finally {
    await many.close();
  }
  const more = await harness();
  try {
    more.toolEnv.FAKE_TOOLS_CHECK = 'not-slurm';
    more.model.push({ toolCalls: ['a', 'b', 'c', 'd', 'e'].map((partition) => submit({ partition })) });
    await more.say('submit five jobs');
    assert.equal(checks(more.calls()).length, 3, 'at most three are asked, even where nothing comes back to show');
  } finally {
    await more.close();
  }
  const off = await harness({ tools: { writes: ['check_submit_job'] } });
  try {
    off.model.push({ toolCalls: [submit()] });
    const [card] = interrupts(await off.say('submit my job'));
    assert.equal(card!.metadata.check, undefined);
    assert.equal(checks(off.calls()).length, 0, 'a site that lists the check as a change is not checked behind its back');
  } finally {
    await off.close();
  }
});

test('the model\'s own call to check_submit_job is a change with a card, since a site\'s sbatch may make a real job of it', async () => {
  const h = await harness();
  try {
    h.model.push({ toolCalls: [{ name: 'check_submit_job', arguments: JSON.stringify({ cluster_id: 'hpc', script_content: '#!/bin/bash\nsrun hostname' }) }] });
    const events = await h.say('would slurm take this job?');
    assert.equal(interrupts(events).length, 1);
    assert.equal(checks(h.calls()).length, 0, 'nothing is asked of Slurm before the user approves');
  } finally {
    await h.close();
  }
});

test('submitCheck keeps only well-formed fields and cuts Slurm\'s text to one short line', () => {
  const at = '2030-01-01T00:00:00Z';
  assert.deepEqual(submitCheck({ isError: false, text: '', structured: { slurm: 'accept', start_time: 'soon', partition: 7 } }, at), { status: 'accept', checkedAt: at });
  const long = submitCheck({ isError: false, text: '', structured: { slurm: 'refuse', reason: `line one\nline two ${'x'.repeat(400)}` } }, at);
  assert.equal(long?.status, 'refuse');
  if (long?.status === 'refuse') {
    assert.doesNotMatch(long.reason, /\n/);
    assert.ok(long.reason.length <= 301);
  }
  assert.deepEqual(submitCheck({ isError: false, text: 'odd', structured: { slurm: 'maybe' } }, at), { status: 'unknown', checkedAt: at });
  assert.equal(submitCheck({ isError: true, text: 'x', structured: { slurm: 'error', kind: 'not_supported' } }, at), undefined, 'a structured kind is used when ood-api gives one');
  assert.equal(submitCheck({ isError: true, text: 'x', structured: { slurm: 'error', kind: 'disabled' } }, at), undefined, 'nor where the site has not turned the check on');
  assert.deepEqual(submitCheck({ isError: true, text: 'x', structured: { slurm: 'error', kind: 'submitted', message: 'Job 9 was sent a cancel.' } }, at), { status: 'submitted', checkedAt: at, message: 'Job 9 was sent a cancel.' });
  assert.deepEqual(submitCheck({ isError: true, text: 'x', structured: { slurm: 'error', kind: 'unavailable' } }, at), { status: 'unknown', checkedAt: at });
});

test('after a check made a real job on a cluster, jobs there are not checked again while the per-user server runs', async () => {
  const h = await harness();
  try {
    h.toolEnv.FAKE_TOOLS_CHECK = 'submitted';
    h.model.push({ toolCalls: [submit()] });
    const [first] = interrupts(await h.say('submit my job'));
    assert.equal(first!.metadata.check?.status, 'submitted');
    h.model.push({ text: 'Left it.' });
    await h.answer([{ interruptId: first!.id, approve: false }]);
    h.toolEnv.FAKE_TOOLS_CHECK = 'accept';
    h.model.push({ toolCalls: [submit({ partition: 'other' })] });
    const [second] = interrupts(await h.say('submit another'));
    assert.equal(second!.metadata.check, undefined);
    assert.equal(checks(h.calls()).length, 1, 'the cluster is not asked again');
  } finally {
    await h.close();
  }
});

test('a check cut off by time warns on its card that a test job may be in the queue', async () => {
  const h = await harness({ limits: { write_seconds: 1, turn_seconds: 8 } });
  try {
    h.toolEnv.FAKE_TOOLS_CHECK = 'slow';
    h.model.push({ toolCalls: [submit()] });
    const [card] = interrupts(await h.say('submit my job'));
    assert.deepEqual([card!.metadata.check?.status, card!.metadata.check?.cutOff], ['unknown', true]);
  } finally {
    await h.close();
  }
});
