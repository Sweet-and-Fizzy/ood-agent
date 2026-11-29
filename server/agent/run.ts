// The run loop. A run is admitted (checked, locked, answers applied, message
// saved) before any byte is streamed, then executed: approved writes are
// checked, claimed and sent once, and the model is called until it answers,
// proposes writes that need approval, or reaches a limit.
import type { Interrupt } from '@ag-ui/core';
import type { Tool } from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import { isChartWorthy, parsePayload, type ChartPayload } from '@connectci/xdmod-charts';
import {
  advance,
  newTurn,
  type AssistantMessage,
  type CallRecord,
  type Conversation,
  type Message,
  CHECK_SKIPPED_PREFIX,
  type ReadCheck,
  type ToolCall,
  type ToolMessage,
  titleFrom,
} from '../../shared/conversation.js';
import type { ConnectionKind, Connections } from '../connect.js';
import type { ModelClient } from '../model/client.js';
import { ModelError } from '../model/client.js';
import type { Settings, ToolServer } from '../settings.js';
import { randomId } from '../store/files.js';
import { NotFound, type Store } from '../store/conversations.js';
import { ChildBusy, type ToolChild, type ToolResult } from '../tools/child.js';
import { boundRead, isDestructive, isWrite } from '../tools/classify.js';
import { displayName } from '../tools/names.js';
import { ContextView, TOO_LONG, resultInfo } from './context.js';
import type { Emitter } from './emitter.js';
import { WAITING, aguiMessages, modelHistory } from './history.js';
import { fingerprint } from './fingerprint.js';

export { fingerprint };
import { InjectionCheck } from './injection.js';
import { currentContext, systemPrompt } from './prompt.js';

/**
 * A tool result's chart, if its server's charts are shown and the chart is
 * one the page can draw: its instance is the site's, and a link that leaves
 * that instance is dropped. Anything else is ignored, and the text stands.
 */
/**
 * The largest chart kept, in bytes of JSON. xdmod-mcp's largest answer, eight
 * series of 400 days, is about 140 KB; past this a chart would weigh on the
 * conversation file and every snapshot that resends it, and draw slowly.
 */
export const MAX_CHART_BYTES = 256 * 1024;

function vetChart(structured: unknown, server: ToolServer | undefined): ChartPayload | undefined {
  const charts = server?.charts;
  if (!charts || typeof structured !== 'object' || structured === null) return undefined;
  const raw = (structured as { chart?: unknown }).chart;
  if (raw === undefined) return undefined;
  const bytes = Buffer.byteLength(JSON.stringify(raw) ?? '');
  if (bytes > MAX_CHART_BYTES) {
    process.stderr.write(`ood-agent: a chart from ${server.display} was ignored: ${Math.ceil(bytes / 1024)} KB is over the ${MAX_CHART_BYTES / 1024} KB limit\n`);
    return undefined;
  }
  const chart = parsePayload(raw);
  if (!chart || !isChartWorthy(chart)) return undefined;
  const vetted: ChartPayload = { ...chart, instance: { name: server.display, url: charts.origin } };
  if (typeof vetted.link === 'string' && !sameOrigin(vetted.link, charts.origin)) delete vetted.link;
  return vetted;
}

function sameOrigin(link: string, origin: string): boolean {
  try {
    return new URL(link).origin === origin;
  } catch {
    return false;
  }
}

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

export const OUT_OF_ROOM = 'I ran out of room for this answer before I could write it. Ask again, perhaps for less at once.';

export const CUT_OFF = 'This answer was cut off because the assistant stopped before it finished. Ask again to continue.';

/** The reason a turn is stopped with when the app itself is stopping. */
export const SHUTDOWN = 'ood-agent is stopping';

export interface RunInput {
  threadId: string;
  runId: string;
  message?: { id: string; content: string };
  resume: { interruptId: string; status: 'resolved' | 'cancelled'; approve: boolean }[];
  /** Answer the last question again, in place of its answer. */
  regenerate?: boolean;
  /** The user's IANA time zone, as their browser reports it. */
  timeZone?: string;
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

/**
 * Starts the named tool server's child: `''` is ood-api, any other name one
 * of the site's `servers`. `env` holds the run's own variables, such as TZ.
 */
export type StartServer = (name: string, env?: Record<string, string>) => Promise<ToolChild>;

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

function cut(text: string, bytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= bytes) return text;
  return `${buffer.subarray(0, bytes).toString('utf8')}\n[The result was cut at ${bytes} bytes.]`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CONTEXT_LIMIT = 5;
const RATIOS_KEPT = 200;
const READ_CHECK_LIMIT = 10;
/** The note on a read whose check was cut off, so it never looks clean. */
const CHECK_CUT_OFF = 'not checked: the turn ended before the check finished';
const CHECK_SKIPPED = `${CHECK_SKIPPED_PREFIX} ${READ_CHECK_LIMIT} reads of a turn are checked`;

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
 * text in a file, says where it came from. Identical reads are listed once.
 * Reads found to hold instructions come first, then reads that could not be
 * checked, then the rest, each group earliest first, so a warning is never
 * hidden past the limit, where the rest are counted, not listed.
 * `instructions` says whether any read, listed or not, holds instructions.
 */
export function readsBefore(c: Conversation, record: CallRecord): { reads: ReadBefore[]; more: number; instructions: boolean } {
  const ids = new Set([record.id, ...record.merged]);
  let at = -1;
  c.messages.forEach((m, index) => {
    if (m.role === 'assistant' && m.toolCalls?.some((call) => ids.has(call.id))) at = index;
  });
  if (at < 0) return { reads: [], more: 0, instructions: false };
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
  const rank = (read: ReadBefore): number => (read.instructions ? 0 : read.checkFailed ? 1 : 2);
  const ordered = reads.map((read, index) => ({ read, index })).sort((a, b) => rank(a.read) - rank(b.read) || a.index - b.index).map(({ read }) => read);
  return {
    reads: ordered.slice(0, CONTEXT_LIMIT),
    more: Math.max(0, reads.length - CONTEXT_LIMIT),
    instructions: reads.some((read) => read.instructions === true),
  };
}

/** The AG-UI interrupt that shows a waiting call's card. */
export function interruptFor(c: Conversation, record: CallRecord): Interrupt {
  const print = fingerprint(record.name, record.arguments);
  const mayHaveRun = c.calls.some((r) => (r.state === 'claimed' || r.state === 'unknown') && fingerprint(r.name, r.arguments) === print);
  const declinedBefore = c.calls.some((r) => r.id !== record.id && r.state === 'declined' && fingerprint(r.name, r.arguments) === print);
  const { reads: after, more: afterMore, instructions } = readsBefore(c, record);
  const name = displayName(record.name);
  return {
    id: record.interruptId,
    reason: 'tool_approval',
    toolCallId: record.id,
    message: mayHaveRun
      ? `${name}: the same change was sent earlier and may have gone through. Approve it again?`
      : `${name}: approve this change?`,
    responseSchema: RESPONSE_SCHEMA,
    expiresAt: record.expiresAt,
    metadata: {
      tool: record.name,
      title: name,
      arguments: record.arguments,
      destructive: record.destructive,
      mayHaveRun,
      declinedBefore,
      after,
      afterMore,
      instructions,
    },
  };
}

// A zoneinfo name as TZ takes it: parts that start with a capital letter,
// such as America/New_York or Etc/GMT+5. Intl also accepts offsets such as
// +05:00 and names in any case, which TZ on Linux ignores, leaving the
// helper in UTC while the prompt names the user's zone.
const ZONE_NAME = /^[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)*$/;

/** Whether a value is a time zone this runtime knows and TZ accepts, such as America/New_York. */
export function validTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || zone.length > 64 || !ZONE_NAME.test(zone)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Reads the parts of an AG-UI RunAgentInput the server uses, refusing anything malformed. */
export function readRunInput(body: unknown): RunInput {
  if (!isRecord(body)) throw new Refusal(400, 'the request must be a JSON object');
  const { threadId, runId, messages, resume, forwardedProps, context } = body;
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
  const timeZone = Array.isArray(context)
    ? context.find((entry): entry is { description: string; value: string } => isRecord(entry) && entry.description === 'user time zone')?.value
    : undefined;
  const regenerate = isRecord(forwardedProps) && forwardedProps.regenerate === true;
  if (regenerate && (message || answers.length > 0)) throw new Refusal(400, 'trying again takes no new message or answers');
  return { threadId, runId, ...(message ? { message } : {}), resume: answers, ...(validTimeZone(timeZone) ? { timeZone } : {}), ...(regenerate ? { regenerate } : {}) };
}

const REPLACED_KEPT = 10;

/**
 * A try-again that ended with no answer at all, such as on a model error or
 * Stop, gives the question its earlier answer back, so the user is not left
 * with nothing and no way to try again.
 */
function restoreIfUnanswered(c: Conversation): void {
  const last = lastExchange(c);
  const earlier = c.replaced?.at(-1);
  if (!last || last.answer.some((m) => m.role === 'assistant') || earlier?.after !== c.messages[last.question]!.id) return;
  c.replaced = c.replaced!.slice(0, -1);
  const kept = new Set(last.answer);
  c.messages = [...c.messages.filter((m) => !kept.has(m)), ...earlier.messages];
}

/** The last question and everything answered since, if any. */
function lastExchange(c: Conversation): { question: number; answer: Message[] } | undefined {
  const question = c.messages.map((m) => m.role).lastIndexOf('user');
  if (question < 0) return undefined;
  return { question, answer: c.messages.slice(question + 1).filter((m) => m.role === 'assistant' || m.role === 'tool') };
}

/**
 * Why the last answer cannot be tried again, or undefined if it can. An
 * answer that asked for a change is never tried again: the change was
 * offered once, and asking again could offer it twice.
 */
export function regenerateRefusal(c: Conversation): string | undefined {
  const last = lastExchange(c);
  if (!last || !last.answer.some((m) => m.role === 'assistant')) return 'there is no answer to try again';
  const asked = new Set(last.answer.flatMap((m) => (m.role === 'assistant' ? (m.toolCalls ?? []).map((t) => t.id) : [])));
  if (c.calls.some((r) => asked.has(r.id) || r.merged.some((id) => asked.has(id)))) return 'This answer asked for a change, so it cannot be tried again. Ask again instead.';
  // A change asked for earlier but answered or finished since this question
  // has its outcome in this answer, which trying again would hide.
  const since = c.messages[last.question]!.createdAt;
  if (c.calls.some((r) => [r.answeredAt, r.finishedAt].some((at) => at !== undefined && at >= since))) {
    return 'This answer reports on a change, so it cannot be tried again. Ask again instead.';
  }
  if (c.calls.some((r) => r.state === 'pending')) return 'An approval is waiting in this conversation. Answer it first.';
  return undefined;
}

type Validator = (input: unknown) => { valid: boolean; errorMessage?: string };

/** One offered tool: the server that serves it and the name that server knows it by. */
interface Offered {
  server: string;
  tool: Tool;
  remote: string;
}

/** The name a server's tool is offered under: its own for ood-api (`''`), `<server>__<tool>` for any other. */
function offeredName(server: string, remote: string): string {
  return server === '' ? remote : `${server}__${remote}`;
}

/** A tool server's connection changed during the turn, so the turn no longer uses that server. */
export class ConnectionChanged extends Error {
  constructor(display: string) {
    super(`the user's ${display} connection changed during this answer, so ${display}'s tools cannot be used for the rest of it. Tell the user to send their message again.`);
  }
}

/** The connections a run's servers take a token from, so a change reaches the run. */
export interface RunConnections {
  connections: Pick<Connections, 'generation' | 'onChange'>;
  /** The connection a server's child is given a token from, if it has one. */
  of: (server: string) => { kind: ConnectionKind; display: string } | undefined;
}

const TOOL_NAME = /^[A-Za-z0-9_-]+$/;
/** The most tools an extra server may offer in one run; the rest are left out. */
export const MAX_SERVER_TOOLS = 64;
/** The most JSON, in bytes, an extra server's offered tools may come to, so its listing cannot fill the model's window. */
export const MAX_SERVER_LISTING_BYTES = 64 * 1024;
/** The longest tool name the model endpoints the agent works with take. */
const MAX_TOOL_NAME = 64;

/**
 * Why an extra server's tool cannot be offered, if it cannot. The name is
 * the server's to choose, so it is named in the reason only once it is
 * known to be plain.
 */
function refusedName(server: string, remote: string, seen: Set<string>): string | undefined {
  if (!TOOL_NAME.test(remote)) return 'its name has characters other than letters, digits, _ and -';
  const name = offeredName(server, remote);
  if (name.length > MAX_TOOL_NAME) return `its name ${name.slice(0, MAX_TOOL_NAME)}... is longer than ${MAX_TOOL_NAME} characters`;
  if (seen.has(remote)) return `the server lists ${remote} more than once`;
  return undefined;
}

/**
 * The tools of one run, and the child processes that serve them, one per
 * tool server. A server that cannot start or list its tools is left out of
 * the run; the others carry on.
 */
/** ood-api's resource holding the site's policies for assistants, from /etc/ood/config/agents.d. */
export const SITE_CONTEXT_URI = 'ood://context';
/** How much of the site's policies goes into the prompt. ood-api allows far more, which would crowd out the conversation. */
export const MAX_SITE_CONTEXT_BYTES = 32 * 1024;

export class RunTools {
  tools: Tool[] = [];
  private readonly offered = new Map<string, Offered>();
  private readonly children = new Map<string, ToolChild>();
  private readonly up = new Set<string>();
  private readonly validators = new Map<string, Validator>();
  private readonly ajv = new AjvJsonSchemaValidator();
  /** Each connecting server's connection generation when the turn started. */
  private readonly generations = new Map<string, number>();
  /** Connecting servers whose connection changed during the turn. */
  private readonly changed = new Set<string>();
  private unsubscribe?: () => void;
  /** The site's policies for assistants, read from ood-api when the run opens. */
  private context = '';

  constructor(
    private readonly start: StartServer,
    private readonly servers: string[],
    /** Given to each child, such as the user's TZ. */
    private readonly env: Record<string, string>,
    private readonly listTimeoutMs: number,
    private readonly connect?: RunConnections,
  ) {
    for (const server of servers) {
      const connection = connect?.of(server);
      if (connection) this.generations.set(server, connect!.connections.generation(connection.kind));
    }
  }

  /** Starts every server's child and lists its tools, all at once. */
  async open(): Promise<void> {
    // A disconnect or a new token stops the children given the old one at
    // once, and the rest of the turn does without that server.
    this.unsubscribe ??= this.connect?.connections.onChange((kind) => {
      for (const server of this.servers) {
        if (this.connect?.of(server)?.kind !== kind) continue;
        this.changed.add(server);
        this.discard(server);
      }
    });
    const listed = await Promise.allSettled(this.servers.map((server) => this.openOne(server)));
    // Offered in the order the servers are listed, ood-api first.
    listed.forEach((result, index) => {
      const server = this.servers[index]!;
      if (result.status === 'rejected') {
        process.stderr.write(`ood-agent: tool server ${server === '' ? 'ood-api' : server} could not start (${(result.reason as Error).message})\n`);
        this.discard(server);
        return;
      }
      if (result.value.length === 0) return;
      const seen = new Set<string>();
      let count = 0;
      let bytes = 0;
      for (const tool of result.value) {
        let refused = server === '' ? undefined : refusedName(server, tool.name, seen);
        seen.add(tool.name);
        const name = offeredName(server, tool.name);
        const size = Buffer.byteLength(JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }));
        if (!refused && server !== '') {
          if (count >= MAX_SERVER_TOOLS) refused = `the server lists more than ${MAX_SERVER_TOOLS} tools`;
          else if (bytes + size > MAX_SERVER_LISTING_BYTES) refused = `the server's tools come to more than ${MAX_SERVER_LISTING_BYTES} bytes`;
        }
        // A schema the validator cannot compile would end the turn at the
        // first call to any tool, so the tool is left out here instead.
        if (!refused) {
          try {
            this.validators.set(name, this.ajv.getValidator(tool.inputSchema as never) as Validator);
          } catch {
            refused = 'its input schema is not one the agent can check arguments against';
          }
        }
        if (refused) {
          process.stderr.write(`ood-agent: tool server ${server === '' ? 'ood-api' : server}: a tool was left out, since ${refused}\n`);
          continue;
        }
        count += 1;
        bytes += size;
        this.up.add(server);
        const entry = { server, tool: { ...tool, name }, remote: tool.name };
        this.offered.set(name, entry);
        this.tools.push(entry.tool);
      }
      // A server none of whose tools could be offered is of no use this turn.
      if (!this.up.has(server)) this.discard(server);
    });
  }

  private async openOne(server: string): Promise<Tool[]> {
    const child = await this.startChecked(server);
    this.children.set(server, child);
    const tools = await child.listTools(this.listTimeoutMs);
    if (server === '' && child.offersResources) this.context = await this.readSiteContext(child);
    return tools;
  }

  /** The site's policies, cut to the prompt's limit; '' when there are none or they cannot be read. */
  private async readSiteContext(child: ToolChild): Promise<string> {
    let text: string;
    try {
      text = (await child.readText(SITE_CONTEXT_URI, this.listTimeoutMs)).trim();
    } catch (error) {
      process.stderr.write(`ood-agent: the site's policies (${SITE_CONTEXT_URI}) could not be read (${(error as Error).message})\n`);
      return '';
    }
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length <= MAX_SITE_CONTEXT_BYTES) return text;
    process.stderr.write(`ood-agent: the site's policies are ${bytes.length} bytes; the first ${MAX_SITE_CONTEXT_BYTES} are used\n`);
    return new TextDecoder().decode(bytes.subarray(0, MAX_SITE_CONTEXT_BYTES)).replace(/\uFFFD$/, '');
  }

  /** The site's policies for assistants, once the run has opened; '' when it has none. */
  get siteContext(): string {
    return this.up.has('') ? this.context : '';
  }

  /**
   * Why this server can no longer be used in this turn: its connection
   * changed since the turn started, so a child started now would hold
   * another token, or none, than the turn began with.
   */
  connectionChanged(server: string): ConnectionChanged | undefined {
    const connection = this.connect?.of(server);
    if (!connection) return undefined;
    if (this.changed.has(server) || this.connect!.connections.generation(connection.kind) !== this.generations.get(server)) {
      return new ConnectionChanged(connection.display);
    }
    return undefined;
  }

  /** Starts a child of this server, unless its connection changed, before it started or while it did. */
  private async startChecked(server: string): Promise<ToolChild> {
    const before = this.connectionChanged(server);
    if (before) throw before;
    const child = await this.start(server, this.env);
    const during = this.connectionChanged(server);
    if (during) {
      child.kill();
      throw during;
    }
    return child;
  }

  get available(): boolean {
    return this.up.size > 0;
  }

  availableServers(): string[] {
    return this.servers.filter((server) => this.up.has(server));
  }

  /** The servers configured for this run that it cannot use. */
  unavailableServers(): string[] {
    return this.servers.filter((server) => !this.up.has(server));
  }

  /** A child of this server with nothing in flight, starting a new one if the current one is busy or gone. */
  async idle(server: string): Promise<ToolChild> {
    const changed = this.connectionChanged(server);
    if (changed) throw changed;
    const current = this.children.get(server);
    if (current && !current.busyWithWrite) return current;
    current?.close();
    this.children.delete(server);
    const child = await this.startChecked(server);
    this.children.set(server, child);
    return child;
  }

  find(name: string): Offered | undefined {
    return this.offered.get(name);
  }

  check(name: string, tool: Tool, args: Record<string, unknown>): string | undefined {
    let validate = this.validators.get(name);
    if (!validate) {
      validate = this.ajv.getValidator(tool.inputSchema as never) as Validator;
      this.validators.set(name, validate);
    }
    const result = validate(args);
    return result.valid ? undefined : (result.errorMessage ?? 'the arguments do not match the tool');
  }

  /**
   * Stops this server's child, for one a failed call may have left mid-call,
   * so the next call gets a new one. One with a write in flight is closed
   * instead, and ends once the write returns.
   */
  discard(server: string): void {
    const child = this.children.get(server);
    this.children.delete(server);
    try {
      child?.kill();
    } catch (error) {
      if (!(error instanceof ChildBusy)) throw error;
      child?.close();
    }
  }

  /**
   * Hands this server's child over to the write it is sending: it is closed,
   * so it ends once the write returns, and the next call gets a new one.
   */
  release(server: string): void {
    this.children.get(server)?.close();
    this.children.delete(server);
  }

  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const child of this.children.values()) child.close();
    this.children.clear();
  }
}

export interface RunnerOptions {
  settings: Settings;
  store: Store;
  model: Pick<ModelClient, 'reply'>;
  /** The injection check's own endpoint, when the site gives it one; the chat model's otherwise. */
  checkModel?: Pick<ModelClient, 'reply'>;
  startServer: StartServer;
  /** The tool servers a run may start: `''` (ood-api) and the site's `servers`. */
  servers: string[];
  /** The process-wide connections, to tell the prompt whether the user has connected. */
  connections: Connections;
  now?: () => number;
  /**
   * Called at fixed points of a run, for tests that stop the process there:
   * calls-saved, claim-file, claimed, sent, result, between-writes.
   */
  checkpoint?: (point: string) => Promise<void> | void;
}

export class Runner {
  private readonly settings: Settings;
  private readonly store: Store;
  private readonly model: Pick<ModelClient, 'reply'>;
  private readonly startServer: StartServer;
  private readonly servers: string[];
  private readonly connections: Connections;
  private readonly now: () => number;
  private readonly checkpoint: (point: string) => Promise<void> | void;
  private readonly injection: InjectionCheck | undefined;
  /**
   * Each conversation's estimate correction, kept from turn to turn while
   * the process runs. The oldest are dropped past RATIOS_KEPT.
   */
  private readonly ratios = new Map<string, number>();
  /** Writes still running in this process, by conversation and call id. */
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(options: RunnerOptions) {
    this.settings = options.settings;
    this.store = options.store;
    this.model = options.model;
    this.startServer = options.startServer;
    this.servers = options.servers;
    this.connections = options.connections;
    this.now = options.now ?? Date.now;
    this.checkpoint = options.checkpoint ?? (() => {});
    this.injection = this.settings.approvals.injection_check === 'off'
      ? undefined
      : new InjectionCheck(options.checkModel ?? this.model, this.settings.approvals.injection_model);
  }

  /**
   * Marks the turns still running in these conversations as cut off, for a
   * process that is about to stop. With no page watching, Passenger stops
   * the app a few minutes after the last request, and Restart Web Server
   * stops it at once; the user then finds this answer instead of none.
   */
  async cutOff(ids: Iterable<string>): Promise<void> {
    await Promise.all(
      [...ids].map((id) =>
        this.store
          .change(id, (c) => {
            // Only a turn that ends in an answer needs no note: a finished one,
            // or one that saved what it had written, marked interrupted. A turn
            // stopped mid-tool ends on a tool call or its result, and gets one.
            const question = c.messages.map((m) => m.role).lastIndexOf('user');
            const last = c.messages.slice(question + 1).filter((m) => m.role === 'assistant' || m.role === 'tool').at(-1);
            if (last?.role === 'assistant' && last.content.trim() !== '' && (!last.toolCalls?.length || last.incomplete)) return;
            c.messages.push({ id: randomId(), role: 'assistant', content: CUT_OFF, createdAt: iso(this.now()) });
          })
          .catch(() => {}),
      ),
    );
  }

  /** Resolves once every write still running in this process has been saved. */
  async settled(): Promise<void> {
    while (this.inflight.size > 0) await Promise.all([...this.inflight.values()]);
  }

  private remember(id: string, ratio: number): void {
    this.ratios.delete(id);
    this.ratios.set(id, ratio);
    if (this.ratios.size > RATIOS_KEPT) this.ratios.delete(this.ratios.keys().next().value!);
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
    if (!release) throw new Refusal(409, 'A run is already active on this thread');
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
        if (input.regenerate) {
          const refusal = regenerateRefusal(c);
          if (refusal) throw new Refusal(409, refusal);
          const last = lastExchange(c)!;
          const replaced = new Set(last.answer);
          // Kept for the record and the export; the last few are enough.
          c.replaced = [...(c.replaced ?? []), { after: c.messages[last.question]!.id, at: iso(this.now()), messages: last.answer }].slice(-REPLACED_KEPT);
          c.messages = c.messages.filter((m) => !replaced.has(m));
          // A fresh turn, but the changes the user declined in it stay declined.
          c.turn = { ...newTurn(), declined: c.turn.declined };
          fresh = true;
        }
        const message = input.message;
        if (message && !c.messages.some((m) => m.id === message.id)) {
          c.messages.push({ id: message.id, role: 'user', content: message.content, createdAt: iso(this.now()) });
          c.turn = newTurn();
          if (c.title === 'New conversation' && !c.renamed) c.title = titleFrom(message.content);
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
    // Every tool server runs in the user's time zone, so the times it reports
    // are already the user's.
    const tools = new RunTools(this.startServer, this.servers, input.timeZone ? { TZ: input.timeZone } : {}, limits.read_seconds * 1000, {
      connections: this.connections,
      of: (server) => {
        const connect = this.settings.servers[server]?.connect;
        return connect ? { kind: connect.kind, display: this.settings.servers[server]!.display } : undefined;
      },
    });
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
    // With injection_check all, each step's reads are checked for
    // instructions while the model goes on, whether or not a change
    // follows, so an answer shaped by them can say so. The checks run one at
    // a time, so a turn holds at most one check and one chat request on the
    // endpoints at once, and a read is checked once. They stop with the run,
    // and a read whose check did not finish is marked so.
    const checkAll = this.injection !== undefined && this.settings.approvals.injection_check === 'all';
    const checkStop = new AbortController();
    const stopChecks = (): void => checkStop.abort();
    signal.addEventListener('abort', stopChecks, { once: true });
    let checking: Promise<void> = Promise.resolve();
    let checksRunning = 0;
    const checkInBackground = (): void => {
      checksRunning++;
      checking = checking
        .then(() => this.checkReads(undefined, checkStop.signal, () => conversation, save, true))
        .catch((error: unknown) => {
          if (!checkStop.signal.aborted) process.stderr.write(`ood-agent: checking a read failed (${(error as Error).message})\n`);
        })
        .finally(() => checksRunning--);
    };
    /**
     * Ends the checks with the run. With all, any read of the turn still
     * without a result, such as one answered just before a stop, is marked as
     * not checked, so it never looks clean in this answer or a later one.
     */
    const settleChecks = async (): Promise<void> => {
      stopChecks();
      await checking;
      if (!checkAll) return;
      const cutOff: ReadCheck = { failed: CHECK_CUT_OFF, answer: true };
      await this.store
        .change(id, (c) => {
          let start = c.messages.length;
          while (start > 0 && c.messages[start - 1]!.role !== 'user') start--;
          const writes = new Set(c.calls.flatMap((r) => [r.id, ...r.merged]));
          for (const m of c.messages.slice(start)) {
            if (m.role === 'tool' && !m.notRun && !m.check && !writes.has(m.toolCallId)) m.check = cutOff;
          }
        })
        .catch(() => {});
    };

    emitter.started();
    emitter.snapshot(aguiMessages(conversation));
    try {
      if (!admitted.hasWork) {
        emitter.finished({ type: 'success' }, { answers: admitted.answers });
        return;
      }
      await tools.open();
      for (const entry of this.settings.tools.writes) {
        if (!tools.find(entry)) process.stderr.write(`ood-agent: tools.writes entry ${entry} matches no tool offered in this run\n`);
      }
      const offered = tools.availableServers().filter((name) => name !== '');
      const connectName = offered.find((name) => this.settings.servers[name]?.connect);
      const connectServer = connectName === undefined ? undefined : this.settings.servers[connectName];
      const prompt = systemPrompt(
        this.settings,
        {
          available: tools.available,
          siteContext: tools.siteContext,
          servers: offered.map((name) => ({
            name,
            display: this.settings.servers[name]!.display,
            ...(this.settings.servers[name]!.charts ? { charts: true } : {}),
          })),
          unavailable: tools
            .unavailableServers()
            .filter((name) => name !== '')
            .map((name) => this.settings.servers[name]!.display),
          ...(connectServer?.connect
            ? { connect: { display: connectServer.display, connected: this.connections.connected(connectServer.connect.kind) } }
            : {}),
        },
        currentContext(new Date(this.now()), input.timeZone),
      );
      const ended = await this.sendApproved(id, tools, emitter, signal, remaining, () => conversation, (c) => (conversation = c));
      if (ended === 'detached') {
        await this.say(emitter, 'The change is taking longer than expected. It is still running, and its outcome will be reported here.', save);
        emitter.finished(await save((c) => this.raise(c)));
        return;
      }
      stopIfAsked();

      const context = new ContextView(this.settings.context, this.ratios.get(id));
      // Whether the turn's answer stopped at the length limit, which the page announces.
      let endedCutShort = false;
      /**
       * Waits for the checks so far, showing a step if one is still going,
       * then checks anything left. With all, the wait ends with the turn's
       * time; what was not checked by then is marked so.
       */
      const checked = async (): Promise<void> => {
        if (!checkAll) {
          await this.checkReads(emitter, signal, () => conversation, save);
          return;
        }
        const timer = setTimeout(stopChecks, Math.max(0, remaining()));
        try {
          if (checksRunning > 0) {
            const step = `check:${randomId(6)}`;
            emitter.stepStarted(step, 'Checking what was read');
            try {
              await checking;
            } finally {
              emitter.stepFinished(step);
            }
          }
          await this.checkReads(emitter, checkStop.signal, () => conversation, save, true).catch((error: unknown) => {
            if (!checkStop.signal.aborted) throw error;
          });
        } finally {
          clearTimeout(timer);
        }
        stopIfAsked();
      };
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
        const build = () => context.build(modelHistory(conversation, prompt), resultInfo(conversation), modelTools);
        let view = build();
        let streamed = '';
        let reply: Awaited<ReturnType<ModelClient['reply']>> | undefined;
        let refusal: ModelError | undefined;
        while (view.ok && !reply) {
          try {
            reply = await this.model.reply(view.messages, modelTools, signal, (piece) => {
              streamed += piece;
              emitter.text(piece, messageId);
            });
          } catch (error) {
            // An endpoint that counts more tokens than the estimate refuses
            // the request; it is built again once with a higher estimate,
            // and sent only if that changed it. The raised estimate is kept
            // for the conversation once a request made with it succeeds.
            if (error instanceof ModelError && error.tooLong && streamed === '') {
              const first = refusal === undefined;
              refusal = error;
              const refused = JSON.stringify(view.messages);
              const rebuilt = first && context.raise() ? build() : undefined;
              if (rebuilt && (!rebuilt.ok || JSON.stringify(rebuilt.messages) !== refused)) view = rebuilt;
              else view = { ok: false, tokens: 0, reason: TOO_LONG, cause: 'history' };
              continue;
            }
            // What the user already saw is kept, marked as cut short.
            if (streamed.trim() !== '') {
              const incomplete = signal.aborted && signal.reason === SHUTDOWN ? 'interrupted' : signal.aborted || (error instanceof ModelError && error.kind === 'stopped') ? 'stopped' : 'failed';
              await save((c) => {
                c.messages.push({ id: messageId, role: 'assistant', content: streamed, incomplete, createdAt: iso(this.now()) });
                c.turn.steps += 1;
              }).catch(() => {});
            }
            throw error;
          }
        }
        if (!view.ok || !reply) {
          if (!view.ok && view.cause === 'prompt') {
            process.stderr.write(`ood-agent: the system prompt and tools come to about ${view.tokens} tokens, more than context.window_tokens minus context.reply_tokens allows\n`);
          }
          if (refusal) process.stderr.write(`ood-agent: the model refused a request as too long (${refusal.detail ?? refusal.message})\n`);
          await this.say(emitter, view.ok ? TOO_LONG : view.reason, save);
          break;
        }
        context.observe(reply.promptTokens);
        this.remember(id, context.correction);
        const calls: ToolCall[] = reply.toolCalls.map((c) => ({ id: newCallId(), name: c.name, arguments: c.arguments }));
        // A reply that ran into the length limit is saved as cut short. One
        // left with no text, its room spent on reasoning, says so.
        const cutShort = reply.cutOff && calls.length === 0;
        const content = cutShort && reply.text.trim() === '' ? OUT_OF_ROOM : reply.text;
        if (content !== reply.text) emitter.text(content, messageId);
        emitter.endText();
        const assistant: AssistantMessage = {
          id: messageId,
          role: 'assistant',
          content,
          ...(calls.length > 0 ? { toolCalls: calls } : {}),
          ...(cutShort ? { incomplete: 'length' as const } : {}),
          createdAt: iso(this.now()),
        };
        await save((c) => {
          c.messages.push(assistant);
          c.turn.steps += 1;
        });
        endedCutShort = cutShort;
        for (const call of calls) emitter.toolCall(call.id, call.name, call.arguments, messageId);
        if (calls.length > 0) await this.checkpoint('calls-saved');
        if (calls.length === 0) break;

        // Sort the calls: problems go straight back to the model, reads run, writes wait.
        const reads: { call: ToolCall; server: string; remote: string; args: Record<string, unknown> }[] = [];
        const writes: { call: ToolCall; tool: Tool; args: Record<string, unknown> }[] = [];
        const answers: { call: ToolCall; content: string }[] = [];
        for (const call of calls) {
          const found = tools.available ? tools.find(call.name) : undefined;
          let args: unknown;
          let problem: string | undefined;
          if (!found) problem = `There is no tool named ${call.name}.`;
          else if (reply.cutOff) problem = 'Your response was cut off by its length limit, so this call was not run. Try again with a shorter call.';
          else {
            try {
              args = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments);
            } catch {
              problem = 'The arguments are not valid JSON.';
            }
            if (!problem && !isRecord(args)) problem = 'The arguments must be a JSON object.';
            if (!problem) {
              const mismatch = tools.check(call.name, found.tool, args as Record<string, unknown>);
              if (mismatch) problem = `The arguments do not match the tool's schema: ${mismatch}.`;
            }
          }
          if (problem || !found) {
            answers.push({ call, content: `Error: ${problem}` });
            continue;
          }
          const parsed = args as Record<string, unknown>;
          const tool = found.tool;
          if (!isWrite(tool, this.settings.tools.writes)) {
            reads.push({ call, server: found.server, remote: found.remote, args: parsed });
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
        for (const { call, server, remote, args } of reads) {
          stopIfAsked();
          const { content, chart } = await this.read(tools, emitter, call, server, remote, args, signal, remaining);
          await this.answer(emitter, call.id, content, save, false, chart);
        }
        stopIfAsked();
        if (reads.length > 0 && checkAll) checkInBackground();

        if (writes.length === 0) continue;
        const repeated = writes.find((w) => conversation.turn.declined.includes(fingerprint(w.call.name, w.args)));
        if (repeated) {
          for (const w of writes) await this.answer(emitter, w.call.id, 'Error: the user already declined this change in this turn. Nothing was changed.', save, true);
          await this.say(emitter, 'You declined that change, so I will not propose it again. Tell me if you want something different.', save);
          break;
        }
        await checked();
        await save((c) => this.propose(c, writes, input.runId));
        break;
      }
      if (checkAll) await checked();
      emitter.finished(await save((c) => this.raise(c)), { answers: admitted.answers, ...(endedCutShort ? { cutShort: true } : {}) });
    } catch (error) {
      // Marked before the page is told the run ended, so the end shows them.
      await settleChecks();
      await this.end(id, emitter, error, input.runId);
    } finally {
      await settleChecks();
      signal.removeEventListener('abort', stopChecks);
      tools.close();
      const elapsed = this.now() - startedAt;
      await this.store
        .change(id, (c) => {
          c.turn.elapsedMs += elapsed;
          if (input.regenerate) restoreIfUnanswered(c);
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
    else if (error instanceof ModelError) {
      if (error.detail) process.stderr.write(`ood-agent: the model refused a request (${error.detail})\n`);
      emitter.error(error.message, `model_${error.kind}`);
    }
    else {
      process.stderr.write(`ood-agent: run failed: ${(error as Error).stack ?? String(error)}\n`);
      emitter.error('The assistant hit an internal error. Nothing further was changed.', 'internal');
    }
  }

  /** Saves a tool message and sends it as the call's result, and its chart, if any, to the page alone. */
  private async answer(
    emitter: Emitter,
    callId: string,
    content: string,
    save: (f: (c: Conversation) => void) => Promise<void>,
    notRun = false,
    chart?: ChartPayload,
  ): Promise<void> {
    const messageId = randomId();
    await save((c) => {
      c.messages.push({
        id: messageId,
        role: 'tool',
        toolCallId: callId,
        content,
        ...(notRun ? { notRun: true as const } : {}),
        ...(chart ? { chart } : {}),
        createdAt: iso(this.now()),
      });
    });
    emitter.toolResult(callId, messageId, content);
    if (chart?.instance) emitter.chart(callId, chart, chart.instance);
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
    server: string,
    remote: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    remaining: () => number,
  ): Promise<{ content: string; chart?: ChartPayload }> {
    const step = `tool:${call.id}`;
    emitter.stepStarted(step, displayName(call.name));
    const limitMs = Math.max(1000, Math.min(this.settings.limits.read_seconds * 1000, remaining()));
    try {
      const child = await tools.idle(server);
      // boundRead is keyed on the offered name, so its read_file cap is ood-api's alone.
      const result = await child.read(remote, boundRead(call.name, args), limitMs, signal);
      if (result.isError) return { content: cut(`Error: ${result.text}`, this.settings.limits.tool_result_bytes) };
      const chart = vetChart(result.structured, this.settings.servers[server]);
      return { content: cut(result.text, this.settings.limits.tool_result_bytes), ...(chart ? { chart } : {}) };
    } catch (error) {
      // A read that failed may have left its child mid-call, so the child is
      // stopped and the next call to its server gets a new one.
      tools.discard(server);
      if (signal.aborted) throw new Stopped();
      const changed = error instanceof ConnectionChanged ? error : tools.connectionChanged(server);
      if (changed) return { content: `Error: ${changed.message}` };
      const message = (error as Error).message;
      return {
        content: /timed? ?out/i.test(message)
          ? `Error: the tool did not answer within ${Math.round(limitMs / 1000)} s and was stopped.`
          : `Error: the tool failed (${message}).`,
      };
    } finally {
      emitter.stepFinished(step);
    }
  }

  /**
   * Checks the reads of this turn that have not been checked yet for
   * instructions addressed to the assistant. Text already checked in this
   * turn takes that result; at most READ_CHECK_LIMIT different texts are
   * checked in a turn, the earliest first, as the card lists them, and reads
   * past that are marked as not checked. `all`, for injection_check all,
   * sends the checks one after another rather than together, counts the
   * limit over the whole turn rather than per card, and marks each result
   * to warn on the answer. A check cut off by `signal` marks
   * its reads as not checked, so none is left looking clean.
   */
  private async checkReads(
    emitter: Emitter | undefined,
    signal: AbortSignal,
    current: () => Conversation,
    save: (f: (c: Conversation) => void) => Promise<void>,
    all = false,
  ): Promise<void> {
    const injection = this.injection;
    if (!injection) return;
    const c = current();
    let start = c.messages.length;
    while (start > 0 && c.messages[start - 1]!.role !== 'user') start--;
    const writes = new Set(c.calls.flatMap((r) => [r.id, ...r.merged]));
    const turn = c.messages.slice(start).filter((m): m is ToolMessage => m.role === 'tool' && !m.notRun && !writes.has(m.toolCallId));
    // Texts this turn already has a result for, reused for the same text.
    // With all they count against the turn's limit; with cards each card's
    // check has the limit to itself, as before.
    const known = new Map<string, ReadCheck>();
    for (const message of turn) {
      if (message.check && !('failed' in message.check && message.check.failed === CHECK_SKIPPED) && !known.has(message.content)) known.set(message.content, message.check);
    }
    const counted = all ? known.size : 0;
    const mark = (check: ReadCheck): ReadCheck => (all ? { ...check, answer: true } : check);
    const pending = new Map<string, string[]>();
    const settled = new Map<string, ReadCheck>();
    for (const message of turn) {
      if (message.check) continue;
      const prior = known.get(message.content);
      if (prior) settled.set(message.id, mark(prior));
      else if (pending.has(message.content) || counted + pending.size < READ_CHECK_LIMIT) pending.set(message.content, [...(pending.get(message.content) ?? []), message.id]);
      else settled.set(message.id, mark({ failed: CHECK_SKIPPED }));
    }
    const record = (results: Map<string, ReadCheck>, onlyUnset = false) =>
      save((conversation) => {
        for (const message of conversation.messages) {
          const result = message.role === 'tool' ? results.get(message.id) : undefined;
          if (result && message.role === 'tool' && !(onlyUnset && message.check)) message.check = result;
        }
      });
    if (settled.size > 0) await record(settled);
    if (pending.size === 0) return;
    const step = `check:${randomId(6)}`;
    emitter?.stepStarted(step, 'Checking what was read');
    const checkOne = async ([text, ids]: [string, string[]]): Promise<void> => {
      const result = mark(await injection.check(text, signal));
      await record(new Map(ids.map((id) => [id, result])));
    };
    try {
      if (all) for (const entry of pending) await checkOne(entry);
      else await Promise.all([...pending].map(checkOne));
    } catch (error) {
      const cutOff = mark({ failed: CHECK_CUT_OFF });
      await record(new Map([...pending.values()].flat().map((id) => [id, cutOff])), true).catch(() => {});
      if (signal.aborted) throw new Stopped();
      throw error;
    } finally {
      emitter?.stepFinished(step);
    }
    if (signal.aborted) throw new Stopped();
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
      const found = tools.available ? tools.find(record.name) : undefined;
      let problem: string | undefined;
      if (!found) problem = 'the tool is no longer offered at this site';
      else if (!isWrite(found.tool, this.settings.tools.writes)) problem = 'the tool is no longer classed as a change';
      else if (tools.check(record.name, found.tool, record.arguments)) problem = 'its arguments no longer match the tool';
      else if (limits.write_seconds * 1000 > remaining()) problem = 'there is not enough time left in this turn';
      let child: ToolChild | undefined;
      if (!problem) {
        try {
          child = await tools.idle(found!.server);
        } catch (error) {
          problem = error instanceof ConnectionChanged ? `the user's ${this.settings.servers[found!.server]?.display ?? found!.server} connection changed during this answer` : 'the tool helper could not start';
        }
      }
      if (problem || !found || !child) {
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
      const sent = child.write(found.remote, record.arguments).then(
        (result) => ({ result }),
        (error: unknown) => ({ error: error as Error }),
      );
      const saved = sent.then((outcome) => this.saveWrite(id, callId, outcome)).finally(() => this.inflight.delete(key));
      this.inflight.set(key, saved);
      await this.checkpoint('sent');
      tools.release(found.server);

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
