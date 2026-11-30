// The run loop with xdmod-mcp's real server as an extra tool server. Runs only
// when OOD_AGENT_TEST_XDMOD names an xdmod-mcp executable and
// OOD_AGENT_TEST_XDMOD_CONFIG a site file for it; the local test XDMoD has a
// self-signed certificate, so the server is started with --insecure. The
// connected part runs only when OOD_AGENT_TEST_XDMOD_TOKEN_COMMAND names a
// command that prints a fresh token for a test account. The token is kept in
// memory: it is never printed, logged, written or put in an assertion message.
// ood-api is its real helper when OOD_AGENT_TEST_API is set, and the fake
// otherwise.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { verifyEvents } from '@ag-ui/client';
import { EventType, type BaseEvent } from '@ag-ui/core';
import { from, lastValueFrom, toArray } from 'rxjs';
import { Emitter } from '../../server/agent/emitter.js';
import { Runner, readRunInput } from '../../server/agent/run.js';
import { Connections, checkToken, startServerFor } from '../../server/connect.js';
import { ModelClient } from '../../server/model/client.js';
import { interpret, type Settings } from '../../server/settings.js';
import { Store, defaultRoot } from '../../server/store/conversations.js';
import { randomId } from '../../server/store/files.js';
import { ToolChild } from '../../server/tools/child.js';
import { fakeToolsCommand } from '../helpers/fake-tools-command.js';
import { startFakeModel, type FakeModel } from '../helpers/fake-model.js';

const XDMOD = process.env.OOD_AGENT_TEST_XDMOD;
const CONFIG = process.env.OOD_AGENT_TEST_XDMOD_CONFIG;
const TOKEN_COMMAND = process.env.OOD_AGENT_TEST_XDMOD_TOKEN_COMMAND;
const API = process.env.OOD_AGENT_TEST_API;
const skip = XDMOD && CONFIG ? false : 'set OOD_AGENT_TEST_XDMOD and OOD_AGENT_TEST_XDMOD_CONFIG to run these';
const skipToken = skip || (TOKEN_COMMAND ? false : 'set OOD_AGENT_TEST_XDMOD_TOKEN_COMMAND to run the connected part');

interface Site {
  home: string;
  model: FakeModel;
  store: Store;
  thread: string;
  settings: Settings;
  connections: Connections;
  say(text: string): Promise<BaseEvent[]>;
  close(): Promise<void>;
}

async function site(): Promise<Site> {
  const home = mkdtempSync(join(tmpdir(), 'ood-agent-home-'));
  const model = await startFakeModel();
  let oodApi: string;
  let oodApiEnv: NodeJS.ProcessEnv;
  if (API) {
    const configRoot = join(home, 'api-config');
    mkdirSync(configRoot);
    writeFileSync(join(configRoot, 'config.yml'), 'local: true\ncapabilities: [read]\n');
    oodApi = join(API, 'bin', 'mcp-stdio');
    oodApiEnv = {
      ...process.env,
      HOME: home,
      RACK_ENV: 'development',
      OOD_API_CONFIG_ROOT: configRoot,
      OOD_DASHBOARD_ENV_FILE: join(home, 'no-dashboard-env'),
      OOD_CONFIG_D_DIRECTORY: join(home, 'no-ondemand.d'),
    };
  } else {
    oodApi = fakeToolsCommand().command;
    oodApiEnv = { ...process.env };
  }
  const loaded = interpret({
    enabled: true,
    model: { base_url: model.url, name: 'm' },
    ood_api: { command: oodApi },
    servers: {
      xdmod: {
        command: XDMOD,
        args: ['serve', '--config', CONFIG, '--insecure'],
        display: 'XDMoD',
        connect: { kind: 'xdmod', check_args: ['check-token', '--config', CONFIG, '--insecure'], url: 'https://localhost:9007' },
        egress: false,
      },
    },
  }, true); // development: a fake model on a high loopback port
  if (!loaded.ok) throw new Error(loaded.reason);
  const settings = loaded.settings;
  const store = new Store(defaultRoot(undefined, {}, home));
  const connections = new Connections();
  const timeoutMs = 60_000;
  const runner = new Runner({
    settings,
    store,
    model: new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 10_000 }),
    startServer: startServerFor(settings, connections, timeoutMs, (env) => ToolChild.start(oodApi, [], { ...oodApiEnv, ...env }, timeoutMs)),
    servers: ['', 'xdmod'],
    connections,
  });
  const thread = store.create().id;
  const say = async (text: string): Promise<BaseEvent[]> => {
    const input = readRunInput({ threadId: thread, runId: randomId(), messages: [{ id: randomId(), role: 'user', content: text }] });
    const admitted = await runner.admit(thread, input);
    const events: BaseEvent[] = [];
    await runner.execute(admitted, new Emitter((e) => events.push(e), thread, input.runId), new AbortController().signal);
    await lastValueFrom(from(events).pipe(verifyEvents(), toArray()));
    return events;
  };
  return {
    home,
    model,
    store,
    thread,
    settings,
    connections,
    say,
    close: async () => {
      await runner.settled();
      await model.close();
    },
  };
}

function results(events: BaseEvent[]): string[] {
  return events.filter((e) => e.type === EventType.TOOL_CALL_RESULT).map((e) => (e as unknown as { content: string }).content);
}

function cards(events: BaseEvent[]): unknown[] {
  const last = events.at(-1) as unknown as { outcome?: { interrupts?: unknown[] } };
  return last.outcome?.interrupts ?? [];
}

/** Every file under a directory, read as text, for a check that something is not in any of them. */
function filesUnder(dir: string): string {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile())
    .map((path) => readFileSync(path, 'utf8'))
    .join('\n');
}

async function mintToken(): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(TOKEN_COMMAND!, [], { timeout: 60_000 }));
  } catch {
    // Node's error carries the command's output, which may hold a token.
    throw new Error('the token command failed');
  }
  const token = stdout.trim();
  if (!token) throw new Error('the token command printed nothing');
  return token;
}

// A read that works on the real helper without a cluster, and on the fake.
const OOD_API_READ = API ? 'read_file' : 'list_jobs';
const oodApiRead = (s: Site): string => {
  if (!API) return '{}';
  const path = join(s.home, 'notes.txt');
  writeFileSync(path, 'hello\n');
  return JSON.stringify({ path });
};

test('without a token, XDMoD’s public tools are offered beside ood-api’s and run as reads', { skip }, async () => {
  const s = await site();
  try {
    s.model.push(
      { toolCalls: [{ name: 'xdmod__describe_xdmod', arguments: '{}', id: 'call_1' }] },
      { toolCalls: [{ name: 'xdmod__site_usage', arguments: JSON.stringify({ realm: 'Jobs', statistic: 'total_cpu_hours', group_by: 'resource', start: '2016-12-01', end: '2017-01-31' }), id: 'call_2' }] },
      { text: 'Here is the site.' },
    );
    const events = await s.say('what can XDMoD tell me?');
    const offered = s.model.received[0]!.tools;
    assert.ok(offered.includes('xdmod__describe_xdmod') && offered.includes('xdmod__site_usage'), offered.join(', '));
    assert.ok(!offered.includes('xdmod__find_my_job'), 'per-user tools need a token');
    assert.ok(offered.includes(OOD_API_READ), `ood-api's tools keep their own names: ${offered.join(', ')}`);
    assert.ok(!offered.some((t) => t.startsWith('xdmod__') && t.slice(7) === OOD_API_READ));
    assert.deepEqual(cards(events), [], 'reads are never cards');
    const [described, usage] = results(events);
    assert.ok(described && !described.startsWith('Error:'), described?.slice(0, 300));
    assert.match(described, /CI XDMoD|frearson|robertson/);
    assert.ok(usage && !usage.startsWith('Error:'), usage?.slice(0, 300));
  } finally {
    await s.close();
  }
});

test('after connecting, a new run offers find_my_job and runs it as a read, and the token goes nowhere else', { skip: skipToken }, async () => {
  const s = await site();
  try {
    const token = await mintToken();
    s.connections.set('xdmod', token);
    s.model.push(
      { toolCalls: [{ name: 'xdmod__find_my_job', arguments: JSON.stringify({ cluster: 'robertson', job_id: '999999999' }), id: 'call_1' }] },
      { toolCalls: [{ name: OOD_API_READ, arguments: oodApiRead(s), id: 'call_2' }] },
      { text: 'Not found.' },
    );
    const events = await s.say('how did my job 999999999 on robertson do?');
    const offered = s.model.received[0]!.tools;
    assert.ok(offered.includes('xdmod__find_my_job'), offered.join(', '));
    assert.ok(offered.includes(OOD_API_READ), offered.join(', '));
    assert.ok(cards(events).length === 0, 'find_my_job is a read');
    const [found, oodApi] = results(events);
    // The account running the tests is not the test account, so the job is not among its jobs.
    assert.ok(found && !found.startsWith('Error:'), 'find_my_job returned an error');
    // assert.ok rather than assert.match, so a failure never prints the result.
    assert.ok(/not (found|loaded|in XDMoD)/i.test(found), 'find_my_job did not answer about the job');
    assert.ok(oodApi && !oodApi.startsWith('Error:'), 'ood-api’s read failed beside a connected XDMoD');
    // The token is in memory only: not in the events, what the model saw, or the store.
    assert.ok(!JSON.stringify(events).includes(token), 'the token is in the run’s events');
    assert.ok(!JSON.stringify(s.model.received).includes(token), 'the token reached the model');
    assert.ok(!filesUnder(s.home).includes(token), 'the token was written under the home');
    assert.ok(JSON.stringify(s.connections) === '{}', 'Connections serializes its contents');
  } finally {
    s.connections.clear('xdmod');
    await s.close();
  }
});

test('the real check-token warns when the token is for another account', { skip: skipToken }, async () => {
  const s = await site();
  try {
    const token = await mintToken();
    const result = await checkToken(s.settings.servers.xdmod!, token, userInfo().username, 60_000);
    assert.equal(result.status, 'warning', 'the check did not warn');
    assert.ok(result.status === 'warning' && !result.message.includes(token), 'the check’s message holds the token');
    const wrong = await checkToken(s.settings.servers.xdmod!, 'not-a-real-token', userInfo().username, 60_000);
    assert.equal(wrong.status, 'error');
  } finally {
    await s.close();
  }
});
