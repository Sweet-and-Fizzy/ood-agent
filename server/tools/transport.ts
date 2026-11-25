// A stdio transport for ood-api's helper. Unlike the SDK's, it starts the
// child in its own process group, so a signal meant for the agent does not
// reach a write in flight, and closing it only ends the child's input.
import { spawn, type ChildProcess } from 'node:child_process';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export class ChildTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;

  private child?: ChildProcess;
  private readonly buffer = new ReadBuffer({ maxBufferSize: MAX_MESSAGE_BYTES });
  private exited = false;

  constructor(
    private readonly command: string,
    private readonly env: NodeJS.ProcessEnv,
    /** Where the child's standard error goes; ood-api writes its audit records there. */
    private readonly stderr: (chunk: Buffer) => void = (chunk) => process.stderr.write(chunk),
  ) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.command, [], {
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
      this.child = child;
      child.once('spawn', () => resolve());
      child.once('error', (error) => {
        if (this.exited) return;
        this.exited = true;
        reject(error);
        this.onerror?.(error);
        this.onclose?.();
      });
      child.once('close', () => {
        if (this.exited) return;
        this.exited = true;
        this.onclose?.();
      });
      child.stdout?.on('data', (chunk: Buffer) => {
        try {
          this.buffer.append(chunk);
          for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) {
            this.onmessage?.(message);
          }
        } catch (error) {
          this.onerror?.(error as Error);
        }
      });
      child.stderr?.on('data', this.stderr);
      child.stdin?.on('error', (error) => this.onerror?.(error));
    });
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.child?.stdin;
      if (!stdin || this.exited) {
        reject(new Error('the tool helper is not running'));
        return;
      }
      stdin.write(serializeMessage(message), (error) => (error ? reject(error) : resolve()));
    });
  }

  /** Ends the child's input; the helper exits once its current call returns. */
  async close(): Promise<void> {
    this.child?.stdin?.end();
  }

  /** Stops the child and its process group. Only for a child with no write in flight. */
  kill(): void {
    const pid = this.child?.pid;
    if (pid === undefined || this.exited) return;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      this.child?.kill('SIGKILL');
    }
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }
}
