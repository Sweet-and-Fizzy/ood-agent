// A credential handed to a tool server in a file (pass_as file), for a server
// that reads its tokens from one, as globus-mcp reads globus-sdk's token
// storage file. Each child gets its own file, written whole before the child
// starts and deleted when it exits, in a directory of this process's under the
// store's tokens directory. The store is in the user's Open OnDemand data,
// which ood-api's file tools refuse, so the model cannot read the files
// through them, as it could in /tmp.
import { randomBytes } from 'node:crypto';
import { closeSync, fchmodSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, rmdirSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { bootId, currentHolder, isHolder, startTime, type Holder } from '../store/holder.js';

/** globus-sdk requires its version key to be text and reads nothing from it; this is the release whose format this follows. */
const GLOBUS_SDK_FORMAT_FROM = '4.10.0';

/** What the file says about the token, besides the secret. */
export interface FileToken {
  resourceServer: string;
  secret: string;
  expiresAt?: number;
  scope?: string;
  identity?: string;
}

/**
 * A sign-in that cannot fill Globus's token file: one from before the file was
 * supported, without the scope or identity, one whose token has no lifetime,
 * or one whose scope lists dependent scopes, which globus-mcp refuses.
 */
export function lacksFileDetails(token: Pick<FileToken, 'expiresAt' | 'scope' | 'identity'>): boolean {
  return token.scope === undefined || token.scope.includes('[') || token.identity === undefined || token.expiresAt === undefined;
}

/**
 * globus-sdk's token storage file (format 2.0, namespace DEFAULT) with the one
 * token, and no refresh token: the server never renews it. A scope with
 * dependent scopes is refused, since globus-mcp compares the root scope
 * exactly as Globus Auth returns it.
 */
export function globusTokenFile(token: FileToken): string {
  if (lacksFileDetails(token)) throw new Error('the Globus sign-in did not give a scope, lifetime and identity its token file can hold');
  const entry = {
    resource_server: token.resourceServer,
    identity_id: token.identity,
    scope: token.scope,
    access_token: token.secret,
    refresh_token: null,
    expires_at_seconds: Math.floor(token.expiresAt! / 1000),
    token_type: 'Bearer',
  };
  return JSON.stringify({ 'globus-sdk.version': GLOBUS_SDK_FORMAT_FROM, format_version: '2.0', data: { DEFAULT: { [token.resourceServer]: entry } } });
}

/** The file in each process's directory that says whose it is. */
const HOLDER = 'holder.json';

export class TokenFiles {
  readonly #root: string;
  #directory?: string;

  /** `root` is the store's tokens directory. A home shared between hosts may share it, so each directory says which host made it. */
  constructor(root: string) {
    this.#root = root;
  }

  /**
   * Removes what processes that are gone left behind, such as one killed
   * before it could delete its files, and only what is certainly not in use.
   * A token file whose token has ended is removed whoever wrote it, which
   * bounds how long any is kept to its token's lifetime. A process's
   * directory is removed only when its holder says it is this host's, from
   * this boot, and that process is certainly not running; one that cannot be
   * read or told about is left. Runs at start and before each write.
   */
  cleanUp(now = Date.now()): void {
    let names: string[];
    try {
      names = readdirSync(this.#root);
    } catch {
      return;
    }
    const host = hostname();
    for (const name of names) {
      const path = join(this.#root, name);
      if (path === this.#directory) continue;
      const holder = readHolder(path);
      if (holder !== undefined && holder.host === host && holder.process.boot === bootId() && gone(holder.process)) {
        rmSync(path, { recursive: true, force: true });
        continue;
      }
      removeEnded(path, now);
      try {
        // Only an empty directory goes, such as one whose process died making it.
        rmdirSync(path);
      } catch {
        // Not empty, or already gone.
      }
    }
  }

  /**
   * This process's directory, made again if something removed it. mkdtemp
   * makes it 0700 under a random name; one that is not a directory of the
   * user's, such as a symlink put in its place, is not used.
   */
  #ownDirectory(): string {
    if (this.#directory !== undefined) {
      try {
        const stat = lstatSync(this.#directory);
        if (stat.isDirectory() && stat.uid === process.getuid?.()) return this.#directory;
      } catch {
        // Gone; made again below.
      }
    }
    const made = this.#makeDirectory();
    if (this.#directory === undefined) {
      process.once('exit', () => {
        try {
          if (this.#directory) rmSync(this.#directory, { recursive: true, force: true });
        } catch {
          // Nothing more can be done as the process ends; the next start removes it.
        }
      });
    }
    this.#directory = made;
    return made;
  }

  /**
   * A new directory with its holder file. Another process's clean-up can
   * remove a directory in the moment it is empty, before its holder file is
   * written, so that is tried once more.
   */
  #makeDirectory(): string {
    for (let attempt = 0; ; attempt++) {
      mkdirSync(this.#root, { recursive: true, mode: 0o700 });
      const made = mkdtempSync(join(this.#root, 'p-'));
      try {
        writeFileSync(join(made, HOLDER), JSON.stringify({ host: hostname(), process: currentHolder() }), { mode: 0o600 });
        return made;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt > 0) throw error;
      }
    }
  }

  /**
   * Writes a new token file, readable only by the user whatever the umask,
   * and returns its path. The name is new and random, and the file is whole
   * before anyone is told it.
   */
  write(content: string): string {
    this.cleanUp();
    const path = join(this.#ownDirectory(), `${randomBytes(12).toString('hex')}.json`);
    const fd = openSync(path, 'wx', 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, content);
    } catch (error) {
      removeTokenFile(path);
      throw error;
    } finally {
      closeSync(fd);
    }
    return path;
  }
}

function readHolder(path: string): { host: string; process: Holder } | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(path, HOLDER), 'utf8'));
    if (typeof value !== 'object' || value === null) return undefined;
    const { host, process: holder } = value as Record<string, unknown>;
    return typeof host === 'string' && isHolder(holder) ? { host, process: holder } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a process of this host and boot is certainly not running: no such pid, or one that started at another time. */
function gone(holder: Holder): boolean {
  try {
    process.kill(holder.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    // EPERM: some other user's process has the pid now, so it is not this one.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  const start = startTime(holder.pid);
  return start !== undefined && start !== holder.start;
}

/** Removes the token files in a directory whose token has ended. */
function removeEnded(path: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(path);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === HOLDER || !name.endsWith('.json')) continue;
    try {
      const value = JSON.parse(readFileSync(join(path, name), 'utf8')) as { data?: { DEFAULT?: Record<string, { expires_at_seconds?: unknown }> } };
      const ends = Object.values(value.data?.DEFAULT ?? {}).map((entry) => entry.expires_at_seconds);
      if (ends.length > 0 && ends.every((end) => typeof end === 'number' && end * 1000 < now)) removeTokenFile(join(path, name));
    } catch {
      // Unreadable or not one of these; left as it is.
    }
  }
}

export function removeTokenFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}
