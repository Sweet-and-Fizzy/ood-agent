// Exclusive locks between processes on one host, as files, since Node has no
// flock. A lock file holds a random token and its holder. Within a process a
// mutex comes first, so two tasks never contend for the same file.
import { readFileSync, renameSync, statSync, unlinkSync, linkSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createExclusive, randomId } from './files.js';
import { currentHolder, isAlive, isHolder, type Holder } from './holder.js';

export class LockTimeout extends Error {
  constructor(path: string) {
    super(`timed out waiting for ${path}`);
  }
}

export class LockLost extends Error {
  constructor(path: string) {
    super(`lost the lock ${path}`);
  }
}

interface LockFile extends Holder {
  token: string;
}

type Read = { kind: 'missing' } | { kind: 'unreadable'; ageMs: number } | { kind: 'held'; lock: LockFile };

const UNREADABLE_STALE_MS = 60_000;
const RETRY_MS = 25;

function read(path: string): Read {
  let body: string;
  let mtime: number;
  try {
    mtime = statSync(path).mtimeMs;
    body = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (isHolder(parsed) && typeof (parsed as LockFile).token === 'string') {
      return { kind: 'held', lock: parsed as LockFile };
    }
  } catch {
    // Falls through to unreadable.
  }
  return { kind: 'unreadable', ageMs: Date.now() - mtime };
}

function isStale(state: Read): boolean {
  if (state.kind === 'unreadable') return state.ageMs >= UNREADABLE_STALE_MS;
  if (state.kind === 'held') return !isAlive(state.lock);
  return false;
}

function tokenOf(state: Read): string | undefined {
  return state.kind === 'held' ? state.lock.token : undefined;
}

/**
 * Removes a stale lock. It is renamed aside first, and removed only if the
 * renamed file is the one judged stale; if another process replaced it in
 * between, it is put back.
 */
function takeOver(path: string, judged: Read): void {
  const aside = `${path}.${process.pid}.${randomId(6)}.stale`;
  try {
    renameSync(path, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const moved = read(aside);
  const same =
    judged.kind === 'unreadable' ? moved.kind === 'unreadable' : tokenOf(moved) !== undefined && tokenOf(moved) === tokenOf(judged);
  if (!same) {
    try {
      linkSync(aside, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  unlinkSync(aside);
}

const queues = new Map<string, Promise<void>>();

/** Runs `task` after every earlier task for the same path in this process. */
async function serialise<T>(path: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(path) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  queues.set(path, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (queues.get(path) === tail) queues.delete(path);
  }
}

export interface HeldLock {
  path: string;
  token: string;
  /** Throws LockLost unless the file still holds this lock. */
  check(): void;
}

async function acquire(path: string, timeoutMs: number): Promise<HeldLock> {
  const token = randomId();
  const contents = JSON.stringify({ token, ...currentHolder() });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (createExclusive(path, contents)) {
      return {
        path,
        token,
        check() {
          if (tokenOf(read(path)) !== token) throw new LockLost(path);
        },
      };
    }
    const state = read(path);
    if (isStale(state)) {
      takeOver(path, state);
      continue;
    }
    if (Date.now() >= deadline) throw new LockTimeout(path);
    await sleep(RETRY_MS);
  }
}

function release(lock: HeldLock): void {
  if (tokenOf(read(lock.path)) !== lock.token) return;
  try {
    unlinkSync(lock.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Holds the lock at `path` while `task` runs, waiting at most `timeoutMs` for
 * it. The lock is released on every exit path.
 */
export function withLock<T>(path: string, timeoutMs: number, task: (lock: HeldLock) => Promise<T> | T): Promise<T> {
  return serialise(path, async () => {
    const lock = await acquire(path, timeoutMs);
    try {
      return await task(lock);
    } finally {
      release(lock);
    }
  });
}

/**
 * Takes a lock that outlives the call, such as a run's. Returns undefined if
 * another live holder has it; the caller must release it.
 */
export async function tryLock(path: string): Promise<{ lock: HeldLock; release: () => void } | undefined> {
  return serialise(path, async () => {
    try {
      const lock = await acquire(path, 0);
      return { lock, release: () => release(lock) };
    } catch (error) {
      if (error instanceof LockTimeout) return undefined;
      throw error;
    }
  });
}
