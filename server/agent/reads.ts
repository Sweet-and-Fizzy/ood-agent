// What the assistant read in a conversation, as the injection check and an
// approval card see it: every tool result that is not a change, and the
// text each change returned once it ran.
import { CHECK_SKIPPED_PREFIX, type Conversation, type ReadCheck } from '../../shared/conversation.js';
import { CHECK_VERSION } from './injection.js';
import { fingerprint } from './fingerprint.js';

/** A result the model saw, by where it sits in the conversation. */
export interface ReadItem {
  /** The tool message that holds it, and the call it answers. */
  messageId: string;
  toolCallId: string;
  /** Set aside from the model's view to fit its context. */
  setAside?: true;
  index: number;
  /** Where the read was asked for: its call's assistant message, or for a change's returned text, where it came back. */
  calledAt: number;
  tool: string;
  arguments: Record<string, unknown>;
  content: string;
  check?: ReadCheck;
  /** The text a change returned, rather than a read. */
  changeResult?: true;
  /** Reads of the same thing, made more than once, share a key. */
  key: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Where a change's returned text belongs: with the first answer after it
 * came back, or, when no answer has followed yet, with the turn to come.
 * Returns that answer's position, or the conversation's length.
 */
export function returnedPosition(messages: Conversation['messages'], returnedAfter: string | undefined, own: number): number {
  const back = returnedAfter === undefined ? -1 : messages.findIndex((m) => m.id === returnedAfter);
  if (back < 0) return own;
  const next = messages.findIndex((m, at) => at > back && m.role === 'assistant');
  return next < 0 ? messages.length : Math.max(own, next);
}

/** Where the current turn starts: just after the user's last message. */
export function turnStart(c: Conversation, before = c.messages.length): number {
  let start = before;
  while (start > 0 && c.messages[start - 1]!.role !== 'user') start--;
  return start;
}

export function readItems(c: Conversation): ReadItem[] {
  const writes = new Set(c.calls.flatMap((r) => [r.id, ...r.merged]));
  const calls = new Map<string, { name: string; arguments: string; at: number }>();
  c.messages.forEach((m, at) => {
    if (m.role === 'assistant') for (const call of m.toolCalls ?? []) calls.set(call.id, { ...call, at });
  });
  const items: ReadItem[] = [];
  c.messages.forEach((m, index) => {
    if (m.role === 'tool') {
      if (m.notRun || m.host || (writes.has(m.toolCallId) && !m.returned)) return;
      const call = calls.get(m.toolCallId);
      if (!call) return;
      let args: unknown;
      try {
        args = JSON.parse(call.arguments || '{}');
      } catch {
        return;
      }
      if (!isRecord(args)) return;
      // A change's returned text counts from when it came back, not from the call.
      const returned = m.returned === true;
      items.push({
        messageId: m.id,
        toolCallId: m.toolCallId,
        ...(m.setAside ? { setAside: true as const } : {}),
        index,
        calledAt: returned ? returnedPosition(c.messages, m.returnedAfter, index) : call.at,
        tool: call.name,
        arguments: args,
        content: m.content,
        ...(m.check ? { check: m.check } : {}),
        ...(returned ? { changeResult: true as const } : {}),
        key: `${fingerprint(call.name, args)}${returned ? '#result' : ''}`,
      });
    }
  });
  return items;
}

/** A check made before every part of a long text was read; its clean result is not trusted. */
const PARTIAL_BEFORE = 16_000;

/** Whether a result can be reused for the same text and needs no new check. */
export function settled(check: ReadCheck | undefined, content: string): check is ReadCheck & { instructions: boolean } {
  if (!check || !('instructions' in check)) return false;
  return check.instructions || check.v === CHECK_VERSION || content.length <= PARTIAL_BEFORE;
}

/** Whether a read counts as not checked, for a card or an answer. */
export function unchecked(item: Pick<ReadItem, 'check' | 'content'>): boolean {
  return !settled(item.check, item.content);
}

/** A result set aside from the model's view and not seen at all in this turn, which a card need not check. */
export function outOfSight(c: Conversation, item: ReadItem): boolean {
  return item.setAside === true && !(c.turn.seen ?? []).includes(item.toolCallId);
}

export function skipped(check: ReadCheck | undefined): boolean {
  return check !== undefined && 'failed' in check && check.failed.startsWith(CHECK_SKIPPED_PREFIX);
}
