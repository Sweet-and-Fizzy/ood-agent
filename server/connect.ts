// Connections to services that tool servers reach on the user's behalf, and
// the environment an extra tool server's child gets. A token is held only
// here, in memory, and handed to its server's child on an inherited pipe.
import type { ToolServer } from './settings.js';

export type ConnectionKind = 'xdmod';

/** The agent's own variables an extra server's child is given, when they are set. */
const BASE_ENV = ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL'];

export class Connections {
  readonly #tokens = new Map<ConnectionKind, string>();

  get(kind: ConnectionKind): string | undefined {
    return this.#tokens.get(kind);
  }

  set(kind: ConnectionKind, token: string): void {
    this.#tokens.set(kind, token);
  }

  clear(kind: ConnectionKind): void {
    this.#tokens.delete(kind);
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
  if (runEnv.TZ !== undefined) env.TZ = runEnv.TZ;
  for (const name of server.env) {
    const value = agentEnv[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
