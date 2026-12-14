// Runs the run loop against the fake model and the fake tool helper, and
// checks every event stream with AG-UI's own verifier.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { EventType, type BaseEvent } from '@ag-ui/core';
import { verifyEvents } from '@ag-ui/client';
import { from, lastValueFrom, toArray } from 'rxjs';
import { Emitter } from '../../server/agent/emitter.js';
import { Runner, readRunInput, type StartServer } from '../../server/agent/run.js';
import { Connections, startServerFor } from '../../server/connect.js';
import { ModelClient } from '../../server/model/client.js';
import { interpret, type Settings } from '../../server/settings.js';
import { Store } from '../../server/store/conversations.js';
import { setServerDisplays } from '../../server/tools/names.js';
import { randomId } from '../../server/store/files.js';
import { ToolChild } from '../../server/tools/child.js';
import { startFakeModel, type FakeModel } from './fake-model.js';
import { fakeToolsCommand } from './fake-tools-command.js';

/** An extra fake tool server: `xdmod` serves the fake's XDMoD set. */
export interface FakeServer {
  display: string;
  /** The child exits at once, as a server that cannot start would. */
  exitAtStart?: boolean;
  /** The server has a `connect` section, so it is given the Connections token. */
  connect?: boolean;
  /** Its connect says the server cannot run without a token. */
  required?: boolean;
  /** The server's `charts` setting. */
  charts?: { origin: string };
  /** Served by the fake's usage_chart as structuredContent.chart. */
  chart?: unknown;
  /** The fake's own instructions, sent at initialize; `{token}` stands for the token it was given. No single quotes. */
  instructions?: string;
  /** The server's settings say `instructions: false`. */
  instructionsOff?: boolean;
}

export interface HarnessOptions {
  servers?: Record<string, FakeServer>;
  /** Gives the injection check a fake endpoint of its own, as approvals.injection_base_url does. */
  checkEndpoint?: boolean;
  /** Loads the settings with allowHttpConnect, so a server at a loopback url, such as the fake remote, may have connect. */
  allowHttpConnect?: boolean;
  /** The runner's checkpoint, called at fixed points of a run. */
  checkpoint?: (point: string) => Promise<void> | void;
}

/** Where an extra server's fake writes: its calls, its environment (TZ and names), and the token it read. */
export interface ServerLogs {
  log: string;
  envLog: string;
  tokenLog: string;
}

export interface Harness {
  model: FakeModel;
  /** The check's own endpoint, with options.checkEndpoint. */
  checkModel: FakeModel | undefined;
  store: Store;
  runner: Runner;
  settings: Settings;
  toolEnv: NodeJS.ProcessEnv;
  startChild: (env?: Record<string, string>) => Promise<ToolChild>;
  /** Starts ood-api's fake for `''`, or one of the settings' `servers`, as main.ts does. */
  startServer: StartServer;
  connections: Connections;
  log: string;
  servers: Record<string, ServerLogs>;
  /** The calls ood-api's fake received, or the named extra server's. */
  calls(server?: string): string[];
  conversation(): string;
  run(body: Record<string, unknown>, signal?: AbortSignal): Promise<BaseEvent[]>;
  say(text: string, extra?: Record<string, unknown>, signal?: AbortSignal): Promise<BaseEvent[]>;
  answer(answers: { interruptId: string; approve?: boolean; cancelled?: boolean }[], extra?: Record<string, unknown>): Promise<BaseEvent[]>;
  close(): Promise<void>;
}

// A test that fails before it reaches `await h.close()` would leave the fake
// model's server and any tool child it started open, and the suite would never
// exit. Everything a harness opens is closed here once the file's tests end.
const open = new Set<Harness>();
const children = new Set<ToolChild>();
after(async () => {
  for (const child of children) child.close();
  children.clear();
  await Promise.all([...open].map((h) => h.close()));
});

export async function harness(settingsOverrides: Record<string, unknown> = {}, now?: () => number, options: HarnessOptions = {}): Promise<Harness> {
  const model = await startFakeModel();
  const checkModel = options.checkEndpoint ? await startFakeModel() : undefined;
  const { command, log } = fakeToolsCommand();
  const store = new Store(mkdtempSync(join(tmpdir(), 'ood-agent-store-')));
  const approvals = { injection_check: 'off', ...(settingsOverrides.approvals as Record<string, unknown> | undefined) };
  const servers: Record<string, ServerLogs> = {};
  const serverSettings: Record<string, unknown> = {};
  for (const [name, fake] of Object.entries(options.servers ?? {})) {
    const dir = mkdtempSync(join(tmpdir(), `ood-agent-server-${name}-`));
    const envLog = join(dir, 'env.log');
    const tokenLog = join(dir, 'token.log');
    // The chart goes in a file: a large one would pass the limit on one environment variable.
    const chartFile = join(dir, 'chart.json');
    if (fake.chart !== undefined) writeFileSync(chartFile, JSON.stringify(fake.chart));
    const made = fakeToolsCommand(name, { FAKE_TOOLS_ENV_LOG: envLog, FAKE_TOOLS_TOKEN_LOG: tokenLog, ...(fake.exitAtStart ? { FAKE_TOOLS_EXIT: '1' } : {}), ...(fake.chart === undefined ? {} : { FAKE_TOOLS_CHART_FILE: chartFile }), ...(fake.instructions === undefined ? {} : { FAKE_TOOLS_INSTRUCTIONS: fake.instructions }) });
    servers[name] = { log: made.log, envLog, tokenLog };
    serverSettings[name] = {
      command: made.command,
      display: fake.display,
      ...(fake.connect ? { connect: fake.required ? { sign_in: 'token', check: ['check'], url: 'https://xdmod.example.edu/', required: true } : { kind: 'token', check_args: ['check'], url: 'https://xdmod.example.edu/' } } : {}),
      ...(fake.charts ? { charts: fake.charts } : {}),
      ...(fake.instructionsOff ? { instructions: false } : {}),
    };
  }
  const loaded = interpret({
    enabled: true,
    model: { base_url: model.url, name: 'm' },
    ood_api: { command },
    ...(options.servers ? { servers: serverSettings } : {}),
    ...settingsOverrides,
    approvals,
  }, true, options.allowHttpConnect ? { allowHttpConnect: true } : undefined); // development: the fake models listen on high loopback ports
  if (!loaded.ok) throw new Error(loaded.reason);
  const settings = loaded.settings;
  setServerDisplays(Object.fromEntries(Object.entries(settings.servers).map(([name, server]) => [name, server.display])));
  const toolEnv: NodeJS.ProcessEnv = { ...process.env, FAKE_TOOLS_LOG: log };
  const startChild = async (env: Record<string, string> = {}): Promise<ToolChild> => {
    const child = await ToolChild.start(command, [], { ...toolEnv, ...env }, 10_000);
    children.add(child);
    return child;
  };
  const connections = new Connections();
  const start = startServerFor(settings, connections, 10_000, startChild);
  const startServer: StartServer = async (name, env) => {
    const child = await start(name, env);
    children.add(child);
    return child;
  };
  const runner = new Runner({
    settings,
    store,
    model: new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: settings.limits.model_seconds * 1000, maxTokens: settings.context.max_tokens }),
    ...(checkModel ? { checkModel: new ModelClient({ baseURL: checkModel.url, model: 'check', timeoutMs: settings.limits.model_seconds * 1000 }) } : {}),
    startServer,
    servers: ['', ...Object.keys(settings.servers)],
    connections,
    ...(now ? { now } : {}),
    ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
  });
  const id = store.create().id;

  // A body's threadId runs another conversation of the same store.
  const run = async (body: Record<string, unknown>, signal = new AbortController().signal): Promise<BaseEvent[]> => {
    const thread = typeof body.threadId === 'string' ? body.threadId : id;
    const input = readRunInput({ threadId: thread, runId: randomId(), messages: [], ...body });
    const admitted = await runner.admit(thread, input);
    const events: BaseEvent[] = [];
    await runner.execute(admitted, new Emitter((e) => events.push(e), thread, input.runId), signal);
    await lastValueFrom(from(events).pipe(verifyEvents(), toArray()));
    return events;
  };

  const h: Harness = {
    model,
    checkModel,
    store,
    runner,
    settings,
    toolEnv,
    startChild,
    startServer,
    connections,
    log,
    servers,
    calls: (server) => {
      const file = server === undefined ? log : servers[server]?.log;
      if (file === undefined) throw new Error(`the harness has no server ${server}`);
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
    },
    conversation: () => id,
    run,
    say: (text, extra = {}, signal) => run({ messages: [{ id: randomId(), role: 'user', content: text }], ...extra }, signal),
    answer: (answers, extra = {}) =>
      run({
        resume: answers.map((a) => ({
          interruptId: a.interruptId,
          status: a.cancelled ? 'cancelled' : 'resolved',
          ...(a.cancelled ? {} : { payload: { approve: a.approve === true } }),
        })),
        ...extra,
      }),
    close: async () => {
      open.delete(h);
      await runner.settled();
      await model.close();
      await checkModel?.close();
    },
  };
  open.add(h);
  return h;
}

export function finished(events: BaseEvent[]): Record<string, any> {
  const last = events.at(-1) as Record<string, any> | undefined;
  if (last?.type !== EventType.RUN_FINISHED) throw new Error(`the run did not finish: ${JSON.stringify(last)}`);
  return last;
}

export function interrupts(events: BaseEvent[]): Array<Record<string, any>> {
  const outcome = finished(events).outcome;
  return outcome?.type === 'interrupt' ? outcome.interrupts : [];
}

export function text(events: BaseEvent[]): string {
  return events
    .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((e) => (e as unknown as { delta: string }).delta)
    .join('');
}

export function results(events: BaseEvent[]): string[] {
  return events.filter((e) => e.type === EventType.TOOL_CALL_RESULT).map((e) => (e as unknown as { content: string }).content);
}
