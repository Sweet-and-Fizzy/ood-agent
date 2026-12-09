// A credential handed to a tool server in a file (pass_as file), for a server
// that reads its tokens from one, as globus-mcp reads globus-sdk's token
// storage file. Each child gets its own file, written whole before the child
// starts and deleted when it exits, in a directory of this process's under the
// store's tokens directory. The store is in the user's Open OnDemand data,
// which ood-api's file tools refuse, so the model cannot read the files
// through them, as it could in /tmp.
import { randomBytes } from 'node:crypto';
import { closeSync, fchmodSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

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

/** How long an empty directory is kept: one a stopped process left, or a running one's while it has no server. */
const EMPTY_KEPT_MS = 24 * 60 * 60 * 1000;
/** How long a token file that cannot be read is kept, such as one cut short when its process was killed; longer than any token lasts. */
const UNREADABLE_KEPT_MS = 3 * 24 * 60 * 60 * 1000;
/** How often a write first cleans up. */
const CLEAN_EVERY_MS = 10 * 60 * 1000;

export class TokenFiles {
  readonly #root: string;
  #directory?: string;
  #cleanedAt = 0;

  /** `root` is the store's tokens directory, which several processes, on one host or several sharing a home, may use at once. */
  constructor(root: string) {
    this.#root = root;
  }

  /**
   * Removes what no server can be using, judged only by the files: a token
   * file whose token has ended, one that cannot be read and is older than any
   * token lasts, and a directory that has been empty for a day. Whether
   * another process is still running is never asked, since a process in
   * another host or container cannot be told apart from one that is gone. A
   * process whose idle directory is removed makes it again when it next
   * writes. Never throws.
   */
  cleanUp(now = Date.now()): void {
    this.#cleanedAt = now;
    for (const name of list(this.#root)) {
      const directory = join(this.#root, name);
      // Only real directories; a symlink here is not followed.
      try {
        if (!lstatSync(directory).isDirectory()) continue;
      } catch {
        continue;
      }
      for (const file of list(directory)) removeIfUnused(join(directory, file), now);
      if (directory === this.#directory) continue;
      try {
        if (now - lstatSync(directory).mtimeMs > EMPTY_KEPT_MS) rmdirSync(directory);
      } catch {
        // Not empty, already gone, or not a directory; left as it is.
      }
    }
  }

  /** This process's directory, made again if something removed it. One that is not a directory of the user's, such as a symlink put in its place, is not used. */
  #ownDirectory(): string {
    if (this.#directory !== undefined) {
      try {
        const stat = lstatSync(this.#directory);
        if (stat.isDirectory() && stat.uid === process.getuid?.()) return this.#directory;
      } catch {
        // Gone; made again below.
      }
    }
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    // mkdtemp makes it 0700 under a random name.
    const made = mkdtempSync(join(this.#root, 'p-'));
    if (this.#directory === undefined) {
      process.once('exit', () => {
        try {
          if (this.#directory) rmSync(this.#directory, { recursive: true, force: true });
        } catch {
          // Nothing more can be done as the process ends; its files are removed once their tokens end.
        }
      });
    }
    this.#directory = made;
    return made;
  }

  /**
   * Writes a new token file, readable only by the user whatever the umask,
   * and returns its path. The name is new and random, and the file is whole
   * before anyone is told it. Another process may remove this one's directory
   * in the moment it is empty, so that is tried once more.
   */
  write(content: string): string {
    if (Date.now() - this.#cleanedAt > CLEAN_EVERY_MS) this.cleanUp();
    for (let attempt = 0; ; attempt++) {
      const path = join(this.#ownDirectory(), `${randomBytes(12).toString('hex')}.json`);
      let fd: number;
      try {
        fd = openSync(path, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt > 0) throw error;
        continue;
      }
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
}

function list(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/**
 * Removes a token file whose token has ended, and any other file, one that
 * cannot be read or holds no token's end, once it is older than any token lasts.
 */
function removeIfUnused(path: string, now: number): void {
  let ends: unknown[] = [];
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as { data?: { DEFAULT?: Record<string, { expires_at_seconds?: unknown }> } };
    ends = Object.values(value?.data?.DEFAULT ?? {}).map((entry) => entry?.expires_at_seconds);
  } catch {
    // Read as holding no token's end.
  }
  const timed = ends.length > 0 && ends.every((end) => typeof end === 'number');
  try {
    if (timed ? ends.every((end) => (end as number) * 1000 < now) : now - lstatSync(path).mtimeMs > UNREADABLE_KEPT_MS) removeTokenFile(path);
  } catch {
    // Already gone.
  }
}

export function removeTokenFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}
