// Conversations on disk, one store per portal and host. Every change is a
// read, change and write under the conversation's lock file.
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { newTurn, summaryOf, type Conversation, type ConversationSummary } from '../../shared/conversation.js';
import { createExclusive, randomId, writeAtomic } from './files.js';
import { currentHolder, startTime, isAlive, isHolder, type Holder } from './holder.js';
import { tryLock, withLock, type HeldLock } from './locks.js';

const ID = /^[A-Za-z0-9_-]{22}$/;
const LOCK_WAIT_MS = 10_000;

export class NotFound extends Error {
  constructor() {
    super('not found on this portal host');
  }
}

export function isConversationId(id: string): boolean {
  return ID.test(id);
}

/**
 * The store directory: ~/<portal>/data/sys/ood-agent/<host>, where Open
 * OnDemand's own apps keep their users' data, and <host> is the site's
 * storage.host_name or else the host's short name.
 */
export function defaultRoot(hostName?: string, env = process.env, home = homedir()): string {
  const portal = env.OOD_PORTAL && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(env.OOD_PORTAL) ? env.OOD_PORTAL : 'ondemand';
  const host = hostName ?? hostname().split('.')[0] ?? 'localhost';
  return join(home, portal, 'data', 'sys', 'ood-agent', host);
}

function now(): string {
  return new Date().toISOString();
}

export interface Claim extends Holder {
  token: string;
  at: string;
}

export class Store {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
    for (const dir of [root, join(root, 'conversations'), join(root, 'locks')]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
  }

  private dir(id: string): string {
    if (!isConversationId(id)) throw new NotFound();
    return join(this.root, 'conversations', id);
  }

  private file(id: string): string {
    return join(this.dir(id), 'conversation.json');
  }

  private lockPath(id: string, kind: 'lock' | 'run'): string {
    if (!isConversationId(id)) throw new NotFound();
    return join(this.root, 'locks', `${id}.${kind}`);
  }

  /** Removes temporary files and delete tombstones left by processes that are gone. */
  cleanUp(): void {
    const owner = (name: string): number | undefined => {
      const match = /\.(\d+)\.[A-Za-z0-9_-]+\.(?:tmp|stale)$/.exec(name) ?? /^\.tomb-(\d+)-/.exec(name);
      return match ? Number(match[1]) : undefined;
    };
    const gone = (name: string): boolean => {
      const pid = owner(name);
      return pid !== undefined && startTime(pid) === undefined;
    };
    const sweep = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (gone(name)) rmSync(join(dir, name), { recursive: true, force: true });
      }
    };
    const conversations = join(this.root, 'conversations');
    sweep(conversations);
    sweep(join(this.root, 'locks'));
    for (const name of readdirSync(conversations)) {
      if (!isConversationId(name)) continue;
      sweep(join(conversations, name));
      sweep(join(conversations, name, 'claims'));
    }
  }

  create(): Conversation {
    const id = randomId(16).slice(0, 22);
    const conversation: Conversation = {
      id,
      title: 'New conversation',
      createdAt: now(),
      updatedAt: now(),
      messages: [],
      calls: [],
      runIds: [],
      turn: newTurn(),
    };
    mkdirSync(join(this.dir(id), 'claims'), { recursive: true, mode: 0o700 });
    writeAtomic(this.file(id), JSON.stringify(conversation));
    return conversation;
  }

  read(id: string): Conversation {
    try {
      return JSON.parse(readFileSync(this.file(id), 'utf8')) as Conversation;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFound();
      throw error;
    }
  }

  list(): ConversationSummary[] {
    const summaries: ConversationSummary[] = [];
    for (const name of readdirSync(join(this.root, 'conversations'))) {
      if (!isConversationId(name)) continue;
      try {
        summaries.push(summaryOf(this.read(name)));
      } catch (error) {
        if (!(error instanceof NotFound)) throw error;
      }
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Applies `change` to the conversation under its lock and saves the
   * result. The change works on a fresh copy read under the lock. A change
   * to how the conversation is filed, such as its name or pin, leaves its
   * place in the list alone: pass `touch` false.
   */
  change<T>(id: string, change: (conversation: Conversation) => T, touch = true): Promise<T> {
    return withLock(this.lockPath(id, 'lock'), LOCK_WAIT_MS, (lock: HeldLock) => {
      const conversation = this.read(id);
      const result = change(conversation);
      if (touch) conversation.updatedAt = now();
      lock.check();
      writeAtomic(this.file(id), JSON.stringify(conversation));
      return result;
    });
  }

  /** Takes the conversation's run lock, or returns undefined if a run holds it. */
  async runLock(id: string): Promise<(() => void) | undefined> {
    this.read(id);
    const held = await tryLock(this.lockPath(id, 'run'));
    return held?.release;
  }

  private claimPath(id: string, callId: string): string {
    if (!isConversationId(callId)) throw new Error('bad call id');
    return join(this.dir(id), 'claims', `${callId}.json`);
  }

  /** Creates the call's claim file; false if it already exists. */
  claim(id: string, callId: string): boolean {
    const claim: Claim = { token: randomId(), at: now(), ...currentHolder() };
    return createExclusive(this.claimPath(id, callId), JSON.stringify(claim));
  }

  /** The call's claim, 'unreadable' with its age, or undefined if there is none. */
  readClaim(id: string, callId: string): Claim | { unreadable: true; ageMs: number } | undefined {
    const path = this.claimPath(id, callId);
    let body: string;
    let ageMs: number;
    try {
      ageMs = Date.now() - statSync(path).mtimeMs;
      body = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(body);
      if (isHolder(parsed)) return parsed as Claim;
    } catch {
      // Falls through.
    }
    return { unreadable: true, ageMs };
  }

  /**
   * Whether the claim's holder is certainly gone. A claim that cannot be read
   * counts as gone only once it is a minute old.
   */
  claimHolderGone(claim: Claim | { unreadable: true; ageMs: number }): boolean {
    if ('unreadable' in claim) return claim.ageMs >= 60_000;
    return !isAlive(claim);
  }

  /**
   * Deletes the conversation unless `refuse` gives a reason not to. The
   * directory is renamed aside under the lock, so no later save can bring it
   * back, and then removed.
   */
  delete(id: string, refuse: (conversation: Conversation) => string | undefined): Promise<string | undefined> {
    return withLock(this.lockPath(id, 'lock'), LOCK_WAIT_MS, (lock) => {
      const reason = refuse(this.read(id));
      if (reason !== undefined) return reason;
      lock.check();
      const tomb = join(this.root, 'conversations', `.tomb-${process.pid}-${randomId(6)}`);
      renameSync(this.dir(id), tomb);
      rmSync(tomb, { recursive: true, force: true });
      return undefined;
    });
  }
}
