// The stored shape of a conversation. Tool-call ids are the server's own;
// a model's ids are used only to pair calls inside one model response.

export interface ToolCall {
  id: string;
  name: string;
  /** The arguments as the model sent them, as JSON text. */
  arguments: string;
}

export interface UserMessage {
  id: string;
  role: 'user';
  content: string;
  createdAt: string;
}

export interface AssistantMessage {
  id: string;
  role: 'assistant';
  content: string;
  toolCalls?: ToolCall[];
  /**
   * Set when the answer ended before the model finished it: 'stopped' by
   * the user's Stop, 'failed' by a model error or time limit, 'interrupted'
   * when the app itself stopped, as Passenger does when no page is open.
   * The content is what had arrived by then.
   */
  incomplete?: 'stopped' | 'failed' | 'interrupted';
  createdAt: string;
}

export interface ToolMessage {
  id: string;
  role: 'tool';
  toolCallId: string;
  content: string;
  createdAt: string;
}

/**
 * Something the agent tells the model, such as the outcome of an approval
 * answered after the model's turn. The page does not show it.
 */
export interface NoteMessage {
  id: string;
  role: 'note';
  content: string;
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

/** A write the model asked for, from its card to its outcome. */
export interface CallRecord {
  /** The server's tool-call id; also the claim file's name. */
  id: string;
  /** Further tool-call ids of identical writes merged into this one. */
  merged: string[];
  name: string;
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
