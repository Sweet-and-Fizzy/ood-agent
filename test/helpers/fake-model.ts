// A scripted chat completions server. Each request takes the next step of the
// script and streams it back. It refuses a history that chat completions
// would refuse, such as a tool call with no tool message after it.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ScriptedCall {
  name: string;
  arguments: string;
  /** Sent as the call's id; defaults to call_0 for every call, as the campus model does. */
  id?: string;
}

export interface Step {
  text?: string;
  /** Sent inside <think> tags before the text. */
  think?: string;
  /** Sent in a separate reasoning field, as some servers do. */
  reasoning?: string;
  toolCalls?: ScriptedCall[];
  finish?: 'stop' | 'tool_calls' | 'length';
  /** Waits this long before the first byte. */
  delayMs?: number;
  /** Answers with this HTTP status and no stream. */
  status?: number;
  /** The error message sent with `status`. */
  error?: string;
  /** Closes the connection without answering, as a network failure does. */
  drop?: boolean;
  /** Sends the text and then never ends, until the client goes away. */
  hang?: boolean;
  /** Reports this prompt size in a usage chunk, when the request asked for usage. */
  promptTokens?: number;
  /** Deltas sent as they are, after the text and tool calls, for replies the script can't otherwise shape. */
  deltas?: Array<Record<string, unknown>>;
}

export interface FakeModelOptions {
  /** Answers 400 to any request that carries stream_options, as some servers do. */
  refuseStreamOptions?: boolean;
}

export interface Received {
  messages: Array<Record<string, unknown>>;
  tools: string[];
  /** Each offered tool's function definition, as sent. */
  toolDefinitions: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }>;
  authorization: string | undefined;
  aborted: boolean;
  /** Whether the request asked for usage with stream_options. */
  askedUsage: boolean;
  maxTokens: number | undefined;
}

export interface FakeModel {
  url: string;
  received: Received[];
  push(...steps: Step[]): void;
  /**
   * Answers for the injection check, which runs beside the conversation's
   * own requests and so has its own queue. With none left it finds no
   * instructions.
   */
  pushCheck(...steps: Step[]): void;
  /** The requests that were the injection check's. */
  checks(): Received[];
  /** The requests that were the conversation's, not the check's. */
  conversation(): Received[];
  close(): Promise<void>;
}

function historyProblem(messages: Array<Record<string, unknown>>): string | undefined {
  let waiting: string[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      const id = String(message.tool_call_id);
      if (!waiting.includes(id)) return `tool message for ${id} answers no call`;
      waiting = waiting.filter((w) => w !== id);
      continue;
    }
    if (waiting.length > 0) return `tool calls ${waiting.join(', ')} have no tool message`;
    const calls = message.tool_calls as Array<{ id: string }> | undefined;
    if (message.role === 'assistant' && calls && calls.length > 0) {
      const ids = calls.map((c) => c.id);
      if (new Set(ids).size !== ids.length) return 'an assistant message repeats a tool call id';
      waiting = ids;
    }
  }
  if (waiting.length > 0) return `tool calls ${waiting.join(', ')} have no tool message`;
  return undefined;
}

function pieces(text: string, size = 7): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size));
  return out;
}

const NO_INSTRUCTIONS = '{"contains_instructions": false, "quote": ""}';

/** A request from the injection check, told apart by its system prompt. */
export function isCheck(record: Received): boolean {
  const system = record.messages[0];
  return system?.role === 'system' && String(system.content).startsWith('You check text that an AI assistant read');
}

async function body(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts).toString('utf8');
}

export async function startFakeModel(options: FakeModelOptions = {}): Promise<FakeModel> {
  const script: Step[] = [];
  const checkScript: Step[] = [];
  const received: Received[] = [];
  const server: Server = createServer((request, response) => {
    void (async () => {
      const raw = JSON.parse(await body(request)) as {
        messages: Array<Record<string, unknown>>;
        tools?: Array<{ function: { name: string; description?: string; parameters?: Record<string, unknown> } }>;
        stream_options?: { include_usage?: boolean };
        max_tokens?: number;
      };
      const record: Received = {
        messages: raw.messages,
        tools: (raw.tools ?? []).map((t) => t.function.name),
        toolDefinitions: (raw.tools ?? []).map((t) => t.function),
        authorization: request.headers.authorization,
        aborted: false,
        askedUsage: raw.stream_options?.include_usage === true,
        maxTokens: raw.max_tokens,
      };
      received.push(record);
      response.on('close', () => {
        if (!response.writableFinished) record.aborted = true;
      });
      if (options.refuseStreamOptions && raw.stream_options !== undefined) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: "unknown field 'stream_options'" } }));
        return;
      }
      const problem = historyProblem(raw.messages);
      if (problem) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: problem } }));
        return;
      }
      const step = isCheck(record) ? (checkScript.shift() ?? { text: NO_INSTRUCTIONS }) : (script.shift() ?? { text: 'no step scripted' });
      if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
      if (step.drop) {
        request.socket.destroy();
        return;
      }
      if (step.status) {
        response.writeHead(step.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: step.error ?? 'scripted failure' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta: Record<string, unknown>, finish: string | null = null): void => {
        response.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      };
      send({ role: 'assistant' });
      if (step.reasoning) send({ reasoning_content: step.reasoning });
      const visible = (step.think ? `<think>${step.think}</think>\n\n` : '') + (step.text ?? '');
      for (const piece of pieces(visible)) send({ content: piece });
      if (step.hang) return;
      (step.toolCalls ?? []).forEach((call, index) => {
        send({ tool_calls: [{ index, id: call.id ?? 'call_0', type: 'function', function: { name: call.name, arguments: '' } }] });
        for (const piece of pieces(call.arguments, 5)) send({ tool_calls: [{ index, function: { arguments: piece } }] });
      });
      for (const delta of step.deltas ?? []) send(delta);
      send({}, step.finish ?? (step.toolCalls?.length ? 'tool_calls' : 'stop'));
      if (step.promptTokens !== undefined && record.askedUsage) {
        const usage = { prompt_tokens: step.promptTokens, completion_tokens: 1, total_tokens: step.promptTokens + 1 };
        response.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake', choices: [], usage })}\n\n`);
      }
      response.end('data: [DONE]\n\n');
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    received,
    push: (...steps) => script.push(...steps),
    pushCheck: (...steps) => checkScript.push(...steps),
    checks: () => received.filter(isCheck),
    conversation: () => received.filter((r) => !isCheck(r)),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
