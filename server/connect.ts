// Connections to services that tool servers reach on the user's behalf, and
// the environment an extra tool server's child gets. A token is held only
// here, in memory, and handed to its server's child on an inherited pipe.
import { spawn } from 'node:child_process';
import type { StartServer } from './agent/run.js';
import { BASE_ENV, type OAuth, type Settings, type ToolServer } from './settings.js';
import { MAIN, chosen, ensureFresh, usable } from './oauth.js';
import { ToolChild } from './tools/child.js';
// Defined beside the fetch that throws them, so the two modules do not import each other.
export { ScopeMissing, TokenRefused } from './tools/child.js';
import { globusTokenFile, lacksFileDetails, type FileToken, type TokenFiles } from './tools/token-file.js';
import type { TokenPass } from './tools/transport.js';

/** A connection is named by the tool server it is for. */
export type ConnectionKind = string;

/** The agent's own variables an extra server's child is given, when they are set; TZ comes from the run. */
const AGENT_ENV = BASE_ENV.filter((name) => name !== 'TZ');

/**
 * What a user connected for a server. Tokens are named, so a sign-in that
 * gives one per service, as OAuth providers such as Globus do, fits beside a
 * pasted one, named `token`. `verified` says a check confirmed it.
 */
export interface Credential {
  /**
   * `renewFailedAt`: when renewing it last failed for a reason that may pass, such as the provider being down.
   * `rejectedAt`: when the server refused this access token. `afterRejection`: it came from a renewal a rejection forced.
   */
  tokens: Record<string, { secret: string; expiresAt?: number; refresh?: string; renewFailedAt?: number; scope?: string; rejectedAt?: number; afterRejection?: true }>;
  verified: boolean;
  /** Who the provider says signed in, for the page; never checked against the Unix user. */
  account?: string;
  /** The ID token's subject, which Globus's token storage file names the user by. */
  identity?: string;
  /** The name of the provider's main token, its resource server; every credential a sign-in builds names the chosen token here, which is why reject and the sign-in key use it. */
  main?: string;
}

/**
 * Whether a server is connected, as the page and the model are told: a pasted
 * token while held, and a sign-in only while it can still give a token.
 */
export function connectedFor(server: ToolServer, connections: Connections, kind: ConnectionKind): boolean {
  const oauth = server.connect?.oauth;
  if (!oauth) return connections.connected(kind);
  const credential = connections.credential(kind);
  if (!usable(oauth, credential)) return false;
  // A server given a token file needs details a sign-in from before the file
  // was supported did not keep; until the user connects again it reads as not connected.
  return !(server.connect && 'file' in server.connect.pass_as && fileToken(oauth, credential) === undefined);
}

/**
 * Whether a sign-in is held but can no longer give its server a token: the
 * server refused it, it ended with nothing to renew it, renewing it failed, or
 * it lacks what a token file needs. Derived, never stored, so a renewal or a
 * new sign-in clears it. A pasted token is never broken: nothing refuses or renews it.
 */
export function isBroken(server: ToolServer, connections: Connections, kind: ConnectionKind): boolean {
  if (!server.connect?.oauth || connections.credential(kind) === undefined) return false;
  return !connectedFor(server, connections, kind);
}

/** What a token file holds for a sign-in, or undefined when the sign-in cannot fill one. */
function fileToken(oauth: OAuth, credential: Credential | undefined): FileToken | undefined {
  if (!credential) return undefined;
  const resourceServer = chosen(oauth, credential);
  const held = credential.tokens[resourceServer];
  if (!held) return undefined;
  const token = { resourceServer, secret: held.secret, expiresAt: held.expiresAt, scope: held.scope, identity: credential.identity };
  return lacksFileDetails(token) ? undefined : token;
}

/** What tells one sign-in from another: its main token's refresh token, or its secret when it has none. */
function signInKey(credential: Credential): string | undefined {
  const token = credential.tokens[credential.main ?? MAIN];
  return token === undefined ? undefined : (token.refresh ?? token.secret);
}

/** The name a pasted token is kept under. */
export const PASTED = 'token';

export class Connections {
  readonly #tokens = new Map<ConnectionKind, Credential>();
  // Bumped by every set and clear, so a token checked while the connection
  // changed is not set over that change.
  readonly #generations = new Map<ConnectionKind, number>();
  readonly #listeners = new Set<(kind: ConnectionKind) => void>();

  /** The secret the server is given: the pasted token, or the named one of a sign-in's tokens. */
  get(kind: ConnectionKind, name: string = PASTED): string | undefined {
    return this.#tokens.get(kind)?.tokens[name]?.secret;
  }

  /** The whole credential, for a sign-in's refresh and revoke. */
  credential(kind: ConnectionKind): Credential | undefined {
    return this.#tokens.get(kind);
  }

  account(kind: ConnectionKind): string | undefined {
    return this.#tokens.get(kind)?.account;
  }

  /** Sets a whole credential only if nothing set or cleared the connection since `generation`. */
  setCredentialIf(kind: ConnectionKind, credential: Credential, generation: number): boolean {
    if (this.generation(kind) !== generation) return false;
    this.#tokens.set(kind, credential);
    this.#bump(kind);
    return true;
  }

  /**
   * Puts refreshed tokens in place of the ones they renew, without counting
   * as a change: the same sign-in goes on, so answers already using it carry
   * on. Only if the credential is still the one refreshed: the same object, or
   * one whose main token has the same refresh token (its secret, with none), as
   * after a rejection marked it.
   */
  refreshed(kind: ConnectionKind, from: Credential, to: Credential): boolean {
    const current = this.#tokens.get(kind);
    if (!current) return false;
    if (current !== from) {
      const key = signInKey(current);
      if (key === undefined || key !== signInKey(from)) return false;
    }
    this.#tokens.set(kind, to);
    return true;
  }

  /**
   * Marks the main token refused by its server, if `secret` is still that
   * token, it is not marked already and it had not simply ended by `at`. A token that came from a renewal a
   * rejection forced loses its refresh token too, so it is not renewed again.
   * Listeners hear of it, but the generation is not bumped, so a sign-in or
   * renewal under way for the connection still wins. Says whether it marked.
   */
  reject(kind: ConnectionKind, secret: string, at: number): boolean {
    const credential = this.#tokens.get(kind);
    const name = credential?.main ?? MAIN;
    const token = credential?.tokens[name];
    if (!credential || !token || token.secret !== secret || token.rejectedAt !== undefined) return false;
    // A token refused once it has ended has only run out, which a renewal handles as usual.
    if (token.expiresAt !== undefined && token.expiresAt <= at) return false;
    const marked = { ...token, rejectedAt: at };
    if (token.afterRejection) delete marked.refresh;
    this.#tokens.set(kind, { ...credential, tokens: { ...credential.tokens, [name]: marked } });
    this.#notify(kind);
    return true;
  }

  verified(kind: ConnectionKind): boolean {
    return this.#tokens.get(kind)?.verified ?? false;
  }

  /** `verified` only when a check confirmed the token is the user's. */
  set(kind: ConnectionKind, token: string, verified: boolean): void {
    this.#tokens.set(kind, { tokens: { [PASTED]: { secret: token } }, verified });
    this.#bump(kind);
  }

  clear(kind: ConnectionKind): void {
    this.#tokens.delete(kind);
    this.#bump(kind);
  }

  /** The connection's current generation, to pass to setIf after a check. */
  generation(kind: ConnectionKind): number {
    return this.#generations.get(kind) ?? 0;
  }

  /** Sets the token only if nothing set or cleared it since `generation`; says whether it did. */
  setIf(kind: ConnectionKind, token: string, generation: number, verified: boolean): boolean {
    if (this.generation(kind) !== generation) return false;
    this.set(kind, token, verified);
    return true;
  }

  #bump(kind: ConnectionKind): void {
    this.#generations.set(kind, this.generation(kind) + 1);
    this.#notify(kind);
  }

  #notify(kind: ConnectionKind): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(kind);
      } catch (error) {
        process.stderr.write(`ood-agent: a ${kind} connection change was not handled (${(error as Error).message})\n`);
      }
    }
  }

  /**
   * Calls `listener` with the kind on every set, clear and reject, such as for
   * a running turn to stop the children given the old token. Returns the call
   * that stops listening.
   */
  onChange(listener: (kind: ConnectionKind) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  connected(kind: ConnectionKind): boolean {
    return this.#tokens.has(kind);
  }

  /** Never serialized: a stray JSON.stringify gets nothing. */
  toJSON(): Record<string, never> {
    return {};
  }
}

/**
 * The whole environment of an extra server's child: the base names the agent
 * has set, TZ from the run, and the names the site lists for that server.
 */
export function serverEnv(server: ToolServer, agentEnv: NodeJS.ProcessEnv, runEnv: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of AGENT_ENV) {
    const value = agentEnv[name];
    if (value !== undefined) env[name] = value;
  }
  for (const name of server.env) {
    const value = agentEnv[name];
    if (value !== undefined) env[name] = value;
  }
  // The run's TZ wins over one the site lists.
  if (runEnv.TZ !== undefined) env.TZ = runEnv.TZ;
  return env;
}

/**
 * Starts a run's tool servers: `''` with `startOodApi`, which keeps ood-api's
 * environment as it is, and any other name with that server's command and
 * args, serverEnv, and its token, read when the child starts.
 */
export function startServerFor(
  settings: Settings,
  connections: Connections,
  timeoutMs: number,
  startOodApi: (env: Record<string, string>) => Promise<ToolChild>,
  agentEnv: NodeJS.ProcessEnv = process.env,
  /** Where a server whose pass_as is file gets its token file. */
  tokenFiles?: TokenFiles,
): StartServer {
  return async (name, env = {}) => {
    if (name === '') return startOodApi(env);
    const server = settings.servers[name];
    if (!server) throw new Error(`there is no tool server ${name}`);
    if (server.url !== undefined) {
      const oauth = server.connect?.oauth;
      if (!server.connect) return ToolChild.connect(server.url, timeoutMs);
      // Settings allow connect on a server at a url only with oauth; anything else is refused, not reached without a token.
      if (!oauth) throw new Error(`${server.display} has connect without oauth, which a server at a url does not support`);
      // Renewed first, as for a command server; without a token it can use, it is
      // never reached, since such servers refuse a request without one.
      await ensureFresh(name, oauth, connections, (settings.limits.turn_seconds + 60) * 1000);
      const credential = connections.credential(name);
      const token = credential?.tokens[chosen(oauth, credential)];
      const held = credential && usable(oauth, credential) ? token : undefined;
      // A user whose token the server refused had connected, so Connect is suggested again whatever required says.
      if (!held || (held.expiresAt !== undefined && held.expiresAt <= Date.now())) throw new NotConnected(server.display, server.connect.required || token?.rejectedAt !== undefined);
      return ToolChild.connect(server.url, timeoutMs, held.secret, server.display);
    }
    let token = server.connect ? connections.get(name) : undefined;
    const oauth = server.connect?.oauth;
    const passAs = server.connect?.pass_as;
    let inFile: FileToken | undefined;
    if (oauth) {
      // A signed-in token is renewed before a child starts, so it lasts the answer where the provider allows.
      await ensureFresh(name, oauth, connections, (settings.limits.turn_seconds + 60) * 1000);
      const credential = connections.credential(name);
      const held = credential?.tokens[chosen(oauth, credential)];
      // An access token past its end is not given. Nothing is cleared, since
      // that would tell the answer its connection changed: a sign-in with
      // nothing to renew it simply reads as not connected (see usable), and a
      // refresh token that could not be used just now is kept for the next try.
      token = held && (held.expiresAt === undefined || held.expiresAt > Date.now()) ? held.secret : undefined;
      if (passAs && 'file' in passAs && token !== undefined) {
        // A sign-in that cannot fill the file is not one the server can use; the user connects again.
        inFile = fileToken(oauth, credential);
        if (inFile === undefined) token = undefined;
      }
    }
    if (server.connect?.required && token === undefined) throw new NotConnected(server.display, true);
    const childEnv = serverEnv(server, agentEnv, env);
    let pass: TokenPass | undefined;
    if (passAs && 'env' in passAs) pass = { env: passAs.env };
    else if (passAs && 'file' in passAs && inFile) {
      // Never falls back to descriptor 3, which a server that reads a file does not expect.
      if (!tokenFiles) throw new Error(`${server.display} needs a place for its token file`);
      pass = { file: passAs.file, path: tokenFiles.write(globusTokenFile(inFile)) };
    }
    return ToolChild.start(server.command!, server.args, childEnv, timeoutMs, token, pass);
  };
}

/**
 * A server that needs the user's credential, asked to start before they
 * connected. `suggest`: the model should suggest Connect, as for a server
 * whose connect is required.
 */
export class NotConnected extends Error {
  constructor(display: string, readonly suggest: boolean) {
    super(`${display} needs the user's account, which is not connected`);
  }
}

export type CheckResult = { status: 'ok' } | { status: 'warning'; message: string } | { status: 'error'; message: string };

const MAX_CHECK_OUTPUT = 64 * 1024;

/**
 * Checks a token with the server's check command, which reads it on standard
 * input: exit 0 is ok, 3 a warning (such as a token for another user), and
 * anything else, a timeout or a failure to start an error. The message is the
 * check's last line of output. The token reaches it as it reaches the
 * server, on descriptor 3 or in its one variable, or on standard input for
 * check_args; it is never in its argv or the message.
 */
export function checkToken(server: ToolServer, token: string, username: string, timeoutMs: number): Promise<CheckResult> {
  const connect = server.connect;
  // The check gets the token as the server will, except the first release's
  // check_args, which read it on standard input.
  const passAs = connect?.pass_as ?? { fd: true as const };
  const onFd = !connect?.check_stdin && 'fd' in passAs;
  const args = [...(connect?.check ?? []), ...(connect?.expect_user === false ? [] : ['--expect-user', username]), ...(onFd ? ['--token-fd', '3'] : [])];
  const env = { ...serverEnv(server, process.env, {}), ...('env' in passAs && !connect?.check_stdin ? { [passAs.env]: token } : {}) };
  return new Promise((resolve) => {
    // Each stream is kept apart, so a line on one cannot split the token on
    // the other, and the message is the last line of the one written to last.
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const kept = { stdout: 0, stderr: 0 };
    let last: 'stdout' | 'stderr' = 'stdout';
    let done = false;
    const finish = (result: CheckResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    // In its own process group, so a timeout stops whatever it started too,
    // such as the real check behind a site's wrapper script, which has read
    // the token. Node reaps the check itself; what it started is reaped by
    // init once it is killed.
    // A server with connect always has a command; settings refuse connect for one at a url.
    const child = spawn(server.command!, args, { env, stdio: onFd ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'], detached: true });
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      finish({ status: 'error', message: `the ${server.display} check took too long` });
    }, timeoutMs);
    const collect = (stream: 'stdout' | 'stderr') => (chunk: Buffer): void => {
      if (chunk.toString('utf8').trim() !== '') last = stream;
      const room = MAX_CHECK_OUTPUT - kept[stream];
      if (room <= 0) return;
      const piece = chunk.subarray(0, room);
      output[stream].push(piece);
      kept[stream] += piece.length;
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    child.on('error', () => finish({ status: 'error', message: `the ${server.display} check could not run` }));
    // A check that exits before reading leaves the write to fail; its exit says why.
    child.stdin.on('error', () => {});
    if (connect?.check_stdin) child.stdin.end(`${token}\n`);
    else child.stdin.end();
    const fd = onFd ? (child.stdio[3] as import('node:stream').Writable | null | undefined) : undefined;
    fd?.on('error', () => {});
    fd?.end(`${token}\n`);
    child.on('close', (code) => {
      // Belt and braces: whatever the check printed, the token is not passed on.
      const text = redact(Buffer.concat(output[last]).toString('utf8'), token);
      const line = text.trim().split('\n').at(-1)?.trim().slice(0, 500) ?? '';
      if (code === 0) finish({ status: 'ok' });
      else if (code === 3) finish({ status: 'warning', message: line || 'the token is not for this account' });
      else finish({ status: 'error', message: line || `the ${server.display} check could not run` });
    });
  });
}

/**
 * The text with the token taken out: the whole token, its secret part (after
 * the first `.`, as in an XDMoD API token), and a piece of either at the very
 * end, where the output cap may have cut it.
 */
export function redact(text: string, token: string): string {
  if (token === '') return text;
  const dot = token.indexOf('.');
  const secrets = dot > 0 && dot < token.length - 1 ? [token, token.slice(dot + 1)] : [token];
  let out = secrets.reduce((t, secret) => t.split(secret).join('[token]'), text).trimEnd();
  for (const secret of secrets) {
    for (let n = Math.min(secret.length - 1, out.length); n >= 4; n--) {
      if (out.endsWith(secret.slice(0, n))) {
        out = `${out.slice(0, -n)}[token]`;
        break;
      }
    }
  }
  return out;
}
