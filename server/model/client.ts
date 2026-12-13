// The site's chat completions endpoint. The library's retries are off and the
// whole call, stream included, is held to the model limit, so a retry is
// always a step the run takes and shows. The one exception is a request
// refused because it asked for token usage, which is sent again once
// without asking.
import OpenAI, { APIConnectionError, APIError } from 'openai';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import { ThinkFilter } from './think.js';

export type ChatMessage = ChatCompletionMessageParam;

export interface ModelTool {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

/** A tool call as the model sent it. Its arguments are raw, unparsed text. */
export interface ModelToolCall {
  name: string;
  arguments: string;
}

export interface ModelReply {
  text: string;
  toolCalls: ModelToolCall[];
  /** The response ended at the model's length limit, so any tool call in it may be truncated. */
  cutOff: boolean;
  /** The prompt's size in tokens, when the endpoint reports usage. */
  promptTokens?: number;
}

export type ModelFailure = 'timeout' | 'stopped' | 'failed';

export class ModelError extends Error {
  constructor(
    readonly kind: ModelFailure,
    message: string,
    /** The endpoint refused the request as too long for the model's context. */
    readonly tooLong = false,
    /** The endpoint's own words, on one line and clipped, for the operator's log. */
    readonly detail?: string,
    /** The HTTP status the endpoint answered with, when it answered. */
    readonly status?: number,
    /** The endpoint could not be reached at all. */
    readonly network?: boolean,
  ) {
    super(message);
  }
}

/**
 * How endpoints word a refusal of a prompt longer than the model's context,
 * such as "maximum context length is 8192 tokens" or "prompt is too long:
 * 210000 tokens > 200000 maximum". A complaint about max_tokens or a
 * malformed message is not one, even when it mentions tokens.
 */
const TOO_LONG = /context[ _-]?length|maximum context|context window|prompt is too long|\d[\d,]*\s*tokens\b[^.]*\b(context|maximum)\b|\b(context|maximum)\b[^.]*\d[\d,]*\s*tokens\b/i;
const DETAIL_CHARS = 300;

/** An endpoint's error message on one line, at most DETAIL_CHARS long. */
function detailOf(message: string): string {
  const line = message.replace(/\s+/g, ' ').trim();
  return line.length > DETAIL_CHARS ? `${line.slice(0, DETAIL_CHARS)}…` : line;
}
/**
 * The request never reached an endpoint: the library's connection error, but
 * not our own refusal to follow a redirect, which is a misconfigured address.
 */
function connectFailure(error: unknown): boolean {
  if (!(error instanceof APIConnectionError)) return false;
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (/redirect/i.test(cause.message)) return false;
  }
  return true;
}
/** How endpoints word a refusal of the usage request. */
const USAGE_REFUSED = /stream_options|include_usage/i;

/**
 * The most tool calls one reply may carry, numbered 0 to MAX_CALLS - 1. A
 * reply that numbers a call outside that range is refused as malformed.
 */
export const MAX_CALLS = 64;
/**
 * The most a reply may hold, counting its text (reasoning in think tags
 * included) and every tool call's name and arguments, in UTF-8 bytes. A long
 * answer or a large file written in one call is well under 200 KB, so 1 MiB
 * leaves plenty of room while keeping what one reply can add to memory and to
 * the saved conversation bounded.
 */
export const MAX_REPLY_BYTES = 1024 * 1024;

export interface ModelOptions {
  baseURL: string;
  model: string;
  apiKey?: string | undefined;
  timeoutMs: number;
  /** Sent as max_tokens, the most the reply may use; not sent when unset. */
  maxTokens?: number | undefined;
}

export class ModelClient {
  private readonly client: OpenAI;
  /** Models whose endpoint refused a request for token usage; requests for them no longer ask. */
  private readonly usageRefused = new Set<string>();

  constructor(private readonly options: ModelOptions) {
    this.client = new OpenAI({
      baseURL: options.baseURL,
      apiKey: options.apiKey ?? 'none',
      maxRetries: 0,
      timeout: options.timeoutMs,
      // The endpoint is the one the site configured; an answer that points
      // elsewhere is a failure, not somewhere to send the conversation.
      fetchOptions: { redirect: 'error' },
      ...(options.apiKey === undefined ? { defaultHeaders: { authorization: null } } : {}),
    });
  }

  /**
   * Streams one response. Visible text goes to onText as it arrives, with
   * reasoning removed; tool calls are returned whole once the stream ends.
   */
  async reply(
    messages: ChatMessage[],
    tools: ModelTool[],
    signal: AbortSignal,
    onText: (text: string) => void,
    model = this.options.model,
  ): Promise<ModelReply> {
    const limit = AbortSignal.timeout(this.options.timeoutMs);
    const both = AbortSignal.any([signal, limit]);
    const failure = (error: unknown): ModelError => {
      if (error instanceof ModelError) return error;
      if (signal.aborted) return new ModelError('stopped', 'stopped');
      if (limit.aborted) return new ModelError('timeout', `the model did not finish within ${this.options.timeoutMs / 1000} s`);
      if (error instanceof APIError && error.status !== undefined) {
        const tooLong = (error.status === 400 || error.status === 413 || error.status === 422) && TOO_LONG.test(error.message);
        return new ModelError('failed', `the model endpoint answered ${error.status}${tooLong ? ': the request is too long for the model' : ''}`, tooLong, detailOf(error.message), error.status);
      }
      return new ModelError('failed', `the model endpoint could not be reached (${(error as Error).message})`, false, undefined, undefined, connectFailure(error));
    };

    const filter = new ThinkFilter();
    const calls = new Map<number, ModelToolCall>();
    let bytes = 0;
    const count = (piece: string): void => {
      bytes += Buffer.byteLength(piece, 'utf8');
      if (bytes > MAX_REPLY_BYTES) throw new ModelError('failed', `the model's reply was longer than ${MAX_REPLY_BYTES / (1024 * 1024)} MiB`);
    };
    let text = '';
    let finish: string | null | undefined;
    let promptTokens: number | undefined;
    const emit = (piece: string): void => {
      if (piece === '') return;
      text += piece;
      onText(piece);
    };

    try {
      const toolList: ChatCompletionTool[] = tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, ...(tool.description ? { description: tool.description } : {}), parameters: tool.parameters },
      }));
      const request = (askUsage: boolean) =>
        this.client.chat.completions.create(
          {
            model,
            messages,
            stream: true,
            ...(askUsage ? { stream_options: { include_usage: true } } : {}),
            ...(this.options.maxTokens !== undefined ? { max_tokens: this.options.maxTokens } : {}),
            ...(toolList.length > 0 ? { tools: toolList } : {}),
          },
          { signal: both },
        );
      const askUsage = !this.usageRefused.has(model);
      let stream: Awaited<ReturnType<typeof request>>;
      try {
        stream = await request(askUsage);
      } catch (error) {
        const refused = error instanceof APIError && (error.status === 400 || error.status === 422) && USAGE_REFUSED.test(error.message);
        if (!askUsage || !refused || both.aborted) throw error;
        this.usageRefused.add(model);
        stream = await request(false);
      }
      let lastIndex = -1;
      for await (const chunk of stream) {
        const tokens = chunk.usage?.prompt_tokens;
        if (typeof tokens === 'number' && tokens > 0) promptTokens = tokens;
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finish = choice.finish_reason;
        const delta = choice.delta;
        if (typeof delta?.content === 'string') {
          count(delta.content);
          emit(filter.push(delta.content));
        }
        for (const part of delta?.tool_calls ?? []) {
          // Calls are paired by index within one response. A server that
          // sends no index starts a new call whenever a part carries an id.
          let index = part.index;
          if (typeof index !== 'number') index = part.id || lastIndex < 0 ? lastIndex + 1 : lastIndex;
          if (!Number.isInteger(index) || index < 0 || index >= MAX_CALLS) {
            throw new ModelError('failed', `the model sent a malformed reply (a tool call numbered outside 0 to ${MAX_CALLS - 1})`);
          }
          lastIndex = Math.max(lastIndex, index);
          let call = calls.get(index);
          if (!call) calls.set(index, (call = { name: '', arguments: '' }));
          const name = part.function?.name;
          const args = part.function?.arguments;
          if (typeof name === 'string' && name !== '') {
            count(name);
            call.name += name;
          }
          if (typeof args === 'string' && args !== '') {
            count(args);
            call.arguments += args;
          }
        }
      }
    } catch (error) {
      throw failure(error);
    }
    // The library ends a stream quietly when it is aborted, so a stream that
    // ended because of a stop or the limit is checked here.
    if (both.aborted) throw failure(undefined);
    emit(filter.end());
    return {
      text,
      toolCalls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call),
      cutOff: finish === 'length',
      ...(promptTokens !== undefined ? { promptTokens } : {}),
    };
  }
}
