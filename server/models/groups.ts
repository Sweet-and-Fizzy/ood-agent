// The user's groups as the system reports them now. `id -Gnz` asks NSS for
// current membership, NUL-separated so names with spaces survive. The
// process's own gids are fixed when the per-user server starts, so they can be
// stale.
import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';

const ID_TIMEOUT_MS = 5000;

export type RunCommand = (file: string, args: string[], timeoutMs: number) => Promise<string>;

/** The system could not say which groups the user is in. */
export class GroupsUnavailable extends Error {
  constructor(reason: string, options?: ErrorOptions) {
    super(`could not read the groups of this account: ${reason}`, options);
    this.name = 'GroupsUnavailable';
  }
}

/** No shell is involved: the arguments go to the program as they are. A failure's error carries the exit code (`code`) and what the program wrote (`stdout`, `stderr`), which the callback form of execFile does not attach itself. */
export const execRun: RunCommand = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve(stdout);
    });
  });

const UNNAMED = /^(?:id: )?cannot find name for group ID \d+$/;

/**
 * GNU id prints every name it has and exits 1 when some group id has no name. That output is still the user's
 * groups (the unnamed ones appear as numbers, which no name pattern matches), so it is used, and the complaint is logged.
 */
function partial(error: unknown): string | undefined {
  const { code, stdout, stderr } = (error ?? {}) as { code?: unknown; stdout?: unknown; stderr?: unknown };
  if (code !== 1 || typeof stdout !== 'string' || stdout === '' || typeof stderr !== 'string') return undefined;
  const lines = stderr.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 0 || !lines.every((line) => UNNAMED.test(line))) return undefined;
  for (const line of lines) process.stderr.write(`ood-agent: groups: ${line}\n`);
  return stdout;
}

async function readGroups(run: RunCommand, args: string[]): Promise<string[]> {
  let out: string;
  try {
    out = await run('/usr/bin/id', args, ID_TIMEOUT_MS);
  } catch (error) {
    const used = partial(error);
    if (used === undefined) throw new GroupsUnavailable(error instanceof Error ? error.message : String(error), { cause: error });
    out = used;
  }
  const groups = out.split('\0').filter((name) => name !== '');
  if (groups.length === 0) throw new GroupsUnavailable('the system listed none');
  return groups;
}

/** The user's groups as the system reports them now. */
export async function currentGroups(run: RunCommand = execRun, user: () => string = () => userInfo().username): Promise<string[]> {
  let name: string;
  try {
    name = user();
  } catch (error) {
    throw new GroupsUnavailable(error instanceof Error ? error.message : String(error), { cause: error });
  }
  return readGroups(run, ['-Gnz', '--', name]);
}

/** The groups this process started with, which `id` with no user reports. They can be stale, which is why they only ever add restrictions. */
export async function processGroups(run: RunCommand = execRun): Promise<string[]> {
  return readGroups(run, ['-Gnz']);
}

/** `processGroups`, read once: they are fixed for the life of the process. A failed read is not kept, so the next call tries again. */
export function cachedProcessGroups(run: RunCommand = execRun): () => Promise<string[]> {
  let known: string[] | undefined;
  return async () => (known ??= await processGroups(run));
}
