// Who holds a lock or claim, and whether that holder is still running.
// A holder is a process id plus the process's start time plus the machine's
// boot id, so a reused process id or a reboot never looks like the old holder.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export interface Holder {
  pid: number;
  start: string;
  boot: string;
}

let cachedBoot: string | undefined;

/** The current boot's id: changes on every reboot. */
export function bootId(): string {
  if (cachedBoot !== undefined) return cachedBoot;
  try {
    cachedBoot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    // macOS, used only for development, has no /proc.
    cachedBoot = execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8' }).trim();
  }
  return cachedBoot;
}

/** When a process started, as a string that is stable for its lifetime, or undefined if it is not running. */
export function startTime(pid: number): string | undefined {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // The command name (field 2) is in parentheses and may contain spaces,
      // so count fields from the last closing parenthesis. Start time is
      // field 22.
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    } catch {
      return undefined;
    }
  }
  // macOS, used only for development, has no /proc.
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return out === '' ? undefined : out;
  } catch {
    return undefined;
  }
}

let self: Holder | undefined;

/** This process as a holder. */
export function currentHolder(): Holder {
  if (self === undefined) {
    const start = startTime(process.pid);
    if (start === undefined) throw new Error('cannot read this process start time');
    self = { pid: process.pid, start, boot: bootId() };
  }
  return self;
}

/** Whether the recorded holder is the same process and still running. */
export function isAlive(holder: Holder): boolean {
  if (holder.boot !== bootId()) return false;
  return startTime(holder.pid) === holder.start;
}

export function isHolder(value: unknown): value is Holder {
  if (typeof value !== 'object' || value === null) return false;
  const h = value as Record<string, unknown>;
  return typeof h.pid === 'number' && typeof h.start === 'string' && typeof h.boot === 'string';
}
