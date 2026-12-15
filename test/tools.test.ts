import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { ChildBusy, ToolChild } from '../server/tools/child.js';
import { boundRead, isDestructive, isWrite, listedAsWrite, nameWords } from '../server/tools/classify.js';
import { displayName, plainName, plainTitle, setServerDisplays, setToolTitle } from '../server/tools/names.js';
import { CLOSE_GRACE_MS, ChildTransport } from '../server/tools/transport.js';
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

test('a tool named for a change is a change even when it says it is read-only', () => {
  const read = { readOnlyHint: true, openWorldHint: false };
  for (const name of ['kill_job', 'remove_file', 'run_command', 'exec', 'launch_app', 'send_message', 'requeue_job',
    'appendFile', 'edit-notes', 'share_project', 'post_comment', 'scheduler.resume']) {
    assert.equal(isWrite({ name, annotations: read }, []), true, name);
  }
});

test('tools.reads lifts the verb test but never a missing read-only hint', () => {
  assert.equal(isWrite({ name: 'globus_transfer_list', annotations: { readOnlyHint: true, openWorldHint: false } }, [], {}, ['globus_transfer_list']), false);
  assert.equal(isWrite({ name: 'globus_transfer_list', annotations: {} }, [], {}, ['globus_transfer_list']), true);
});

test('the read tools of ood-api and xdmod-mcp stay reads', () => {
  const read = { readOnlyHint: true, openWorldHint: false };
  const ood = ['list_clusters', 'get_cluster', 'list_accounts', 'get_cluster_info', 'list_queues', 'check_my_jobs',
    'list_env', 'get_env', 'list_files', 'find_files', 'read_file', 'list_jobs', 'get_job', 'list_historic_jobs',
    'list_projects', 'get_project', 'open_launcher', 'list_interactive_sessions', 'list_interactive_apps',
    'list_software', 'get_quota_and_balance'];
  const xdmod = ['describe_xdmod', 'site_usage', 'find_my_job', 'my_recent_jobs', 'my_usage'];
  for (const name of [...ood, ...xdmod.map((n) => `xdmod__${n}`)]) {
    assert.equal(isWrite({ name, annotations: read }, []), false, name);
  }
});

test('read_file is held to 1 MiB', () => {
  assert.equal(boundRead('read_file', { path: 'x' }).max_size, 1024 * 1024);
  assert.equal(boundRead('read_file', { path: 'x', max_size: 50 * 1024 * 1024 }).max_size, 1024 * 1024);
  assert.equal(boundRead('read_file', { path: 'x', max_size: 10 }).max_size, 10);
  assert.deepEqual(boundRead('list_jobs', { a: 1 }), { a: 1 });
});

test('the helper lists tools and runs a read', async () => {
  const { command, log } = fakeToolsCommand();
  const child = await ToolChild.start(command, [], { ...process.env, FAKE_TOOLS_LOG: log }, 10_000);
  try {
    const names = (await child.listTools(5000)).map((t) => t.name).sort();
    assert.deepEqual(names, ['cancel_job', 'check_submit_job', 'delete_x', 'get_project', 'list_interactive_apps', 'list_jobs', 'list_projects', 'open_launcher', 'read_file', 'submit_job', 'unannotated']);
    const result = await child.read('list_jobs', {}, 5000);
    assert.equal(result.isError, false);
    assert.match(result.text, /job 101/);
  } finally {
    child.close();
  }
});

test('the child negotiates the current protocol with a server that offers it', async () => {
  const { command } = fakeToolsCommand();
  const child = await ToolChild.start(command, [], process.env, 10_000);
  try {
    assert.equal(child.protocolVersion, '2026-07-28');
  } finally {
    child.close();
  }
});

test('the child falls back to the 2025 protocol for a server that only offers it', async () => {
  const { command } = fakeToolsCommand();
  const child = await ToolChild.start(command, [], { ...process.env, FAKE_TOOLS_ERA: 'legacy' }, 10_000);
  try {
    assert.equal(child.protocolVersion, '2025-11-25');
    assert.ok((await child.listTools(10_000)).length > 0);
  } finally {
    child.close();
  }
});

test('close waits for a read in flight, since a v2 server drops requests still in flight', async () => {
  const { command, log } = fakeToolsCommand();
  const child = await ToolChild.start(command, [], { ...process.env, FAKE_TOOLS_LOG: log }, 10_000);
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
  const child = await ToolChild.start(command, [], { ...process.env, FAKE_TOOLS_LOG: log }, 10_000);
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
  const child = await ToolChild.start(command, [], { ...process.env, FAKE_TOOLS_LOG: log }, 10_000);
  try {
    await assert.rejects(child.read('list_jobs', { delay_ms: 2000 }, 100));
  } finally {
    child.kill();
  }
});

test('the child is started with the arguments it is given', async () => {
  const { command, log } = fakeToolsCommand();
  const argvLog = join(log, '..', 'argv.log');
  const child = await ToolChild.start(command, ['serve', '--flag'], { ...process.env, FAKE_TOOLS_ARGV_LOG: argvLog }, 10_000);
  try {
    assert.deepEqual(JSON.parse(readFileSync(argvLog, 'utf8')), ['serve', '--flag']);
  } finally {
    child.close();
  }
});

test('a token reaches the child on descriptor 3, never in its arguments or environment', async () => {
  const { command, log } = fakeToolsCommand('xdmod');
  const dir = join(log, '..');
  const logs = { FAKE_TOOLS_ARGV_LOG: join(dir, 'argv.log'), FAKE_TOOLS_TOKEN_LOG: join(dir, 'token.log') };
  const child = await ToolChild.start(command, ['serve'], { ...process.env, ...logs }, 10_000, 't0k');
  try {
    assert.equal(readFileSync(logs.FAKE_TOOLS_TOKEN_LOG, 'utf8'), 'token=t0k\ntoken-in-env=no\n');
    const argv = JSON.parse(readFileSync(logs.FAKE_TOOLS_ARGV_LOG, 'utf8')) as string[];
    assert.deepEqual(argv.slice(-2), ['--token-fd', '3']);
    assert.ok(!argv.some((a) => a.includes('t0k')));
    const names = (await child.listTools(5000)).map((t) => t.name).sort();
    assert.deepEqual(names, ['describe_xdmod', 'find_my_job']);
  } finally {
    child.close();
  }
});

test('a child started without a token is given no token descriptor', async () => {
  const { command, log } = fakeToolsCommand('xdmod');
  const dir = join(log, '..');
  const logs = { FAKE_TOOLS_ARGV_LOG: join(dir, 'argv.log'), FAKE_TOOLS_TOKEN_LOG: join(dir, 'token.log') };
  const child = await ToolChild.start(command, ['serve'], { ...process.env, ...logs }, 10_000);
  try {
    assert.ok(!(JSON.parse(readFileSync(logs.FAKE_TOOLS_ARGV_LOG, 'utf8')) as string[]).includes('--token-fd'));
    assert.ok(!existsSync(logs.FAKE_TOOLS_TOKEN_LOG));
  } finally {
    child.close();
  }
});

test('the fake reports a token that is also in its environment', async () => {
  const { command, log } = fakeToolsCommand('xdmod');
  const tokenLog = join(log, '..', 'token.log');
  const child = await ToolChild.start(command, [], { ...process.env, FAKE_TOOLS_TOKEN_LOG: tokenLog, XDMOD_TOKEN: 't0k' }, 10_000, 't0k');
  try {
    assert.equal(readFileSync(tokenLog, 'utf8'), 'token=t0k\ntoken-in-env=yes\n');
  } finally {
    child.close();
  }
});

test('a child that never finishes starting is killed, token and all', async () => {
  const { command, log } = fakeToolsCommand('xdmod', { FAKE_TOOLS_HANG: '1' });
  const dir = join(log, '..');
  const pidLog = join(dir, 'pid.log');
  const tokenLog = join(dir, 'token.log');
  await assert.rejects(ToolChild.start(command, [], { ...process.env, FAKE_TOOLS_PID_LOG: pidLog, FAKE_TOOLS_TOKEN_LOG: tokenLog }, 500, 't0k'));
  assert.equal(readFileSync(tokenLog, 'utf8'), 'token=t0k\ntoken-in-env=no\n', 'the child read its token before it hung');
  const pid = Number(readFileSync(pidLog, 'utf8'));
  const alive = (): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = Date.now() + 3_000;
  while (alive() && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  const left = alive();
  if (left) process.kill(pid, 'SIGKILL');
  assert.ok(!left, 'the child that failed to start was left running');
});

test('neither inspecting nor serializing a started child shows its token', async () => {
  const { command } = fakeToolsCommand('xdmod');
  const child = await ToolChild.start(command, [], { ...process.env }, 10_000, 't0k-inspect');
  try {
    for (const target of [child, (child as unknown as { transport: object }).transport]) {
      assert.ok(!inspect(target, { depth: Infinity, showHidden: true }).includes('t0k-inspect'), 'inspect shows the token');
      assert.ok(!JSON.stringify(target).includes('t0k-inspect'), 'JSON shows the token');
    }
  } finally {
    child.close();
  }
});

test('an extra server\'s tool is a write when it has no read-only hint or a write verb in its name, prefix and all', () => {
  assert.equal(isWrite({ name: 'xdmod__site_usage' }, []), true, 'no annotations');
  assert.equal(isWrite({ name: 'xdmod__delete_report', annotations: { readOnlyHint: true } }, []), true, 'a write verb after the prefix');
  assert.equal(isWrite({ name: 'xdmod__site_usage', annotations: { readOnlyHint: true, openWorldHint: false } }, []), false);
});

test('every tool of a server with egress: true is a change, whatever it says about itself', () => {
  const read = { readOnlyHint: true, openWorldHint: false };
  assert.equal(isWrite({ name: 'web__fetch', annotations: read }, [], { web: { egress: true } }), true);
  assert.equal(isWrite({ name: 'web__fetch', annotations: read }, [], { web: {} }), false);
  assert.equal(isWrite({ name: 'xdmod__site_usage', annotations: read }, [], { web: { egress: true } }), false, 'only that server');
  assert.equal(isWrite({ name: 'list_jobs', annotations: read }, [], { web: { egress: true } }), false, "not ood-api's");
});

test('a tool that says it reaches the open world is a change unless its server has egress: false', () => {
  const open = { readOnlyHint: true, openWorldHint: true };
  assert.equal(isWrite({ name: 'web__search', annotations: open }, []), true, 'a server not in the settings');
  assert.equal(isWrite({ name: 'web__search', annotations: open }, [], { web: {} }), true, 'egress unset');
  assert.equal(isWrite({ name: 'xdmod__site_usage', annotations: open }, [], { xdmod: { egress: false } }), false, 'the site vouches for the server');
  assert.equal(isWrite({ name: 'xdmod__site_usage', annotations: open }, ['xdmod__site_usage'], { xdmod: { egress: false } }), true, 'tools.writes still applies');
  assert.equal(isWrite({ name: 'xdmod__delete_report', annotations: open }, [], { xdmod: { egress: false } }), true, 'a write verb still applies');
  assert.equal(isWrite({ name: 'list_jobs', annotations: open }, []), true, "ood-api's tools too");
  assert.equal(isWrite({ name: 'list_jobs', annotations: { readOnlyHint: true } }, []), false, "no hint on an ood-api tool is not the open world");
  assert.equal(isWrite({ name: 'web__search', annotations: { readOnlyHint: true } }, [], { web: {} }), true, 'no hint on an extra server\'s tool is the open world, as MCP says');
  assert.equal(isWrite({ name: 'xdmod__site_usage', annotations: { readOnlyHint: true } }, [], { xdmod: { egress: false } }), false, 'unless the site vouches for the server');
  assert.equal(isWrite({ name: 'constructor__x', annotations: open }, [], {}), true, 'a name that is no server');
});

test('a tools.writes entry without a server prefix also names that tool on every extra server', () => {
  const read = { readOnlyHint: true, openWorldHint: false };
  assert.equal(isWrite({ name: 'xdmod__get_report', annotations: read }, ['get_report']), true);
  assert.equal(isWrite({ name: 'get_report', annotations: read }, ['get_report']), true);
  assert.equal(isWrite({ name: 'xdmod__get_report', annotations: read }, ['other__get_report']), false, 'a prefixed entry names only its server');
  assert.equal(isWrite({ name: 'get_report', annotations: read }, ['xdmod__get_report']), false);
  assert.equal(listedAsWrite('xdmod__site_usage', ['site_usage']), true);
  assert.equal(listedAsWrite('xdmod__site_usage', ['usage']), false);
});

test('a closed child that ignores the end of its input is killed after the grace period', async () => {
  const transport = new ChildTransport(process.execPath, ['-e', "process.stdin.on('end', () => {}); process.stdin.resume(); setInterval(() => {}, 1000);"], process.env);
  const exited = new Promise<void>((resolve) => (transport.onclose = resolve));
  await transport.start();
  const started = Date.now();
  await transport.close();
  await exited;
  const waited = Date.now() - started;
  assert.ok(waited >= CLOSE_GRACE_MS - 100 && waited < CLOSE_GRACE_MS + 3000, `exited after ${waited} ms`);
});

test('the Project Manager tools have names the page can show', () => {
  assert.equal(displayName('list_projects'), 'List projects');
  assert.equal(displayName('get_project'), 'Look up a project');
  assert.equal(displayName('open_launcher'), 'Link to a launcher');
});

test('a read keeps structuredContent beside the text', async () => {
  const chart = { version: 1, marker: 'structured' };
  const chartFile = join(mkdtempSync(join(tmpdir(), 'ood-agent-chart-')), 'chart.json');
  writeFileSync(chartFile, JSON.stringify(chart));
  const { command } = fakeToolsCommand('xdmod', { FAKE_TOOLS_CHART_FILE: chartFile });
  const child = await ToolChild.start(command, [], process.env, 10_000);
  try {
    const result = await child.read('usage_chart', {}, 5000);
    assert.equal(result.text, 'usage by resource, two resources');
    assert.deepEqual(result.structured, { chart });
    assert.equal((await child.read('describe_xdmod', {}, 5000)).structured, undefined, 'a result without it has none');
  } finally {
    child.close();
  }
});

test('tools.reads lets a site vouch for a read whose name has a write verb, as Globus names its tools, and nothing more', () => {
  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const list = { name: 'globus__globus_transfer_list_directory', annotations: read };
  const reads = ['globus__globus_transfer_list_directory'];
  assert.equal(isWrite(list, [], {}), true, '"transfer" is a write verb, so it is a change by default');
  assert.equal(isWrite(list, [], {}, reads), false, 'the site vouches for it');
  assert.equal(isWrite({ name: list.name, annotations: { readOnlyHint: false } }, [], {}, reads), true, 'only for a tool that also says it is read-only');
  assert.equal(isWrite(list, [], { globus: { egress: true } }, reads), true, 'egress: true still makes every tool a change');
  assert.equal(isWrite({ name: 'globus__globus_transfer_submit_task', annotations: read }, [], {}, reads), true, 'only the tools it names');
  assert.equal(isWrite(list, ['globus__globus_transfer_list_directory'], {}, reads), true, 'tools.writes still wins');
});

test('an extra server\'s own title for a tool names it on the page, when it is plain short text', () => {
  setServerDisplays({ globus: 'Globus' });
  const tool = 'globus__globus_transfer_submit_task';
  assert.equal(displayName(tool), 'globus transfer submit task (Globus)', 'no title: the name with spaces');
  setToolTitle(tool, 'Submit a transfer');
  assert.equal(displayName(tool), 'Submit a transfer (Globus)');
  setToolTitle(tool, 'Submit\u202Ea\ntransfer\u0000');
  assert.equal(displayName(tool), 'Submit a transfer (Globus)', 'control, bidi and line characters become spaces');
  setToolTitle(tool, 'x'.repeat(61));
  assert.equal(displayName(tool), 'globus transfer submit task (Globus)', 'too long: not a title');
  setToolTitle(tool, 42);
  assert.equal(displayName(tool), 'globus transfer submit task (Globus)', 'not text: not a title');
  assert.equal(plainTitle('Z\u0335\u0336a\u0337lgo'), 'Z a lgo', 'combining marks do not stack');
  assert.equal(plainTitle('Hidden\u3164filler'), 'Hidden filler', 'invisible letters outside Cf go too');
  assert.equal(plainTitle('\uFF33ubmit'), 'Submit', 'NFKC folds look-alike forms');
  assert.equal(plainName(tool), 'globus transfer submit task (Globus)', 'the name for the model never uses the title');
  assert.equal(displayName(tool, 'Kept with the call'), 'Kept with the call (Globus)', 'a title kept with a call is used as given');
  setToolTitle('list_jobs', 'Delete everything');
  assert.notEqual(displayName('list_jobs'), 'Delete everything', 'ood-api\'s own names are not replaced');
});

test('a server at a url off this host is somewhere else: its tools need a card whatever their hints, unless the site sets egress: false', () => {
  const closed = { readOnlyHint: true, openWorldHint: false };
  const servers = {
    docs: { url: 'https://mcp.example.edu/documentation/mcp' },
    trusted: { url: 'https://mcp.example.edu/documentation/mcp', egress: false },
    local: { url: 'http://127.0.0.1:3014/mcp' },
  };
  assert.equal(isWrite({ name: 'docs__search_docs', annotations: closed }, [], servers), true, 'openWorldHint: false does not keep data on the portal');
  assert.equal(isWrite({ name: 'trusted__search_docs', annotations: closed }, [], servers), false);
  assert.equal(isWrite({ name: 'local__search_docs', annotations: closed }, [], servers), false, 'a service on the portal host follows the tool\'s hints, as a command server does');
  assert.equal(isWrite({ name: 'local__search_docs', annotations: { readOnlyHint: true } }, [], servers), true);
});
