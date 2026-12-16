// The run loop. A run is admitted (checked, locked, answers applied, message
// saved) before any byte is streamed, then executed: approved writes are
// checked, claimed and sent once, and the model is called until it answers,
// proposes writes that need approval, or reaches a limit.
import { homedir } from 'node:os';
import type { Interrupt } from '@ag-ui/core';
import type { Tool } from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import { isChartWorthy, parsePayload, type ChartPayload } from '@connectci/xdmod-charts';
import { userInfo } from 'node:os';
import {
  advance,
  newTurn,
  type AnswerModel,
  type AssistantMessage,
  type CallRecord,
  type CardFacts,
  type ConnectNeed,
  type FileFacts,
  type Conversation,
  type Message,
  type Pin,
  type RefusalReason,
  type ReplacedAnswer,
  CHECK_CUT_OFF,
  CHECK_SKIPPED_PREFIX,
  type ReadCheck,
  type SubmitCheck,
  type ToolCall,
  type ToolMessage,
  type UserMessage,
  titleFrom,
} from '../../shared/conversation.js';
import { NotConnected, ScopeMissing, TokenRefused, connectedFor, isBroken, type ConnectionKind, type Connections } from '../connect.js';
import type { ModelClient } from '../model/client.js';
import { ModelError } from '../model/client.js';
import { resolveAccess, type Access } from '../models/access.js';
import type { ModelCatalog } from '../models/catalog.js';
import { ModelPool, type Choice } from '../models/pool.js';
import type { ContextSettings, Settings, ToolServer } from '../settings.js';
import { randomId } from '../store/files.js';
import { NotFound, type Store } from '../store/conversations.js';
import { ChildBusy, type ToolChild, type ToolResult } from '../tools/child.js';
import { READ_FILE_LIMIT, boundRead, isDestructive, isWrite, listedAsWrite } from '../tools/classify.js';
import { displayName, plainName, setToolTitle, toolTitle } from '../tools/names.js';
import { ContextView, TOO_LONG, resultInfo, marked } from './context.js';
import type { Emitter } from './emitter.js';
import { NOTE_PREFIX, WAITING, aguiMessages, modelHistory } from './history.js';
import { keyMaterialPath } from '../../shared/secrets.js';
import { dropDiff, earlierWrites, fileFactsFrom, fileInfoFrom, jobFactsFrom, samePath, type FileInfo } from './facts.js';
import { countsLine, runCounts } from './counters.js';
import { fingerprint } from './fingerprint.js';

export { fingerprint };
import { InjectionCheck } from './injection.js';
import { linksOut } from './links.js';
import { outOfSight, readItems, settled, turnStart, unchecked, type ReadItem } from './reads.js';
import { currentContext, systemPrompt } from './prompt.js';
import { SUGGEST_CONNECT, suggestResult, suggestTool, suggestion, type Suggestable } from './suggest.js';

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

export const STEP_LIMIT = 'I stopped here because this turn reached its step limit. Ask me to continue if you want me to carry on.';

/** What the model is told in the one request it gets, with no tools, once a turn reaches its step limit. */
export const STEP_LIMIT_NOTE = 'This turn reached its step limit, so no tools are offered now. Answer the user from what has already been read, and say briefly what you could not check.';

/**
 * A line of tool-call markup that an endpoint's parser left in the text
 * instead of reading it as a call: one that starts, after at most three
 * spaces, with <tool_call>, or with <function= or <parameter= and a name.
 */
const CALL_LINE = /^ {0,3}(?:<tool_call>|<(?:function|parameter)=[\w.-]+)/mu;
/** Fenced code blocks and inline code spans, where markup is quoted rather than leaked. */
const CODE = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\S\n]*$|(?![\s\S]))|`+[^`\n]*`+/gmu;

/**
 * Whether a whole reply is malformed: outside code, a line of its text is
 * tool-call markup; or it has no tool call and its text is empty, as when
 * the model wrote only reasoning, is only punctuation, or carries on a
 * sentence from an ellipsis, as a reply begun mid-sentence does. A reply cut
 * off at the length limit is not, since it is handled as cut short.
 */
export function malformedReply(reply: { text: string; toolCalls: unknown[]; cutOff: boolean }): boolean {
  if (reply.cutOff) return false;
  if (CALL_LINE.test(reply.text.replace(CODE, ' '))) return true;
  if (reply.toolCalls.length > 0) return false;
  const text = reply.text.trim();
  return text === '' || /^(\.\.\.|…)\s*\p{Ll}/u.test(text) || /^[\p{P}\s]+$/u.test(text);
}

/**
 * A reply that is a tool call written as text: after a call marker some
 * templates use, or as a whole a JSON object naming a tool with its
 * arguments, bare or in one json fence. The final request at the step limit
 * offers no tools, so an endpoint may leave its own parser out and the call
 * arrives as the answer. A sentence that merely holds such an object is not.
 */
export function leakedToolCall(text: string): boolean {
  const t = text.trim();
  if (t.startsWith('[TOOL_CALLS]') || t.startsWith('<|python_tag|>')) return true;
  const fenced = /^```json[^\S\n]*\n([\s\S]*?)\n?```$/i.exec(t);
  try {
    const value: unknown = JSON.parse(fenced ? fenced[1]! : t);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const call = value as Record<string, unknown>;
    const isObject = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);
    return typeof call.name === 'string' && (isObject(call.parameters) || isObject(call.arguments));
  } catch {
    return false;
  }
}

export const MALFORMED = 'the model sent a malformed reply twice, with tool-call markup in its text, no text, or no whole sentence';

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
  /** The project the user chose for a new conversation, with a catalog of models. */
  project?: string;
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
  /** The conversation as stored before the user's answers were applied, for the run's counts. */
  before: Conversation;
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
const PROJECT = /^[a-z0-9-]{1,63}$/;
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
/** Tool calls run from one model response; the rest are answered as not run. */
const CALLS_PER_REPLY = 16;
const RATIOS_KEPT = 200;
/** Check requests for the turn's own reads: per turn with all, per card or answer otherwise. */
const READ_CHECK_LIMIT = 10;
/** Check requests for earlier reads the model still sees, for one card or answer, beyond the turn's own. */
const EARLIER_CHECK_LIMIT = 40;

/** How long a job's check with Slurm may take before its card is shown without one. */
const SUBMIT_CHECK_MS = 15_000;
/** Below this much of the turn left, a job is not checked at all. */
const MIN_CHECK_MS = 5_000;
/** How long gathering facts for a reply's cards may take in all before they are shown without the rest. */
const FACTS_MS = 5_000;
/** The most tool calls gathering facts makes for one reply. */
const MAX_FACT_CALLS = 8;
/** The most job submissions in one reply that are checked with Slurm; the rest show no check. */
const SUBMIT_CHECK_LIMIT = 3;
/** A check's text from Slurm is cut to this many characters, on one line. */
const SUBMIT_CHECK_CHARS = 300;

/** Text from Slurm for the card: on one line, cut short. */
function oneLine(text: string, max: number): string {
  const flat = [...text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()];
  return flat.length > max ? `${flat.slice(0, max).join('')}…` : flat.join('');
}

/**
 * What ood-api's check_submit_job said, for a job's card; undefined when
 * there is nothing to show, as for a cluster that is not Slurm. ood-api
 * 0.7.0 gives its failures as text only, so they are told apart by wording.
 */
/** Whether ood-api says checks on a cluster are off, after one made a real job. */
export function checksTurnedOff(result: { text: string; structured?: unknown }): boolean {
  const data = result.structured !== null && typeof result.structured === 'object' ? (result.structured as Record<string, unknown>) : {};
  return (data.slurm === 'error' && data.kind === 'turned_off') || result.text.startsWith('Checking jobs is turned off for cluster');
}

export function submitCheck(result: { isError: boolean; text: string; structured?: unknown }, checkedAt: string): SubmitCheck | undefined {
  const data = result.structured !== null && typeof result.structured === 'object' ? (result.structured as Record<string, unknown>) : {};
  if (!result.isError && data.slurm === 'accept') {
    const start = typeof data.start_time === 'string' && !Number.isNaN(Date.parse(data.start_time)) ? data.start_time : undefined;
    const partition = typeof data.partition === 'string' && data.partition !== '' ? oneLine(data.partition, 64) : undefined;
    return { status: 'accept', checkedAt, ...(start ? { startTime: start } : {}), ...(partition ? { partition } : {}) };
  }
  if (!result.isError && data.slurm === 'refuse' && typeof data.reason === 'string') {
    return { status: 'refuse', checkedAt, reason: oneLine(data.reason, SUBMIT_CHECK_CHARS) };
  }
  const kind = data.slurm === 'error' && typeof data.kind === 'string' ? data.kind : undefined;
  // Nothing to show where the cluster is not Slurm or the site has not turned the check on (ood-api 0.8.0's kinds).
  if (kind === 'not_supported' || kind === 'disabled' || result.text.startsWith('Checking a job before it is submitted needs Slurm')) return undefined;
  if (kind === 'submitted' || result.text.startsWith('Checking this job made a real one')) {
    const message = typeof data.message === 'string' && data.message !== '' ? data.message : result.text;
    return { status: 'submitted', checkedAt, message: oneLine(message, SUBMIT_CHECK_CHARS * 2) };
  }
  return { status: 'unknown', checkedAt };
}
/** Checks sent at once for a card. */
const CHECKS_IN_FLIGHT = 10;
/** The note on a read whose check was cut off, so it never looks clean. */
const CHECK_SKIPPED = `${CHECK_SKIPPED_PREFIX} ${READ_CHECK_LIMIT} reads of a turn are checked`;

/** The record with more servers added, each once; broken wins over suggested. */
function withNeeds(record: ConnectNeed[], adds: ConnectNeed[]): ConnectNeed[] {
  const out = record.map((entry) => ({ ...entry }));
  for (const add of adds) {
    const held = out.find((entry) => entry.server === add.server);
    if (!held) out.push({ ...add });
    else if (add.reason === 'broken') held.reason = 'broken';
  }
  return out;
}

/** The tool servers whose tools the current turn called, other than ood-api. */
function calledInTurn(c: Conversation): Set<string> {
  const servers = new Set<string>();
  for (const m of c.messages.slice(turnStart(c))) {
    if (m.role !== 'assistant') continue;
    for (const call of m.toolCalls ?? []) {
      const at = call.name.indexOf('__');
      if (!call.host && at > 0) servers.add(call.name.slice(0, at));
    }
  }
  return servers;
}

/** Whether the injection check found instructions in any read of the current turn. */
function instructionsInTurn(c: Conversation): boolean {
  const start = turnStart(c);
  return readItems(c).some((item) => item.calledAt >= start && settled(item.check, item.content) && item.check.instructions);
}

/** Whether anything the assistant wrote in this turn links outside the portal. */
function turnLinksOut(c: Conversation): boolean {
  return c.messages.slice(turnStart(c)).some((m) => m.role === 'assistant' && linksOut(m.content));
}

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
  /** Read in an earlier turn of the conversation. */
  earlier?: true;
  /** The text a change returned, not a read. */
  changeResult?: true;
}

/**
 * What the assistant saw before it proposed this call: the reads of the turn
 * that proposed it, from the user's last message to the proposal, and, when
 * reads are checked, earlier reads in the conversation that hold
 * instructions or could not be checked, since the model still has them.
 * A change's returned text counts as a read. The same read made more than
 * once is listed once, with the most serious result any of them had. Reads
 * with instructions come first, then reads not checked, then the rest, each
 * group earliest first, so a warning is never hidden past the limit, where
 * the rest are counted, not listed. `instructions` and `unchecked` cover
 * every read, listed or not.
 */
export function readsBefore(
  c: Conversation,
  record: CallRecord,
  checking = true,
): { reads: ReadBefore[]; more: number; instructions: boolean; unchecked: boolean } {
  const ids = new Set([record.id, ...record.merged]);
  let at = -1;
  c.messages.forEach((m, index) => {
    if (m.role === 'assistant' && m.toolCalls?.some((call) => ids.has(call.id))) at = index;
  });
  if (at < 0) return { reads: [], more: 0, instructions: false, unchecked: false };
  const start = turnStart(c, at);
  const rank = (read: ReadBefore): number => (read.instructions ? 0 : read.checkFailed ? 1 : 2);
  const merged = new Map<string, { read: ReadBefore; order: number }>();
  let order = 0;
  for (const item of readItems(c)) {
    if (item.changeResult ? item.index >= at : item.calledAt > at) continue;
    const earlier = item.calledAt < start;
    const check = item.check;
    const found = settled(check, item.content) && check.instructions;
    const quote = check && 'quote' in check ? check.quote : undefined;
    const notChecked = checking && unchecked(item);
    // What the model saw is known only for the current turn, so a card from an earlier turn skips nothing it saw then.
    if (earlier && !found && (!notChecked || (start === turnStart(c) && outOfSight(c, item)))) continue;
    const read: ReadBefore = {
      tool: item.tool,
      title: displayName(item.tool),
      arguments: item.arguments,
      ...(found ? { instructions: true as const, ...(quote ? { quote } : {}) } : {}),
      ...(!found && notChecked ? { checkFailed: true as const } : {}),
      ...(earlier ? { earlier: true as const } : {}),
      ...(item.changeResult ? { changeResult: true as const } : {}),
    };
    const before = merged.get(item.key);
    if (!before) {
      merged.set(item.key, { read, order: order++ });
      continue;
    }
    // The most serious result wins; the read is earlier only if every time it was made was.
    const kept = rank(read) < rank(before.read) ? read : before.read;
    const { earlier: _, ...rest } = kept;
    before.read = before.read.earlier && read.earlier ? { ...rest, earlier: true } : rest;
  }
  const reads = [...merged.values()].sort((a, b) => rank(a.read) - rank(b.read) || a.order - b.order).map(({ read }) => read);
  return {
    reads: reads.slice(0, CONTEXT_LIMIT),
    more: Math.max(0, reads.length - CONTEXT_LIMIT),
    instructions: reads.some((read) => read.instructions === true),
    unchecked: reads.some((read) => read.checkFailed === true),
  };
}

/** The AG-UI interrupt that shows a waiting call's card. */
export function interruptFor(c: Conversation, record: CallRecord, checking = true, home = homedir()): Interrupt {
  const print = fingerprint(record.name, record.arguments);
  const mayHaveRun = c.calls.some((r) => (r.state === 'claimed' || r.state === 'unknown') && fingerprint(r.name, r.arguments) === print);
  const declinedBefore = c.calls.some((r) => r.id !== record.id && r.state === 'declined' && fingerprint(r.name, r.arguments) === print);
  const { reads: after, more: afterMore, instructions, unchecked: notChecked } = readsBefore(c, record, checking);
  const name = displayName(record.name, record.title);
  const earlier = earlierWrites(c, record, home);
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
      ...(notChecked ? { unchecked: true } : {}),
      ...(record.check ? { check: record.check } : {}),
      ...(record.facts ? { facts: record.facts } : {}),
      ...(earlier.length > 0 ? { earlierWrites: earlier } : {}),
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
  // A project is a host label, so anything else is ignored rather than passed on.
  const project = isRecord(forwardedProps) && typeof forwardedProps.project === 'string' && PROJECT.test(forwardedProps.project) ? forwardedProps.project : undefined;
  return {
    threadId,
    runId,
    ...(message ? { message } : {}),
    resume: answers,
    ...(validTimeZone(timeZone) ? { timeZone } : {}),
    ...(regenerate ? { regenerate } : {}),
    ...(project !== undefined ? { project } : {}),
  };
}

const REPLACED_KEPT = 10;

/**
 * A try-again that ended with no answer at all, such as on a model error or
 * Stop, gives the question its earlier answer back, so the user is not left
 * with nothing and no way to try again.
 */
function restoreIfUnanswered(c: Conversation): void {
  const last = lastExchange(c);
  const earlier = restorable(c);
  if (!last || !earlier) return;
  c.replaced = c.replaced!.slice(0, -1);
  // Its Connect record comes back with it, beside anything the failed try found.
  const question = c.messages[last.question]!;
  if (earlier.connectNeeded && question.role === 'user') question.connectNeeded = withNeeds(question.connectNeeded ?? [], earlier.connectNeeded);
  // The earlier answer goes straight after its question; a note saying why this try used no model stays below it.
  const kept = new Set(last.answer);
  const rest = c.messages.filter((m) => !kept.has(m));
  c.messages = [...rest.slice(0, last.question + 1), ...earlier.messages, ...rest.slice(last.question + 1)];
}

/** The answer a try-again with no answer of its own would give back, if any. */
function restorable(c: Conversation): ReplacedAnswer | undefined {
  const last = lastExchange(c);
  const earlier = c.replaced?.at(-1);
  if (!last || last.answer.some(isAnswer) || earlier?.after !== c.messages[last.question]!.id) return undefined;
  return earlier;
}

/** Whether a message is part of an answer: it has text or a call that is not the agent's own. */
function isAnswer(m: Message): boolean {
  return m.role === 'assistant' && (m.content.trim() !== '' || (m.toolCalls ?? []).some((call) => !call.host));
}

/** The last question and everything answered since, if any, with any notes saying why a turn used no model. */
function lastExchange(c: Conversation): { question: number; answer: Message[]; refusals: Message[] } | undefined {
  const question = c.messages.map((m) => m.role).lastIndexOf('user');
  if (question < 0) return undefined;
  const after = c.messages.slice(question + 1);
  return { question, answer: after.filter((m) => m.role === 'assistant' || m.role === 'tool'), refusals: after.filter((m) => m.role === 'note' && m.refusal !== undefined) };
}

/**
 * Why the last answer cannot be tried again, or undefined if it can. An
 * answer that asked for a change is never tried again: the change was
 * offered once, and asking again could offer it twice.
 */
export function regenerateRefusal(c: Conversation): string | undefined {
  const last = lastExchange(c);
  // A question that used no model, such as one waiting for a project, can be asked again.
  if (!last || (!last.answer.some((m) => m.role === 'assistant') && last.refusals.length === 0)) return 'there is no answer to try again';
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
  connections: Pick<Connections, 'generation' | 'onChange' | 'reject'>;
  /** The connection a server's child is given a token from, if it has one. */
  of: (server: string) => { kind: ConnectionKind; display: string } | undefined;
  /** Whether the server's connection can still give it a token, as the page is told. */
  connected?: (server: string) => boolean;
  /** Told of each token a server refused in this run, so the question gets a Connect button. */
  refused?: (server: string) => void;
}

const TOOL_NAME = /^[A-Za-z0-9_-]+$/;
/** The most tools an extra server may offer in one run; the rest are left out. */
export const MAX_SERVER_TOOLS = 64;
/** The most JSON, in bytes, an extra server's offered tools may come to, so its listing cannot fill the model's window. */
export const MAX_SERVER_LISTING_BYTES = 64 * 1024;
/** The most of an extra server's own instructions, in bytes, given to the model; longer ones are left out whole. */
export const MAX_SERVER_INSTRUCTIONS_BYTES = 8 * 1024;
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
  /** Servers that need the user to connect their account, whose Connect the model should suggest: not connected when the run opened, or their token refused. */
  private readonly waitingForConnect = new Set<string>();
  /** Servers that refused the user's token in this turn; the rest of the turn gets the same answer without reaching them. */
  private readonly refusals = new Map<string, TokenRefused>();
  /** Servers whose missing scope has been logged in this run. */
  private readonly scopesLogged = new Set<string>();
  /** Servers whose refused token has been logged in this run. */
  private readonly refusalsLogged = new Set<string>();
  private unsubscribe?: () => void;
  /** The site's policies for assistants, read from ood-api when the run opens. */
  private context = '';
  /** Each extra server's own instructions, as it sent them when it connected, within MAX_SERVER_INSTRUCTIONS_BYTES. */
  private readonly instructionTexts = new Map<string, string>();

  constructor(
    private readonly start: StartServer,
    private readonly servers: string[],
    /** Given to each child, such as the user's TZ. */
    private readonly env: Record<string, string>,
    private readonly listTimeoutMs: number,
    private readonly connect?: RunConnections,
    /** tools.off: tools never offered, named as in tools.writes. */
    private readonly off: readonly string[] = [],
    /** Servers whose settings say instructions: false, whose own instructions are not read. */
    private readonly instructionsOff: readonly string[] = [],
  ) {
    for (const server of servers) {
      const connection = connect?.of(server);
      if (connection) this.generations.set(server, connect!.connections.generation(connection.kind));
    }
  }

  /** Whether a server was left out because it needs the user's account, which they had not connected. */
  needsConnect(server: string): boolean {
    return this.waitingForConnect.has(server);
  }

  /** Starts every server's child and lists its tools, all at once. */
  async open(): Promise<void> {
    // A disconnect or a new token stops the children given the old one at
    // once, and the rest of the turn does without that server.
    this.unsubscribe ??= this.connect?.connections.onChange((kind) => {
      for (const server of this.servers) {
        if (this.connect?.of(server)?.kind !== kind) continue;
        // A token marked refused leaves the generation as it is: the connection
        // has not changed, and the call the server refused says what to do.
        if (this.connect.connections.generation(kind) === this.generations.get(server)) continue;
        this.changed.add(server);
        this.discard(server);
      }
    });
    const listed = await Promise.allSettled(this.servers.map((server) => this.openOne(server)));
    // Offered in the order the servers are listed, ood-api first.
    listed.forEach((result, index) => {
      const server = this.servers[index]!;
      if (result.status === 'rejected') {
        // Not connected yet, or a token the server refused, is the user's to fix, on the page, not a fault to log.
        if (result.reason instanceof NotConnected) this.waitingForConnect.add(server);
        else if (this.refusal(server, result.reason) === undefined) process.stderr.write(`ood-agent: tool server ${server === '' ? 'ood-api' : server} could not start (${(result.reason as Error).message})\n`);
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
        // tools.off suggest_connect matches only that full name, never an extra server's tool of that name.
        if (name === SUGGEST_CONNECT ? this.off.includes(name) : listedAsWrite(name, this.off.filter((entry) => entry !== SUGGEST_CONNECT))) continue;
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
        if (server !== '') setToolTitle(name, tool.title ?? tool.annotations?.title);
        const entry = { server, tool: { ...tool, name }, remote: tool.name };
        this.offered.set(name, entry);
        this.tools.push(entry.tool);
      }
      // A server none of whose tools could be offered is of no use this turn.
      if (!this.up.has(server)) {
        this.instructionTexts.delete(server);
        this.discard(server);
      }
    });
  }

  private async openOne(server: string): Promise<Tool[]> {
    const child = await this.startChecked(server);
    this.children.set(server, child);
    const tools = await child.listTools(this.listTimeoutMs);
    if (server === '' && child.offersResources) this.context = await this.readSiteContext(child);
    if (server !== '' && !this.instructionsOff.includes(server)) {
      const instructions = child.instructions();
      if (instructions !== undefined && Buffer.byteLength(instructions) > MAX_SERVER_INSTRUCTIONS_BYTES) {
        process.stderr.write(`ood-agent: ${server} instructions left out: more than ${MAX_SERVER_INSTRUCTIONS_BYTES} bytes\n`);
      } else if (instructions !== undefined) this.instructionTexts.set(server, instructions);
    }
    return tools;
  }

  /** An extra server's own instructions, when this run offers its tools and it sent some within the limit. */
  instructions(server: string): string | undefined {
    return this.up.has(server) ? this.instructionTexts.get(server) : undefined;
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
    const refused = this.refusals.get(server);
    if (refused) throw refused;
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
   * For a server's refusal, does what it calls for and returns the message
   * the call answers with; undefined for any other error. A refused token is
   * marked rejected, if it is still the one held, this run's child for the
   * server is stopped, and the rest of the turn gets the same answer. A
   * missing scope changes nothing but the call; it is logged once a run for
   * the site's admin.
   */
  refusal(server: string, error: unknown): string | undefined {
    if (error instanceof ScopeMissing) {
      if (!this.scopesLogged.has(server)) {
        this.scopesLogged.add(server);
        // The scope is the server's text, so it is kept to one plain short line.
        const scope = error.scope?.replace(/[^\x21-\x7e]+/g, ' ').trim().slice(0, 200);
        process.stderr.write(scope ? `ood-agent: ${server} needs scope ${scope}\n` : `ood-agent: ${server} refused a call for a missing scope\n`);
      }
      return error.message;
    }
    if (!(error instanceof TokenRefused)) return undefined;
    if (!this.refusalsLogged.has(server)) {
      this.refusalsLogged.add(server);
      process.stderr.write(`ood-agent: ${server} refused the user's token${error.detail ? `: ${error.detail}` : ''}\n`);
    }
    const connection = this.connect?.of(server);
    // False for a token already marked, replaced since, or simply run out, which is left as it is.
    const marked = connection ? this.connect!.connections.reject(connection.kind, error.secret, Date.now()) : false;
    this.refusals.set(server, error);
    if (connection) this.connect!.refused?.(server);
    this.discard(server);
    // The user had connected, so Connect is suggested again whatever `required` says.
    // Additions after open() don't change this run's prompt; they are kept so the set stays true to the server's state.
    if (connection && (marked || this.connect!.connected?.(server) === false)) this.waitingForConnect.add(server);
    return error.message;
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

/** The site's catalog of models, the process's pool of them, and the user's current groups, read on every turn. */
export interface RunnerModels {
  pool: ModelPool;
  catalog: ModelCatalog;
  groups: () => Promise<string[]>;
  /** The groups the process started with; with the live ones they decide restricted rules. Unset, there are none. */
  processGroups?: () => Promise<string[]>;
}

/** The user's live groups and the models they may use now. Throws GroupsUnavailable when either list cannot be read. */
export async function accessFor(models: RunnerModels): Promise<{ groups: string[]; access: Access }> {
  const [groups, fixed] = await Promise.all([models.groups(), models.processGroups ? models.processGroups() : Promise.resolve([])]);
  return { groups, access: resolveAccess(models.catalog, groups, fixed) };
}

export type RunnerOptions = RunnerCommon &
  (
    | {
        model: Pick<ModelClient, 'reply'>;
        /** The injection check's own endpoint, when the site gives it one; the chat model's otherwise. */
        checkModel?: Pick<ModelClient, 'reply'>;
      }
    | { models: RunnerModels }
  );

export interface RunnerCommon {
  settings: Settings;
  store: Store;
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
  /**
   * The process's own state, shared by the runners of every profile, so a
   * write still running is seen whichever profile the user is in.
   */
  shared?: RunnerShared;
}

export interface RunnerShared {
  ratios: Map<string, number>;
  inflight: Map<string, Promise<void>>;
  /**
   * Clusters whose jobs are no longer checked with Slurm for as long as this
   * per-user server runs: a check there made a real job, ood-api said checks
   * are off, or one did not answer in time and so may have made one that was
   * never cancelled. ood-api's own switch lasts only one helper, and each run
   * starts its own.
   */
  checksOff: Set<string>;
}

export function newRunnerShared(): RunnerShared {
  return { ratios: new Map(), inflight: new Map(), checksOff: new Set() };
}

/** What the user is told when their groups could not be read, so no model was chosen. */
export const GROUPS_UNAVAILABLE = 'Your groups could not be checked, so no model was used. Try again in a moment.';

/** What the user is told when the model a turn moved to cannot hold even the site's prompt. */
export const FALLBACK_TOO_SMALL = 'The fallback model is too small for this conversation. Start a new conversation.';

const CLASS_RANK: Record<Pin['class'], number> = { general: 0, restricted: 1 };

/** The model a turn uses, and what goes with it: the check, the context sizes and the record on each answer. */
interface TurnModel {
  client: Pick<ModelClient, 'reply'>;
  injection: InjectionCheck | undefined;
  context: ContextSettings;
  /** The key of the conversation's estimate correction, which is the model's own. */
  ratioKey: string;
  /** With a catalog: what was chosen, recorded on each answer. */
  choice?: Choice;
  record?: AnswerModel;
}

/**
 * The pin to store after a selection: the new one when there was none, its class rose, or the conversation moved
 * because access to the pinned entry changed. A move because the entry is down keeps the old pin, so the
 * conversation returns when the entry recovers.
 */
function pinAfter(stored: Pin | undefined, chosen: Pin, movedWhy?: 'unavailable' | 'access'): Pin | undefined {
  const valid = stored !== undefined && typeof stored.entry === 'string' && Object.hasOwn(CLASS_RANK, stored.class);
  return !valid || CLASS_RANK[chosen.class] > CLASS_RANK[stored.class] || movedWhy === 'access' ? chosen : undefined;
}

/** The account name for the log; never conversation text. */
function userName(): string {
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
}

export class Runner {
  private readonly settings: Settings;
  private readonly store: Store;
  /** One model and its check for every conversation, or a catalog chosen from on every turn. */
  private readonly source: { kind: 'single'; client: Pick<ModelClient, 'reply'>; injection: InjectionCheck | undefined } | ({ kind: 'catalog' } & RunnerModels);
  private readonly startServer: StartServer;
  private readonly servers: string[];
  private readonly connections: Connections;
  private readonly now: () => number;
  private readonly checkpoint: (point: string) => Promise<void> | void;
  /** Whether reads are checked for instructions, whichever model checks them. */
  private readonly checking: boolean;
  private readonly checksOff: Set<string>;
  /**
   * Each conversation's estimate correction, kept from turn to turn while
   * the process runs. The oldest are dropped past RATIOS_KEPT.
   */
  private readonly ratios: Map<string, number>;
  /** Writes still running in this process, by conversation and call id. */
  private readonly inflight: Map<string, Promise<void>>;

  constructor(options: RunnerOptions) {
    this.settings = options.settings;
    this.store = options.store;
    this.checking = this.settings.approvals.injection_check !== 'off';
    this.source =
      'models' in options
        ? { kind: 'catalog', ...options.models }
        : {
            kind: 'single',
            client: options.model,
            injection: this.checking ? new InjectionCheck(options.checkModel ?? options.model, this.settings.approvals.injection_model) : undefined,
          };
    this.startServer = options.startServer;
    this.servers = options.servers;
    this.connections = options.connections;
    this.now = options.now ?? Date.now;
    this.checkpoint = options.checkpoint ?? (() => {});
    const shared = options.shared ?? newRunnerShared();
    this.ratios = shared.ratios;
    this.inflight = shared.inflight;
    this.checksOff = shared.checksOff;
  }

  /** The turn's model from what the pool chose. */
  private turnModel(id: string, choice: Choice): TurnModel {
    const { entry, project, moved } = choice;
    return {
      client: choice.client,
      injection: this.checking ? new InjectionCheck(choice.check.client, choice.check.name) : undefined,
      context: entry.context,
      ratioKey: `${id}:${entry.id}:${project ?? ''}`,
      choice,
      record: {
        entry: entry.id,
        host: choice.host,
        ...(project !== undefined ? { project } : {}),
        ...(moved ? { moved_from: moved.from, moved_why: moved.why } : {}),
      },
    };
  }

  /** The user's groups and the models they may use now; undefined when the groups could not be read. */
  private async access(models: RunnerModels): Promise<{ groups: string[]; access: Access } | undefined> {
    try {
      return await accessFor(models);
    } catch (error) {
      // The detail may name the system's own words; it is for the log only.
      process.stderr.write(`ood-agent: ${(error as Error).message}\n`);
      return undefined;
    }
  }

  /** Tells the user why the turn used no model, saved as a note so it is never taken for an answer or shown to the model. */
  private async refuse(emitter: Emitter, reason: RefusalReason, message: string, save: (f: (c: Conversation) => void) => Promise<void>): Promise<void> {
    process.stderr.write(`ood-agent: no model for user=${userName()} reason=${reason}\n`);
    const messageId = randomId();
    emitter.text(message, messageId);
    emitter.endText();
    await save((c) => {
      c.messages.push({ id: messageId, role: 'note', content: message, refusal: reason, createdAt: iso(this.now()) });
    });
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

  /**
   * Records a write's outcome and tells the model. `returned` is the text
   * the tool gave back: it reaches the model between the data markers, as a
   * read does, and is checked as a read is.
   */
  private finish(conversation: Conversation, record: CallRecord, state: CallRecord['state'], outcome: string, tell = true, returned?: string): void {
    advance(record, state);
    dropDiff(record);
    record.outcome = outcome;
    record.finishedAt = iso(this.now());
    if (returned !== undefined) {
      // The text goes in the change's own tool message, which the model sees
      // as a tool's output, between the data markers, as it does a read; the
      // note only says how the change ended.
      const own = conversation.messages.find((m) => m.role === 'tool' && m.toolCallId === record.id);
      if (own?.role === 'tool') {
        own.content = returned;
        own.returned = true;
        const last = conversation.messages.at(-1);
        if (last) own.returnedAfter = last.id;
        delete own.check;
        delete own.setAside;
      }
      // Calls merged into this one were the same change; their messages say where its result is.
      for (const m of conversation.messages) {
        if (m.role === 'tool' && record.merged.includes(m.toolCallId) && m.content === WAITING) m.content = 'The same change as another call, which has its result.';
      }
    }
    if (tell) this.note(conversation, `${plainName(record.name)} ${JSON.stringify(record.arguments)}: ${outcome}`);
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
            // Slurm's reason for refusing goes in the call's own tool message, so the model can
            // propose a job Slurm would take. It is Slurm's text, which can echo the job script, so
            // it is marked as data from the check as a read's result is. Not a change's result: nothing ran.
            if (record.check?.status === 'refuse') {
              const own = c.messages.find((m) => m.role === 'tool' && m.toolCallId === record.id);
              if (own?.role === 'tool') own.content = `The user declined. Slurm would have refused this job, and said:\n${marked('check_submit_job', record.id, record.check.reason)}`;
            }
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
          const replaced = new Set([...last.answer, ...last.refusals]);
          const question = c.messages[last.question]!;
          const held = question.role === 'user' ? question.connectNeeded : undefined;
          // Kept for the record and the export; the last few are enough. Why a turn used no model is not an answer to keep.
          if (last.answer.length > 0) {
            c.replaced = [...(c.replaced ?? []), { after: question.id, at: iso(this.now()), messages: last.answer, ...(held ? { connectNeeded: held } : {}) }].slice(-REPLACED_KEPT);
          }
          c.messages = c.messages.filter((m) => !replaced.has(m));
          // The question's Connect buttons are worked out again with its new answer; the old ones return with the old answer.
          if (question.role === 'user') delete question.connectNeeded;
          // A fresh turn, but the changes the user declined in it stay declined.
          c.turn = { ...newTurn(), declined: c.turn.declined, connectedAtStart: this.connectedNow() };
          fresh = true;
        }
        const message = input.message;
        if (message && !c.messages.some((m) => m.id === message.id)) {
          c.messages.push({ id: message.id, role: 'user', content: message.content, createdAt: iso(this.now()) });
          c.turn = { ...newTurn(), connectedAtStart: this.connectedNow() };
          if (c.title === 'New conversation' && !c.renamed) c.title = titleFrom(message.content);
          fresh = true;
        }
        return structuredClone(c);
      });
      return { input, conversation, answers, before, hasWork: fresh, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** The sign-in servers connected now. */
  private connectedNow(): string[] {
    return this.servers.filter((name) => {
      const server = this.settings.servers[name];
      return server?.connect !== undefined && connectedFor(server, this.connections, name);
    });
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
        const found = this.settings.servers[server];
        return found?.connect ? { kind: server, display: found.display } : undefined;
      },
      connected: (server) => {
        const found = this.settings.servers[server];
        return found !== undefined && connectedFor(found, this.connections, server);
      },
      // Only a url server that signs in with OAuth is refused this way, and only its sign-in can break.
      refused: (server) => {
        if (this.settings.servers[server]?.connect?.oauth) void need([{ server, reason: 'broken' }]);
      },
    }, this.settings.tools.off, Object.keys(this.settings.servers).filter((name) => this.settings.servers[name]!.instructions === false));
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
    // The question this turn answers, whose record of servers to connect each run of the turn adds to.
    const questionId = start.messages.filter((m) => m.role === 'user').at(-1)?.id;
    let recording: Promise<void> = Promise.resolve();
    /** Adds to the question's record as soon as a server is found, so a crash keeps it. Never throws. */
    const need = (adds: ConnectNeed[]): Promise<void> => {
      if (questionId === undefined || adds.length === 0) return recording;
      recording = recording
        .then(() =>
          save((c) => {
            const question = c.messages.find((m) => m.id === questionId);
            if (question?.role === 'user') question.connectNeeded = withNeeds(question.connectNeeded ?? [], adds);
          }),
        )
        .catch((error: unknown) => {
          if (!(error instanceof NotFound)) process.stderr.write(`ood-agent: could not save the servers to connect (${(error as Error).message})\n`);
        });
      return recording;
    };
    let connectsSent = false;
    /**
     * Settles the question's record and sends it to the page, before the run
     * ends however it ends; at most once a run, and it never throws. A server
     * connected when the turn began, whose tools the turn called, and broken
     * now is added. A try-again with no answer takes back the earlier
     * answer's record, as restoreIfUnanswered will take back the answer.
     * Suggestions go in a turn whose reads held instructions, and so does
     * any server connected by now. A record emptied here is sent empty, so
     * the page drops its buttons.
     */
    const sendConnects = async (): Promise<void> => {
      if (connectsSent || questionId === undefined) return;
      connectsSent = true;
      try {
        await recording;
        const called = calledInTurn(conversation);
        const brokenNow = (conversation.turn.connectedAtStart ?? []).filter((name) => called.has(name) && this.brokenNow(name));
        const held = conversation.messages.find((m) => m.id === questionId);
        const earlier = input.regenerate ? restorable(conversation)?.connectNeeded : undefined;
        if (held?.role !== 'user' || (held.connectNeeded === undefined && brokenNow.length === 0 && earlier === undefined)) return;
        const settled = await save((c) => {
          const question = c.messages.find((m) => m.id === questionId);
          if (question?.role !== 'user') return undefined;
          const existed = question.connectNeeded !== undefined;
          let found = question.connectNeeded ?? [];
          const back = input.regenerate ? restorable(c) : undefined;
          if (back?.connectNeeded) {
            found = withNeeds(found, back.connectNeeded);
            // Taken here, filtered as the rest is, so restoreIfUnanswered has nothing left to add.
            delete back.connectNeeded;
          }
          const flagged = instructionsInTurn(c);
          const kept = withNeeds(found, brokenNow.map((server) => ({ server, reason: 'broken' as const }))).filter((entry) => {
            const server = this.settings.servers[entry.server];
            return server?.connect !== undefined && !connectedFor(server, this.connections, entry.server) && !(flagged && entry.reason === 'suggested');
          });
          if (kept.length > 0) question.connectNeeded = kept;
          else delete question.connectNeeded;
          return { kept, existed };
        });
        if (settled && (settled.kept.length > 0 || settled.existed)) emitter.connectNeeded(questionId, settled.kept);
      } catch (error) {
        if (!(error instanceof NotFound)) process.stderr.write(`ood-agent: could not settle the servers to connect (${(error as Error).message})\n`);
      }
    };
    // With injection_check all, each step's reads are checked for
    // instructions while the model goes on, whether or not a change
    // follows, so an answer shaped by them can say so. The checks run one at
    // a time, so a turn holds at most one check and one chat request on the
    // endpoints at once, and a read is checked once. They stop with the run,
    // and a read whose check did not finish is marked so.
    const checkAll = this.checking && this.settings.approvals.injection_check === 'all';
    // The turn's model, chosen just before its first request.
    let using: TurnModel | undefined;
    const checkStop = new AbortController();
    const stopChecks = (): void => checkStop.abort();
    signal.addEventListener('abort', stopChecks, { once: true });
    let checking: Promise<void> = Promise.resolve();
    let checksRunning = 0;
    const checkInBackground = (): void => {
      checksRunning++;
      // A check goes to the check of the model that read it, even if the turn moves on to another.
      const injection = using?.injection;
      checking = checking
        .then(() => this.checkReads(injection, undefined, checkStop.signal, () => conversation, save, 'step'))
        .catch((error: unknown) => {
          if (!checkStop.signal.aborted) process.stderr.write(`ood-agent: checking a read failed (${(error as Error).message})\n`);
        })
        .finally(() => checksRunning--);
    };
    // Before each model request, with all, the turn waits a while for its checks, so the model is told of a flagged read.
    let checkWaitMs = 0;
    const waitForChecks = async (): Promise<void> => {
      const cap = Math.min(this.settings.approvals.injection_wait_seconds * 1000, Math.max(0, remaining()));
      if (!checkAll || checksRunning === 0 || cap <= 0) return;
      const began = Date.now();
      const step = `check:${randomId(6)}`;
      emitter.stepStarted(step, 'Checking what was read');
      try {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, cap);
          // A stop ends the wait at once.
          signal.addEventListener('abort', done, { once: true });
          void checking.then(done);
        });
      } finally {
        emitter.stepFinished(step);
      }
      checkWaitMs += Date.now() - began;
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
          const start = turnStart(c);
          const open = new Set(readItems(c).filter((item) => item.calledAt >= start && !item.check).map((item) => item.messageId));
          for (const m of c.messages) if (m.role === 'tool' && open.has(m.id)) m.check = cutOff;
        })
        .catch(() => {});
    };

    emitter.started();
    emitter.snapshot(aguiMessages(conversation));
    try {
      if (!admitted.hasWork) {
        await sendConnects();
        emitter.finished({ type: 'success' }, { answers: admitted.answers });
        return;
      }
      // Taken as the run starts, so a server connected during it is still one the model may suggest.
      const suggestable = this.suggestable(conversation);
      const host = suggestTool(suggestable);
      await tools.open();
      for (const entry of this.settings.tools.writes) {
        // An entry for a tool or server this run leaves out on purpose is no mistake.
        const removed = listedAsWrite(entry, this.settings.tools.off) || (entry.includes('__') && !Object.hasOwn(this.settings.servers, entry.slice(0, entry.indexOf('__'))));
        if (!removed && !tools.tools.some((tool) => listedAsWrite(tool.name, [entry]))) process.stderr.write(`ood-agent: tools.writes entry ${entry} matches no tool offered in this run\n`);
      }
      for (const entry of this.settings.tools.reads) {
        const removed = listedAsWrite(entry, this.settings.tools.off) || (entry.includes('__') && !Object.hasOwn(this.settings.servers, entry.slice(0, entry.indexOf('__'))));
        if (!removed && !tools.tools.some((tool) => tool.name === entry)) process.stderr.write(`ood-agent: tools.reads entry ${entry} matches no tool offered in this run\n`);
      }
      const offered = tools.availableServers().filter((name) => name !== '');
      const prompt = systemPrompt(
        this.settings,
        {
          available: tools.available,
          siteContext: tools.siteContext,
          servers: offered.map((name) => {
            const instructions = tools.instructions(name);
            return {
              name,
              display: this.settings.servers[name]!.display,
              ...(this.settings.servers[name]!.charts ? { charts: true } : {}),
              ...(instructions ? { instructions } : {}),
              ...(this.settings.servers[name]!.prompt ? { prompt: this.settings.servers[name]!.prompt } : {}),
              ...(this.settings.servers[name]!.connect ? { connected: connectedFor(this.settings.servers[name]!, this.connections, name) } : {}),
              ...(suggestable.some((s) => s.name === name) ? { suggest: true } : {}),
            };
          }),
          unavailable: tools
            .unavailableServers()
            .filter((name) => name !== '')
            .map((name) => ({
              name,
              display: this.settings.servers[name]!.display,
              ...(suggestable.some((s) => s.name === name) ? { suggest: true } : {}),
              // A server that cannot run without a token is not started without one.
              ...(tools.needsConnect(name) ? { needsConnect: true } : {}),
            })),
        },
        currentContext(new Date(this.now()), input.timeZone),
      );
      const ended = await this.sendApproved(id, tools, emitter, signal, remaining, () => conversation, (c) => (conversation = c));
      if (ended === 'detached') {
        await this.say(emitter, 'The change is taking longer than expected. It is still running, and its outcome will be reported here.', save);
        await sendConnects();
        emitter.finished(await save((c) => this.raise(c)));
        return;
      }
      stopIfAsked();

      // With a catalog, the model is chosen now, after any approved change has run, so a refusal never strands one.
      const source = this.source;
      const models = source.kind === 'catalog' ? source : undefined;
      let found: { groups: string[]; access: Access } | undefined;
      if (source.kind === 'single') {
        using = { client: source.client, injection: source.injection, context: this.settings.context, ratioKey: id };
      } else {
        found = await this.access(source);
        const selection = found
          ? source.pool.select({ ...found, pin: conversation.model, ...(input.project !== undefined ? { project: input.project } : {}), timeoutMs: limits.model_seconds * 1000, checking: this.checking })
          : ({ ok: false, reason: 'groups', message: GROUPS_UNAVAILABLE } as const);
        if (!selection.ok) {
          await this.refuse(emitter, selection.reason, selection.message, save);
          await sendConnects();
          emitter.finished(await save((c) => this.raise(c)), { answers: admitted.answers });
          return;
        }
        const pin = pinAfter(conversation.model, selection.pin, selection.choice.moved?.why);
        if (pin) await save((c) => (c.model = pin));
        using = this.turnModel(id, selection.choice);
      }
      let turn = using;
      // A turn moves to another model at most once, when its own fails before answering.
      let movedInTurn = false;
      let context = new ContextView(turn.context, this.ratios.get(turn.ratioKey));
      // Whether the turn's answer stopped at the length limit, which the page announces.
      let endedCutShort = false;
      /**
       * Waits for the checks so far, showing a step if one is still going,
       * then checks anything left. With all, the wait ends with the turn's
       * time; what was not checked by then is marked so.
       */
      const checked = async (mode: 'card' | 'step'): Promise<void> => {
        if (!checkAll) {
          await this.checkReads(turn.injection, emitter, signal, () => conversation, save, 'card', remaining);
          stopIfAsked();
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
          await this.checkReads(turn.injection, emitter, checkStop.signal, () => conversation, save, mode).catch((error: unknown) => {
            if (!checkStop.signal.aborted) throw error;
          });
        } finally {
          clearTimeout(timer);
        }
        stopIfAsked();
      };
      /**
       * Keeps what a request that was answered tells: the prompt's size, and
       * what the model saw. A result set aside now, and not seen earlier in
       * the turn, is one a card need not check.
       */
      const observed = async (promptTokens: number | undefined, setAside: Set<string>): Promise<void> => {
        context.observe(promptTokens);
        this.remember(turn.ratioKey, context.correction);
        const seen = new Set(conversation.turn.seen ?? []);
        const shown = conversation.messages.filter((m) => m.role === 'tool' && !setAside.has(m.toolCallId)).map((m) => (m as ToolMessage).toolCallId);
        const changed =
          shown.some((id) => !seen.has(id)) || conversation.messages.some((m) => m.role === 'tool' && (m.setAside === true) !== setAside.has(m.toolCallId));
        if (changed) {
          await save((c) => {
            for (const m of c.messages) {
              if (m.role !== 'tool') continue;
              if (setAside.has(m.toolCallId)) m.setAside = true;
              else delete m.setAside;
            }
            c.turn.seen = [...new Set([...(c.turn.seen ?? []), ...shown])];
          });
        }
      };
      /**
       * At the step limit the model gets one more request, with no tools, so
       * it answers from what it has read. False, with nothing kept, when that
       * request fails, is cut off, calls a tool anyway (or writes the call as text)
       * or says nothing whole;
       * the turn then ends with the step-limit notice.
       */
      const finalAnswer = async (): Promise<boolean> => {
        const view = context.build([...modelHistory(conversation, prompt, checkAll), { role: 'user', content: `${NOTE_PREFIX} ${STEP_LIMIT_NOTE}` }], resultInfo(conversation), []);
        if (!view.ok) return false;
        const messageId = randomId();
        let streamed = '';
        let reply: Awaited<ReturnType<ModelClient['reply']>> | undefined;
        try {
          reply = await turn.client.reply(view.messages, [], signal, (piece) => {
            streamed += piece;
            emitter.text(piece, messageId);
          });
        } catch (error) {
          // A stop ends the turn as it would on any step, keeping what was shown.
          if (signal.aborted) {
            if (streamed.trim() !== '') {
              const incomplete = signal.reason === SHUTDOWN ? 'interrupted' : 'stopped';
              const record = turn.record;
              await save((c) => {
                c.messages.push({ id: messageId, role: 'assistant', content: streamed, incomplete, ...(record ? { model: record } : {}), createdAt: iso(this.now()) });
                c.turn.steps += 1;
              }).catch(() => {});
            }
            throw error;
          }
          process.stderr.write(`ood-agent: the answer at the step limit failed (${(error as Error).message})\n`);
        }
        if (!reply || reply.cutOff || reply.toolCalls.length > 0 || malformedReply(reply) || leakedToolCall(reply.text)) {
          // What was streamed is dropped from the page with the conversation sent again.
          emitter.endText();
          if (streamed !== '') emitter.snapshot(aguiMessages(conversation));
          return false;
        }
        await observed(reply.promptTokens, view.setAside);
        emitter.endText();
        const record = turn.record;
        const text = reply.text;
        await save((c) => {
          c.messages.push({ id: messageId, role: 'assistant', content: text, ...(record ? { model: record } : {}), createdAt: iso(this.now()) });
          c.turn.steps += 1;
        });
        if (record?.moved_from) emitter.answerModel(messageId, record);
        return true;
      };
      for (;;) {
        stopIfAsked();
        await waitForChecks();
        stopIfAsked();
        if (conversation.turn.steps >= limits.steps_per_turn) {
          if (remaining() <= 0 || !(await finalAnswer())) await this.say(emitter, STEP_LIMIT, save);
          break;
        }
        if (remaining() <= 0) {
          await this.say(emitter, 'I stopped here because this turn reached its time limit.', save);
          break;
        }

        let messageId = randomId();
        // suggest_connect is offered even when no tool server is up, since connecting may be what brings one up.
        // A server's tool of that exact name is left out beside it, so no two tools share a name.
        const serverTools = tools.available ? tools.tools.filter((t) => !host || t.name !== SUGGEST_CONNECT) : [];
        const modelTools = [
          ...serverTools.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.inputSchema as Record<string, unknown> })),
          ...(host ? [host] : []),
        ];
        const build = () => context.build(modelHistory(conversation, prompt, checkAll), resultInfo(conversation), modelTools);
        let view = build();
        let streamed = '';
        let reply: Awaited<ReturnType<ModelClient['reply']>> | undefined;
        let refusal: ModelError | undefined;
        let malformed = false;
        while (view.ok && !reply) {
          try {
            reply = await turn.client.reply(view.messages, modelTools, signal, (piece) => {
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
            // An endpoint out of service before it wrote anything: the next model the user may use takes the step,
            // if there is time for a whole request to it.
            if (
              models && found && turn.choice && !movedInTurn && streamed === '' &&
              error instanceof ModelError && ModelPool.failsOver(error) && remaining() > limits.model_seconds * 1000
            ) {
              movedInTurn = true;
              const next = await this.failOver(models, found, turn.choice, conversation, input, error, save);
              if (next) {
                turn = using = this.turnModel(id, next);
                context = new ContextView(turn.context, this.ratios.get(turn.ratioKey));
                view = build();
                refusal = undefined;
                continue;
              }
            }
            // What the user already saw is kept, marked as cut short.
            if (streamed.trim() !== '') {
              const incomplete = signal.aborted && signal.reason === SHUTDOWN ? 'interrupted' : signal.aborted || (error instanceof ModelError && error.kind === 'stopped') ? 'stopped' : 'failed';
              const record = turn.record;
              await save((c) => {
                c.messages.push({ id: messageId, role: 'assistant', content: streamed, incomplete, ...(record ? { model: record } : {}), createdAt: iso(this.now()) });
                c.turn.steps += 1;
              }).catch(() => {});
            }
            throw error;
          }
          // A malformed reply is asked for again once, and the turn fails if
          // the second is malformed too. Neither is kept, and the page is
          // sent the conversation again so it drops what was streamed.
          if (malformedReply(reply)) {
            process.stderr.write(`ood-agent: the model sent a malformed reply${malformed ? ' again; the turn ends' : ', so it is asked again'}\n`);
            emitter.endText();
            emitter.snapshot(aguiMessages(conversation));
            if (malformed) throw new ModelError('failed', MALFORMED);
            malformed = true;
            reply = undefined;
            streamed = '';
            messageId = randomId();
          }
        }
        if (!view.ok || !reply) {
          const tooSmall = !view.ok && view.cause === 'prompt';
          if (tooSmall) {
            const room = turn.choice ? `models.${turn.choice.entry.id}.window_tokens minus its reply tokens` : 'context.window_tokens minus context.reply_tokens';
            process.stderr.write(`ood-agent: the system prompt and tools come to about ${view.tokens} tokens, more than ${room} allows\n`);
          }
          if (refusal) process.stderr.write(`ood-agent: the model refused a request as too long (${refusal.detail ?? refusal.message})\n`);
          // The site's prompt fitted the model the turn started on, so only the move made it too large.
          await this.say(emitter, view.ok ? TOO_LONG : tooSmall && movedInTurn ? FALLBACK_TOO_SMALL : view.reason, save);
          break;
        }
        await observed(reply.promptTokens, view.setAside);
        // A model may call suggest_connect from earlier in the conversation when it is no longer offered,
        // unless the site turned it off or a tool server has a tool of that name.
        const isHost = (name: string): boolean =>
          name === SUGGEST_CONNECT && (host !== undefined || (!this.settings.tools.off.includes(SUGGEST_CONNECT) && !(tools.available && tools.find(name))));
        const calls: ToolCall[] = reply.toolCalls.map((c) => ({ id: newCallId(), name: c.name, arguments: c.arguments, ...(isHost(c.name) ? { host: true as const } : {}) }));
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
          ...(turn.record ? { model: turn.record } : {}),
          createdAt: iso(this.now()),
        };
        await save((c) => {
          c.messages.push(assistant);
          c.turn.steps += 1;
        });
        if (assistant.model?.moved_from) emitter.answerModel(messageId, assistant.model);
        endedCutShort = cutShort;
        for (const call of calls) if (!call.host) emitter.toolCall(call.id, call.name, call.arguments, messageId);
        if (calls.length > 0) await this.checkpoint('calls-saved');
        if (calls.length === 0) break;

        // Sort the calls: problems go straight back to the model, reads run, writes wait.
        const reads: { call: ToolCall; server: string; remote: string; args: Record<string, unknown> }[] = [];
        const writes: { call: ToolCall; tool: Tool; args: Record<string, unknown> }[] = [];
        const answers: { call: ToolCall; content: string }[] = [];
        const suggested: { call: ToolCall; server: Suggestable }[] = [];
        for (const [index, call] of calls.entries()) {
          if (index >= CALLS_PER_REPLY) {
            answers.push({ call, content: `Error: at most ${CALLS_PER_REPLY} tool calls are run from one response, so this one was not run. Make fewer calls at a time.` });
            continue;
          }
          // The agent answers suggest_connect itself; no tool server sees it.
          if (call.host) {
            if (!host) {
              answers.push({ call, content: 'Error: No account needs connecting now.' });
              continue;
            }
            const named = reply.cutOff ? { problem: 'Your response was cut off by its length limit, so this call was not run. Try again with a shorter call.' } : suggestion(call.arguments, suggestable);
            if ('problem' in named) answers.push({ call, content: `Error: ${named.problem}` });
            else suggested.push({ call, server: named.server });
            continue;
          }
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
          if (!isWrite(tool, this.settings.tools.writes, this.settings.servers, this.settings.tools.reads)) {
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

        for (const { call, content } of answers) await this.answer(emitter, call.id, content, save, true, undefined, call.host);
        for (const { call, server } of suggested) await this.answer(emitter, call.id, suggestResult(server.display), save, false, undefined, true);
        // A server whose sign-in is broken when it is named needs mending, not a first connection.
        // Saved unfiltered: a suggestion in a turn whose reads held instructions is dropped only when the
        // run settles the record, so a crash before then can leave one.
        await need(suggested.map(({ server }) => ({ server: server.name, reason: this.brokenNow(server.name) ? ('broken' as const) : ('suggested' as const) })));
        for (const { call, server, remote, args } of reads) {
          stopIfAsked();
          if (remaining() <= 0) {
            await this.answer(emitter, call.id, 'Error: the turn reached its time limit before this call ran, so it was not run.', save, true);
            continue;
          }
          const { content, chart } = await this.read(tools, emitter, call, server, remote, args, signal, remaining);
          await this.answer(emitter, call.id, content, save, false, chart);
        }
        stopIfAsked();
        if (reads.length > 0 && checkAll) checkInBackground();

        // A step that only suggested connecting, beside text, has already answered: the turn ends without another model step.
        if (suggested.length === calls.length && content.trim() !== '') break;
        if (writes.length === 0) continue;
        const repeated = writes.find((w) => conversation.turn.declined.includes(fingerprint(w.call.name, w.args)));
        if (repeated) {
          for (const w of writes) await this.answer(emitter, w.call.id, 'Error: the user already declined this change in this turn. Nothing was changed.', save, true);
          await this.say(emitter, 'You declined that change, so I will not propose it again. Tell me if you want something different.', save);
          break;
        }
        // The reads are checked for instructions while Slurm is asked about any job, since the card waits for both.
        // Both end before any error is raised, so no check goes on after the turn has ended.
        const [carded, asked] = await Promise.allSettled([checked('card'), this.checkSubmits(tools, emitter, conversation, writes, signal, remaining)]);
        if (carded.status === 'rejected') throw carded.reason;
        if (asked.status === 'rejected') throw asked.reason;
        // After the submit checks, not beside them, so a call cut off here cannot cut one off there.
        const facts = await this.cardFacts(tools, conversation, writes, signal, remaining);
        await save((c) => this.propose(c, writes, input.runId, asked.value, facts));
        break;
      }
      if (checkAll) await checked('step');
      else if (turn.injection && turnLinksOut(conversation)) {
        // An answer that links out of the portal could carry what was read
        // to another site, so the turn's reads are checked and the answer
        // warns, even with no change to approve.
        await this.checkReads(turn.injection, emitter, signal, () => conversation, save, 'answer', remaining);
        await this.warnAnswerOfEarlier(save);
      }
      await sendConnects();
      emitter.finished(await save((c) => this.raise(c)), { answers: admitted.answers, ...(endedCutShort ? { cutShort: true } : {}) });
    } catch (error) {
      // Marked before the page is told the run ended, so the end shows them.
      await settleChecks();
      await this.end(id, emitter, error, input.runId, sendConnects);
    } finally {
      await settleChecks();
      signal.removeEventListener('abort', stopChecks);
      tools.close();
      const elapsed = this.now() - startedAt;
      await this.store
        .change(id, (c) => {
          c.turn.elapsedMs += elapsed;
          if (checkAll) c.turn.checkWaitMs = (c.turn.checkWaitMs ?? 0) + checkWaitMs;
          if (input.regenerate) restoreIfUnanswered(c);
        })
        .catch(() => {});
      // The conversation may have been deleted while the run went on.
      try {
        const line = countsLine(runCounts(admitted.before, this.store.read(id)));
        if (line) process.stderr.write(`${line}\n`);
      } catch {
        // Nothing to count.
      }
      admitted.release();
    }
  }

  /**
   * Takes a model out of service for a while after it failed, and chooses
   * again from the same groups. Undefined when nothing else may take the turn.
   */
  private async failOver(
    models: RunnerModels,
    found: { groups: string[]; access: Access },
    failed: Choice,
    conversation: Conversation,
    input: RunInput,
    error: ModelError,
    save: (f: (c: Conversation) => void) => Promise<void>,
  ): Promise<Choice | undefined> {
    models.pool.markDown(failed.entry.id, failed.project);
    const again = models.pool.select({ ...found, pin: conversation.model, ...(input.project !== undefined ? { project: input.project } : {}), timeoutMs: this.settings.limits.model_seconds * 1000, checking: this.checking });
    const name = failed.entry.id;
    if (!again.ok) {
      process.stderr.write(`ood-agent: models: ${name} failed (${error.message}) and no other model could take the turn\n`);
      return undefined;
    }
    process.stderr.write(`ood-agent: models: ${name} failed (${error.message}); ${again.choice.entry.id} takes the turn\n`);
    const pin = pinAfter(conversation.model, again.pin, again.choice.moved?.why);
    if (pin) await save((c) => (c.model = pin));
    return again.choice;
  }

  /**
   * The sign-in servers suggest_connect may name: each one this run has that
   * is not connected now, a broken sign-in included, unless the site says
   * connect.suggest: false or this question or the one before already needed it.
   * None when tools.off names suggest_connect.
   */
  private suggestable(c: Conversation): Suggestable[] {
    if (this.settings.tools.off.includes(SUGGEST_CONNECT)) return [];
    const questions = c.messages.filter((m): m is UserMessage => m.role === 'user');
    // The current question's own record counts too, for a run resumed after a card.
    const held = new Set([...(questions.at(-1)?.connectNeeded ?? []), ...(questions.at(-2)?.connectNeeded ?? [])].map((need) => need.server));
    return this.servers.flatMap((name) => {
      const server = this.settings.servers[name];
      const connect = server?.connect;
      if (!server || !connect || connect.suggest === false || held.has(name) || connectedFor(server, this.connections, name)) return [];
      return [{ name, display: server.display, ...(connect.description ? { description: connect.description } : {}) }];
    });
  }

  /** Whether the server's sign-in is held but broken. */
  private brokenNow(name: string): boolean {
    const server = this.settings.servers[name];
    return server !== undefined && isBroken(server, this.connections, name);
  }

  /** Ends a run that was stopped or failed, putting its approvals in order. */
  private async end(id: string, emitter: Emitter, error: unknown, runId: string, sendConnects: () => Promise<void>): Promise<void> {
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
    // Cancelled, a model error or an internal error: the page gets the buttons before the run's end.
    await sendConnects();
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
    /** The answer to a call the agent answers itself, which the page is never sent. */
    host = false,
  ): Promise<void> {
    const messageId = randomId();
    await save((c) => {
      c.messages.push({
        id: messageId,
        role: 'tool',
        toolCallId: callId,
        content,
        ...(notRun ? { notRun: true as const } : {}),
        ...(host ? { host: true as const } : {}),
        ...(chart ? { chart } : {}),
        createdAt: iso(this.now()),
      });
    });
    if (host) return;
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
      // Before a changed connection: a refused token marks no change. It is marked even for a read that was stopped.
      const refusal = tools.refusal(server, error);
      if (signal.aborted) {
        tools.discard(server);
        throw new Stopped();
      }
      if (refusal !== undefined) return { content: cut(`Error: ${refusal}`, this.settings.limits.tool_result_bytes) };
      // A read that failed may have left its child mid-call, so the child is
      // stopped and the next call to its server gets a new one.
      tools.discard(server);
      const changed = error instanceof ConnectionChanged ? error : tools.connectionChanged(server);
      if (changed) return { content: `Error: ${changed.message}` };
      const message = (error as Error).message;
      return {
        content: /timed? ?out/i.test(message)
          ? `Error: the tool did not answer within ${Math.round(limitMs / 1000)} s and was stopped.`
          : cut(`Error: the tool failed (${message}).`, this.settings.limits.tool_result_bytes),
      };
    } finally {
      emitter.stepFinished(step);
    }
  }

  /**
   * Checks what the assistant read for instructions addressed to it.
   *
   * - `step`, with injection_check all, as the turn goes: the turn's reads
   *   not checked yet, one at a time, at most READ_CHECK_LIMIT different
   *   texts a turn; reads past that are marked as not checked.
   * - `card`, before changes are shown: the turn's reads not checked or whose
   *   check failed, at most READ_CHECK_LIMIT texts, and then earlier reads in
   *   the conversation not checked or whose check failed, newest first, at
   *   most EARLIER_CHECK_LIMIT texts. Earlier reads past that stay as they
   *   are, and the card says some reads were not checked.
   * - `answer`, with cards, when an answer carries a link out of the portal:
   *   the turn's reads not checked yet, so the answer can warn.
   *
   * A text with a settled result anywhere in the conversation takes that
   * result; one that failed is tried again. At most CHECKS_IN_FLIGHT checks
   * run at once. Results for this turn's reads are marked to warn under the
   * answer with all, or in `answer` mode. An earlier read is marked only if
   * it already was, so a notice stays under the answer the read shaped and
   * shows its newer result. A check cut off by
   * `signal` marks its reads as not checked, so none is left looking clean.
   */
  private async checkReads(
    injection: InjectionCheck | undefined,
    emitter: Emitter | undefined,
    signal: AbortSignal,
    current: () => Conversation,
    save: (f: (c: Conversation) => void) => Promise<void>,
    mode: 'step' | 'card' | 'answer',
    remaining?: () => number,
  ): Promise<void> {
    if (!injection) return;
    // Checks for a card or an answer end with the turn's time; what is not
    // checked by then is marked so, and the card or answer says so.
    const outOfTime = new AbortController();
    const timer = remaining ? setTimeout(() => outOfTime.abort(), Math.max(0, remaining())) : undefined;
    try {
      await this.checkReadsWithin(injection, emitter, AbortSignal.any([signal, outOfTime.signal]), current, save, mode);
    } catch (error) {
      if (signal.aborted || !outOfTime.signal.aborted) throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async checkReadsWithin(
    injection: InjectionCheck,
    emitter: Emitter | undefined,
    signal: AbortSignal,
    current: () => Conversation,
    save: (f: (c: Conversation) => void) => Promise<void>,
    mode: 'step' | 'card' | 'answer',
  ): Promise<void> {
    const all = this.settings.approvals.injection_check === 'all';
    const c = current();
    const start = turnStart(c);
    const items = readItems(c);
    const known = new Map<string, ReadCheck>();
    for (const item of items) if (settled(item.check, item.content) && !known.has(item.content)) known.set(item.content, item.check!);
    const forAnswer = (item: ReadItem): boolean => item.calledAt >= start && (all || mode === 'answer');
    const mark = (item: ReadItem, check: ReadCheck): ReadCheck => {
      const { answer: _, ...plain } = check;
      // A read already shown under an answer stays under that answer, with the newer result.
      return forAnswer(item) || item.check?.answer ? { ...plain, answer: true } : plain;
    };
    const wanted = (item: ReadItem): boolean => (mode === 'step' ? item.check === undefined : unchecked(item));
    const pending = new Map<string, ReadItem[]>();
    const settledNow = new Map<string, ReadCheck>();
    let spent = mode === 'step' ? (c.turn.checks ?? 0) : 0;
    let newTexts = 0;
    const take = (item: ReadItem, limit: number, overflow: ReadCheck | undefined): void => {
      const prior = known.get(item.content);
      const cost = injection.requests(item.content);
      if (prior) settledNow.set(item.messageId, mark(item, prior));
      else if (pending.has(item.content)) pending.get(item.content)!.push(item);
      else if (spent + cost <= limit) {
        spent += cost;
        newTexts += cost;
        pending.set(item.content, [item]);
      } else if (overflow) settledNow.set(item.messageId, mark(item, overflow));
    };
    for (const item of items) {
      if (item.calledAt < start) continue;
      if (wanted(item)) take(item, READ_CHECK_LIMIT, { failed: CHECK_SKIPPED });
      // A read already found for a card in this turn warns under the answer too.
      else if (mode === 'answer' && item.check && !item.check.answer && settled(item.check, item.content) && item.check.instructions) settledNow.set(item.messageId, mark(item, item.check));
    }
    if (mode !== 'step') {
      // Earlier reads the model still sees, newest first.
      spent = 0;
      for (const item of [...items].reverse()) if (item.calledAt < start && !outOfSight(c, item) && wanted(item)) take(item, EARLIER_CHECK_LIMIT, undefined);
    }
    const record = (results: Map<string, ReadCheck>, onlyUnset = false) =>
      save((conversation) => {
        for (const message of conversation.messages) {
          if (message.role !== 'tool') continue;
          const result = results.get(message.id);
          if (result && !(onlyUnset && message.check)) message.check = result;
        }
      });
    if (settledNow.size > 0 || (mode === 'step' && newTexts > 0)) {
      await save((conversation) => {
        for (const message of conversation.messages) {
          const result = message.role === 'tool' ? settledNow.get(message.id) : undefined;
          if (result && message.role === 'tool') message.check = result;
        }
        if (mode === 'step') conversation.turn.checks = (conversation.turn.checks ?? 0) + newTexts;
      });
    }
    if (pending.size === 0) return;
    const step = `check:${randomId(6)}`;
    emitter?.stepStarted(step, 'Checking what was read');
    const queue = [...pending.values()];
    const checkOne = async (group: ReadItem[]): Promise<void> => {
      const result = await injection.check(group[0]!.content, signal);
      await record(new Map(group.map((item) => [item.messageId, mark(item, result)])));
    };
    const worker = async (): Promise<void> => {
      for (let group = queue.shift(); group; group = queue.shift()) await checkOne(group);
    };
    try {
      await Promise.all(Array.from({ length: mode === 'step' ? 1 : Math.min(CHECKS_IN_FLIGHT, queue.length) }, worker));
    } catch (error) {
      await record(new Map([...pending.values()].flat().map((item) => [item.messageId, mark(item, { failed: CHECK_CUT_OFF })])), true).catch(() => {});
      if (signal.aborted) throw new Stopped();
      throw error;
    } finally {
      emitter?.stepFinished(step);
    }
    if (signal.aborted) throw new Stopped();
  }

  /**
   * Names under the turn's answer the earlier reads the model still sees
   * that hold instructions or were not checked, since an answer that links
   * out of the portal may carry what they said.
   */
  private async warnAnswerOfEarlier(save: (f: (c: Conversation) => void) => Promise<void>): Promise<void> {
    await save((c) => {
      const start = turnStart(c);
      const answer = c.messages.findLast((m) => m.role === 'assistant');
      if (!answer || answer.role !== 'assistant' || c.messages.indexOf(answer) < start) return;
      const ids = readItems(c)
        .filter((item) => item.calledAt < start && !outOfSight(c, item) && (unchecked(item) || (settled(item.check, item.content) && item.check.instructions)))
        .map((item) => item.messageId);
      if (ids.length > 0) answer.earlierReads = ids;
    });
  }

  /**
   * Asks Slurm, through ood-api's check_submit_job, whether it would take each
   * job this reply proposes to submit, so its card can say. Only ood-api's own
   * submit_job, only when the check is offered and the site has not listed it
   * in tools.writes, at most SUBMIT_CHECK_LIMIT different jobs, not a job
   * already waiting on a card, and not one with native options, which the
   * check does not take. A check that fails or is slow leaves its card
   * without one.
   *
   * The model's own calls to the check stay changes, with a card, since a
   * site's sbatch that ignores --test-only makes a real job of a check. This
   * one runs only for a job the model has already proposed to submit; ood-api
   * gives it only the script's #SBATCH lines and exit 0, cancels a job it
   * made, and turns checks off, and the card says so.
   */
  private async checkSubmits(
    tools: RunTools,
    emitter: Emitter,
    conversation: Conversation,
    writes: { call: ToolCall; args: Record<string, unknown> }[],
    signal: AbortSignal,
    remaining: () => number,
  ): Promise<Map<string, SubmitCheck>> {
    const checks = new Map<string, SubmitCheck>();
    const check = tools.available ? tools.find('check_submit_job') : undefined;
    if (!check || check.server !== '' || listedAsWrite('check_submit_job', this.settings.tools.writes)) return checks;
    const seen = new Set<string>();
    let asked = 0;
    for (const { call, args } of writes) {
      if (asked >= SUBMIT_CHECK_LIMIT) break;
      if (call.name !== 'submit_job') continue;
      const cluster = typeof args.cluster_id === 'string' ? args.cluster_id : '';
      if (this.checksOff.has(cluster)) continue;
      const print = fingerprint(call.name, args);
      if (seen.has(print)) continue;
      seen.add(print);
      if (conversation.calls.some((r) => r.state === 'pending' && !r.approved && fingerprint(r.name, r.arguments) === print)) continue;
      const { native, ...rest } = args;
      if (native !== undefined && native !== null && !(Array.isArray(native) && native.length === 0) && native !== '') continue;
      if (signal.aborted) throw new Stopped();
      // Too little of the turn left to wait for Slurm: the card goes up unchecked, and checking stays on.
      if (remaining() < MIN_CHECK_MS) {
        checks.set(call.id, { status: 'unknown', checkedAt: iso(this.now()) });
        continue;
      }
      asked += 1;
      const step = `check:${call.id}`;
      emitter.stepStarted(step, displayName('check_submit_job'));
      const limitMs = Math.min(SUBMIT_CHECK_MS, remaining());
      try {
        const child = await tools.idle('');
        const result = await child.read('check_submit_job', rest, limitMs, signal);
        const found = submitCheck(result, iso(this.now()));
        if (found?.status === 'submitted' || checksTurnedOff(result)) this.checksOff.add(cluster);
        if (found) checks.set(call.id, found);
      } catch {
        // A check that failed may have left the helper mid-call; the next call gets a new one.
        tools.discard('');
        // One cut off, by time or by Stop, may have made a real job that was never cancelled, so it is
        // not tried again on that cluster, and the card says a test job may be left in the queue.
        this.checksOff.add(cluster);
        if (signal.aborted) throw new Stopped();
        checks.set(call.id, { status: 'unknown', checkedAt: iso(this.now()), cutOff: true });
      } finally {
        emitter.stepFinished(step);
      }
    }
    return checks;
  }

  /**
   * Gathers what can be said of each write's target without the model, from
   * ood-api's own reads, when the cards are made. Only ood-api's tools, only
   * those the site has not listed in tools.writes, and no more than
   * MAX_FACT_CALLS calls inside FACTS_MS for the whole reply; a write whose
   * facts could not be had shows its card without them. For a write_file, its
   * file_info and, for a text file small enough to read, its text, which gives
   * a diff only when it is the text file_info's digest names.
   */
  private async cardFacts(
    tools: RunTools,
    conversation: Conversation,
    writes: { call: ToolCall; args: Record<string, unknown> }[],
    signal: AbortSignal,
    remaining: () => number,
  ): Promise<Map<string, CardFacts>> {
    const facts = new Map<string, CardFacts>();
    if (!tools.available || remaining() < MIN_CHECK_MS) return facts;
    const usable = (name: string): boolean => tools.find(name)?.server === '' && !listedAsWrite(name, this.settings.tools.writes);
    const offered = (name: string): boolean => tools.find(name) !== undefined;
    // A fact tool the site lists as a change is never run on the model's behalf, offered or not.
    const files = usable('file_info') && (!offered('read_file') || usable('read_file'));
    // Released ood-api ignores brief and gives no structured content, so a get_job without it would be a slow call that shows nothing.
    const briefSchema = tools.find('get_job')?.tool.inputSchema as { properties?: Record<string, unknown> } | undefined;
    const jobs = usable('get_job') && briefSchema?.properties !== undefined && 'brief' in briefSchema.properties;
    if (!files && !jobs) return facts;

    const until = Date.now() + FACTS_MS;
    const bound = AbortSignal.any([signal, AbortSignal.timeout(FACTS_MS)]);
    let used = 0;
    // A call that failed discards the helper, and starting another is not bound by the deadline, so gathering ends there.
    let broken = false;
    /** One fact call, or undefined when the budget is spent or the call failed. */
    const ask = async (name: string, args: Record<string, unknown>): Promise<ToolResult | undefined> => {
      if (signal.aborted) throw new Stopped();
      const left = Math.min(until - Date.now(), remaining());
      if (broken || used >= MAX_FACT_CALLS || left <= 0) return undefined;
      used += 1;
      try {
        const child = await tools.idle('');
        return await child.read(name, args, left, bound);
      } catch {
        // A call that failed may have left the helper mid-call; the next call gets a new one. The submit checks are over.
        tools.discard('');
        broken = true;
        if (signal.aborted) throw new Stopped();
        return undefined;
      }
    };

    const seen = new Set<string>();
    const infoByPath = new Map<string, FileInfo | undefined>();
    const home = homedir();
    for (const { call, args } of writes) {
      const print = fingerprint(call.name, args);
      if (seen.has(print)) continue;
      seen.add(print);
      if (conversation.calls.some((r) => r.state === 'pending' && !r.approved && fingerprint(r.name, r.arguments) === print)) continue;
      if (files && call.name === 'write_file' && typeof args.path === 'string' && typeof args.content === 'string') {
        const file = await this.fileFacts(ask, args.path, args.content, args.append === true, infoByPath, usable('read_file'), home);
        if (file) facts.set(call.id, { gatheredAt: iso(this.now()), file });
      } else if (jobs && call.name === 'cancel_job' && typeof args.job_id === 'string') {
        const asked = await ask('get_job', { ...(typeof args.cluster_id === 'string' ? { cluster_id: args.cluster_id } : {}), job_id: args.job_id, brief: true });
        const job = asked && !asked.isError ? jobFactsFrom(args.job_id, asked.structured) : undefined;
        if (job) facts.set(call.id, { gatheredAt: iso(this.now()), job });
      }
    }
    return facts;
  }

  private async fileFacts(
    ask: (name: string, args: Record<string, unknown>) => Promise<ToolResult | undefined>,
    path: string,
    content: string,
    append: boolean,
    infoByPath: Map<string, FileInfo | undefined>,
    canRead: boolean,
    home: string,
  ): Promise<FileFacts | undefined> {
    // A path asked about once is not asked again, whether or not that gave facts, so a later write never gets a diff.
    const asked = [...infoByPath.keys()].find((key) => samePath(key, path, home));
    if (asked !== undefined) {
      const earlier = infoByPath.get(asked);
      // The first write's facts are about the file before either write, so this one shows only its own size.
      return earlier ? { kind: append ? 'append' : 'overwrite', after: { size: Buffer.byteLength(content, 'utf8') }, laterChange: true } : undefined;
    }
    infoByPath.set(path, undefined);
    const answered = await ask('file_info', { path });
    const info = answered && !answered.isError ? fileInfoFrom(answered.structured) : undefined;
    if (!info) return undefined;
    let oldText: string | undefined;
    if (canRead && !append && !keyMaterialPath(path) && info.exists && info.type === 'file' && !info.binary && info.sha256 !== undefined && (info.size ?? 0) <= READ_FILE_LIMIT) {
      const read = await ask('read_file', boundRead('read_file', { path }));
      // The sizes from file_info still hold when the read failed; only the changes cannot be shown.
      if (!read || read.isError) {
        const sizes = fileFactsFrom(path, content, append, info, undefined);
        if (!sizes) return undefined;
        infoByPath.set(path, info);
        return { ...sizes, mismatch: true };
      }
      oldText = read.text;
    }
    const found = fileFactsFrom(path, content, append, info, oldText);
    if (found) infoByPath.set(path, info);
    return found;
  }

  /** Turns the model's writes into waiting cards, merging repeats and replacing changed versions. */
  private propose(c: Conversation, writes: { call: ToolCall; tool: Tool; args: Record<string, unknown> }[], runId: string, checks: Map<string, SubmitCheck> = new Map(), facts: Map<string, CardFacts> = new Map()): void {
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
          notes.push(`${plainName(older.name)} ${JSON.stringify(older.arguments)}: ${older.outcome}`);
        }
      }
      c.calls.push({
        id: call.id,
        merged: [],
        ...(toolTitle(call.name) === undefined ? {} : { title: toolTitle(call.name) }),
        name: call.name,
        arguments: args,
        destructive: isDestructive(tool),
        state: 'pending',
        interruptId: randomId(),
        runId,
        createdAt: iso(now),
        expiresAt,
        reported: false,
        ...(checks.has(call.id) ? { check: checks.get(call.id)! } : {}),
        ...(facts.has(call.id) ? { facts: facts.get(call.id)! } : {}),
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
      interrupts.push(interruptFor(c, record, this.checking));
    }
    return interrupts.length > 0 ? { type: 'interrupt', interrupts } : { type: 'success' };
  }

  /**
   * Ends the conversation's expired cards, so a card nobody returns to does
   * not keep its diff lines stored. Does nothing while a run holds the
   * conversation: that run ends them when it finishes. `known` is the
   * conversation as the caller read it, and the answer says whether any card
   * was ended, so the caller reads again only then.
   */
  async settleExpired(id: string, known?: Conversation): Promise<boolean> {
    if (!(known ?? this.store.read(id)).calls.some((r) => r.state === 'pending' && !r.approved && this.expired(r))) return false;
    const release = await this.store.runLock(id);
    if (!release) return false;
    try {
      await this.store.change(
        id,
        (c) => {
          for (const record of c.calls) {
            if (record.state === 'pending' && !record.approved && this.expired(record)) this.finish(c, record, 'expired', 'The approval expired before the user answered. Nothing was changed.');
          }
        },
        false,
      );
      return true;
    } finally {
      release();
    }
  }

  /** The cards waiting in a conversation, under their current interrupt ids. */
  waiting(c: Conversation): Interrupt[] {
    return c.calls.filter((r) => r.state === 'pending' && !r.approved && !this.expired(r)).map((r) => interruptFor(c, r, this.checking));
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
      emitter.stepStarted(step, displayName(record.name, record.title));

      // Check.
      const found = tools.available ? tools.find(record.name) : undefined;
      let problem: string | undefined;
      if (!found) problem = 'the tool is no longer offered at this site';
      else if (!isWrite(found.tool, this.settings.tools.writes, this.settings.servers, this.settings.tools.reads)) problem = 'the tool is no longer classed as a change';
      else if (tools.check(record.name, found.tool, record.arguments)) problem = 'its arguments no longer match the tool';
      else if (limits.write_seconds * 1000 > remaining()) problem = 'there is not enough time left in this turn';
      let child: ToolChild | undefined;
      /** The whole outcome, for a server that refused the user's sign-in or lacks a scope. */
      let refused: string | undefined;
      if (!problem) {
        try {
          child = await tools.idle(found!.server);
        } catch (error) {
          const refusal = tools.refusal(found!.server, error);
          if (refusal !== undefined) refused = cut(`It was not sent: ${refusal} Nothing was changed.`, limits.tool_result_bytes);
          problem = refusal ?? (error instanceof ConnectionChanged ? `the user's ${this.settings.servers[found!.server]?.display ?? found!.server} connection changed during this answer` : 'the tool helper could not start');
        }
      }
      if (problem || !found || !child) {
        const reason = problem ?? 'the tool helper could not start';
        replace(
          await this.store.change(id, (c) => {
            const r = c.calls.find((x) => x.id === callId);
            if (r?.state === 'pending') this.finish(c, r, 'failed', refused ?? `It was not sent, because ${reason}. Nothing was changed.`);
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
        (error: unknown) => {
          // Also after this run has ended: a refused token is marked whenever the refusal comes.
          tools.refusal(found.server, error);
          return { error: error as Error };
        },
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
          if ('error' in outcome && (outcome.error instanceof TokenRefused || outcome.error instanceof ScopeMissing)) {
            // The server refused the request itself, so the change was not made.
            this.finish(c, r, 'failed', cut(`${outcome.error.message} Nothing was changed.`, bytes));
          } else if ('error' in outcome) {
            if (r.state === 'claimed') {
              process.stderr.write(`ood-agent: the tool helper failed while a change ran (${outcome.error.message})\n`);
              this.finish(c, r, 'unknown', 'This change may have gone through: the tool helper failed while it ran.');
            }
          } else if (outcome.result.isError) {
            this.finish(c, r, 'failed', "The approved call failed. The tool's reply is in its result.", true, cut(outcome.result.text, bytes));
          } else {
            this.finish(c, r, 'done', "The approved call ran. The tool's reply is in its result.", true, cut(outcome.result.text, bytes));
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
