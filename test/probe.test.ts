import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { startFakeModel, type FakeModel, type Step } from './helpers/fake-model.js';

const PROBE = resolve(__dirname, '../../scripts/probe-model.mjs');

interface Run {
  code: number;
  out: string;
}

function probe(model: FakeModel, ...extra: string[]): Promise<Run> {
  return new Promise((done) => {
    execFile(process.execPath, [PROBE, '--base-url', model.url, '--model', 'fake', '--timeout', '5', ...extra], (error, stdout) => {
      done({ code: error ? Number(error.code) : 0, out: stdout });
    });
  });
}

function line(run: Run, check: string): string {
  return run.out.split('\n').find((l) => l.includes(`  ${check}:`)) ?? `(no line for ${check})`;
}

const call = (cluster: string): { name: string; arguments: string } => ({ name: 'list_jobs', arguments: JSON.stringify({ cluster_id: cluster }) });

const WELL_BEHAVED: Step[] = [
  { text: 'one two three four five six seven eight nine ten' },
  { toolCalls: [call('owens')] },
  { toolCalls: [call('owens'), call('pitzer')] },
  { toolCalls: [call('owens')] },
  { text: 'Yes, job 4242917 (cell-growth) is running on owens.' },
  { think: '391 is 17 times 23', text: 'No. 391 is 17 times 23.' },
  { text: 'The lighthouse', finish: 'length' },
];

test('a model that does everything the app needs passes every check', async () => {
  const model = await startFakeModel();
  model.push(...WELL_BEHAVED);
  const run = await probe(model);
  await model.close();

  assert.equal(run.code, 0, run.out);
  assert.match(line(run, 'streamed answer'), /^PASS/);
  assert.match(line(run, 'one tool call'), /^PASS/);
  assert.match(line(run, 'two parallel tool calls'), /^PASS .*owens and pitzer, ids repeat/);
  assert.match(line(run, 'answer from a tool result'), /^PASS .*names job 4242917/);
  assert.match(line(run, 'reasoning'), /^PASS .*<think> tags/);
  assert.match(line(run, 'cut off at the length limit'), /^PASS/);
  assert.match(run.out, /6 of 6 passed/);
  assert.deepEqual(model.received[1]?.tools, ['list_jobs']);
  const followUp = model.received[4]?.messages ?? [];
  assert.deepEqual(
    followUp.map((m) => m.role),
    ['user', 'assistant', 'tool'],
    'the result goes back after the model\'s call',
  );
  const sentCall = (followUp[1]?.tool_calls as Array<{ id: string }> | undefined)?.[0];
  assert.equal(followUp[2]?.tool_call_id, sentCall?.id, 'the result answers the call by its id');
  assert.match(String(followUp[2]?.content), /4242917/);
  assert.deepEqual(model.received[4]?.tools, ['list_jobs'], 'the tools are still offered');
  assert.equal(model.received[6]?.maxTokens, 16, 'the cut-off check asks for a short limit');
  assert.equal(model.received[0]?.authorization, undefined, 'no key, no authorization header');
});

test('each check fails on the behaviour it looks for', async () => {
  const model = await startFakeModel();
  model.push(
    { text: 'ok' },
    { text: 'I cannot do that.' },
    { toolCalls: [call('owens')] },
    { toolCalls: [call('owens')] },
    { text: 'Yes, one job is running.' },
    { text: '<think>still thinking' },
    { text: 'A short story.' },
  );
  const run = await probe(model);
  await model.close();

  assert.equal(run.code, 1, run.out);
  assert.match(line(run, 'streamed answer'), /^FAIL .*one piece/);
  assert.match(line(run, 'one tool call'), /^FAIL .*0 calls/);
  assert.match(line(run, 'two parallel tool calls'), /^FAIL .*1 calls/);
  assert.match(line(run, 'answer from a tool result'), /^FAIL .*does not mention job 4242917/);
  assert.match(line(run, 'reasoning'), /^FAIL .*never closed/);
  assert.match(line(run, 'cut off at the length limit'), /^FAIL .*finish reason stop/);
  assert.match(run.out, /0 of 6 passed/);
});

test('calls the app could not run fail: arguments that are not JSON, or two calls for one cluster', async () => {
  const model = await startFakeModel();
  model.push(
    WELL_BEHAVED[0]!,
    { toolCalls: [{ name: 'list_jobs', arguments: '{"cluster_id": "owe' }] },
    { toolCalls: [call('owens'), call('owens')] },
    ...WELL_BEHAVED.slice(3),
  );
  const run = await probe(model);
  await model.close();

  assert.equal(run.code, 1, run.out);
  assert.match(line(run, 'one tool call'), /^FAIL .*not JSON/);
  assert.match(line(run, 'two parallel tool calls'), /^FAIL .*same cluster/);
});

test('reasoning sent in its own field is reported as such', async () => {
  const model = await startFakeModel();
  model.push(...WELL_BEHAVED.slice(0, 5), { reasoning: '17 times 23', text: 'No.' }, WELL_BEHAVED[6]!);
  const run = await probe(model);
  await model.close();

  assert.match(line(run, 'reasoning'), /^PASS .*separate field/);
});

test('reasoning that arrives with only its closing tag fails, since the app would show it', async () => {
  const model = await startFakeModel();
  model.push(...WELL_BEHAVED.slice(0, 5), { text: 'Let me check: 17 times 23 is 391.</think>\n\nNo, 391 is 17 times 23.' }, WELL_BEHAVED[6]!);
  const run = await probe(model);
  await model.close();

  assert.equal(run.code, 1, run.out);
  assert.match(line(run, 'reasoning'), /^FAIL .*no <think> before it.*reasoning parser/);
});

test('a model that does not answer from the result fails: no call to answer, or more calls instead of an answer', async () => {
  const noCall = await startFakeModel();
  noCall.push(...WELL_BEHAVED.slice(0, 3), { text: 'I cannot check that.' }, ...WELL_BEHAVED.slice(5));
  const first = await probe(noCall);
  await noCall.close();
  assert.match(line(first, 'answer from a tool result'), /^FAIL .*no tool call to answer/);
  assert.match(line(first, 'reasoning'), /^PASS/, 'the later checks still line up');

  const looping = await startFakeModel();
  looping.push(...WELL_BEHAVED.slice(0, 4), { toolCalls: [call('owens')] }, ...WELL_BEHAVED.slice(5));
  const second = await probe(looping);
  await looping.close();
  assert.match(line(second, 'answer from a tool result'), /^FAIL .*1 more calls instead of answering/);
});

test('an endpoint that refuses is a failure that names the status, and a key file is sent as a bearer token', async () => {
  const model = await startFakeModel();
  model.push({ status: 401 }, ...WELL_BEHAVED.slice(1));
  const dir = mkdtempSync(join(tmpdir(), 'probe-key-'));
  writeFileSync(join(dir, 'key'), 'secret\n');
  const run = await probe(model, '--key-file', join(dir, 'key'));
  await model.close();

  assert.equal(run.code, 1, run.out);
  assert.match(line(run, 'streamed answer'), /^FAIL .*answered 401/);
  assert.equal(model.received[0]?.authorization, 'Bearer secret');
});

test('without an endpoint and a model name it explains how to run it', async () => {
  const run = await new Promise<Run>((done) => {
    execFile(process.execPath, [PROBE], (error, _stdout, stderr) => done({ code: error ? Number(error.code) : 0, out: stderr }));
  });

  assert.equal(run.code, 2);
  assert.match(run.out, /usage: probe-model\.mjs --base-url URL --model NAME/);
});
