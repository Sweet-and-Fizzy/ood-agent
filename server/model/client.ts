// The site's chat completions endpoint. The library's retries are off and the
// whole call, stream included, is held to the model limit, so a retry is
// always a step the run takes and shows.
import OpenAI, { APIError } from 'openai';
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
}

export type ModelFailure = 'timeout' | 'stopped' | 'failed';

export class ModelError extends Error {
  constructor(
    readonly kind: ModelFailure,
    message: string,
  ) {
    super(message);
  }
}

export interface ModelOptions {
  baseURL: string;
  model: string;
  apiKey?: string | undefined;
  timeoutMs: number;
}

export class ModelClient {
  private readonly client: OpenAI;

  constructor(private readonly options: ModelOptions) {
    this.client = new OpenAI({
      baseURL: options.baseURL,
      apiKey: options.apiKey ?? 'none',
      maxRetries: 0,
      timeout: options.timeoutMs,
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
      if (signal.aborted) return new ModelError('stopped', 'stopped');
      if (limit.aborted) return new ModelError('timeout', `the model did not finish within ${this.options.timeoutMs / 1000} s`);
      if (error instanceof APIError && error.status !== undefined) {
        return new ModelError('failed', `the model endpoint answered ${error.status}`);
      }
      return new ModelError('failed', `the model endpoint could not be reached (${(error as Error).message})`);
    };

    const filter = new ThinkFilter();
    const calls: { name: string; arguments: string }[] = [];
    let text = '';
    let finish: string | null | undefined;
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
      const stream = await this.client.chat.completions.create(
        {
          model,
          messages,
          stream: true,
          ...(toolList.length > 0 ? { tools: toolList } : {}),
        },
        { signal: both },
      );
      let lastIndex = -1;
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        if (!choice) continue;
        if (choice.finish_reason) finish = choice.finish_reason;
        const delta = choice.delta;
        if (typeof delta?.content === 'string') emit(filter.push(delta.content));
        for (const part of delta?.tool_calls ?? []) {
          // Calls are paired by index within one response. A server that
          // sends no index starts a new call whenever a part carries an id.
          let index = part.index;
          if (typeof index !== 'number') index = part.id || lastIndex < 0 ? lastIndex + 1 : lastIndex;
          lastIndex = Math.max(lastIndex, index);
          const call = (calls[index] ??= { name: '', arguments: '' });
          if (part.function?.name) call.name += part.function.name;
          if (part.function?.arguments) call.arguments += part.function.arguments;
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
      toolCalls: calls.filter((call): call is ModelToolCall => call !== undefined),
      cutOff: finish === 'length',
    };
  }
}
