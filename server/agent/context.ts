// The model's view of a conversation for one request. Read results are the
// bulk of a long conversation, so they are what gets made smaller: a step's
// reads share one budget, the oldest are set aside past a threshold, and
// whatever still does not fit is cut. Each set-aside result keeps its tool
// message with a line saying how to get it back, so every call still has its
// answer. Nothing is summarised, since a summary could carry text from a tool
// result into the model's view as if it were the assistant's own.
//
// Only the messages built for one request change. The stored conversation,
// and everything read from it, such as the page, the export and the
// injection check, keeps every result whole.
import type { Conversation } from '../../shared/conversation.js';
import type { ChatMessage, ModelTool } from '../model/client.js';
import type { ContextSettings } from '../settings.js';

export const OUT_OF_DATE = '[Result from an earlier turn, so it may be out of date.]';

export const TOO_LONG =
  'I stopped here because this conversation has grown too long for the model to read, even with earlier tool results set aside. Start a new conversation to carry on.';

/** What the view needs to know about a tool message, by its call id. */
export interface ResultInfo {
  name: string;
  /** The call's arguments, as the model sent them. */
  arguments: string;
  /** A read that ran and answered: the only kind of result that is cut, set aside or marked. */
  read: boolean;
  /** From the turn now running, since the user's last message. */
  current: boolean;
}

/** The smallest excerpt a result is cut to when the request must still shrink. */
const MIN_KEPT_CHARS = 1000;
/** Counted for each message's role and framing. */
const MESSAGE_TOKENS = 4;
/** Argument names that let a tool return part of what it reads. */
const RANGE_ARGUMENT = /^(offset|start|end|start_line|end_line|first_line|last_line|line|lines|range|head|tail|from|to|skip)$/i;

/** The call behind each tool message of a stored conversation. */
export function resultInfo(conversation: Conversation): Map<string, ResultInfo> {
  const messages = conversation.messages;
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  const writes = new Set(conversation.calls.flatMap((r) => [r.id, ...r.merged]));
  const calls = new Map<string, { name: string; arguments: string; current: boolean }>();
  messages.forEach((m, index) => {
    if (m.role !== 'assistant') return;
    for (const call of m.toolCalls ?? []) calls.set(call.id, { name: call.name, arguments: call.arguments, current: index > lastUser });
  });
  const info = new Map<string, ResultInfo>();
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    const call = calls.get(m.toolCallId);
    if (!call) continue;
    // Errors, refusals and the stand-ins for writes are short, and stay whole.
    const read = !m.notRun && !writes.has(m.toolCallId) && !m.content.startsWith('Error: ');
    info.set(m.toolCallId, { ...call, read });
  }
  return info;
}

/** A short form of a call's arguments for a placeholder, such as `path=/home/u/run.log`. */
export function shortArguments(raw: string): string {
  let args: unknown;
  try {
    args = JSON.parse(raw || '{}');
  } catch {
    return '';
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (value === null || typeof value === 'object') continue;
    const text = String(value).replace(/\s+/g, ' ');
    parts.push(`${key}=${text.length > 60 ? `${text.slice(0, 60)}…` : text}`);
  }
  const joined = parts.join(' ');
  return joined.length > 160 ? `${joined.slice(0, 160)}…` : joined;
}

function size(text: string): string {
  const bytes = Buffer.byteLength(text, 'utf8');
  return bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 1024)} KB`;
}

interface Result {
  /** Its place in the request's messages. */
  at: number;
  /** The place of the assistant message whose call it answers. */
  step: number;
  info: ResultInfo;
  body: string;
  state: 'whole' | 'cut' | 'cleared';
  /** Characters of the body kept when it is cut. */
  kept: number;
  ranged: boolean;
}

function placeholder(r: Result): string {
  const args = shortArguments(r.info.arguments);
  return `[Earlier result of ${r.info.name}${args ? ` ${args}` : ''} (${size(r.body)}) removed to save space. Call the tool again if you need it.]`;
}

function excerpt(r: Result): string {
  const head = Math.ceil((r.kept * 2) / 3);
  const tail = r.kept - head;
  const left = r.body.length - r.kept;
  const again = r.ranged ? `Call ${r.info.name} again with a narrower range to see that part.` : `Call ${r.info.name} again if you need that part.`;
  return `${r.body.slice(0, head)}\n[${left} of ${r.body.length} characters were cut from the middle to save space. ${again}]\n${tail > 0 ? r.body.slice(-tail) : ''}`;
}

function render(r: Result): string {
  if (r.state === 'cleared') return placeholder(r);
  const content = r.state === 'cut' ? excerpt(r) : r.body;
  return r.info.read && !r.info.current ? `${OUT_OF_DATE}\n${content}` : content;
}

function contentChars(message: ChatMessage): number {
  let chars = 0;
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') chars += content.length;
  else if (Array.isArray(content)) for (const part of content) chars += typeof part?.text === 'string' ? part.text.length : 0;
  if (message.role === 'assistant') {
    for (const call of message.tool_calls ?? []) {
      if (call.type === 'function') chars += call.function.name.length + call.function.arguments.length;
    }
  }
  return chars;
}

export type View =
  | { ok: true; messages: ChatMessage[]; tokens: number }
  | { ok: false; tokens: number; reason: string };

/**
 * Fits one turn's requests to the model's context. Within the turn, the
 * endpoint's reported prompt size corrects later estimates.
 */
export class ContextView {
  /** Reported tokens over estimated tokens, from the last reply that reported them. */
  private ratio = 1;
  private lastRaw = 0;

  constructor(private readonly settings: ContextSettings) {}

  /** Records the prompt size the endpoint reported for the last request this view built. */
  observe(promptTokens: number | undefined): void {
    if (promptTokens === undefined || promptTokens <= 0 || this.lastRaw <= 0) return;
    this.ratio = Math.min(3, Math.max(0.5, promptTokens / this.lastRaw));
  }

  /** The correction now applied to estimates. */
  get correction(): number {
    return this.ratio;
  }

  /** The model's view of `messages`, a history built by modelHistory, with `info` from resultInfo. */
  build(messages: ChatMessage[], info: Map<string, ResultInfo>, tools: ModelTool[]): View {
    const { window_tokens, reply_tokens, clear_after_tokens, keep_results, step_tokens, chars_per_token } = this.settings;
    const room = window_tokens - reply_tokens;
    const ranged = new Map(tools.map((t) => [t.name, Object.keys((t.parameters.properties as object | undefined) ?? {}).some((k) => RANGE_ARGUMENT.test(k))]));

    const results: Result[] = [];
    let step = -1;
    messages.forEach((m, at) => {
      if (m.role === 'assistant') step = at;
      if (m.role !== 'tool' || typeof m.content !== 'string') return;
      const known = info.get(m.tool_call_id);
      if (!known) return;
      results.push({ at, step, info: known, body: m.content, state: 'whole', kept: m.content.length, ranged: ranged.get(known.name) ?? false });
    });

    // Everything but the results' bodies is counted once.
    const counted = new Set(results.map((r) => r.at));
    const fixed =
      messages.reduce((sum, m, at) => sum + (counted.has(at) ? 0 : contentChars(m)), 0) +
      (tools.length > 0 ? JSON.stringify(tools).length : 0);
    const rendered = new Map(results.map((r) => [r, render(r).length]));
    let bodies = [...rendered.values()].reduce((a, b) => a + b, 0);
    const rawTokens = (): number => Math.ceil((fixed + bodies) / chars_per_token) + MESSAGE_TOKENS * messages.length;
    const estimate = (): number => Math.ceil(rawTokens() * this.ratio);
    const update = (r: Result): void => {
      const length = render(r).length;
      bodies += length - rendered.get(r)!;
      rendered.set(r, length);
    };
    const charsFor = (tokens: number): number => Math.floor((tokens * chars_per_token) / this.ratio);
    const clear = (candidates: Result[], limit: number): void => {
      for (const r of candidates) {
        if (estimate() <= limit) return;
        r.state = 'cleared';
        update(r);
      }
    };

    // One step's reads share step_tokens, smallest first.
    const reads = results.filter((r) => r.info.read);
    const steps = new Map<number, Result[]>();
    for (const r of reads) steps.set(r.step, [...(steps.get(r.step) ?? []), r]);
    const stepChars = charsFor(step_tokens);
    for (const group of steps.values()) {
      if (group.reduce((sum, r) => sum + r.body.length, 0) <= stepChars) continue;
      let left = stepChars;
      let count = group.length;
      for (const r of [...group].sort((a, b) => a.body.length - b.body.length)) {
        const share = Math.floor(left / count);
        count--;
        if (r.body.length <= share) {
          left -= r.body.length;
          continue;
        }
        r.state = 'cut';
        r.kept = Math.max(0, share);
        left -= share;
        update(r);
      }
    }

    // Past the threshold, earlier turns' reads are set aside, oldest first,
    // keeping the most recent ones.
    const recent = new Set(reads.slice(-keep_results));
    clear(reads.filter((r) => !r.info.current && !recent.has(r)), clear_after_tokens);

    // To fit at all, any read but the latest step's may go, and then the
    // remaining bodies are cut, oldest first.
    const latest = results.at(-1)?.step;
    clear(reads.filter((r) => r.state !== 'cleared' && r.step !== latest), room);
    for (const r of reads) {
      if (estimate() <= room) break;
      if (r.state === 'cleared') continue;
      const kept = Math.max(MIN_KEPT_CHARS, r.kept - charsFor(estimate() - room) - 200);
      if (kept >= r.kept) continue;
      r.state = 'cut';
      r.kept = kept;
      update(r);
    }

    this.lastRaw = rawTokens();
    if (estimate() > room) return { ok: false, tokens: estimate(), reason: TOO_LONG };
    const out = messages.slice();
    for (const r of results) {
      const content = render(r);
      if (content !== r.body) out[r.at] = { ...(messages[r.at] as Extract<ChatMessage, { role: 'tool' }>), content };
    }
    return { ok: true, messages: out, tokens: estimate() };
  }
}
