// A stdio transport for ood-api's helper. Unlike the SDK's, it starts the
// child in its own process group, so a signal meant for the agent does not
// reach a write in flight, and closing it only ends the child's input. A
// token, when given, goes to the child on an inherited pipe at descriptor 3,
// since a child's arguments and environment stay readable from /proc.
import { spawn, type ChildProcess } from 'node:child_process';
import { scrubbingSink } from './scrub.js';
import { removeTokenFile } from './token-file.js';
import type { Writable } from 'node:stream';
import { ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from '@modelcontextprotocol/client';

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
/** How long a closed child has to exit on its own before it is killed. */
export const CLOSE_GRACE_MS = 5000;

/**
 * How a child gets its token, other than on descriptor 3: in one variable, or
 * in a file already written whose path is in one variable. The transport
 * deletes the file when the child exits.
 */
export type TokenPass = { env: string } | { file: string; path: string };

export class ChildTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;

  private child?: ChildProcess;
  private readonly buffer = new ReadBuffer({ maxBufferSize: MAX_MESSAGE_BYTES });
  private exited = false;
  /** Held only until it is given to the child; never a plain property, so inspect and JSON cannot show it. */
  #token?: string;
  /** How the token goes to the child; unset, on descriptor 3. */
  readonly #pass?: TokenPass;
  /** Writes what is left of the child's standard error, scrubbed, when it exits. */
  #flush?: () => void;
  private readonly stderr: (chunk: Buffer) => void;

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly env: NodeJS.ProcessEnv,
    /** Where the child's standard error goes; ood-api writes its audit records there. */
    stderr: (chunk: Buffer) => void = (chunk) => process.stderr.write(chunk),
    token?: string,
    pass?: TokenPass,
  ) {
    this.#token = token;
    this.#pass = pass;
    if (token === undefined) {
      this.stderr = stderr;
    } else {
      // A server given a token may print it; its standard error is scrubbed a line at a time.
      const scrubbing = scrubbingSink(token, (text) => stderr(Buffer.from(text, 'utf8')));
      this.stderr = scrubbing.sink;
      this.#flush = scrubbing.flush;
    }
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const pass = this.#token === undefined ? undefined : this.#pass;
      const token = pass === undefined ? this.#token : undefined;
      const env = pass === undefined ? this.env
        : 'path' in pass ? { ...this.env, [pass.file]: pass.path }
        : { ...this.env, [pass.env]: this.#token };
      if (pass !== undefined) this.#token = undefined;
      let child: ChildProcess;
      try {
        child = spawn(this.command, token === undefined ? this.args : [...this.args, '--token-fd', '3'], {
          env,
          stdio: token === undefined ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'pipe'],
          detached: true,
        });
      } catch (error) {
        // Thrown before a child exists, as for an argument list too long, so no close will come.
        this.#token = undefined;
        this.#removeFile();
        reject(error);
        return;
      }
      this.child = child;
      // A helper that exits before reading its token (a bad config, a refused
      // token) breaks this pipe; that must not become an unhandled error. The
      // start then fails as any other does, when the child closes.
      const tokenPipe = token === undefined ? undefined : (child.stdio[3] as Writable | null | undefined);
      tokenPipe?.on('error', (error: NodeJS.ErrnoException) => {
        process.stderr.write(`ood-agent: the tool helper's token pipe failed (${error.code ?? 'error'})\n`);
      });
      child.once('spawn', () => {
        tokenPipe?.end(`${token}\n`);
        this.#token = undefined;
        resolve();
      });
      child.once('error', (error) => {
        this.#token = undefined;
        this.#removeFile();
        if (this.exited) return;
        this.exited = true;
        reject(error);
        this.onerror?.(error);
        this.onclose?.();
      });
      child.once('close', () => {
        this.#removeFile();
        if (this.exited) return;
        this.exited = true;
        this.#flush?.();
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

  #removeFile(): void {
    if (this.#pass !== undefined && 'path' in this.#pass) removeTokenFile(this.#pass.path);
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

  /**
   * Ends the child's input; the helper exits once its current call returns.
   * One still running after CLOSE_GRACE_MS, which ignored the end of its
   * input, is killed with its process group, so it cannot keep a token.
   */
  async close(): Promise<void> {
    this.child?.stdin?.end();
    setTimeout(() => this.kill(), CLOSE_GRACE_MS).unref();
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

  /** Never serialized, so a stray JSON.stringify gets nothing of the child. */
  toJSON(): Record<string, never> {
    return {};
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }
}
