// Runs the run loop against the fake model and the fake tool helper, and
// checks every event stream with AG-UI's own verifier.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventType, type BaseEvent } from '@ag-ui/core';
import { verifyEvents } from '@ag-ui/client';
import { from, lastValueFrom, toArray } from 'rxjs';
import { Emitter } from '../../server/agent/emitter.js';
import { Runner, readRunInput } from '../../server/agent/run.js';
import { ModelClient } from '../../server/model/client.js';
import { interpret, type Settings } from '../../server/settings.js';
import { Store } from '../../server/store/conversations.js';
import { PreferenceStore } from '../../server/store/preferences.js';
import { randomId } from '../../server/store/files.js';
import { ToolChild } from '../../server/tools/child.js';
import { startFakeModel, type FakeModel } from './fake-model.js';
import { fakeToolsCommand } from './fake-tools-command.js';

export interface Harness {
  model: FakeModel;
  store: Store;
  preferences: PreferenceStore;
  runner: Runner;
  settings: Settings;
  toolEnv: NodeJS.ProcessEnv;
  startChild: () => Promise<ToolChild>;
  log: string;
  calls(): string[];
  conversation(): string;
  run(body: Record<string, unknown>, signal?: AbortSignal): Promise<BaseEvent[]>;
  say(text: string, extra?: Record<string, unknown>, signal?: AbortSignal): Promise<BaseEvent[]>;
  answer(answers: { interruptId: string; approve?: boolean; cancelled?: boolean }[], extra?: Record<string, unknown>): Promise<BaseEvent[]>;
  close(): Promise<void>;
}

export async function harness(settingsOverrides: Record<string, unknown> = {}, now?: () => number): Promise<Harness> {
  const model = await startFakeModel();
  const { command, log } = fakeToolsCommand();
  const store = new Store(mkdtempSync(join(tmpdir(), 'ood-agent-store-')));
  const preferences = new PreferenceStore(join(mkdtempSync(join(tmpdir(), 'ood-agent-prefs-')), 'preferences.json'));
  const approvals = { injection_check: false, ...((settingsOverrides.approvals as Record<string, unknown> | undefined) ?? {}) };
  const loaded = interpret({ enabled: true, model: { base_url: model.url, name: 'm' }, ood_api: { command }, ...settingsOverrides, approvals });
  if (!loaded.ok) throw new Error(loaded.reason);
  const settings = loaded.settings;
  const toolEnv: NodeJS.ProcessEnv = { ...process.env, FAKE_TOOLS_LOG: log };
  const startChild = (): Promise<ToolChild> => ToolChild.start(command, toolEnv, 10_000);
  const runner = new Runner({
    settings,
    store,
    model: new ModelClient({ baseURL: model.url, model: 'm', timeoutMs: settings.limits.model_seconds * 1000 }),
    startChild,
    preferences,
    ...(now ? { now } : {}),
  });
  const id = store.create().id;

  const run = async (body: Record<string, unknown>, signal = new AbortController().signal): Promise<BaseEvent[]> => {
    const input = readRunInput({ threadId: id, runId: randomId(), messages: [], ...body });
    const admitted = await runner.admit(id, input);
    const events: BaseEvent[] = [];
    await runner.execute(admitted, new Emitter((e) => events.push(e), id, input.runId), signal);
    await lastValueFrom(from(events).pipe(verifyEvents(), toArray()));
    return events;
  };

  return {
    model,
    store,
    preferences,
    runner,
    settings,
    toolEnv,
    startChild,
    log,
    calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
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
      await runner.settled();
      await model.close();
    },
  };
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
