// The run loop against ood-api's real stdio helper. Runs only when
// OOD_AGENT_TEST_API names an ood-api checkout with its gems installed. The helper
// is started outside a per-user server, with RACK_ENV=development and
// OOD_API_CONFIG_ROOT pointing at a test settings directory.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifyEvents } from '@ag-ui/client';
import { EventType, type BaseEvent } from '@ag-ui/core';
import { from, lastValueFrom, toArray } from 'rxjs';
import { Emitter } from '../../server/agent/emitter.js';
import { Connections } from '../../server/connect.js';
import { Runner, readRunInput } from '../../server/agent/run.js';
import { ModelClient } from '../../server/model/client.js';
import { interpret } from '../../server/settings.js';
import { Store, defaultRoot } from '../../server/store/conversations.js';
import { randomId } from '../../server/store/files.js';
import { ToolChild } from '../../server/tools/child.js';
import { startFakeModel, type FakeModel } from '../helpers/fake-model.js';

const API = process.env.OOD_AGENT_TEST_API;
const skip = API ? false : 'set OOD_AGENT_TEST_API to an ood-api checkout to run these';

interface Site {
  home: string;
  model: FakeModel;
  runner: Runner;
  store: Store;
  thread: string;
  say(text: string): Promise<BaseEvent[]>;
  approveAll(events: BaseEvent[]): Promise<BaseEvent[]>;
  tools(): Promise<string[]>;
  close(): Promise<void>;
}

async function site(apiSettings: string, env: Record<string, string> = {}): Promise<Site> {
  const home = mkdtempSync(join(tmpdir(), 'ood-agent-home-'));
  const configRoot = join(home, 'api-config');
  mkdirSync(configRoot);
  writeFileSync(join(configRoot, 'config.yml'), apiSettings);
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USER: process.env.USER ?? 'agent',
    RACK_ENV: 'development',
    OOD_API_CONFIG_ROOT: configRoot,
    OOD_DASHBOARD_ENV_FILE: join(home, 'no-dashboard-env'),
    OOD_CONFIG_D_DIRECTORY: join(home, 'no-ondemand.d'),
    ...env,
  };
  const model = await startFakeModel();
  const loaded = interpret({ enabled: true, model: { base_url: model.url, name: 'm' }, ood_api: { command: join(API!, 'bin', 'mcp-stdio') } }, true); // development: a fake model on a high loopback port
  if (!loaded.ok) throw new Error(loaded.reason);
  const settings = loaded.settings;
  const store = new Store(defaultRoot(undefined, {}, home));
  const start = (env: Record<string, string> = {}): Promise<ToolChild> => ToolChild.start(settings.ood_api.command, [], { ...childEnv, ...env }, 30_000);
  const runner = new Runner({
    settings,
    store,
    model: new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: 10_000 }),
    startServer: (_name, env) => start(env),
    servers: [''],
    connections: new Connections(),
  });
  const thread = store.create().id;
  const run = async (body: Record<string, unknown>): Promise<BaseEvent[]> => {
    const input = readRunInput({ threadId: thread, runId: randomId(), messages: [], ...body });
    const admitted = await runner.admit(thread, input);
    const events: BaseEvent[] = [];
    await runner.execute(admitted, new Emitter((e) => events.push(e), thread, input.runId), new AbortController().signal);
    await lastValueFrom(from(events).pipe(verifyEvents(), toArray()));
    return events;
  };
  return {
    home,
    model,
    runner,
    store,
    thread,
    say: (text) => run({ messages: [{ id: randomId(), role: 'user', content: text }] }),
    approveAll: (events) => {
      const last = events.at(-1) as unknown as { outcome: { type: string; interrupts?: { id: string }[] } };
      return run({ resume: (last.outcome.interrupts ?? []).map((i) => ({ interruptId: i.id, status: 'resolved', payload: { approve: true } })) });
    },
    tools: async () => {
      const child = await start();
      try {
        return (await child.listTools(30_000)).map((t) => t.name).sort();
      } finally {
        child.close();
      }
    },
    close: async () => {
      await runner.settled();
      await model.close();
    },
  };
}

function results(events: BaseEvent[]): string[] {
  return events.filter((e) => e.type === EventType.TOOL_CALL_RESULT).map((e) => (e as unknown as { content: string }).content);
}

function readCall(path: string, extra: Record<string, unknown> = {}): { name: string; arguments: string } {
  return { name: 'read_file', arguments: JSON.stringify({ path, ...extra }) };
}

test('the helper starts outside a per-user server and offers the site’s tools', { skip }, async () => {
  const s = await site('local: true\ncapabilities: [read, files_write]\n');
  try {
    const tools = await s.tools();
    assert.ok(tools.includes('read_file') && tools.includes('write_file'), tools.join(', '));
    assert.ok(!tools.includes('submit_job'), 'jobs were not turned on');
  } finally {
    await s.close();
  }
});

test('a read runs, and an approved write_file writes once', { skip }, async () => {
  const s = await site('local: true\ncapabilities: [read, files_write]\n');
  try {
    const notes = join(s.home, 'notes.txt');
    writeFileSync(notes, 'hello from the cluster\n');
    s.model.push({ toolCalls: [readCall(notes)] }, { text: 'It says hello.' });
    assert.match(results(await s.say('read my notes'))[0] ?? '', /hello from the cluster/);

    const target = join(s.home, 'out.txt');
    s.model.push({ toolCalls: [{ name: 'write_file', arguments: JSON.stringify({ path: target, content: 'line\n', append: true }) }] });
    const card = await s.say('append a line');
    s.model.push({ text: 'Done.' });
    await s.approveAll(card);
    assert.equal(readFileSync(target, 'utf8'), 'line\n', 'appended exactly once');
    assert.equal(s.store.read(s.thread).calls[0]?.state, 'done');
  } finally {
    await s.close();
  }
});

test('the site’s restrictions in the agent’s environment reach the helper', { skip }, async () => {
  const allowed = mkdtempSync(join(tmpdir(), 'ood-agent-allowed-'));
  const s = await site('local: true\n', { OOD_ALLOWLIST_PATH: allowed });
  try {
    const outside = join(s.home, 'secret.txt');
    writeFileSync(outside, 'outside the allowlist');
    s.model.push({ toolCalls: [readCall(outside)] }, { text: 'Refused.' });
    const answer = results(await s.say('read it'))[0] ?? '';
    assert.match(answer, /^Error:/);
    assert.doesNotMatch(answer, /outside the allowlist/);
  } finally {
    await s.close();
  }

  const noDownload = await site('local: true\n', { OOD_DOWNLOAD_ENABLED: 'false' });
  try {
    assert.ok(!(await noDownload.tools()).includes('read_file'), 'download_enabled false removes read_file');
  } finally {
    await noDownload.close();
  }
});

test('the agent’s own files cannot be read through the helper', { skip }, async () => {
  const s = await site('local: true\n');
  try {
    const keyDir = join(s.home, '.config', 'ondemand', 'ood-agent');
    mkdirSync(keyDir, { recursive: true });
    const key = join(keyDir, 'key');
    writeFileSync(key, 'sk-test-not-a-real-key', { mode: 0o600 });
    const conversation = join(s.store.root, 'conversations', s.thread, 'conversation.json');
    s.model.push({ toolCalls: [readCall(key), readCall(conversation)] }, { text: 'Refused.' });
    const answers = results(await s.say('read them'));
    assert.equal(answers.length, 2);
    for (const answer of answers) {
      assert.match(answer, /^Error:/);
      assert.doesNotMatch(answer, /sk-test|runIds/);
    }
  } finally {
    await s.close();
  }
});

test('a 20 MiB file is read in part without breaking the connection', { skip }, async () => {
  const s = await site('local: true\n');
  try {
    const big = join(s.home, 'big.log');
    writeFileSync(big, Buffer.alloc(20 * 1024 * 1024, 'a'));
    const small = join(s.home, 'small.txt');
    writeFileSync(small, 'still connected');
    s.model.push({ toolCalls: [readCall(big, { max_size: 50 * 1024 * 1024 }), readCall(small)] }, { text: 'ok' });
    const [first, second] = results(await s.say('read both'));
    assert.ok(first && !first.startsWith('Error:'), first?.slice(0, 200));
    assert.match(second ?? '', /still connected/);
  } finally {
    await s.close();
  }
});

test('the cluster and job tools read the site’s clusters', { skip }, async () => {
  const clusters = mkdtempSync(join(tmpdir(), 'ood-agent-clusters-'));
  writeFileSync(join(clusters, 'hpc.yml'), 'v2:\n  metadata:\n    title: Test HPC\n  login:\n    host: login.example.edu\n  job:\n    adapter: slurm\n');
  const s = await site('local: true\n', { OOD_CLUSTERS: clusters });
  try {
    s.model.push({ toolCalls: [{ name: 'list_clusters', arguments: '{}' }] }, { text: 'One cluster.' });
    const [answer] = results(await s.say('which clusters?'));
    assert.match(answer ?? '', /hpc \(Test HPC\)/);
  } finally {
    await s.close();
  }
});
