// Connections to services that tool servers reach on the user's behalf, and
// the environment an extra tool server's child gets. A token is held only
// here, in memory, and handed to its server's child on an inherited pipe.
import { spawn } from 'node:child_process';
import type { StartServer } from './agent/run.js';
import type { Settings, ToolServer } from './settings.js';
import { ToolChild } from './tools/child.js';

export type ConnectionKind = 'xdmod';

/** The agent's own variables an extra server's child is given, when they are set. */
const BASE_ENV = ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL'];

export class Connections {
  readonly #tokens = new Map<ConnectionKind, string>();
  // Bumped by every set and clear, so a token checked while the connection
  // changed is not set over that change.
  readonly #generations = new Map<ConnectionKind, number>();
  readonly #listeners = new Set<(kind: ConnectionKind) => void>();

  get(kind: ConnectionKind): string | undefined {
    return this.#tokens.get(kind);
  }

  set(kind: ConnectionKind, token: string): void {
    this.#tokens.set(kind, token);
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
  setIf(kind: ConnectionKind, token: string, generation: number): boolean {
    if (this.generation(kind) !== generation) return false;
    this.set(kind, token);
    return true;
  }

  #bump(kind: ConnectionKind): void {
    this.#generations.set(kind, this.generation(kind) + 1);
    for (const listener of [...this.#listeners]) {
      try {
        listener(kind);
      } catch (error) {
        process.stderr.write(`ood-agent: a ${kind} connection change was not handled (${(error as Error).message})\n`);
      }
    }
  }

  /**
   * Calls `listener` with the kind on every set and clear, such as for a
   * running turn to stop the children given the old token. Returns the call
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
  for (const name of BASE_ENV) {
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
): StartServer {
  return async (name, env = {}) => {
    if (name === '') return startOodApi(env);
    const server = settings.servers[name];
    if (!server) throw new Error(`there is no tool server ${name}`);
    const token = server.connect ? connections.get(server.connect.kind) : undefined;
    return ToolChild.start(server.command, server.args, serverEnv(server, agentEnv, env), timeoutMs, token);
  };
}

export type CheckResult = { status: 'ok' } | { status: 'warning'; message: string } | { status: 'error'; message: string };

const CHECK_FAILED = 'the XDMoD check could not run';
const MAX_CHECK_OUTPUT = 64 * 1024;

/**
 * Checks a token with the server's check command, which reads it on standard
 * input: exit 0 is ok, 3 a warning (such as a token for another user), and
 * anything else, a timeout or a failure to start an error. The message is the
 * check's last line of output; the token is never in its argv, its
 * environment, or the message.
 */
export function checkToken(server: ToolServer, token: string, username: string, timeoutMs: number): Promise<CheckResult> {
  const args = [...(server.connect?.check_args ?? []), '--expect-user', username];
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
    const child = spawn(server.command, args, { env: serverEnv(server, process.env, {}), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      finish({ status: 'error', message: 'the XDMoD check took too long' });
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
    child.on('error', () => finish({ status: 'error', message: CHECK_FAILED }));
    // A check that exits before reading leaves the write to fail; its exit says why.
    child.stdin.on('error', () => {});
    child.stdin.end(`${token}\n`);
    child.on('close', (code) => {
      // Belt and braces: whatever the check printed, the token is not passed on.
      const text = redact(Buffer.concat(output[last]).toString('utf8'), token);
      const line = text.trim().split('\n').at(-1)?.trim().slice(0, 500) ?? '';
      if (code === 0) finish({ status: 'ok' });
      else if (code === 3) finish({ status: 'warning', message: line || 'the token is not for this account' });
      else finish({ status: 'error', message: line || CHECK_FAILED });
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
