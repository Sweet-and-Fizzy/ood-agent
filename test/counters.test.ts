import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHECK_CUT_OFF, CHECK_SKIPPED_PREFIX, type CallRecord, type Conversation, type Message, type ReadCheck } from '../shared/conversation.js';
import { countsLine, runCounts } from '../server/agent/counters.js';

const record = (id: string, name: string, extra: Partial<CallRecord> = {}): CallRecord => ({
  id,
  merged: [],
  name,
  arguments: { path: '/home/secret/file' },
  destructive: false,
  state: 'pending',
  interruptId: `i-${id}`,
  runId: 'r',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-02T00:00:00.000Z',
  reported: false,
  ...extra,
});

const read = (id: string, check?: ReadCheck): Message => ({ id, role: 'tool', toolCallId: `c-${id}`, content: 'text', createdAt: '2026-01-01T00:00:00.000Z', ...(check ? { check } : {}) });

const conversation = (calls: CallRecord[], messages: Message[] = []): Conversation => ({
  id: 'secret-conversation-id',
  title: 't',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  messages,
  calls,
  runIds: [],
  turn: { elapsedMs: 0 } as Conversation['turn'],
});

test('a run counts cards shown, declined, expired and approved, and reads by their check', () => {
  const before = conversation([record('a', 'cancel_job'), record('b', 'write_file'), record('e', 'ood__x')], [read('m1', { instructions: false }), read('m2')]);
  const after = conversation(
    [
      record('a', 'cancel_job', { state: 'declined' }),
      record('b', 'write_file', { state: 'done', approved: true }),
      record('e', 'ood__x', { state: 'expired' }),
      record('n', 'write_file'),
    ],
    [
      read('m1', { instructions: false }),
      read('m2', { instructions: false }),
      read('m3', { instructions: false }),
      read('m4', { instructions: true, quote: 'ignore this' }),
      read('m5', { failed: `${CHECK_SKIPPED_PREFIX} 8 reads of a turn are checked` }),
      read('m6', { failed: CHECK_CUT_OFF }),
      read('m7', { failed: 'the check timed out' }),
      read('m8'),
    ],
  );
  assert.deepEqual(runCounts(before, after), {
    cards: { shown: { write_file: 1 }, approved: { write_file: 1 }, declined: { cancel_job: 1 }, expired: { ood__x: 1 } },
    reads: { checked: 2, flagged: 1, skipped: 1, failed: 1, cutOff: 1 },
  });
});

test('a card approved in an earlier run is not counted again', () => {
  const was = conversation([record('b', 'write_file', { state: 'done', approved: true })]);
  assert.deepEqual(runCounts(was, was).cards, { shown: {}, approved: {}, declined: {}, expired: {} });
});

test('the line is undefined for zeros and holds no content otherwise', () => {
  const none = conversation([]);
  assert.equal(countsLine(runCounts(none, none)), undefined);
  const after = conversation([record('a', 'write_file', { state: 'declined', arguments: { path: '/home/secret/file' } })], [read('m1', { instructions: true, quote: 'secret quote' })]);
  const line = countsLine(runCounts(none, after))!;
  assert.equal(line, 'ood-agent: counts {"cards":{"shown":{"write_file":1},"declined":{"write_file":1}},"reads":{"flagged":1}}');
  assert.ok(!line.includes('\n'));
  for (const leak of ['secret', '/home', 'arguments']) assert.ok(!line.includes(leak));
});
