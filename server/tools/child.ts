// One ood-api helper process, used by one run. Every call carries its own
// timeout. A child with a write in flight takes no further calls and is never
// killed; it is closed by ending its input once the write returns.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { ChildTransport } from './transport.js';

/** A write's SDK timeout: far beyond any write limit, so the SDK never abandons one. */
export const WRITE_SDK_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export interface ToolResult {
  isError: boolean;
  text: string;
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

export class ToolChild {
  private writing = false;
  private closed = false;

  private constructor(
    private readonly client: Client,
    private readonly transport: ChildTransport,
  ) {}

  static async start(command: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<ToolChild> {
    const transport = new ChildTransport(command, env);
    const client = new Client({ name: 'ood-agent', version: '0.0.0' });
    await client.connect(transport, { timeout: timeoutMs, maxTotalTimeout: timeoutMs });
    return new ToolChild(client, transport);
  }

  get busyWithWrite(): boolean {
    return this.writing;
  }

  async listTools(timeoutMs: number): Promise<Tool[]> {
    const { tools } = await this.client.listTools(undefined, { timeout: timeoutMs, maxTotalTimeout: timeoutMs });
    return tools;
  }

  async read(name: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<ToolResult> {
    if (this.writing) throw new ChildBusy();
    const result = await this.client.callTool({ name, arguments: args }, undefined, {
      timeout: timeoutMs,
      maxTotalTimeout: timeoutMs,
      ...(signal ? { signal } : {}),
    });
    return { isError: result.isError === true, text: resultText(result.content) };
  }

  /** Sends a write. No stop signal is passed: a write is never abandoned by the agent. */
  async write(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (this.writing) throw new ChildBusy();
    this.writing = true;
    try {
      const result = await this.client.callTool({ name, arguments: args }, undefined, {
        timeout: WRITE_SDK_TIMEOUT_MS,
        maxTotalTimeout: WRITE_SDK_TIMEOUT_MS,
      });
      return { isError: result.isError === true, text: resultText(result.content) };
    } finally {
      this.writing = false;
      if (this.closed) void this.transport.close();
    }
  }

  /** Ends the child once any write in flight has returned. */
  close(): void {
    this.closed = true;
    if (!this.writing) void this.transport.close();
  }

  /** Stops the child at once, for a read past its limit. Refused while a write is in flight. */
  kill(): void {
    if (this.writing) throw new ChildBusy();
    this.closed = true;
    this.transport.kill();
  }
}
