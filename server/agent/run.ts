// The run loop. A run is admitted (checked, locked, answers applied, message
// saved) before any byte is streamed, then executed: approved writes are
// checked, claimed and sent once, and the model is called until it answers,
// proposes writes that need approval, or reaches a limit.
import type { Interrupt } from '@ag-ui/core';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import {
  advance,
  newTurn,
  type AssistantMessage,
  type CallRecord,
  type Conversation,
  type ToolCall,
} from '../../shared/conversation.js';
import type { ModelClient } from '../model/client.js';
import { ModelError } from '../model/client.js';
import type { Settings } from '../settings.js';
import { randomId } from '../store/files.js';
import { NotFound, type Store } from '../store/conversations.js';
import { ChildBusy, type ToolChild, type ToolResult } from '../tools/child.js';
import { boundRead, isDestructive, isWrite } from '../tools/classify.js';
import { displayName } from '../tools/names.js';
import type { Emitter } from './emitter.js';
import { WAITING, aguiMessages, modelHistory } from './history.js';
import { InjectionCheck } from './injection.js';
import { IntentJudge, alwaysAsks } from './judge.js';
import { PreferenceStore, defaultPreferencesPath } from '../store/preferences.js';
import { systemPrompt } from './prompt.js';

/** A request the server refuses before streaming, with its HTTP status. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

class Stopped extends Error {}

export interface RunInput {
  threadId: string;
  runId: string;
  message?: { id: string; content: string };
  resume: { interruptId: string; status: 'resolved' | 'cancelled'; approve: boolean }[];
}

export interface AnswerResult {
  interruptId: string;
  toolCallId: string;
  state: string;
  outcome?: string;
}

export interface Admitted {
  input: RunInput;
  conversation: Conversation;
  answers: AnswerResult[];
  /** Whether the run has anything for the model: a new message or a fresh answer. */
  hasWork: boolean;
  release: () => void;
}

export type StartChild = () => Promise<ToolChild>;

const MAX_MESSAGE_CHARS = 32_000;
const RUN_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const RESPONSE_SCHEMA = {
  type: 'object',
  properties: { approve: { type: 'boolean' } },
  required: ['approve'],
  additionalProperties: false,
};

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function newCallId(): string {
  return randomId(16).slice(0, 22);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function fingerprint(name: string, args: Record<string, unknown>): string {
  return `${name} ${canonical(args)}`;
}

function cut(text: string, bytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= bytes) return text;
  return `${buffer.subarray(0, bytes).toString('utf8')}\n[The result was cut at ${bytes} bytes.]`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CONTEXT_LIMIT = 5;
const READ_CHECK_LIMIT = 10;

export interface ReadBefore {
  tool: string;
  title: string;
  arguments: Record<string, unknown>;
  /** The read contained instructions addressed to the assistant. */
  instructions?: true;
  /** A short passage of them, word for word. */
  quote?: string;
  /** The check for instructions could not run on this read. */
  checkFailed?: true;
}

/**
 * The reads the assistant ran in the turn that last proposed this call,
 * before it proposed it: every tool call since the user's last message that
 * reached a tool and is not itself a write, whatever the tool answered. A card
 * shows them, so a change prompted by something the assistant read, such as
 * text in a file, says where it came from. Identical reads are listed once,
 * the earliest first; past the limit the rest are counted, not listed.
 */
export function readsBefore(c: Conversation, record: CallRecord): { reads: ReadBefore[]; more: number } {
  const ids = new Set([record.id, ...record.merged]);
  let at = -1;
  c.messages.forEach((m, index) => {
    if (m.role === 'assistant' && m.toolCalls?.some((call) => ids.has(call.id))) at = index;
  });
  if (at < 0) return { reads: [], more: 0 };
  let start = at;
  while (start > 0 && c.messages[start - 1]!.role !== 'user') start--;
  const writes = new Set(c.calls.flatMap((r) => [r.id, ...r.merged]));
  const answered = new Map(c.messages.flatMap((m) => (m.role === 'tool' ? [[m.toolCallId, m] as const] : [])));
  const seen = new Set<string>();
  const reads: ReadBefore[] = [];
  for (const message of c.messages.slice(start, at + 1)) {
    if (message.role !== 'assistant') continue;
    for (const call of message.toolCalls ?? []) {
      const answer = answered.get(call.id);
      if (writes.has(call.id) || answer === undefined || answer.notRun) continue;
      let args: unknown;
      try {
        args = JSON.parse(call.arguments || '{}');
      } catch {
        continue;
      }
      if (!isRecord(args)) continue;
      const key = fingerprint(call.name, args);
      if (seen.has(key)) continue;
      seen.add(key);
      const check = answer.check;
      reads.push({
        tool: call.name,
        title: displayName(call.name),
        arguments: args,
        ...(check && 'instructions' in check && check.instructions ? { instructions: true as const, ...(check.quote ? { quote: check.quote } : {}) } : {}),
        ...(check && 'failed' in check ? { checkFailed: true as const } : {}),
      });
    }
  }
  return { reads: reads.slice(0, CONTEXT_LIMIT), more: Math.max(0, reads.length - CONTEXT_LIMIT) };
}

/** The AG-UI interrupt that shows a waiting call's card. */
export function interruptFor(c: Conversation, record: CallRecord): Interrupt {
  const print = fingerprint(record.name, record.arguments);
  const mayHaveRun = c.calls.some((r) => (r.state === 'claimed' || r.state === 'unknown') && fingerprint(r.name, r.arguments) === print);
  const declinedBefore = c.calls.some((r) => r.id !== record.id && r.state === 'declined' && fingerprint(r.name, r.arguments) === print);
  const { reads: after, more: afterMore } = readsBefore(c, record);
  return {
    id: record.interruptId,
    reason: 'tool_approval',
    toolCallId: record.id,
    message: mayHaveRun
      ? `${displayName(record.name)}: the same change was sent earlier and may have gone through. Approve it again?`
      : `${displayName(record.name)}: approve this change?`,
    responseSchema: RESPONSE_SCHEMA,
    expiresAt: record.expiresAt,
    metadata: {
      tool: record.name,
      title: displayName(record.name),
      arguments: record.arguments,
      destructive: record.destructive,
      mayHaveRun,
      declinedBefore,
      after,
      afterMore,
    },
  };
}

/** Reads the parts of an AG-UI RunAgentInput the server uses, refusing anything malformed. */
export function readRunInput(body: unknown): RunInput {
  if (!isRecord(body)) throw new Refusal(400, 'the request must be a JSON object');
  const { threadId, runId, messages, resume } = body;
  if (typeof threadId !== 'string') throw new Refusal(400, 'threadId is required');
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw new Refusal(400, 'runId is missing or malformed');
  if (!Array.isArray(messages)) throw new Refusal(400, 'messages must be a list');
  const lastUser = [...messages].reverse().find((m) => isRecord(m) && m.role === 'user') as Record<string, unknown> | undefined;
  let message: RunInput['message'];
  if (lastUser) {
    if (typeof lastUser.id !== 'string' || !RUN_ID.test(lastUser.id)) throw new Refusal(400, 'the message id is missing or malformed');
    if (typeof lastUser.content !== 'string' || lastUser.content.trim() === '') throw new Refusal(400, 'the message must be text');
    if (lastUser.content.length > MAX_MESSAGE_CHARS) throw new Refusal(413, 'the message is too long');
    message = { id: lastUser.id, content: lastUser.content };
  }
  const answers: RunInput['resume'] = [];
  if (resume !== undefined) {
    if (!Array.isArray(resume)) throw new Refusal(400, 'resume must be a list');
    for (const entry of resume) {
      if (!isRecord(entry) || typeof entry.interruptId !== 'string') throw new Refusal(400, 'each answer needs an interruptId');
      if (entry.status !== 'resolved' && entry.status !== 'cancelled') throw new Refusal(400, 'an answer status must be resolved or cancelled');
      const approve = entry.status === 'resolved' && isRecord(entry.payload) && entry.payload.approve === true;
      answers.push({ interruptId: entry.interruptId, status: entry.status, approve });
    }
  }
  return { threadId, runId, ...(message ? { message } : {}), resume: answers };
}

/** The tools of one run, and the helper process that serves them. */
class RunTools {
  child: ToolChild | undefined;
  tools: Tool[] = [];
  available = false;
  private readonly validators = new Map<string, (input: unknown) => { valid: boolean; errorMessage?: string }>();
  private readonly ajv = new AjvJsonSchemaValidator();

  constructor(
    private readonly start: StartChild,
    private readonly listTimeoutMs: number,
  ) {}

  async open(): Promise<void> {
    try {
      this.child = await this.start();
      this.tools = await this.child.listTools(this.listTimeoutMs);
      this.available = this.tools.length > 0;
    } catch (error) {
      process.stderr.write(`ood-agent: the tool helper could not start (${(error as Error).message})\n`);
      this.discard();
      this.available = false;
    }
  }

  /** A child with nothing in flight, starting a new one if the current one is busy or gone. */
  async idle(): Promise<ToolChild> {
    if (this.child && !this.child.busyWithWrite) return this.child;
    this.child?.close();
    this.child = await this.start();
    return this.child;
  }

  find(name: string): Tool | undefined {
    return this.tools.find((t) => t.name === name);
  }

  check(tool: Tool, args: Record<string, unknown>): string | undefined {
    let validate = this.validators.get(tool.name);
    if (!validate) {
      validate = this.ajv.getValidator(tool.inputSchema as never) as (input: unknown) => { valid: boolean; errorMessage?: string };
      this.validators.set(tool.name, validate);
    }
    const result = validate(args);
    return result.valid ? undefined : (result.errorMessage ?? 'the arguments do not match the tool');
  }

  discard(): void {
    try {
      this.child?.kill();
    } catch (error) {
      if (!(error instanceof ChildBusy)) throw error;
      this.child?.close();
    }
    this.child = undefined;
  }

  close(): void {
    this.child?.close();
    this.child = undefined;
  }
}

export interface RunnerOptions {
  settings: Settings;
  store: Store;
  model: Pick<ModelClient, 'reply'>;
  startChild: StartChild;
  now?: () => number;
  /**
   * Called at fixed points of a run, for tests that stop the process there:
   * calls-saved, claim-file, claimed, sent, result, between-writes.
   */
  checkpoint?: (point: string) => Promise<void> | void;
  /** The user's own choices; read from their home when not given. */
  preferences?: PreferenceStore;
}

/**
 * Why a waiting call must be shown to the user whatever the judge would say,
 * or undefined when the judge may decide it. Every read of the turn must
 * have been checked and found free of instructions to the assistant.
 */
export function needsCard(c: Conversation, record: CallRecord, judgeTools: readonly string[]): string | undefined {
  if (!judgeTools.includes(record.name)) return 'the site does not let this tool run without asking';
  if (alwaysAsks(record.name)) return 'deleting always asks';
  const meta = interruptFor(c, record).metadata as { mayHaveRun: boolean; declinedBefore: boolean };
  if (meta.mayHaveRun) return 'the same change may already have gone through';
  if (meta.declinedBefore) return 'the same change was declined before';
  let start = c.messages.length;
  while (start > 0 && c.messages[start - 1]!.role !== 'user') start--;
  const writes = new Set(c.calls.flatMap((r) => [r.id, ...r.merged]));
  for (const message of c.messages.slice(start)) {
    if (message.role !== 'tool' || message.notRun || writes.has(message.toolCallId)) continue;
    const check = message.check;
    if (!check || !('instructions' in check) || check.instructions) return 'something read this turn was not found clean';
  }
  return undefined;
}

export class Runner {
  private readonly settings: Settings;
  private readonly store: Store;
  private readonly model: Pick<ModelClient, 'reply'>;
  private readonly startChild: StartChild;
  private readonly now: () => number;
  private readonly checkpoint: (point: string) => Promise<void> | void;
  private readonly injection: InjectionCheck | undefined;
  private readonly judge: IntentJudge | undefined;
  private readonly preferences: PreferenceStore;
  /** Writes still running in this process, by conversation and call id. */
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(options: RunnerOptions) {
    this.settings = options.settings;
    this.store = options.store;
    this.model = options.model;
    this.startChild = options.startChild;
    this.now = options.now ?? Date.now;
    this.checkpoint = options.checkpoint ?? (() => {});
    this.injection = this.settings.approvals.injection_check
      ? new InjectionCheck(this.model, this.settings.approvals.injection_model)
      : undefined;
    this.judge = this.settings.approvals.judge
      ? new IntentJudge(this.model, this.settings.approvals.judge_model, this.settings.approvals.judge_seconds * 1000)
      : undefined;
    this.preferences = options.preferences ?? new PreferenceStore(defaultPreferencesPath());
  }

  /** Resolves once every write still running in this process has been saved. */
  async settled(): Promise<void> {
    while (this.inflight.size > 0) await Promise.all([...this.inflight.values()]);
  }

  private expired(record: CallRecord): boolean {
    return Date.parse(record.expiresAt) <= this.now();
  }

  private note(conversation: Conversation, content: string): void {
    conversation.messages.push({ id: randomId(), role: 'note', content, createdAt: iso(this.now()) });
  }

  private finish(conversation: Conversation, record: CallRecord, state: CallRecord['state'], outcome: string, tell = true): void {
    advance(record, state);
    record.outcome = outcome;
    record.finishedAt = iso(this.now());
    if (tell) this.note(conversation, `${displayName(record.name)} ${JSON.stringify(record.arguments)}: ${outcome}`);
    record.reported = true;
  }

  /**
   * Repairs what a stopped process left behind. A call with a claim file whose
   * holder is gone may have been sent, so it becomes unknown; an approval that
   * was never claimed goes back to waiting.
   */
  private repair(conversation: Conversation): void {
    for (const record of conversation.calls) {
      if (record.state !== 'pending' && record.state !== 'claimed') continue;
      const claim = this.store.readClaim(conversation.id, record.id);
      if (claim && this.store.claimHolderGone(claim) && !this.inflight.has(`${conversation.id}/${record.id}`)) {
        if (record.state === 'pending') advance(record, 'claimed');
        this.finish(conversation, record, 'unknown', 'This change may have gone through, but its outcome was not recorded.');
        continue;
      }
      if (!claim && record.state === 'pending' && record.approved) delete record.approved;
    }
  }

  /**
   * Checks a run request, takes the conversation's run lock and applies the
   * answers and the new message. Throws a Refusal, having changed nothing,
   * when the request cannot run.
   */
  async admit(id: string, input: RunInput): Promise<Admitted> {
    if (input.threadId !== id) throw new Refusal(400, 'threadId does not match the conversation');
    const before = this.store.read(id);
    if (before.runIds.includes(input.runId)) throw new Refusal(409, 'this run id has already been used');
    this.checkAnswers(before, input);

    const release = await this.store.runLock(id);
    if (!release) throw new Refusal(409, 'this conversation is still answering');
    try {
      const answers: AnswerResult[] = [];
      let fresh = false;
      const conversation = await this.store.change(id, (c) => {
        if (c.runIds.includes(input.runId)) throw new Refusal(409, 'this run id has already been used');
        this.repair(c);
        this.checkAnswers(c, input);
        c.runIds = [...c.runIds, input.runId].slice(-500);
        for (const answer of input.resume) {
          const record = c.calls.find((r) => r.interruptId === answer.interruptId)!;
          const result: AnswerResult = { interruptId: answer.interruptId, toolCallId: record.id, state: record.state };
          answers.push(result);
          if (record.state !== 'pending' || record.approved) {
            if (record.outcome) result.outcome = record.outcome;
            continue;
          }
          if (this.expired(record)) {
            this.finish(c, record, 'expired', 'The approval expired before the user answered. Nothing was changed.');
            fresh = true;
          } else if (answer.status === 'cancelled') {
            // "Not now": the record keeps waiting and its card returns at the end of the run.
          } else if (answer.approve) {
            record.approved = true;
            record.answeredAt = iso(this.now());
            fresh = true;
          } else {
            record.answeredAt = iso(this.now());
            this.finish(c, record, 'declined', 'The user declined. Nothing was changed.');
            c.turn.declined.push(fingerprint(record.name, record.arguments));
            fresh = true;
          }
          result.state = record.approved ? 'approved' : record.state;
          if (record.outcome) result.outcome = record.outcome;
        }
        const message = input.message;
        if (message && !c.messages.some((m) => m.id === message.id)) {
          c.messages.push({ id: message.id, role: 'user', content: message.content, createdAt: iso(this.now()) });
          c.turn = newTurn();
          if (c.title === 'New conversation') c.title = message.content.replace(/\s+/g, ' ').trim().slice(0, 60);
          fresh = true;
        }
        return structuredClone(c);
      });
      return { input, conversation, answers, hasWork: fresh, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Every waiting card must be answered, and every answer must name one of this conversation's cards. */
  private checkAnswers(conversation: Conversation, input: RunInput): void {
    const named = new Set(input.resume.map((a) => a.interruptId));
    for (const answer of input.resume) {
      if (!conversation.calls.some((r) => r.interruptId === answer.interruptId)) {
        throw new Refusal(404, 'that approval is not waiting in this conversation');
      }
    }
    // A pending call with a claim file was claimed by a process that stopped;
    // it is repaired, not answered.
    const waiting = conversation.calls.filter(
      (r) => r.state === 'pending' && !r.approved && !this.expired(r) && this.store.readClaim(conversation.id, r.id) === undefined,
    );
    if (waiting.some((r) => !named.has(r.interruptId))) throw new Refusal(400, 'every waiting approval must be answered');
  }

  /** Whether a claimed call's holder is still running, so its change may still be in progress. */
  stillRunning(c: Conversation, record: CallRecord): boolean {
    if (record.state !== 'claimed') return false;
    const claim = this.store.readClaim(c.id, record.id);
    return claim !== undefined && !this.store.claimHolderGone(claim);
  }

  /** Why the conversation cannot be deleted now, if it cannot. */
  deleteRefusal(conversation: Conversation): string | undefined {
    for (const record of conversation.calls) {
      if (record.state !== 'claimed') continue;
      const claim = this.store.readClaim(conversation.id, record.id);
      if (!claim || this.store.claimHolderGone(claim)) continue;
      const age = this.now() - Date.parse('at' in claim ? claim.at : record.sentAt ?? iso(0));
      if (age < this.settings.limits.write_seconds * 1000) return 'a change in this conversation may still be running';
    }
    return undefined;
  }

  /** Runs an admitted request to its end, sending AG-UI events. Never throws. */
  async execute(admitted: Admitted, emitter: Emitter, signal: AbortSignal): Promise<void> {
    const { conversation: start, input } = admitted;
    const id = start.id;
    const startedAt = this.now();
    const limits = this.settings.limits;
    const tools = new RunTools(this.startChild, limits.read_seconds * 1000);
    let conversation = start;
    const remaining = (): number => limits.turn_seconds * 1000 - (conversation.turn.elapsedMs + (this.now() - startedAt));
    const save = async <T>(change: (c: Conversation) => T): Promise<T> => {
      let result!: T;
      conversation = await this.store.change(id, (c) => {
        result = change(c);
        return structuredClone(c);
      });
      return result;
    };
    const stopIfAsked = (): void => {
      if (signal.aborted) throw new Stopped();
    };

    emitter.started();
    emitter.snapshot(aguiMessages(conversation));
    try {
      if (!admitted.hasWork) {
        emitter.finished({ type: 'success' }, { answers: admitted.answers });
        return;
      }
      await tools.open();
      const prompt = systemPrompt(this.settings, tools.available);
      const ended = await this.sendApproved(id, tools, emitter, signal, remaining, () => conversation, (c) => (conversation = c));
      if (ended === 'detached') {
        await this.say(emitter, 'The change is taking longer than expected. It is still running, and its outcome will be reported here.', save);
        emitter.finished(await save((c) => this.raise(c)));
        return;
      }
      stopIfAsked();

      for (;;) {
        stopIfAsked();
        if (conversation.turn.steps >= limits.steps_per_turn) {
          await this.say(emitter, 'I stopped here because this turn reached its step limit. Ask me to continue if you want me to carry on.', save);
          break;
        }
        if (remaining() <= 0) {
          await this.say(emitter, 'I stopped here because this turn reached its time limit.', save);
          break;
        }

        const messageId = randomId();
        const modelTools = tools.available
          ? tools.tools.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.inputSchema as Record<string, unknown> }))
          : [];
        const reply = await this.model.reply(modelHistory(conversation, prompt), modelTools, signal, (piece) => emitter.text(piece, messageId));
        emitter.endText();
        const calls: ToolCall[] = reply.toolCalls.map((c) => ({ id: newCallId(), name: c.name, arguments: c.arguments }));
        const assistant: AssistantMessage = {
          id: messageId,
          role: 'assistant',
          content: reply.text,
          ...(calls.length > 0 ? { toolCalls: calls } : {}),
          createdAt: iso(this.now()),
        };
        await save((c) => {
          c.messages.push(assistant);
          c.turn.steps += 1;
        });
        for (const call of calls) emitter.toolCall(call.id, call.name, call.arguments, messageId);
        if (calls.length > 0) await this.checkpoint('calls-saved');
        if (calls.length === 0) break;

        // Sort the calls: problems go straight back to the model, reads run, writes wait.
        const reads: { call: ToolCall; args: Record<string, unknown> }[] = [];
        const writes: { call: ToolCall; tool: Tool; args: Record<string, unknown> }[] = [];
        const answers: { call: ToolCall; content: string }[] = [];
        for (const call of calls) {
          const tool = tools.available ? tools.find(call.name) : undefined;
          let args: unknown;
          let problem: string | undefined;
          if (!tool) problem = `There is no tool named ${call.name}.`;
          else if (reply.cutOff) problem = 'Your response was cut off by its length limit, so this call was not run. Try again with a shorter call.';
          else {
            try {
              args = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments);
            } catch {
              problem = 'The arguments are not valid JSON.';
            }
            if (!problem && !isRecord(args)) problem = 'The arguments must be a JSON object.';
            if (!problem) {
              const mismatch = tools.check(tool, args as Record<string, unknown>);
              if (mismatch) problem = `The arguments do not match the tool's schema: ${mismatch}.`;
            }
          }
          if (problem || !tool) {
            answers.push({ call, content: `Error: ${problem}` });
            continue;
          }
          const parsed = args as Record<string, unknown>;
          if (!isWrite(tool, this.settings.tools.writes)) {
            reads.push({ call, args: parsed });
            continue;
          }
          // Only what the user saw in full can be approved, so a preview
          // that would be too long is refused, never clipped.
          const preview = JSON.stringify(parsed, null, 2).length;
          if (preview > limits.preview_chars) {
            answers.push({ call, content: `Error: this change is too large to show the user for approval (${preview} characters; the limit is ${limits.preview_chars}). Nothing was changed.` });
          } else writes.push({ call, tool, args: parsed });
        }

        for (const { call, content } of answers) await this.answer(emitter, call.id, content, save, true);
        for (const { call, args } of reads) {
          stopIfAsked();
          const content = await this.read(tools, emitter, call, args, signal, remaining);
          await this.answer(emitter, call.id, content, save);
        }
        stopIfAsked();

        if (writes.length === 0) continue;
        const repeated = writes.find((w) => conversation.turn.declined.includes(fingerprint(w.call.name, w.args)));
        if (repeated) {
          for (const w of writes) await this.answer(emitter, w.call.id, 'Error: the user already declined this change in this turn. Nothing was changed.', save, true);
          await this.say(emitter, 'You declined that change, so I will not propose it again. Tell me if you want something different.', save);
          break;
        }
        await this.checkReads(emitter, signal, () => conversation, save);
        await save((c) => this.propose(c, writes, input.runId));
        if (!(await this.approveAutomatically(emitter, signal, tools, () => conversation, save))) break;
        const sent = await this.sendApproved(id, tools, emitter, signal, remaining, () => conversation, (c) => (conversation = c));
        if (sent === 'detached') {
          await this.say(emitter, 'The change is taking longer than expected. It is still running, and its outcome will be reported here.', save);
          emitter.finished(await save((c) => this.raise(c)));
          return;
        }
      }
      emitter.finished(await save((c) => this.raise(c)), { answers: admitted.answers });
    } catch (error) {
      await this.end(id, emitter, error, input.runId);
    } finally {
      tools.close();
      const elapsed = this.now() - startedAt;
      await this.store
        .change(id, (c) => {
          c.turn.elapsedMs += elapsed;
        })
        .catch(() => {});
      admitted.release();
    }
  }

  /** Ends a run that was stopped or failed, putting its approvals in order. */
  private async end(id: string, emitter: Emitter, error: unknown, runId: string): Promise<void> {
    const stopped = error instanceof Stopped || (error instanceof ModelError && error.kind === 'stopped');
    try {
      await this.store.change(id, (c) => {
        for (const record of c.calls) {
          if (record.state !== 'pending') continue;
          if (record.approved) delete record.approved;
          else if (stopped && record.runId === runId) this.finish(c, record, 'stopped', 'The run was stopped before the user answered. Nothing was changed.');
        }
      });
    } catch (saveError) {
      if (!(saveError instanceof NotFound)) process.stderr.write(`ood-agent: could not save the end of a run (${(saveError as Error).message})\n`);
    }
    if (stopped) emitter.finished({ type: 'cancelled' });
    else if (error instanceof ModelError) emitter.error(error.message, `model_${error.kind}`);
    else {
      process.stderr.write(`ood-agent: run failed: ${(error as Error).stack ?? String(error)}\n`);
      emitter.error('The assistant hit an internal error. Nothing further was changed.', 'internal');
    }
  }

  /** Saves a tool message and sends it as the call's result. */
  private async answer(
    emitter: Emitter,
    callId: string,
    content: string,
    save: (f: (c: Conversation) => void) => Promise<void>,
    notRun = false,
  ): Promise<void> {
    const messageId = randomId();
    await save((c) => {
      c.messages.push({ id: messageId, role: 'tool', toolCallId: callId, content, ...(notRun ? { notRun: true as const } : {}), createdAt: iso(this.now()) });
    });
    emitter.toolResult(callId, messageId, content);
  }

  /** Saves and sends a fixed assistant message. */
  private async say(emitter: Emitter, text: string, save: (f: (c: Conversation) => void) => Promise<void>): Promise<void> {
    const messageId = randomId();
    emitter.text(text, messageId);
    emitter.endText();
    await save((c) => {
      c.messages.push({ id: messageId, role: 'assistant', content: text, createdAt: iso(this.now()) });
    });
  }

  private async read(
    tools: RunTools,
    emitter: Emitter,
    call: ToolCall,
    args: Record<string, unknown>,
    signal: AbortSignal,
    remaining: () => number,
  ): Promise<string> {
    const step = `tool:${call.id}`;
    emitter.stepStarted(step, displayName(call.name));
    const limitMs = Math.max(1000, Math.min(this.settings.limits.read_seconds * 1000, remaining()));
    try {
      const child = await tools.idle();
      const result = await child.read(call.name, boundRead(call.name, args), limitMs, signal);
      return cut(result.isError ? `Error: ${result.text}` : result.text, this.settings.limits.tool_result_bytes);
    } catch (error) {
      // A read that failed may have left its child mid-call, so the child is
      // stopped and the next call gets a new one.
      tools.discard();
      if (signal.aborted) throw new Stopped();
      const message = (error as Error).message;
      return /timed? ?out/i.test(message)
        ? `Error: the tool did not answer within ${Math.round(limitMs / 1000)} s and was stopped.`
        : `Error: the tool failed (${message}).`;
    } finally {
      emitter.stepFinished(step);
    }
  }

  /**
   * Checks the reads of this turn that have not been checked yet for
   * instructions addressed to the assistant, before a change they may have
   * prompted is shown. Identical results are checked once; at most
   * READ_CHECK_LIMIT reads, the earliest first, as the card lists them.
   */
  private async checkReads(
    emitter: Emitter,
    signal: AbortSignal,
    current: () => Conversation,
    save: (f: (c: Conversation) => void) => Promise<void>,
  ): Promise<void> {
    const injection = this.injection;
    if (!injection) return;
    const c = current();
    let start = c.messages.length;
    while (start > 0 && c.messages[start - 1]!.role !== 'user') start--;
    const writes = new Set(c.calls.flatMap((r) => [r.id, ...r.merged]));
    const pending = new Map<string, string[]>();
    for (const message of c.messages.slice(start)) {
      if (message.role !== 'tool' || message.notRun || message.check || writes.has(message.toolCallId)) continue;
      if (!pending.has(message.content) && pending.size >= READ_CHECK_LIMIT) continue;
      pending.set(message.content, [...(pending.get(message.content) ?? []), message.id]);
    }
    if (pending.size === 0) return;
    const step = `check:${randomId(6)}`;
    emitter.stepStarted(step, 'Checking what was read');
    try {
      const results = await Promise.all([...pending.keys()].map((text) => injection.check(text, signal)));
      const byMessage = new Map<string, (typeof results)[number]>();
      [...pending.values()].forEach((ids, i) => ids.forEach((id) => byMessage.set(id, results[i]!)));
      await save((conversation) => {
        for (const message of conversation.messages) {
          const result = message.role === 'tool' ? byMessage.get(message.id) : undefined;
          if (result && message.role === 'tool') message.check = result;
        }
      });
    } finally {
      emitter.stepFinished(step);
    }
    if (signal.aborted) throw new Stopped();
  }

  /**
   * Lets the site's judge approve the waiting changes, when the site has a
   * judge and the user has not asked to see every change. It approves all
   * of them or none: if any one needs a card, they all get one. Returns
   * whether they were approved.
   */
  private async approveAutomatically(
    emitter: Emitter,
    signal: AbortSignal,
    tools: RunTools,
    current: () => Conversation,
    save: (f: (c: Conversation) => void) => Promise<void>,
  ): Promise<boolean> {
    const judge = this.judge;
    if (!judge || this.preferences.read().askEveryTime) return false;
    const c = current();
    const waiting = c.calls.filter((r) => r.state === 'pending' && !r.approved && !this.expired(r));
    if (waiting.length === 0 || waiting.some((r) => needsCard(c, r, this.settings.approvals.judge_tools))) return false;

    const said = c.messages.filter((m) => m.role === 'user').map((m) => m.content);
    const step = `judge:${randomId(6)}`;
    emitter.stepStarted(step, 'Checking the request');
    let verdicts;
    try {
      verdicts = await Promise.all(
        waiting.map((r) => judge.judge(said, {
          tool: r.name,
          description: tools.find(r.name)?.description ?? '',
          arguments: r.arguments,
          declinedBefore: false,
        }, signal)),
      );
    } finally {
      emitter.stepFinished(step);
    }
    if (signal.aborted) throw new Stopped();
    if (!verdicts.every((v) => 'approve' in v && v.approve)) return false;

    const ids = new Set(waiting.map((r) => r.id));
    await save((conversation) => {
      for (const record of conversation.calls) {
        if (!ids.has(record.id) || record.state !== 'pending' || record.approved) continue;
        const verdict = verdicts[waiting.findIndex((r) => r.id === record.id)] as { reason: string };
        record.approved = true;
        record.automatic = verdict.reason;
        record.answeredAt = iso(this.now());
        process.stderr.write(`ood-agent: approved automatically: ${record.name} call ${record.id} in conversation ${conversation.id}: ${verdict.reason}\n`);
      }
    });
    return true;
  }

  /** Turns the model's writes into waiting cards, merging repeats and replacing changed versions. */
  private propose(c: Conversation, writes: { call: ToolCall; tool: Tool; args: Record<string, unknown> }[], runId: string): void {
    const now = this.now();
    const expiresAt = iso(now + this.settings.approvals.expire_minutes * 60_000);
    const fresh = new Set<string>();
    // Notes go after every tool message of this response, since chat
    // completions needs each call's tool message straight after the calls.
    const notes: string[] = [];
    for (const { call, tool, args } of writes) {
      const print = fingerprint(call.name, args);
      const tell = (content: string): void => {
        c.messages.push({ id: randomId(), role: 'tool', toolCallId: call.id, content, createdAt: iso(now) });
      };
      const waiting = c.calls.find((r) => r.state === 'pending' && !r.approved && fingerprint(r.name, r.arguments) === print);
      if (waiting) {
        waiting.merged.push(call.id);
        tell(WAITING);
        continue;
      }
      for (const older of c.calls) {
        if (older.state === 'pending' && !older.approved && older.name === call.name && !fresh.has(older.id)) {
          this.finish(c, older, 'superseded', 'Replaced by a changed version. Nothing was changed.', false);
          notes.push(`${displayName(older.name)} ${JSON.stringify(older.arguments)}: ${older.outcome}`);
        }
      }
      c.calls.push({
        id: call.id,
        merged: [],
        name: call.name,
        arguments: args,
        destructive: isDestructive(tool),
        state: 'pending',
        interruptId: randomId(),
        runId,
        createdAt: iso(now),
        expiresAt,
        reported: false,
      });
      fresh.add(call.id);
      tell(WAITING);
    }
    for (const note of notes) this.note(c, note);
  }

  /**
   * Ends cards that have expired and raises every card still waiting under a
   * fresh interrupt id. Returns the run's outcome.
   */
  private raise(c: Conversation): { type: 'success' } | { type: 'interrupt'; interrupts: Interrupt[] } {
    const interrupts: Interrupt[] = [];
    for (const record of c.calls) {
      if (record.state !== 'pending' || record.approved) continue;
      if (this.expired(record)) {
        this.finish(c, record, 'expired', 'The approval expired before the user answered. Nothing was changed.');
        continue;
      }
      record.interruptId = randomId();
      interrupts.push(interruptFor(c, record));
    }
    return interrupts.length > 0 ? { type: 'interrupt', interrupts } : { type: 'success' };
  }

  /** The cards waiting in a conversation, under their current interrupt ids. */
  waiting(c: Conversation): Interrupt[] {
    return c.calls.filter((r) => r.state === 'pending' && !r.approved && !this.expired(r)).map((r) => interruptFor(c, r));
  }

  /**
   * Sends the approved writes one at a time: check, claim, send. Returns
   * 'detached' when a write outlives its time limit and the run should end.
   */
  private async sendApproved(
    id: string,
    tools: RunTools,
    emitter: Emitter,
    signal: AbortSignal,
    remaining: () => number,
    current: () => Conversation,
    replace: (c: Conversation) => void,
  ): Promise<'done' | 'detached'> {
    const limits = this.settings.limits;
    const approved = current().calls.filter((r) => r.state === 'pending' && r.approved).map((r) => r.id);
    for (const callId of approved) {
      if (signal.aborted) throw new Stopped();
      const record = current().calls.find((r) => r.id === callId)!;
      const step = `tool:${record.id}`;
      emitter.stepStarted(step, displayName(record.name));

      // Check.
      const tool = tools.available ? tools.find(record.name) : undefined;
      let problem: string | undefined;
      if (!tool) problem = 'the tool is no longer offered at this site';
      else if (!isWrite(tool, this.settings.tools.writes)) problem = 'the tool is no longer classed as a change';
      else if (tools.check(tool, record.arguments)) problem = 'its arguments no longer match the tool';
      else if (limits.write_seconds * 1000 > remaining()) problem = 'there is not enough time left in this turn';
      let child: ToolChild | undefined;
      if (!problem) {
        try {
          child = await tools.idle();
        } catch {
          problem = 'the tool helper could not start';
        }
      }
      if (problem || !child) {
        const reason = problem ?? 'the tool helper could not start';
        replace(
          await this.store.change(id, (c) => {
            const r = c.calls.find((x) => x.id === callId);
            if (r?.state === 'pending') this.finish(c, r, 'failed', `It was not sent, because ${reason}. Nothing was changed.`);
            return structuredClone(c);
          }),
        );
        emitter.stepFinished(step);
        continue;
      }

      // Claim.
      const claimed = await this.store.change(id, (c) => {
        const r = c.calls.find((x) => x.id === callId);
        if (!r || r.state !== 'pending' || !r.approved) return undefined;
        if (!this.store.claim(id, r.id)) return undefined;
        void this.checkpoint('claim-file');
        advance(r, 'claimed');
        r.sentAt = iso(this.now());
        return structuredClone(c);
      });
      if (!claimed) {
        emitter.stepFinished(step);
        continue;
      }
      replace(claimed);

      // Send. The write is never given the run's stop signal, and its result
      // is saved whenever it arrives, whether or not this run is still going.
      const key = `${id}/${callId}`;
      await this.checkpoint('claimed');
      const sent = child.write(record.name, record.arguments).then(
        (result) => ({ result }),
        (error: unknown) => ({ error: error as Error }),
      );
      const saved = sent.then((outcome) => this.saveWrite(id, callId, outcome)).finally(() => this.inflight.delete(key));
      this.inflight.set(key, saved);
      await this.checkpoint('sent');
      tools.child = undefined;
      child.close();

      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), Math.min(limits.write_seconds * 1000, remaining()));
      });
      const stop = new Promise<'stopped'>((resolve) => {
        if (signal.aborted) resolve('stopped');
        signal.addEventListener('abort', () => resolve('stopped'), { once: true });
      });
      const winner = await Promise.race([saved.then(() => 'saved' as const), limit, stop]);
      clearTimeout(timer);
      emitter.stepFinished(step);
      if (winner === 'stopped') throw new Stopped();
      if (winner === 'late') {
        await this.store.change(id, (c) => {
          for (const r of c.calls) if (r.state === 'pending' && r.approved) delete r.approved;
        });
        replace(this.store.read(id));
        return 'detached';
      }
      replace(this.store.read(id));
      await this.checkpoint('between-writes');
    }
    return 'done';
  }

  /** Records a write's result, retrying until it is saved or the conversation is gone. */
  private async saveWrite(id: string, callId: string, outcome: { result: ToolResult } | { error: Error }): Promise<void> {
    const bytes = this.settings.limits.tool_result_bytes;
    await this.checkpoint('result');
    for (let attempt = 0; ; attempt++) {
      try {
        await this.store.change(id, (c) => {
          const r = c.calls.find((x) => x.id === callId);
          if (!r || (r.state !== 'claimed' && r.state !== 'unknown')) return;
          if ('error' in outcome) {
            if (r.state === 'claimed') this.finish(c, r, 'unknown', `This change may have gone through: the tool helper failed while it ran (${outcome.error.message}).`);
          } else if (outcome.result.isError) {
            this.finish(c, r, 'failed', `The change failed: ${cut(outcome.result.text, bytes)}`);
          } else {
            this.finish(c, r, 'done', `The change was made. Result: ${cut(outcome.result.text, bytes)}`);
          }
        });
        return;
      } catch (error) {
        if (error instanceof NotFound) return;
        process.stderr.write(`ood-agent: could not save a write's result, retrying (${(error as Error).message})\n`);
        await new Promise((r) => setTimeout(r, Math.min(30_000, 500 * 2 ** attempt)));
      }
    }
  }
}
