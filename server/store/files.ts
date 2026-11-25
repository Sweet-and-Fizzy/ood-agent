// File operations whose results are on disk before they return, and files
// that appear complete or not at all.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, openSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export function randomId(bytes = 16): string {
  return randomBytes(bytes).toString('base64url');
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Writes a new file next to `path` and syncs it; returns its name. */
function writeTemporary(path: string, contents: string): string {
  const temporary = `${path}.${process.pid}.${randomId(6)}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeSync(fd, contents);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return temporary;
}

/** Replaces `path` with `contents`, synced to disk with its directory. */
export function writeAtomic(path: string, contents: string): void {
  const temporary = writeTemporary(path, contents);
  try {
    renameSync(temporary, path);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
  syncDirectory(dirname(path));
}

/**
 * Creates `path` holding `contents` only if nothing has that name. The file is
 * written in full before it gets its name, so no reader ever sees it empty.
 * Returns false if the name was taken.
 */
export function createExclusive(path: string, contents: string): boolean {
  const temporary = writeTemporary(path, contents);
  try {
    try {
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // Over NFS a retransmitted link can report EEXIST although the first
      // attempt succeeded; the temporary file then has two links.
      if (statSync(temporary).nlink !== 2) return false;
    }
    syncDirectory(dirname(path));
    return true;
  } finally {
    unlinkSync(temporary);
  }
}
