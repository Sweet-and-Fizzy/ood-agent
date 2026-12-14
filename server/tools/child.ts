// One ood-api helper process, used by one run. Every call carries its own
// timeout. A child with a write in flight takes no further calls and is never
// killed. Closing ends its input, which a v2 server answers by dropping any
// request still in flight, so a close waits until every read and write has
// returned.
import { scrub, scrubError, scrubValue } from './scrub.js';
import { Client, StreamableHTTPClientTransport, type Tool } from '@modelcontextprotocol/client';
import { ChildTransport, type TokenPass } from './transport.js';

/** How long a server at a url is given to answer that its session is over. */
const END_SESSION_MS = 5000;

/** The most of one HTTP answer from a server at a url that is read; more ends the connection. */
export const MAX_REMOTE_ANSWER_BYTES = 8 * 1024 * 1024;

/** The most of an error's message kept, for the log and the model. */
const MAX_ERROR_CHARS = 500;

/**
 * An error's message cut short and on one line, since a server's error can
 * carry its whole answer, and a log line must not be made into several.
 */
function bounded(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const flat = error.message.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  const message = flat.length > MAX_ERROR_CHARS ? `${flat.slice(0, MAX_ERROR_CHARS)}…` : flat;
  if (message === error.message) return error;
  // Changed in place, so its kind still says what happened; one whose message cannot change is replaced.
  try {
    error.message = message;
    return error;
  } catch {
    return Object.assign(new Error(message, { cause: error }), { name: error.name });
  }
}

/**
 * A server at a url refused the user's token (HTTP 401). It carries the
 * refused secret, so the token can be marked rejected, but never in its
 * message. Named as the SDK's UnauthorizedError, which the SDK passes on as
 * it is rather than wrapping it.
 */
export class TokenRefused extends Error {
  readonly #secret: string;

  /**
   * The provider's `error: error_description` from the 401, scrubbed, free of
   * control characters and at most 200 long. For the log only, never the model.
   */
  readonly detail?: string;

  constructor(display: string, secret: string, detail?: string) {
    super(`${display} refused your sign-in. Use Connect ${display} to sign in again.`);
    this.name = 'UnauthorizedError';
    this.#secret = secret;
    this.detail = detail;
  }

  /** The token that was refused; a getter, so it is in no listing or serialization of the error. */
  get secret(): string {
    return this.#secret;
  }
}

/**
 * A server at a url answered 403 insufficient_scope: the token is fine, but
 * the site's sign-in does not ask for a permission this call needs.
 */
export class ScopeMissing extends Error {
  constructor(display: string, readonly scope?: string) {
    super(`${display} needs a permission the site hasn't set up${scope ? ` (${scope})` : ''}. Ask your site's support to add it.`);
    this.name = 'ScopeMissing';
  }
}

/** The scope a 403's `WWW-Authenticate: Bearer error="insufficient_scope"` names, or null when it is not one. */
function missingScope(response: Response): { scope?: string } | null {
  const challenge = response.headers.get('www-authenticate') ?? '';
  if (!/^\s*bearer\b/i.test(challenge) || !/\berror\s*=\s*"?insufficient_scope"?/i.test(challenge)) return null;
  const scope = /\bscope\s*=\s*"([^"]*)"/i.exec(challenge)?.[1] ?? /\bscope\s*=\s*([^\s,"]+)/i.exec(challenge)?.[1];
  return scope ? { scope } : {};
}

/** The `error` and `error_description` of a 401's Bearer challenge, scrubbed, plain and capped at 200 characters. */
function refusalDetail(response: Response, token: string): string | undefined {
  const challenge = response.headers.get('www-authenticate') ?? '';
  if (!/^\s*bearer\b/i.test(challenge)) return undefined;
  const param = (name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|([^\\s,"]+))`, 'i').exec(challenge);
  const error = param('error')?.slice(1).find((v) => v !== undefined);
  const description = param('error_description')?.slice(1).find((v) => v !== undefined);
  const text = [error, description].filter((part): part is string => part !== undefined && part !== '').join(': ');
  // eslint-disable-next-line no-control-regex
  const plain = scrub(text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ''), token).slice(0, 200);
  return plain === '' ? undefined : plain;
}

/**
 * fetch for a server at a url: no redirects, since the site named this
 * address and no other, and no more than MAX_REMOTE_ANSWER_BYTES of any
 * answer, so a server that sends without end cannot fill the per-user
 * server's memory. Past the cap the download stops and `overflow` ends the
 * connection, so a request waiting on a stream of events fails at once
 * rather than at its timeout. With a token, every request carries it as a
 * bearer token, and a 401 becomes TokenRefused; an insufficient-scope 403
 * becomes ScopeMissing.
 */
function remoteFetch(overflow: () => void, display: string, token?: string) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    // The SDK passes a URL or string, never a Request, so init.headers is every header the request has.
    const headers = new Headers(init?.headers);
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
    const response = await fetch(input, { ...init, headers, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel();
      throw new Error(`the server answered with a redirect to ${response.headers.get('location') ?? 'another address'}, which is not followed; give its exact address`);
    }
    if (response.status === 401 && token !== undefined) {
      void response.body?.cancel();
      throw new TokenRefused(display, token, refusalDetail(response, token));
    }
    const missing = response.status === 403 && token !== undefined ? missingScope(response) : null;
    if (missing) {
      void response.body?.cancel();
      // The scope is the server's own text, so it is scrubbed like the rest of what it sends.
      throw new ScopeMissing(display, missing.scope === undefined ? undefined : scrub(missing.scope, token ?? ''));
    }
    if (!response.body) return response;
    let seen = 0;
    const capped = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen <= MAX_REMOTE_ANSWER_BYTES) return controller.enqueue(chunk);
        controller.error(new Error(`the server's answer was over ${MAX_REMOTE_ANSWER_BYTES} bytes`));
        overflow();
      },
    }));
    return new Response(capped, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

/** A TokenRefused or ScopeMissing that is the error or among its causes. */
function refusalIn(error: unknown): TokenRefused | ScopeMissing | undefined {
  for (let at = error, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth++) {
    if (at instanceof TokenRefused || at instanceof ScopeMissing) return at;
  }
  return undefined;
}

/**
 * What a url server's child, given a token, throws: a refusal as itself, and
 * anything else as a fresh error with only its name and scrubbed message,
 * since the SDK keeps a failed answer's whole body in an error's data and cause.
 */
function remoteError(error: unknown, token: string): Error {
  const refusal = refusalIn(error);
  if (refusal) return refusal;
  const copy = new Error(scrub(error instanceof Error ? error.message : String(error), token));
  if (error instanceof Error) copy.name = error.name;
  return copy;
}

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
  private ended = false;

  /** The token this child was given, kept to scrub its answers; never a plain property. */
  readonly #token?: string;

  private constructor(
    private readonly client: Client,
    private readonly transport: ChildTransport | StreamableHTTPClientTransport,
    /** The protocol version the child and the agent agreed on, for logs and tests. */
    readonly protocolVersion: string,
    token?: string,
  ) {
    this.#token = token;
  }

  /**
   * With a token, the child is given it on descriptor 3 (`--token-fd 3`), or
   * as `pass` says, in a variable or a file, never in its arguments; its
   * answers and standard error are scrubbed of it.
   */
  static async start(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, token?: string, pass?: TokenPass): Promise<ToolChild> {
    const transport = new ChildTransport(command, args, env, undefined, token, pass);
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

  /**
   * Connects to a server at a url over MCP's Streamable HTTP. With a token,
   * every request carries it, and its answers, its errors and its log lines
   * are scrubbed of it.
   */
  static async connect(url: string, timeoutMs: number, token?: string, display?: string): Promise<ToolChild> {
    // No reconnecting: a session lasts one run, and a server must not be able to make the agent call it back without end.
    // The delays are required by the type and unused with maxRetries 0.
    const transport: StreamableHTTPClientTransport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: remoteFetch(() => void transport.close(), display ?? new URL(url).host, token),
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    });
    const client = new Client({ name: 'ood-agent', version: AGENT_VERSION }, { versionNegotiation: { mode: 'auto' } });
    // Failures outside a request, such as the event stream ending, go to the log, cut short.
    client.onerror = (error) => {
      // A refused token or missing scope is logged once per run where the run handles it.
      if (refusalIn(error) !== undefined) return;
      const message = (bounded(scrubError(error, token)) as Error).message;
      // Reconnecting is off, so the SDK's note that it has given up says nothing the failed call does not.
      if (message.startsWith('Maximum reconnection attempts')) return;
      process.stderr.write(`ood-agent: tool server at ${new URL(url).host}: ${message}\n`);
    };
    try {
      await client.connect(transport, { timeout: timeoutMs, maxTotalTimeout: timeoutMs });
    } catch (error) {
      void transport.close();
      // The SDK wraps what fails its first, version-finding request; a refusal is passed on as itself.
      throw bounded(token === undefined ? (refusalIn(error) ?? error) : remoteError(error, token));
    }
    return new ToolChild(client, transport, client.getNegotiatedProtocolVersion() ?? 'unknown', token);
  }

  /** An error from a call, cut short and scrubbed; a url server's, given a token, rebuilt with nothing of its answer but the message. */
  #surfaced(error: unknown): unknown {
    if (this.#token !== undefined && this.transport instanceof StreamableHTTPClientTransport) return bounded(remoteError(error, this.#token));
    return bounded(scrubError(error, this.#token));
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
      throw this.#surfaced(error);
    }
  }

  /** The instructions the server sent when it connected, scrubbed of the token; undefined when it sent none. */
  instructions(): string | undefined {
    // Typed as a string, but it is the server's; anything else counts as none.
    const sent: unknown = this.client.getInstructions();
    const text = typeof sent === 'string' ? sent.trim() : '';
    if (!text) return undefined;
    return this.#token === undefined ? text : scrub(text, this.#token);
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
      throw this.#surfaced(error);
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
      throw this.#surfaced(error);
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
      throw this.#surfaced(error);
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
    if (!this.closed || this.writing || this.reads > 0 || this.ended) return;
    this.ended = true;
    const transport = this.transport;
    // A server at a url is told the session is over, as far as it answers, then the connection ends.
    if (transport instanceof ChildTransport) void transport.close();
    else {
      // Told the session is over, but not waited on for long: closing aborts a request still waiting.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const told = transport.terminateSession().catch(() => {});
      void Promise.race([told, new Promise((resolve) => { timer = setTimeout(resolve, END_SESSION_MS).unref(); })]).finally(() => {
        clearTimeout(timer);
        void transport.close();
      });
    }
  }

  /** Stops the child at once, for a read past its limit. Refused while a write is in flight. */
  kill(): void {
    if (this.writing) throw new ChildBusy();
    this.closed = true;
    // A server at a url has no process to stop; its connection is ended, and its session left to expire.
    this.ended = true;
    if (this.transport instanceof ChildTransport) this.transport.kill();
    else void this.transport.close();
  }
}
