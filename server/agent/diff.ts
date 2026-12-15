// A line diff for approval cards, bounded in time and in size so a large or
// unrelated pair of files cannot stall a reply or fill a conversation.
import { MASK } from '../../shared/secrets.js';
import type { DiffLine } from '../../shared/conversation.js';

export interface LineDiff {
  lines: DiffLine[];
  more: number;
  added: number;
  removed: number;
  tooDifferent?: true;
  endingsOnly?: true;
  noFinalNewline?: { before: boolean; after: boolean };
}

export const DIFF_LINES = 200;
export const DIFF_LINE_CHARS = 400;
export const DIFF_BYTES = 32 * 1024;

const CONTEXT = 3;
const MAX_EDITS = 2000;
const MAX_STEPS = 5_000_000;

function splitLines(text: string): string[] {
  const out: string[] = [];
  let at = 0;
  while (at < text.length) {
    const nl = text.indexOf('\n', at);
    const end = nl === -1 ? text.length : nl + 1;
    out.push(text.slice(at, end));
    at = end;
  }
  return out;
}

function cut(text: string): string {
  if (text.length <= DIFF_LINE_CHARS) return text;
  let end = DIFF_LINE_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** A line of one side, by its place in that side: of the old text for ' ' and '-', of the new for '+'. */
type Op = { kind: ' ' | '+' | '-'; at: number };

/** Myers' shortest edit script over interned lines, or undefined past the work bounds. */
function myers(a: number[], b: number[]): { kind: '+' | '-' | ' '; a: number; b: number }[] | undefined {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let steps = 0;
  let found = false;
  const at = (k: number): number => v[offset + k] ?? 0;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? at(k + 1) : at(k - 1) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
        steps++;
      }
      steps++;
      if (steps > MAX_STEPS) return undefined;
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  if (!found) return undefined;

  const ops: { kind: '+' | '-' | ' '; a: number; b: number }[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const t = trace[d] ?? new Int32Array(0);
    const was = (k: number): number => t[k + d + 1] ?? 0;
    const k = x - y;
    const prevK = k === -d || (k !== d && was(k - 1) < was(k + 1)) ? k + 1 : k - 1;
    const prevX = was(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      ops.push({ kind: ' ', a: x, b: y });
    }
    if (d > 0) {
      if (x === prevX) ops.push({ kind: '+', a: x, b: prevY });
      else ops.push({ kind: '-', a: prevX, b: y });
    }
    x = prevX;
    y = prevY;
  }
  return ops.reverse();
}

type Segment = { gap: number } | { context: number } | { removes: number[]; adds: number[] };

const LOOK_BACK = 500;
const indentOf = (line: string): number => /^\s*/.exec(line)?.[0].length ?? 0;
const plain = (line: string): string => (line.endsWith('\n') ? line.slice(0, -1) : line).slice(0, DIFF_LINE_CHARS + 256);

/**
 * The text of one line as it is shown: masked with the lines it belongs
 * under in view, which are the nearest less-indented line before it, and the
 * one before that, so a value under its key is masked wherever the hunk starts.
 */
function shownLine(lines: string[], at: number, mask: (lines: string[]) => string[]): string {
  const chain: string[] = [];
  let from = at;
  let indent = indentOf(lines[at] ?? '');
  while (indent > 0) {
    let j = from - 1;
    while (j >= 0 && from - j <= LOOK_BACK && ((lines[j] ?? '').trim() === '' || indentOf(lines[j] ?? '') >= indent)) j--;
    // Past the look-back with the line still indented, what it sits under is unknown, so it is masked whole.
    if (j >= 0 && from - j > LOOK_BACK) return (lines[at] ?? '').trim() === '' ? plain(lines[at] ?? '') : `${(lines[at] ?? '').slice(0, indentOf(lines[at] ?? ''))}${MASK}`;
    if (j < 0) break;
    chain.unshift(plain(lines[j] ?? ''));
    from = j;
    indent = indentOf(lines[j] ?? '');
  }
  return mask([...chain, plain(lines[at] ?? '')]).at(-1) ?? '';
}

/** `mask` rewrites lines for display, given a line with the lines it sits under before it, and only the lines shown are masked; the counts are of the lines as they are. */
export function lineDiff(before: string, after: string, mask: (lines: string[]) => string[] = (lines) => lines): LineDiff {
  const none: LineDiff = { lines: [], more: 0, added: 0, removed: 0 };
  if (before === after) return none;
  if (before.replace(/\r\n/g, '\n') === after.replace(/\r\n/g, '\n')) return { ...none, endingsOnly: true };

  const a = splitLines(before);
  const b = splitLines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);

  const result: LineDiff = { ...none };
  const lacks = { before: before !== '' && !before.endsWith('\n'), after: after !== '' && !after.endsWith('\n') };
  if (lacks.before || lacks.after) result.noFinalNewline = lacks;

  const tooDifferent = (): LineDiff => ({ ...result, lines: [], more: 0, added: midB.length, removed: midA.length, tooDifferent: true });
  if (Math.abs(midA.length - midB.length) > MAX_EDITS) return tooDifferent();

  const ids = new Map<string, number>();
  const intern = (line: string): number => {
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    return id;
  };
  const script = myers(midA.map(intern), midB.map(intern));
  if (script === undefined) return tooDifferent();

  const ops: Op[] = [];
  for (let i = 0; i < head; i++) ops.push({ kind: ' ', at: i });
  for (const op of script) ops.push({ kind: op.kind, at: head + (op.kind === '+' ? op.b : op.a) });
  for (let i = a.length - tail; i < a.length; i++) ops.push({ kind: ' ', at: i });

  let added = 0;
  let removed = 0;
  const near = new Uint8Array(ops.length);
  ops.forEach((op, i) => {
    if (op.kind === ' ') return;
    if (op.kind === '+') added++;
    else removed++;
    for (let j = Math.max(0, i - CONTEXT); j <= Math.min(ops.length - 1, i + CONTEXT); j++) near[j] = 1;
  });

  // Segments in order; a block of changes holds its removed and added lines apart so a cap can share the room.
  const segments: Segment[] = [];
  let total = 0;
  let skipped = 0;
  let seenHunk = false;
  for (let i = 0; i < ops.length; ) {
    if (!near[i]) {
      skipped++;
      i++;
      continue;
    }
    if (skipped > 0 && seenHunk) {
      segments.push({ gap: skipped });
      total++;
    }
    skipped = 0;
    seenHunk = true;
    const first = ops[i];
    if (first === undefined) break;
    if (first.kind === ' ') {
      segments.push({ context: first.at });
      total++;
      i++;
      continue;
    }
    const removes: number[] = [];
    const adds: number[] = [];
    for (let op = ops[i]; op !== undefined && op.kind !== ' '; op = ops[++i]) (op.kind === '-' ? removes : adds).push(op.at);
    segments.push({ removes, adds });
    total += removes.length + adds.length;
  }
  // Unchanged lines after the last change are a gap too, so a reader can tell the end of the file is not shown.
  // It is unchanged text, not a diff line left out, so `more` does not count it.
  const trailing = seenHunk ? skipped : 0;

  const lines: DiffLine[] = [];
  let bytes = 0;
  const room = (): number => (bytes >= DIFF_BYTES ? 0 : DIFF_LINES - lines.length);
  const push = (kind: DiffLine['kind'], text: string): void => {
    lines.push({ kind, text });
    bytes += text.length;
  };
  let stopped = false;
  for (const seg of segments) {
    if (room() <= 0) {
      stopped = true;
      break;
    }
    if ('gap' in seg) push('@', String(seg.gap));
    else if ('context' in seg) push(' ', cut(shownLine(a, seg.context, mask)));
    else {
      const left = room();
      let removeShare = seg.removes.length + seg.adds.length <= left ? seg.removes.length : Math.min(seg.removes.length, Math.floor(left / 2));
      const addShare = Math.min(seg.adds.length, left - removeShare);
      removeShare = Math.min(seg.removes.length, left - addShare);
      const before = lines.length;
      for (const line of seg.removes.slice(0, removeShare)) if (room() > 0) push('-', cut(shownLine(a, line, mask)));
      for (const line of seg.adds.slice(0, addShare)) if (room() > 0) push('+', cut(shownLine(b, line, mask)));
      // Later segments would read as following this block directly, so nothing is shown past a cut block.
      if (lines.length - before < seg.removes.length + seg.adds.length) {
        stopped = true;
        break;
      }
    }
  }
  // Shown whenever every line before it was, so the end of the file is never taken for what is shown.
  const closing = trailing > 0 && !stopped;
  if (closing) lines.push({ kind: '@', text: String(trailing) });

  return { ...result, lines, more: total - (lines.length - (closing ? 1 : 0)), added, removed };
}
