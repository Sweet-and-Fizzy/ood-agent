// What a run did with approvals, as numbers for one log line: cards shown and
// how they ended, and what the read checks found. Tool names and counts only;
// nothing from a file, a job, an argument or a conversation goes in.
import { CHECK_CUT_OFF, CHECK_SKIPPED_PREFIX, type CallRecord, type Conversation, type ReadCheck } from '../../shared/conversation.js';

export interface RunCounts {
  cards: { shown: Record<string, number>; approved: Record<string, number>; declined: Record<string, number>; expired: Record<string, number> };
  reads: { checked: number; flagged: number; skipped: number; failed: number; cutOff: number };
}

/** Whether the user has approved the card: the flag while the change waits to be sent, or a state only an approved change reaches. */
const approved = (r: CallRecord): boolean => r.approved === true || r.state === 'claimed' || r.state === 'done' || r.state === 'failed' || r.state === 'unknown';

const bump = (to: Record<string, number>, name: string): void => {
  to[name] = (to[name] ?? 0) + 1;
};

/** What changed between `before`, the conversation as stored before a run's answers were applied, and `after`, as the run ended. */
export function runCounts(before: Conversation, after: Conversation): RunCounts {
  const counts: RunCounts = {
    cards: { shown: {}, approved: {}, declined: {}, expired: {} },
    reads: { checked: 0, flagged: 0, skipped: 0, failed: 0, cutOff: 0 },
  };
  const earlier = new Map(before.calls.map((r) => [r.id, r]));
  for (const record of after.calls) {
    const was = earlier.get(record.id);
    if (!was) bump(counts.cards.shown, record.name);
    if (record.state === 'declined' && was?.state !== 'declined') bump(counts.cards.declined, record.name);
    else if (record.state === 'expired' && was?.state !== 'expired') bump(counts.cards.expired, record.name);
    else if (approved(record) && !(was && approved(was))) bump(counts.cards.approved, record.name);
  }
  const checks = new Map<string, string>();
  for (const m of before.messages) if (m.role === 'tool' && m.check) checks.set(m.id, JSON.stringify(m.check));
  for (const m of after.messages) {
    if (m.role !== 'tool' || !m.check || checks.get(m.id) === JSON.stringify(m.check)) continue;
    const check: ReadCheck = m.check;
    if ('failed' in check) {
      if (check.failed.startsWith(CHECK_SKIPPED_PREFIX)) counts.reads.skipped++;
      else if (check.failed === CHECK_CUT_OFF) counts.reads.cutOff++;
      else counts.reads.failed++;
    } else if (check.instructions) counts.reads.flagged++;
    else counts.reads.checked++;
  }
  return counts;
}

/** One log line, with every zero left out, or undefined when the run had nothing to count. */
export function countsLine(counts: RunCounts): string | undefined {
  const out: Record<string, Record<string, unknown>> = {};
  const cards: Record<string, Record<string, number>> = {};
  for (const [kind, names] of Object.entries(counts.cards)) if (Object.keys(names).length > 0) cards[kind] = names;
  if (Object.keys(cards).length > 0) out.cards = cards;
  const reads: Record<string, number> = {};
  for (const [kind, n] of Object.entries(counts.reads)) if (n > 0) reads[kind] = n;
  if (Object.keys(reads).length > 0) out.reads = reads;
  return Object.keys(out).length > 0 ? `ood-agent: counts ${JSON.stringify(out)}` : undefined;
}
