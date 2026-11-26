import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ChildBusy, ToolChild } from '../server/tools/child.js';
import { boundRead, isDestructive, isWrite, nameWords } from '../server/tools/classify.js';
import { fakeToolsCommand } from './helpers/fake-tools-command.js';

function lines(log: string): string[] {
  return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('a tool is read-only only when its hint, its name and the site all agree', () => {
  const read = { readOnlyHint: true };
  assert.equal(isWrite({ name: 'list_jobs', annotations: read }, []), false);
  assert.equal(isWrite({ name: 'list_jobs', annotations: read }, ['list_jobs']), true);
  assert.equal(isWrite({ name: 'list_jobs' }, []), true);
  for (const name of ['delete_x', 'deleteX', 'delete-x', 'files.delete', 'SubmitJob']) {
    assert.equal(isWrite({ name, annotations: read }, []), true, name);
  }
  assert.deepEqual(nameWords('getHTTPStatus_now'), ['get', 'http', 'status', 'now']);
  assert.equal(isDestructive({}), true);
  assert.equal(isDestructive({ annotations: { destructiveHint: false } }), false);
});

test('read_file is held to 1 MiB', () => {
  assert.equal(boundRead('read_file', { path: 'x' }).max_size, 1024 * 1024);
  assert.equal(boundRead('read_file', { path: 'x', max_size: 50 * 1024 * 1024 }).max_size, 1024 * 1024);
  assert.equal(boundRead('read_file', { path: 'x', max_size: 10 }).max_size, 10);
  assert.deepEqual(boundRead('list_jobs', { a: 1 }), { a: 1 });
});

test('the helper lists tools and runs a read', async () => {
  const { command, log } = fakeToolsCommand();
  const child = await ToolChild.start(command, { ...process.env, FAKE_TOOLS_LOG: log }, 10_000);
  try {
    const names = (await child.listTools(5000)).map((t) => t.name).sort();
    assert.deepEqual(names, ['cancel_job', 'delete_x', 'list_interactive_apps', 'list_jobs', 'read_file', 'unannotated']);
    const result = await child.read('list_jobs', {}, 5000);
    assert.equal(result.isError, false);
    assert.match(result.text, /job 101/);
  } finally {
    child.close();
  }
});

test('the child negotiates the current protocol with a server that offers it', async () => {
  const { command } = fakeToolsCommand();
  const child = await ToolChild.start(command, process.env, 10_000);
  try {
    assert.equal(child.protocolVersion, '2026-07-28');
  } finally {
    child.close();
  }
});

test('the child falls back to the 2025 protocol for a server that only offers it', async () => {
  const { command } = fakeToolsCommand();
  const child = await ToolChild.start(command, { ...process.env, FAKE_TOOLS_ERA: 'legacy' }, 10_000);
  try {
    assert.equal(child.protocolVersion, '2025-11-25');
    assert.ok((await child.listTools(10_000)).length > 0);
  } finally {
    child.close();
  }
});

test('close waits for a read in flight, since a v2 server drops requests still in flight', async () => {
  const { command, log } = fakeToolsCommand();
  const child = await ToolChild.start(command, { ...process.env, FAKE_TOOLS_LOG: log }, 10_000);
  try {
    const read = child.read('list_jobs', { delay_ms: 300 }, 5000);
    await waitFor(() => lines(log).some((l) => l.startsWith('received list_jobs')));
    child.close();
    const result = await read;
    assert.match(result.text, /job 101/);
  } finally {
    child.close();
  }
});

test('a write in flight is never cut off by close, and its child refuses more calls', async () => {
  const { command, log } = fakeToolsCommand();
  const child = await ToolChild.start(command, { ...process.env, FAKE_TOOLS_LOG: log }, 10_000);
  try {
    const write = child.write('cancel_job', { job_id: '7', delay_ms: 500 });
    await waitFor(() => lines(log).includes('received cancel_job {"job_id":"7","delay_ms":500}'));
    child.close();
    assert.throws(() => child.kill(), ChildBusy);
    await assert.rejects(child.read('list_jobs', {}, 1000), ChildBusy);
    const result = await write;
    assert.equal(result.text, 'cancelled 7');
    assert.ok(lines(log).includes('finished cancel_job'));
  } finally {
    child.close();
  }
});

test('a read past its limit fails, and the child can then be stopped', async () => {
  const { command, log } = fakeToolsCommand();
  const child = await ToolChild.start(command, { ...process.env, FAKE_TOOLS_LOG: log }, 10_000);
  try {
    await assert.rejects(child.read('list_jobs', { delay_ms: 2000 }, 100));
  } finally {
    child.kill();
  }
});
