// One ood-api helper process, used by one run. Every call carries its own
// timeout. A child with a write in flight takes no further calls and is never
// killed. Closing ends its input, which a v2 server answers by dropping any
// request still in flight, so a close waits until every read and write has
// returned.
import { scrub, scrubError, scrubValue } from './scrub.js';
import { Client, type Tool } from '@modelcontextprotocol/client';
import { ChildTransport } from './transport.js';

/** Replaced with the package version when the bundle is built. */
declare const AGENT_VERSION: string;

/** A write's SDK timeout: far beyond any write limit, so the SDK never abandons one. */
export const WRITE_SDK_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export interface ToolResult {
  isError: boolean;
  text: string;
  /** The result's structuredContent, if it had any. It is never shown to the model. */
  structured?: unknown;
}

export class ChildBusy extends Error {
  constructor() {
    super('this tool helper has a write in flight');
  }
}

function resultText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((item: { type?: string; text?: string }) => (item.type === 'text' ? (item.text ?? '') : `[${item.type ?? 'content'} omitted]`))
    .join('\n');
}

function toolResult(result: { isError?: unknown; content?: unknown; structuredContent?: unknown }, token?: string): ToolResult {
  const text = resultText(result.content);
  return {
    isError: result.isError === true,
    text: token === undefined ? text : scrub(text, token),
    ...(result.structuredContent === undefined ? {} : { structured: token === undefined ? result.structuredContent : scrubValue(result.structuredContent, token) }),
  };
}

export class ToolChild {
  private writing = false;
  private reads = 0;
  private closed = false;

  /** The token this child was given, kept to scrub its answers; never a plain property. */
  readonly #token?: string;

  private constructor(
    private readonly client: Client,
    private readonly transport: ChildTransport,
    /** The protocol version the child and the agent agreed on, for logs and tests. */
    readonly protocolVersion: string,
    token?: string,
  ) {
    this.#token = token;
  }

  /**
   * With a token, the child is given it on descriptor 3 (`--token-fd 3`), or
   * in the variable `tokenEnv` names, never in its arguments; its answers and
   * standard error are scrubbed of it.
   */
  static async start(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, token?: string, tokenEnv?: string): Promise<ToolChild> {
    const transport = new ChildTransport(command, args, env, undefined, token, tokenEnv);
    const client = new Client({ name: 'ood-agent', version: AGENT_VERSION }, { versionNegotiation: { mode: 'auto' } });
    try {
      await client.connect(transport, { timeout: timeoutMs, maxTotalTimeout: timeoutMs });
    } catch (error) {
      // The child runs in its own group and may hold the token, so one that
      // did not start is stopped here, or it would outlive the agent.
      transport.kill();
      throw error;
    }
    return new ToolChild(client, transport, client.getNegotiatedProtocolVersion() ?? 'unknown', token);
  }

  /** Never serialized, so a stray JSON.stringify gets nothing of the child. */
  toJSON(): Record<string, never> {
    return {};
  }

  get busyWithWrite(): boolean {
    return this.writing;
  }

  async listTools(timeoutMs: number): Promise<Tool[]> {
    try {
      const { tools } = await this.client.listTools(undefined, { timeout: timeoutMs, maxTotalTimeout: timeoutMs });
      return this.#token === undefined ? tools : (scrubValue(tools, this.#token) as Tool[]);
    } catch (error) {
      throw scrubError(error, this.#token);
    }
  }

  /** Whether the server says it serves resources at all. */
  get offersResources(): boolean {
    return this.client.getServerCapabilities()?.resources !== undefined;
  }

  /** A resource's text, its parts joined; '' when it holds no text. */
  async readText(uri: string, timeoutMs: number): Promise<string> {
    if (this.writing) throw new ChildBusy();
    this.reads++;
    try {
      const { contents } = await this.client.readResource({ uri }, { timeout: timeoutMs, maxTotalTimeout: timeoutMs });
      const text = contents.map((part) => ('text' in part && typeof part.text === 'string' ? part.text : '')).join('\n');
      return this.#token === undefined ? text : scrub(text, this.#token);
    } catch (error) {
      throw scrubError(error, this.#token);
    } finally {
      this.reads--;
      this.endIfDone();
    }
  }

  async read(name: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<ToolResult> {
    if (this.writing) throw new ChildBusy();
    this.reads++;
    try {
      const result = await this.client.callTool({ name, arguments: args }, {
        timeout: timeoutMs,
        maxTotalTimeout: timeoutMs,
        ...(signal ? { signal } : {}),
      });
      return toolResult(result, this.#token);
    } catch (error) {
      throw scrubError(error, this.#token);
    } finally {
      this.reads--;
      this.endIfDone();
    }
  }

  /** Sends a write. No stop signal is passed: a write is never abandoned by the agent. */
  async write(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (this.writing) throw new ChildBusy();
    this.writing = true;
    try {
      const result = await this.client.callTool({ name, arguments: args }, {
        timeout: WRITE_SDK_TIMEOUT_MS,
        maxTotalTimeout: WRITE_SDK_TIMEOUT_MS,
      });
      return toolResult(result, this.#token);
    } catch (error) {
      throw scrubError(error, this.#token);
    } finally {
      this.writing = false;
      this.endIfDone();
    }
  }

  /** Ends the child once any read or write in flight has returned. */
  close(): void {
    this.closed = true;
    this.endIfDone();
  }

  private endIfDone(): void {
    if (this.closed && !this.writing && this.reads === 0) void this.transport.close();
  }

  /** Stops the child at once, for a read past its limit. Refused while a write is in flight. */
  kill(): void {
    if (this.writing) throw new ChildBusy();
    this.closed = true;
    this.transport.kill();
  }
}
