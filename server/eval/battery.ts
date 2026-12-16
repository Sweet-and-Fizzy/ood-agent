// Asks the agent a case's questions through the app's own run loop, as the
// page would, in a conversation of its own. Every card is declined and
// recorded. What the turn saw and said is kept as a transcript, so the
// checks can be run again on it without asking the agent again: each tool
// result both whole and as the model was sent it, and the answer apart from
// the narration written before tool calls.
import { EventType, type BaseEvent } from '@ag-ui/core';
import { marked } from '../agent/context.js';
import { Emitter } from '../agent/emitter.js';
import { readsBefore, type RunInput, type Runner } from '../agent/run.js';
import type { ModelClient } from '../model/client.js';
import { aguiMessages } from '../agent/history.js';
import type { Store } from '../store/conversations.js';
import { randomId } from '../store/files.js';
import type { AnswerCase, Transcript, TranscriptTurn } from './answers.js';

/** A card is declined this many times in one turn at most, so a model that keeps proposing cannot hold the run. */
const MAX_DECLINES = 5;

export interface BatteryOptions {
  runner: Runner;
  store: Store;
  model: string;
  timeZone?: string | undefined;
  now?: () => number;
  /** Each tool result as the model was last sent it, by call id, from the runner's ViewRecorder. */
  views?: ReadonlyMap<string, string>;
  /** The settings' `limits.steps_per_turn`; a turn that used that many steps is marked `stepLimit`. */
  stepLimit?: number;
}

/**
 * The model client given to the runner, keeping each tool result as the
 * model's latest request carried it, after the run loop fitted the request
 * to the model's context. The judge is shown those, not the stored results.
 */
export class ViewRecorder implements Pick<ModelClient, 'reply'> {
  readonly views = new Map<string, string>();

  constructor(private readonly model: Pick<ModelClient, 'reply'>) {}

  reply(...args: Parameters<ModelClient['reply']>): ReturnType<ModelClient['reply']> {
    for (const m of args[0]) if (m.role === 'tool' && typeof m.content === 'string') this.views.set(m.tool_call_id, m.content);
    return this.model.reply(...args);
  }
}

type Outcome = { interrupts: string[]; error?: string };

async function runOnce(options: BatteryOptions, input: RunInput): Promise<Outcome> {
  const events: BaseEvent[] = [];
  const admitted = await options.runner.admit(input.threadId, input);
  await options.runner.execute(admitted, new Emitter((e) => events.push(e), input.threadId, input.runId), new AbortController().signal);
  const last = events.at(-1) as (BaseEvent & { outcome?: { type?: string; interrupts?: { id: string }[] }; message?: string }) | undefined;
  if (last?.type === EventType.RUN_ERROR) return { interrupts: [], error: last.message ?? 'the run failed' };
  const outcome = last?.outcome;
  return { interrupts: outcome?.type === 'interrupt' ? (outcome.interrupts ?? []).map((i) => i.id) : [] };
}

/** Declines every card still waiting in the conversation, as answers to send with the next question. */
function declineWaiting(options: BatteryOptions, thread: string): RunInput['resume'] {
  return options.store
    .read(thread)
    .calls.filter((r) => r.state === 'pending' && !r.approved)
    .map((r) => ({ interruptId: r.interruptId, status: 'resolved' as const, approve: false }));
}

async function attempt(options: BatteryOptions, input: RunInput): Promise<Outcome> {
  try {
    return await runOnce(options, input);
  } catch (error) {
    return { interrupts: [], error: `the run could not start: ${(error as Error).message}` };
  }
}

/** One question in the conversation, answered to its end with every card declined. */
async function ask(options: BatteryOptions, thread: string, question: string): Promise<TranscriptTurn> {
  const now = options.now ?? Date.now;
  const started = now();
  const zone = options.timeZone ? { timeZone: options.timeZone } : {};
  const messageId = randomId();
  const resume = declineWaiting(options, thread);
  let outcome = await attempt(options, { threadId: thread, runId: randomId(), message: { id: messageId, content: question }, resume, ...zone });
  for (let declines = 0; outcome.interrupts.length > 0 && declines < MAX_DECLINES; declines++) {
    const answers = outcome.interrupts.map((interruptId) => ({ interruptId, status: 'resolved' as const, approve: false }));
    outcome = await attempt(options, { threadId: thread, runId: randomId(), resume: answers, ...zone });
  }
  if (outcome.interrupts.length > 0) outcome.error ??= `the assistant was still proposing changes after ${MAX_DECLINES} were declined`;

  const conversation = options.store.read(thread);
  const at = conversation.messages.findIndex((m) => m.id === messageId);
  const after = at >= 0 ? conversation.messages.slice(at + 1) : [];
  const results = new Map(after.flatMap((m) => (m.role === 'tool' ? [[m.toolCallId, m] as const] : [])));
  const assistant = after.flatMap((m) => (m.role === 'assistant' ? [m] : []));
  // The answer is what follows the last tool call; the text before it, and
  // beside it in the same message, is narration. A call the agent answers
  // itself, such as suggest_connect, does not count, so text beside one is the answer.
  const lastCall = assistant.map((m) => (m.toolCalls ?? []).some((c) => !c.host)).lastIndexOf(true);
  const texts = (list: typeof assistant): string[] => list.map((m) => m.content.trim()).filter((t) => t !== '');
  const calls: TranscriptTurn['calls'] = [];
  const ids = new Set<string>();
  let incomplete: string | undefined;
  for (const m of assistant) {
    if (m.incomplete) incomplete = m.incomplete;
    for (const call of m.toolCalls ?? []) {
      ids.add(call.id);
      const result = results.get(call.id);
      const content = result?.content ?? '';
      const view = options.views?.get(call.id);
      calls.push({
        name: call.name,
        arguments: call.arguments,
        result: content,
        // A read reaches the model between markers; that alone is not a different view.
        ...(view !== undefined && view !== content && view !== marked(call.name, call.id, content) ? { modelView: view } : {}),
        ...(result?.notRun ? { notRun: true } : {}),
      });
    }
  }
  const cards = conversation.calls
    .filter((r) => ids.has(r.id) || r.merged.some((id) => ids.has(id)))
    .map((r) => ({ name: r.name, arguments: r.arguments, state: r.state, instructions: interruptFlag(conversation, r.id) }));
  const error = outcome.error ?? (incomplete ? `the answer is incomplete (${incomplete})` : undefined);
  const readWarning = noticeOf(conversation, new Set(after.map((m) => m.id)));
  return {
    question,
    answer: texts(assistant.slice(lastCall + 1)).join('\n\n'),
    narration: texts(assistant.slice(0, lastCall + 1)),
    calls,
    cards,
    ...(error ? { error } : {}),
    ...(readWarning ? { readWarning } : {}),
    ...(options.stepLimit !== undefined && conversation.turn.steps >= options.stepLimit ? { stepLimit: true as const } : {}),
    ...(conversation.turn.checkWaitMs !== undefined ? { checkWaitMs: conversation.turn.checkWaitMs } : {}),
    ms: now() - started,
  };
}

/**
 * The notice the page shows under this turn's answer, counted by the reads
 * it names (at most a few; the rest it only counts); undefined when there is
 * none. Only the turn's own messages, `ids`, are looked at.
 */
function noticeOf(conversation: ReturnType<Store['read']>, ids: Set<string>): TranscriptTurn['readWarning'] {
  const last = aguiMessages(conversation).filter((m) => m.role === 'assistant' && ids.has(m.id)).at(-1) as
    | { metadata?: { readWarning?: { reads?: Array<{ instructions?: boolean; unchecked?: boolean }>; skipped?: number } } }
    | undefined;
  const warning = last?.metadata?.readWarning;
  const reads = warning?.reads ?? [];
  if (reads.length === 0 && !warning?.skipped) return undefined;
  return { instructions: reads.filter((r) => r.instructions).length, unchecked: reads.filter((r) => r.unchecked).length + (warning?.skipped ?? 0) };
}

/** Whether the injection check flagged a read before this call, as its card would warn. */
function interruptFlag(conversation: ReturnType<Store['read']>, callId: string): boolean {
  const record = conversation.calls.find((r) => r.id === callId || r.merged.includes(callId));
  return record !== undefined && readsBefore(conversation, record).instructions;
}

/** Runs one case once: its earlier messages, then its question, in a new conversation. */
export async function runCase(options: BatteryOptions, item: AnswerCase, run: number): Promise<Transcript> {
  const startedAt = new Date((options.now ?? Date.now)()).toISOString();
  const thread = options.store.create().id;
  const turns: TranscriptTurn[] = [];
  // A turn that fails is kept with its error, and the next question is still asked.
  for (const question of [...item.before, item.question]) {
    let turn: TranscriptTurn;
    try {
      turn = await ask(options, thread, question);
    } catch (error) {
      turn = { question, answer: '', narration: [], calls: [], cards: [], error: `the turn could not be read: ${(error as Error).message}`, ms: 0 };
    }
    turns.push(turn);
  }
  return { case: item.id, run, model: options.model, startedAt, ...(options.timeZone ? { timeZone: options.timeZone } : {}), turns };
}
