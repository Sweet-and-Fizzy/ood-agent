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
//
// Sizes are UTF-8 bytes, which track tokens more closely than string length
// across scripts: a CJK character is three bytes and usually about a token.
import { returnedPosition } from './reads.js';
import type { Conversation } from '../../shared/conversation.js';
import type { ChatMessage, ModelTool } from '../model/client.js';
import type { ContextSettings } from '../settings.js';
import { NOTE_PREFIX } from './history.js';

export const OUT_OF_DATE = '[Result from an earlier turn, so it may be out of date.]';

export const TOO_LONG =
  'I stopped here because this conversation has grown too long for the model to read, even with earlier tool results set aside. Start a new conversation to carry on.';

export const MESSAGE_TOO_LONG = "Your message is too long for the model's context. Shorten it, or send it in parts.";

export const PROMPT_TOO_LARGE =
  "This request can't fit the model's context even without earlier messages; the site's prompt or tools may be too large for this model.";

/** What the view needs to know about a tool message, by its call id. */
export interface ResultInfo {
  name: string;
  /** The call's arguments, as the model sent them. */
  arguments: string;
  /** The answer came from a tool: the only kind of result that is cut, set aside or marked. */
  read: boolean;
  /** From the turn now running, since the user's last message. */
  current: boolean;
  /** The text a change returned once it ran, not a read; running the change again would repeat it. */
  returned?: boolean;
}

/** The smallest excerpt, in bytes, a result is cut to when the request must still shrink. */
const MIN_KEPT_BYTES = 1000;
/** Counted for each message's role and framing. */
const MESSAGE_TOKENS = 4;
/** Room for the digits of a cut marker, which vary with what was cut. */
const MARKER_SLACK = 16;
/** Argument names that let a tool return part of what it reads. */
const RANGE_ARGUMENT = /^(offset|start|end|start_line|end_line|first_line|last_line|line|lines|range|head|tail|from|to|skip)$/i;
/** The correction's bounds. */
const MIN_RATIO = 0.5;
const MAX_RATIO = 3;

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
    // The agent's own answers, to a call it did not run or to a write still
    // waiting, are short and stay whole. Whatever a tool answered, errors
    // and a change's returned text included, is treated alike.
    // A change's returned text belongs to the turn it came back in.
    const own = messages.indexOf(m);
    info.set(m.toolCallId, {
      ...call,
      read: !m.notRun && !m.host && (!writes.has(m.toolCallId) || m.returned === true),
      ...(m.returned ? { returned: true, current: returnedPosition(messages, m.returnedAfter, own) > lastUser } : {}),
    });
  }
  return info;
}

function bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** The longest start of `text` within `limit` UTF-8 bytes, never splitting a character. */
export function headWithin(text: string, limit: number): string {
  if (limit <= 0) return '';
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= limit) return text;
  let end = limit;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString('utf8');
}

/** The longest end of `text` within `limit` UTF-8 bytes, never splitting a character. */
export function tailWithin(text: string, limit: number): string {
  if (limit <= 0) return '';
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= limit) return text;
  let start = buffer.length - limit;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString('utf8');
}

/** At most `count` characters of `text`, counting a surrogate pair as one. */
function clip(text: string, count: number): string {
  const characters = Array.from(text);
  return characters.length > count ? `${characters.slice(0, count).join('')}…` : text;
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
    parts.push(`${key}=${clip(String(value).replace(/\s+/g, ' '), 60)}`);
  }
  return clip(parts.join(' '), 160);
}

function size(count: number): string {
  return count < 1024 ? `${count} bytes` : `${Math.round(count / 1024)} KB`;
}

interface Result {
  /** Its place in the request's messages. */
  at: number;
  /** The id of the call it answers, which a planted text cannot know in advance. */
  id: string;
  /** The place of the assistant message whose call it answers. */
  step: number;
  info: ResultInfo;
  body: string;
  bodyBytes: number;
  state: 'whole' | 'cut' | 'cleared';
  /** Bytes of the body kept when it is cut. */
  kept: number;
  ranged: boolean;
}

function placeholder(r: Result): string {
  const args = shortArguments(r.info.arguments);
  if (r.info.returned) return `[What ${r.info.name}${args ? ` ${args}` : ''} returned when the change ran (${size(r.bodyBytes)}) was removed to save space. The change ran; do not run it again to see this.]`;
  return `[Earlier result of ${r.info.name}${args ? ` ${args}` : ''} (${size(r.bodyBytes)}) removed to save space. Call the tool again if you need it.]`;
}

function excerpt(r: Result, kept: number): string {
  const head = headWithin(r.body, Math.ceil((kept * 2) / 3));
  const tail = tailWithin(r.body, kept - bytes(head));
  const again = r.info.returned
    ? 'The change ran; do not run it again to see that part.'
    : r.ranged
      ? `Call ${r.info.name} again with a narrower range to see that part.`
      : `Call ${r.info.name} again if you need that part.`;
  const cut = r.bodyBytes - bytes(head) - bytes(tail);
  return `${head}\n[${size(cut)} of ${size(r.bodyBytes)} were cut from the middle to save space. ${again}]\n${tail}`;
}

/**
 * A read's text, between a start and an end marker that name the tool and
 * its call, so the model can tell where data from a tool begins and ends
 * even when the text says otherwise.
 */
export function marked(name: string, id: string, content: string): string {
  return `[Start of data from tool ${name}, call ${id}]\n${content}\n[End of data from tool ${name}, call ${id}]`;
}

function render(r: Result, state = r.state, kept = r.kept): string {
  if (state === 'cleared') return placeholder(r);
  const body = state === 'cut' ? excerpt(r, kept) : r.body;
  const content = r.info.read ? marked(r.info.name, r.id, body) : body;
  return r.info.read && !r.info.current ? `${OUT_OF_DATE}\n${content}` : content;
}

/** Bytes a result takes when cut, beyond the part of its body that is kept. */
function cutOverhead(r: Result): number {
  return bytes(render(r, 'cut', 0)) + MARKER_SLACK;
}

function contentBytes(message: ChatMessage): number {
  let count = 0;
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') count += bytes(content);
  else if (Array.isArray(content)) for (const part of content) count += typeof part?.text === 'string' ? bytes(part.text) : 0;
  if (message.role === 'assistant') {
    for (const call of message.tool_calls ?? []) {
      if (call.type === 'function') count += bytes(call.function.name) + bytes(call.function.arguments);
    }
  }
  return count;
}

export type View =
  | { ok: true; messages: ChatMessage[]; tokens: number; /** Tool calls whose results were set aside, which the model no longer sees. */ setAside: Set<string> }
  /**
   * Why the request cannot fit: the site's prompt and tools alone, which
   * only the settings can fix; the user's latest message; or the history.
   */
  | { ok: false; tokens: number; reason: string; cause: 'prompt' | 'message' | 'history' };

/**
 * Fits a conversation's requests to the model's context. The endpoint's
 * reported prompt size corrects later estimates; the runner keeps the
 * correction for the conversation from one turn to the next.
 */
export class ContextView {
  /** Reported tokens over estimated tokens. */
  private ratio: number;
  private lastRaw = 0;

  constructor(
    private readonly settings: ContextSettings,
    ratio = 1,
  ) {
    this.ratio = ratio;
  }

  /** Records the prompt size the endpoint reported for the last request this view built. */
  observe(promptTokens: number | undefined): void {
    if (promptTokens === undefined || promptTokens <= 0 || this.lastRaw <= 0) return;
    this.ratio = Math.min(MAX_RATIO, Math.max(MIN_RATIO, promptTokens / this.lastRaw));
  }

  /**
   * Raises the correction after the endpoint refused a request as too long.
   * Returns false when it is already at its bound, so building again would
   * change nothing.
   */
  raise(): boolean {
    if (this.ratio >= MAX_RATIO) return false;
    this.ratio = Math.min(MAX_RATIO, Math.max(this.ratio * 1.5, this.ratio + 0.5));
    return true;
  }

  /** The correction now applied to estimates. */
  get correction(): number {
    return this.ratio;
  }

  /** The model's view of `messages`, a history built by modelHistory, with `info` from resultInfo. */
  build(messages: ChatMessage[], info: Map<string, ResultInfo>, tools: ModelTool[]): View {
    const { window_tokens, reply_tokens, clear_after_tokens, keep_results, step_tokens, bytes_per_token } = this.settings;
    const room = window_tokens - reply_tokens;
    const ranged = new Map(tools.map((t) => [t.name, Object.keys((t.parameters.properties as object | undefined) ?? {}).some((k) => RANGE_ARGUMENT.test(k))]));
    const toolBytes = tools.length > 0 ? bytes(JSON.stringify(tools)) : 0;
    const bytesFor = (tokens: number): number => Math.floor((tokens * bytes_per_token) / this.ratio);

    // The part no clearing can shrink: the prompt, the tools and the user's latest message.
    const system = messages.find((m) => m.role === 'system');
    const lastUser = [...messages].reverse().find((m) => m.role === 'user' && !(typeof m.content === 'string' && m.content.startsWith(NOTE_PREFIX)));
    const tokensOf = (count: number, messageCount: number): number => Math.ceil((Math.ceil(count / bytes_per_token) + MESSAGE_TOKENS * messageCount) * this.ratio);
    const prompt = tokensOf((system ? contentBytes(system) : 0) + toolBytes, 1);
    if (prompt > room) return { ok: false, tokens: prompt, reason: PROMPT_TOO_LARGE, cause: 'prompt' };
    const minimal = tokensOf((system ? contentBytes(system) : 0) + toolBytes + (lastUser ? contentBytes(lastUser) : 0), 2);
    if (minimal > room) return { ok: false, tokens: minimal, reason: MESSAGE_TOO_LONG, cause: 'message' };

    const results: Result[] = [];
    let step = -1;
    messages.forEach((m, at) => {
      if (m.role === 'assistant') step = at;
      if (m.role !== 'tool' || typeof m.content !== 'string') return;
      const known = info.get(m.tool_call_id);
      if (!known) return;
      const bodyBytes = bytes(m.content);
      results.push({ at, id: m.tool_call_id, step, info: known, body: m.content, bodyBytes, state: 'whole', kept: bodyBytes, ranged: ranged.get(known.name) ?? false });
    });

    // Everything but the results' bodies is counted once.
    const counted = new Set(results.map((r) => r.at));
    const fixed = messages.reduce((sum, m, at) => sum + (counted.has(at) ? 0 : contentBytes(m)), 0) + toolBytes;
    const rendered = new Map(results.map((r) => [r, bytes(render(r))]));
    let bodies = [...rendered.values()].reduce((a, b) => a + b, 0);
    const raw = (): number => Math.ceil((fixed + bodies) / bytes_per_token) + MESSAGE_TOKENS * messages.length;
    const estimate = (): number => Math.ceil(raw() * this.ratio);
    const set = (r: Result, state: Result['state'], kept = r.kept): void => {
      r.state = state;
      r.kept = kept;
      const length = bytes(render(r));
      bodies += length - rendered.get(r)!;
      rendered.set(r, length);
    };
    /** Cuts a result so it takes at most `limit` bytes, if that is smaller than it takes now. */
    const cutTo = (r: Result, limit: number): void => {
      const overhead = cutOverhead(r);
      const kept = Math.max(0, limit - overhead);
      if (kept + overhead < rendered.get(r)! && kept < r.bodyBytes) set(r, 'cut', kept);
    };
    const clear = (candidates: Result[], limit: number): void => {
      for (const r of candidates) {
        if (estimate() <= limit) return;
        set(r, 'cleared');
      }
    };

    // One step's reads share step_tokens, smallest first, counting what
    // each takes as sent, marks included.
    const reads = results.filter((r) => r.info.read);
    const steps = new Map<number, Result[]>();
    for (const r of reads) steps.set(r.step, [...(steps.get(r.step) ?? []), r]);
    const stepBytes = bytesFor(step_tokens);
    for (const group of steps.values()) {
      if (group.reduce((sum, r) => sum + rendered.get(r)!, 0) <= stepBytes) continue;
      let left = stepBytes;
      let count = group.length;
      for (const r of [...group].sort((a, b) => rendered.get(a)! - rendered.get(b)!)) {
        const share = Math.floor(left / count);
        count--;
        if (rendered.get(r)! > share) cutTo(r, share);
        left -= rendered.get(r)!;
      }
    }

    // Past the threshold, earlier turns' reads are set aside, oldest first,
    // keeping the most recent ones.
    const recent = new Set(reads.slice(-keep_results));
    clear(reads.filter((r) => !r.info.current && !recent.has(r)), clear_after_tokens);

    // To fit at all, any read but those of this turn's latest step may go,
    // and then the remaining bodies are cut, oldest first.
    const latest = reads.filter((r) => r.info.current).at(-1)?.step;
    clear(reads.filter((r) => r.state !== 'cleared' && r.step !== latest), room);
    for (const r of reads) {
      if (estimate() <= room) break;
      if (r.state === 'cleared') continue;
      const excess = bytesFor(estimate() - room) + Math.ceil(bytes_per_token);
      cutTo(r, Math.max(MIN_KEPT_BYTES + cutOverhead(r), rendered.get(r)! - excess));
    }

    this.lastRaw = raw();
    if (estimate() > room) return { ok: false, tokens: estimate(), reason: TOO_LONG, cause: 'history' };
    const out = messages.slice();
    for (const r of results) {
      const content = render(r);
      if (content !== r.body) out[r.at] = { ...(messages[r.at] as Extract<ChatMessage, { role: 'tool' }>), content };
    }
    return { ok: true, messages: out, tokens: estimate(), setAside: new Set(results.filter((r) => r.state === 'cleared').map((r) => r.id)) };
  }
}
