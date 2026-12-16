// The stored shape of a conversation. Tool-call ids are the server's own;
// a model's ids are used only to pair calls inside one model response.
import type { ChartPayload } from '@connectci/xdmod-charts';

/** One line of a text diff: unchanged (' '), added ('+'), removed ('-'), or a gap marker ('@') whose text is the count of lines skipped. */
export interface DiffLine {
  kind: ' ' | '+' | '-' | '@';
  text: string;
}

export interface ToolCall {
  id: string;
  name: string;
  /** The arguments as the model sent them, as JSON text. */
  arguments: string;
  /** A call the agent answers itself, such as suggest_connect: never a tool row or a read, and not shown as a step row on the page, though it still uses a model step. */
  host?: true;
}

/** A server the user needs to connect for a question: its sign-in is broken, or the assistant suggested it. */
export interface ConnectNeed {
  server: string;
  reason: 'broken' | 'suggested';
}

export interface UserMessage {
  id: string;
  role: 'user';
  content: string;
  /** The servers this question needed the user to connect, shown as Connect buttons under its answer. */
  connectNeeded?: ConnectNeed[];
  createdAt: string;
}

export interface AssistantMessage {
  /** Earlier reads named under this answer, because it links out of the portal and they hold instructions or were not checked. */
  earlierReads?: string[];
  id: string;
  role: 'assistant';
  content: string;
  toolCalls?: ToolCall[];
  /**
   * Set when the answer ended before the model finished it: 'stopped' by
   * the user's Stop, 'failed' by a model error or time limit, 'interrupted'
   * when the app itself stopped, as Passenger does when no page is open,
   * 'length' when the reply reached the model's length limit. The content
   * is what had arrived by then.
   */
  incomplete?: 'stopped' | 'failed' | 'interrupted' | 'length';
  createdAt: string;
  /**
   * The user's rating of this answer, for the site's support team. Values
   * and meaning follow the ACCESS agent's rating contract. The model never
   * sees it.
   */
  rating?: Rating;
  /** The catalog entry that wrote this answer, its endpoint's host and project, and the entry it moved from, if it did. */
  model?: AnswerModel;
}

/** Which model wrote an answer, with a catalog of models. */
export interface AnswerModel {
  entry: string;
  host: string;
  project?: string;
  moved_from?: string;
  moved_why?: 'unavailable' | 'access';
}

/** The model a conversation is pinned to, with a catalog: its entry, the entry's class, and the project of a {project} entry. */
export interface Pin {
  entry: string;
  class: 'general' | 'restricted';
  project?: string;
}

/** Why a turn used no model: the user's groups could not be read, or the site's policy gave none. */
export type RefusalReason = 'groups' | 'unavailable' | 'access_changed' | 'choose_project' | 'no_model' | 'misconfigured';

/**
 * Whether a read contained instructions addressed to the assistant, with a
 * short quote of them taken word for word from the read; or why the check
 * could not run.
 */
export type ReadCheck = ({ instructions: boolean; quote?: string } | { failed: string }) & {
  /** Checked as the turn went, with injection_check all, so the answer warns as well as any card. */
  answer?: true;
  /** The version of the check that made the result; one without it may have read only part of a long text. */
  v?: number;
};

/** How a read past the turn's limit on checks is marked, so it is told apart from a check that failed. */
export const CHECK_SKIPPED_PREFIX = 'not checked: only the first';

/** How a read is marked when its turn ended before its check finished. */
export const CHECK_CUT_OFF = 'not checked: the turn ended before the check finished';

export interface ToolMessage {
  id: string;
  role: 'tool';
  toolCallId: string;
  content: string;
  /** The call never reached a tool: unknown, malformed, cut off, or refused by the agent. */
  notRun?: true;
  /** The answer to a call the agent answers itself; never a read, so never checked or listed. */
  host?: true;
  /** A change's own message, holding the text the tool returned once it ran, which is checked as a read is. */
  returned?: true;
  /** The last message when the change's text came back, which places it in its turn. */
  returnedAfter?: string;
  /** Set aside from the model's view to fit its context, so it is no longer checked for a card. */
  setAside?: true;
  /** The result of checking this read for instructions addressed to the assistant. */
  check?: ReadCheck;
  /**
   * The chart the tool sent beside its text, vetted, with `instance` from the
   * site's settings. The model never sees it; the page shows it with the
   * turn's answer.
   */
  chart?: ChartPayload;
  createdAt: string;
}

/**
 * Something the agent tells the model, such as the outcome of an approval
 * answered after the model's turn. The page does not show it. A note with
 * `refusal` is instead the user's: why the turn used no model. The page shows
 * it, and the model never sees it.
 */
export interface NoteMessage {
  id: string;
  role: 'note';
  content: string;
  refusal?: RefusalReason;
  createdAt: string;
}

export type Message = UserMessage | AssistantMessage | ToolMessage | NoteMessage;

export type CallState =
  | 'pending'
  | 'claimed'
  | 'unknown'
  | 'done'
  | 'failed'
  | 'declined'
  | 'expired'
  | 'superseded'
  | 'stopped';

export const FINAL_STATES: readonly CallState[] = ['done', 'failed', 'declined', 'expired', 'superseded', 'stopped'];

const NEXT: Record<CallState, readonly CallState[]> = {
  pending: ['claimed', 'failed', 'declined', 'expired', 'superseded', 'stopped'],
  claimed: ['done', 'failed', 'unknown'],
  unknown: ['done', 'failed'],
  done: [],
  failed: [],
  declined: [],
  expired: [],
  superseded: [],
  stopped: [],
};

export class IllegalTransition extends Error {
  constructor(from: CallState, to: CallState) {
    super(`a call cannot move from ${from} to ${to}`);
  }
}

/** Moves a call to a later state; states never move backwards. */
export function advance(call: CallRecord, to: CallState): void {
  if (!NEXT[call.state].includes(to)) throw new IllegalTransition(call.state, to);
  call.state = to;
}

/**
 * What Slurm said of a job when its card was proposed, from ood-api's
 * check_submit_job: it would take it now (with Slurm's estimate), it would
 * refuse it, the check could not be made, or the check made a real job,
 * which the card must say.
 */
export type SubmitCheck =
  | { status: 'accept'; checkedAt: string; startTime?: string; partition?: string }
  | { status: 'refuse'; checkedAt: string; reason: string }
  | { status: 'unknown'; checkedAt: string; cutOff?: true }
  | { status: 'submitted'; checkedAt: string; message: string };

/** A file's size, and its SHA-256 where it is known. */
export interface FileSide {
  size: number;
  sha256?: string;
}

/** What gathering found about the file a write_file card would change. */
export interface FileFacts {
  kind: 'create' | 'overwrite' | 'append';
  before?: FileSide;
  /** For a write that replaces or creates the file, its sha256 is that of the content as UTF-8. */
  after: FileSide;
  /** Why there is no diff. */
  binary?: true;
  /** The file holds key material, so no diff is kept, only sizes and digests. */
  secret?: true;
  tooLarge?: true;
  mismatch?: true;
  /** Another card in the same reply writes the same path first, so this one shows sizes only. */
  laterChange?: true;
  diff?: {
    lines: DiffLine[];
    more: number;
    added: number;
    removed: number;
    tooDifferent?: true;
    endingsOnly?: true;
    noFinalNewline?: { before: boolean; after: boolean };
  };
}

/** What the scheduler said of a job when its card was made. */
export interface JobFacts {
  jobId: string;
  name?: string;
  state: string;
  nativeState?: string;
  elapsedSeconds?: number;
  nodes?: number;
  cpus?: number;
  gpus?: number;
  array?: boolean;
}

/** Facts gathered without the model when a card was made, with the time they were. */
export interface CardFacts {
  gatheredAt: string;
  file?: FileFacts;
  job?: JobFacts;
}

/** An earlier change to the same path in this conversation, shown on a card. */
export interface EarlierWrite { at: string; tool: string; mayHaveRun: boolean }

/** A write the model asked for, from its card to its outcome. */
export interface CallRecord {
  /** The server's tool-call id; also the claim file's name. */
  id: string;
  /** Further tool-call ids of identical writes merged into this one. */
  merged: string[];
  name: string;
  /** The title the tool's server gave it when the call was made, for the page. */
  title?: string;
  arguments: Record<string, unknown>;
  /** Whether the card warns that the change may be destructive. */
  destructive: boolean;
  state: CallState;
  /** Set when the user approves; the call is still pending until it is claimed. */
  approved?: boolean;
  /** The id of the interrupt currently showing this call's card. */
  interruptId: string;
  runId: string;
  createdAt: string;
  expiresAt: string;
  answeredAt?: string;
  sentAt?: string;
  finishedAt?: string;
  /** The tool's answer, or the reason it did not run, as text for the model. */
  outcome?: string;
  /** Whether the outcome has been told to the model yet. */
  reported: boolean;
  /** For a job submission, what Slurm said of it when it was proposed. */
  check?: SubmitCheck;
  /** What was gathered about the change's target when it was proposed. */
  facts?: CardFacts;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: Message[];
  calls: CallRecord[];
  /** Run ids already used, so a run id is never accepted twice. */
  runIds: string[];
  turn: Turn;
  /** Kept at the top of the list. */
  pinned?: boolean;
  /** Kept out of the list until the user looks at archived conversations. */
  archived?: boolean;
  /** The user named it, so its first message no longer does. */
  renamed?: boolean;
  /** Answers the user asked to have tried again, kept for the record but no longer shown or sent to the model. */
  replaced?: ReplacedAnswer[];
  /** With a catalog of models, the model the conversation is pinned to. Written only from what the pool chose. */
  model?: Pin;
}

export type Rating = 'helpful' | 'not_helpful';

/** The ids of the answers a user can rate: the last message with text in each exchange, as in ACCESS. */
export function turnAnswerIds(c: Conversation): Set<string> {
  const ids = new Set<string>();
  let last: string | undefined;
  for (const m of c.messages) {
    if (m.role === 'user') {
      if (last) ids.add(last);
      last = undefined;
    } else if (m.role === 'assistant' && m.content.trim() !== '') last = m.id;
  }
  if (last) ids.add(last);
  return ids;
}

export interface ReplacedAnswer {
  /** The id of the question it answered. */
  after: string;
  at: string;
  messages: Message[];
  /** The question's Connect record with this answer, given back with it if the try that replaced it got no answer. */
  connectNeeded?: ConnectNeed[];
}

/**
 * The current turn, from a user message to the final answer, across the
 * runs that resume it. Time spent waiting on a card does not count.
 */
export interface Turn {
  steps: number;
  elapsedMs: number;
  /** Fingerprints of writes the user declined in this turn. */
  declined: string[];
  /** Check requests made so far in this turn as it went, with injection_check all. */
  checks?: number;
  /** Tool calls whose results the model saw whole or in part in some request of this turn. */
  seen?: string[];
  /** The sign-in servers connected when the turn began, so one broken during it gets its Connect button. */
  connectedAtStart?: string[];
  /** Milliseconds the turn's runs waited on read checks before model requests, with injection_check all. */
  checkWaitMs?: number;
}

export function newTurn(): Turn {
  return { steps: 0, elapsedMs: 0, declined: [] };
}

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
  pinned: boolean;
  archived: boolean;
}

/** Control, direction-changing and invisible characters, which would let a title hide what it says. */
export const HIDDEN_IN_TITLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** A title from the first message: one line, without hidden characters, at most 60 characters. */
export function titleFrom(text: string): string {
  return text.replace(HIDDEN_IN_TITLE, '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'New conversation';
}

export function summaryOf(c: Conversation): ConversationSummary {
  return { id: c.id, title: c.title, updatedAt: c.updatedAt, pinned: c.pinned === true, archived: c.archived === true };
}
