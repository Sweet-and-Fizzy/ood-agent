import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { startFakeModel, type FakeModel, type Step } from './helpers/fake-model.js';

const PROBE = resolve(__dirname, '../../scripts/probe-model.mjs');

interface Run {
  code: number;
  out: string;
}

// The fake models listen on high loopback ports, which plain http reaches only in development.
const DEV: NodeJS.ProcessEnv = { ...process.env, OOD_AGENT_ENV: 'development' };

function probe(model: FakeModel, extra: string[] = [], env: NodeJS.ProcessEnv = DEV): Promise<Run> {
  return new Promise((done) => {
    execFile(process.execPath, [PROBE, '--base-url', model.url, '--model', 'fake', '--timeout', '5', ...extra], { env }, (error, stdout, stderr) => {
      done({ code: error ? Number(error.code) : 0, out: stdout + stderr });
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
  { text: 'Yes, job cg-4242917 (cell-growth) is running on owens.' },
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
  assert.match(line(run, 'answer from a tool result'), /^PASS .*names job cg-4242917/);
  assert.match(line(run, 'reasoning'), /^PASS .*<think> tags/);
  assert.match(line(run, 'cut off at the length limit'), /^PASS/);
  assert.match(run.out, /6 of 6 passed/);
  assert.deepEqual(model.received[1]?.tools, ['list_jobs']);
  assert.deepEqual(model.received[5]?.tools, ['list_jobs'], 'the reasoning check offers the tools, as the app does');
  const followUp = model.received[4]?.messages ?? [];
  assert.deepEqual(
    followUp.map((m) => m.role),
    ['user', 'assistant', 'tool'],
    'the result goes back after the model\'s call',
  );
  const sentCall = (followUp[1]?.tool_calls as Array<{ id: string }> | undefined)?.[0];
  assert.equal(followUp[2]?.tool_call_id, sentCall?.id, 'the result answers the call by its id');
  assert.match(String(followUp[2]?.content), /cg-4242917/);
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
  assert.match(line(run, 'answer from a tool result'), /^FAIL .*does not mention job cg-4242917/);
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
  const home = mkdtempSync(join(tmpdir(), 'probe-home-'));
  mkdirSync(join(home, '.config', 'ondemand'), { recursive: true });
  writeFileSync(join(home, '.config', 'ondemand', 'key'), 'secret\n', { mode: 0o600 });
  const run = await probe(model, ['--key-file', '~/.config/ondemand/key'], { ...DEV, HOME: home });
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

test('a key file the app would refuse stops the probe before it sends anything', async () => {
  const model = await startFakeModel();
  const home = mkdtempSync(join(tmpdir(), 'probe-home-'));
  const dir = join(home, '.config', 'ondemand');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'key'), 'secret\n', { mode: 0o644 });
  writeFileSync(join(home, 'loose-key'), 'secret\n', { mode: 0o600 });
  symlinkSync(join(home, 'loose-key'), join(dir, 'link'));
  const env = { ...DEV, HOME: home };
  const open = await probe(model, ['--key-file', '~/.config/ondemand/key'], env);
  const elsewhere = await probe(model, ['--key-file', join(mkdtempSync(join(tmpdir(), 'probe-other-')), 'key')], env);
  const inHome = await probe(model, ['--key-file', '~/loose-key'], env);
  const linked = await probe(model, ['--key-file', '~/.config/ondemand/link'], env);
  const missing = await probe(model, ['--key-file', '~/.config/ondemand/nothing'], env);
  await model.close();

  assert.equal(open.code, 2);
  assert.match(open.out, /chmod 600/);
  assert.equal(elsewhere.code, 2);
  assert.match(elsewhere.out, /under ~\/\.config\/ondemand/);
  assert.equal(inHome.code, 2);
  assert.match(inHome.out, /under ~\/\.config\/ondemand/);
  assert.equal(linked.code, 2);
  assert.match(linked.out, /symbolic links/);
  assert.equal(missing.code, 2);
  assert.match(missing.out, /key file: not found/);
  assert.equal(model.received.length, 0);
});

test('a key under a linked directory is refused, as the app refuses it', async () => {
  const model = await startFakeModel();
  const home = mkdtempSync(join(tmpdir(), 'probe-home-'));
  const real = mkdtempSync(join(tmpdir(), 'probe-real-'));
  writeFileSync(join(real, 'key'), 'secret\n', { mode: 0o600 });
  mkdirSync(join(home, '.config'));
  symlinkSync(real, join(home, '.config', 'ondemand'));
  const run = await probe(model, ['--key-file', '~/.config/ondemand/key'], { ...DEV, HOME: home });
  await model.close();

  assert.equal(run.code, 2);
  assert.match(run.out, /symbolic links/);
  assert.equal(model.received.length, 0);
});

test('reasoning the app would not fully remove fails: a stray </think> after a closed pair, or an unclosed <think> before the answer', async () => {
  const stray = await startFakeModel();
  stray.push(...WELL_BEHAVED.slice(0, 5), { text: '<think>a</think>No.</think> 391 is 17 times 23.' }, WELL_BEHAVED[6]!);
  const first = await probe(stray);
  await stray.close();
  assert.match(line(first, 'reasoning'), /^FAIL .*no <think> before it/);

  const unclosed = await startFakeModel();
  unclosed.push(...WELL_BEHAVED.slice(0, 4), { text: '<think>job cg-4242917 is running' }, ...WELL_BEHAVED.slice(5));
  const second = await probe(unclosed);
  await unclosed.close();
  assert.match(line(second, 'answer from a tool result'), /^FAIL .*no answer after the result/);
});

test('an endpoint that refuses max_tokens skips the cut-off check instead of failing it', async () => {
  const model = await startFakeModel();
  model.push(...WELL_BEHAVED.slice(0, 6), { status: 400 });
  const run = await probe(model);
  await model.close();

  assert.equal(run.code, 0, run.out);
  assert.match(line(run, 'cut off at the length limit'), /^SKIP .*refused max_tokens/);
  assert.match(run.out, /5 of 6 passed, 1 skipped/);
});

test('--local-http lets the probe use plain http to this host on any port, as model.local_http does', async () => {
  const production = { ...process.env };
  delete production.OOD_AGENT_ENV;
  const model = await startFakeModel();
  model.push(...WELL_BEHAVED);
  const run = await probe(model, ['--local-http'], production);
  await model.close();
  assert.equal(run.code, 0, run.out);

  const far = await new Promise<Run>((done) => {
    execFile(process.execPath, [PROBE, '--base-url', 'http://llm.example.edu:8000/v1', '--model', 'm', '--local-http'], { env: production }, (error, _stdout, stderr) =>
      done({ code: error ? Number(error.code) : 0, out: stderr }),
    );
  });
  assert.equal(far.code, 2);
  assert.match(far.out, /must be an https address, or http to this host/);
});

test('a timeout that is not a number of seconds is refused', async () => {
  const run = await new Promise<Run>((done) => {
    execFile(process.execPath, [PROBE, '--base-url', 'http://127.0.0.1:9/v1', '--model', 'm', '--timeout', 'soon'], (error, _stdout, stderr) =>
      done({ code: error ? Number(error.code) : 0, out: stderr }),
    );
  });
  assert.equal(run.code, 2);
  assert.match(run.out, /--timeout must be a number/);
});

test('an endpoint the app would refuse is refused before any request', async () => {
  const production = { ...process.env };
  delete production.OOD_AGENT_ENV;
  for (const [url, reason, env, extra] of [
    ['http://llm.example.edu/v1', /must be an https address, or http to this host/, DEV, []],
    ['not a url', /must be a URL/, DEV, []],
    ['http://127.0.0.1:8000/v1', /on a port below 1024/, production, []],
    ['http://localhost:1024/v1', /on a port below 1024/, production, []],
    ['http://localhost:11434/v1', /not localhost/, production, ['--local-http']],
  ] as const) {
    const run = await new Promise<Run>((done) => {
      execFile(process.execPath, [PROBE, '--base-url', url, '--model', 'm', ...extra], { env }, (error, _stdout, stderr) =>
        done({ code: error ? Number(error.code) : 0, out: stderr }),
      );
    });
    assert.equal(run.code, 2, url);
    assert.match(run.out, reason);
  }
});
