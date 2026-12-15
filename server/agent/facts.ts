// Facts about a write's target that are gathered without the model: what
// ood-api's file_info says of a file, set beside the content a write_file card
// would put there.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { CallRecord, Conversation, EarlierWrite, FileFacts, JobFacts } from '../../shared/conversation.js';
import { READ_FILE_LIMIT } from '../tools/classify.js';
import { lineDiff } from './diff.js';
import { keyMaterialPath, keyMaterialText, maskLines } from '../../shared/secrets.js';

export interface FileInfo {
  exists: boolean;
  type: 'file' | 'directory' | 'other';
  size?: number;
  binary?: boolean;
  sha256?: string;
}

/** file_info's structured answer, or undefined when it is not one this code can use. */
export function fileInfoFrom(structured: unknown): FileInfo | undefined {
  if (structured === null || typeof structured !== 'object' || Array.isArray(structured)) return undefined;
  const data = structured as Record<string, unknown>;
  if (typeof data.exists !== 'boolean') return undefined;
  const { size, sha256, binary } = data;
  if (size !== undefined && !(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0)) return undefined;
  if (sha256 !== undefined && !(typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256))) return undefined;
  if (binary !== undefined && typeof binary !== 'boolean') return undefined;
  let type: FileInfo['type'] = 'file';
  if (data.exists) {
    if (data.type !== 'file' && data.type !== 'directory' && data.type !== 'other') return undefined;
    type = data.type;
    if (type === 'file' && size === undefined) return undefined;
  }
  return {
    exists: data.exists,
    type,
    ...(size === undefined ? {} : { size: size as number }),
    ...(binary === undefined ? {} : { binary }),
    ...(sha256 === undefined ? {} : { sha256: sha256 as string }),
  };
}

export function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The facts for a write_file card, or undefined where the target is not a
 * file. `oldText` is what read_file returned for the file, if it was read.
 * Lines of a diff are masked here, and a file that holds key material gets
 * sizes and digests only.
 */
export function fileFactsFrom(path: string, content: string, append: boolean, info: FileInfo, oldText: string | undefined): FileFacts | undefined {
  const bytes = Buffer.byteLength(content, 'utf8');
  const secret = keyMaterialPath(path) || keyMaterialText(content) || keyMaterialText(oldText);
  if (!info.exists) return { kind: 'create', after: { size: bytes, sha256: sha256Of(content) }, ...(secret ? { secret: true as const } : {}) };
  if (info.type !== 'file') return undefined;
  const size = info.size ?? 0;
  const before = { size, ...(info.sha256 === undefined ? {} : { sha256: info.sha256 }) };
  if (append) return { kind: 'append', before, after: { size: size + bytes }, ...(secret ? { secret: true as const } : {}) };
  const facts: FileFacts = { kind: 'overwrite', before, after: { size: bytes, sha256: sha256Of(content) } };
  if (secret) return { ...facts, secret: true };
  if (info.binary) return { ...facts, binary: true };
  if (size > READ_FILE_LIMIT) return { ...facts, tooLarge: true };
  if (oldText === undefined) return facts;
  if (info.sha256 === undefined || sha256Of(oldText) !== info.sha256) return { ...facts, mismatch: true };
  return { ...facts, diff: lineDiff(oldText, content, maskLines) };
}

/** Removes a finished call's diff lines and keeps their counts, so old file content does not stay stored. */
export function dropDiff(record: CallRecord): void {
  const diff = record.facts?.file?.diff;
  if (diff) diff.lines = [];
}

const count = (value: unknown): number | undefined | false =>
  value === undefined || value === null ? undefined : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : false;

const FIELD_CHARS = 200;
const cap = (text: string): string => (text.length > FIELD_CHARS ? text.slice(0, FIELD_CHARS) : text);

/** get_job's structured answer as job facts, or undefined when it is not one this code can use. A null field is left out. */
export function jobFactsFrom(jobId: string, structured: unknown): JobFacts | undefined {
  if (structured === null || typeof structured !== 'object' || Array.isArray(structured)) return undefined;
  const data = structured as Record<string, unknown>;
  const { state, native_state: nativeState, array } = data;
  if (typeof state !== 'string' || state === '') return undefined;
  if (nativeState !== undefined && nativeState !== null && typeof nativeState !== 'string') return undefined;
  if (array !== undefined && array !== null && typeof array !== 'boolean') return undefined;
  const elapsed = count(data.elapsed_seconds);
  const nodes = count(data.nodes);
  const cpus = count(data.cpus);
  const gpus = count(data.gpus);
  if ([elapsed, nodes, cpus, gpus].includes(false)) return undefined;
  return {
    jobId,
    ...(typeof data.name === 'string' && data.name !== '' ? { name: cap(data.name) } : {}),
    state: cap(state),
    ...(typeof nativeState === 'string' ? { nativeState: cap(nativeState) } : {}),
    ...(elapsed === undefined ? {} : { elapsedSeconds: elapsed as number }),
    ...(nodes === undefined ? {} : { nodes: nodes as number }),
    ...(cpus === undefined ? {} : { cpus: cpus as number }),
    ...(gpus === undefined ? {} : { gpus: gpus as number }),
    ...(typeof array === 'boolean' ? { array } : {}),
  };
}

const resolved = (path: string, home: string): string => {
  const base = posix.normalize(home);
  const full = path === '~' ? base : path.startsWith('~/') ? posix.join(base, path.slice(2)) : posix.resolve(base, path);
  const clean = posix.normalize(full);
  return clean.length > 1 && clean.endsWith('/') ? clean.slice(0, -1) : clean;
};

/** Whether two paths name the same place, reading ~ and relative paths against the user's home. */
export function samePath(a: string, b: string, home: string): boolean {
  return resolved(a, home) === resolved(b, home);
}

export type { EarlierWrite };

const PATH_WRITES = new Set(['write_file', 'delete_file', 'create_directory']);
const MAX_EARLIER_WRITES = 5;

/** Earlier changes to the same path in this conversation that went through or may have, newest first. */
export function earlierWrites(c: Conversation, record: CallRecord, home: string): EarlierWrite[] {
  const path = record.arguments.path;
  if (typeof path !== 'string' || record.name.includes('__')) return [];
  return c.calls
    .filter((r) => r.id !== record.id && PATH_WRITES.has(r.name) && (r.state === 'done' || r.state === 'unknown') && typeof r.arguments.path === 'string' && samePath(r.arguments.path, path, home))
    .map((r) => ({ at: r.finishedAt ?? r.answeredAt ?? r.createdAt, tool: r.name, mayHaveRun: r.state === 'unknown' }))
    .sort((x, y) => Date.parse(y.at) - Date.parse(x.at))
    .slice(0, MAX_EARLIER_WRITES);
}
