import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ChildBusy, ToolChild } from '../server/tools/child.js';
import { boundRead, isDestructive, isWrite, nameWords } from '../server/tools/classify.js';
import { displayName } from '../server/tools/names.js';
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
  // ood-api's Project Manager tools need no card: open_launcher only links to the page where the user submits.
  for (const name of ['list_projects', 'get_project', 'open_launcher']) {
    assert.equal(isWrite({ name, annotations: read }, []), false, name);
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
  const names = (await child.listTools(5000)).map((t) => t.name).sort();
  assert.deepEqual(names, ['cancel_job', 'delete_x', 'get_project', 'list_interactive_apps', 'list_jobs', 'list_projects', 'open_launcher', 'read_file', 'unannotated']);
  const result = await child.read('list_jobs', {}, 5000);
  assert.equal(result.isError, false);
  assert.match(result.text, /job 101/);
  child.close();
});

test('a write in flight is never cut off by close, and its child refuses more calls', async () => {
  const { command, log } = fakeToolsCommand();
  const child = await ToolChild.start(command, { ...process.env, FAKE_TOOLS_LOG: log }, 10_000);
  const write = child.write('cancel_job', { job_id: '7', delay_ms: 500 });
  await waitFor(() => lines(log).includes('received cancel_job {"job_id":"7","delay_ms":500}'));
  child.close();
  assert.throws(() => child.kill(), ChildBusy);
  await assert.rejects(child.read('list_jobs', {}, 1000), ChildBusy);
  const result = await write;
  assert.equal(result.text, 'cancelled 7');
  assert.ok(lines(log).includes('finished cancel_job'));
});

test('a read past its limit fails, and the child can then be stopped', async () => {
  const { command, log } = fakeToolsCommand();
  const child = await ToolChild.start(command, { ...process.env, FAKE_TOOLS_LOG: log }, 10_000);
  await assert.rejects(child.read('list_jobs', { delay_ms: 2000 }, 100));
  child.kill();
});

test('the Project Manager tools have names the page can show', () => {
  assert.equal(displayName('list_projects'), 'List projects');
  assert.equal(displayName('get_project'), 'Look up a project');
  assert.equal(displayName('open_launcher'), 'Link to a launcher');
});
