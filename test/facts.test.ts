import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { CallRecord, Conversation } from '../shared/conversation.js';
import { dropDiff, earlierWrites, fileFactsFrom, fileInfoFrom, jobFactsFrom, samePath } from '../server/agent/facts.js';
import { READ_FILE_LIMIT } from '../server/tools/classify.js';

const H = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const HEX = 'ab12'.repeat(16);

test('a missing file is a create', () => {
  const facts = fileFactsFrom('/home/f.txt', 'héllo\n', false, { exists: false, type: 'file' }, undefined);
  assert.equal(facts?.kind, 'create');
  assert.equal(facts?.before, undefined);
  assert.equal(facts?.after.size, 7);
  assert.equal(facts?.after.sha256, H('héllo\n'));
});

test('an overwrite shows a diff', () => {
  const facts = fileFactsFrom('/home/f.txt', 'a\nB\nc\n', false, { exists: true, type: 'file', size: 6, sha256: H('a\nb\nc\n') }, 'a\nb\nc\n');
  assert.equal(facts?.kind, 'overwrite');
  assert.equal(facts?.before?.size, 6);
  assert.equal(facts?.diff?.added, 1);
  assert.equal(facts?.diff?.removed, 1);
  assert.equal(facts?.mismatch, undefined);
});

test('a digest mismatch shows sizes only', () => {
  const facts = fileFactsFrom('/home/f.txt', 'a\nB\nc\n', false, { exists: true, type: 'file', size: 6, sha256: H('a\nb\nc\n') }, 'a\n?\nc\n');
  assert.equal(facts?.mismatch, true);
  assert.equal(facts?.diff, undefined);
  assert.equal(facts?.before?.size, 6);
});

test('a binary file shows sizes and digests', () => {
  const facts = fileFactsFrom('/home/f.txt', 'text', false, { exists: true, type: 'file', binary: true, size: 2048, sha256: HEX }, undefined);
  assert.equal(facts?.binary, true);
  assert.equal(facts?.before?.sha256, HEX);
  assert.equal(facts?.after.sha256, H('text'));
  assert.equal(facts?.diff, undefined);
});

test('a file larger than the bound shows sizes only', () => {
  const facts = fileFactsFrom('/home/f.txt', 'x', false, { exists: true, type: 'file', size: READ_FILE_LIMIT + 1 }, undefined);
  assert.equal(facts?.tooLarge, true);
  assert.equal(facts?.diff, undefined);
});

test('an append shows sizes', () => {
  const facts = fileFactsFrom('/home/f.txt', '0123456789', true, { exists: true, type: 'file', size: 100, sha256: HEX }, 'ignored');
  assert.equal(facts?.kind, 'append');
  assert.equal(facts?.before?.size, 100);
  assert.equal(facts?.after.size, 110);
  assert.equal(facts?.diff, undefined);
});

test('a text file that was not read has sizes and no reason', () => {
  const facts = fileFactsFrom('/home/f.txt', 'x', false, { exists: true, type: 'file', size: 3, sha256: HEX }, undefined);
  assert.equal(facts?.diff, undefined);
  assert.equal(facts?.mismatch, undefined);
});

test('a directory gets no file facts', () => {
  assert.equal(fileFactsFrom('/home/f.txt', 'x', false, { exists: true, type: 'directory' }, undefined), undefined);
  assert.equal(fileFactsFrom('/home/f.txt', 'x', false, { exists: true, type: 'other' }, undefined), undefined);
});

const M = '\u2022'.repeat(8);
const ENV_OLD = 'HOST=a\nAPI_TOKEN=old-value\nCPUS=4\n';
const ENV_NEW = 'HOST=a\nAPI_TOKEN=new-value\nCPUS=4\n';

test('an overwrite of .env stores masked lines on both sides', () => {
  const facts = fileFactsFrom('/home/u/.env', ENV_NEW, false, { exists: true, type: 'file', size: ENV_OLD.length, sha256: H(ENV_OLD) }, ENV_OLD);
  assert.equal(facts?.secret, undefined);
  assert.deepEqual(facts?.diff?.lines.filter((l) => l.kind !== ' '), [{ kind: '-', text: `API_TOKEN=${M}` }, { kind: '+', text: `API_TOKEN=${M}` }]);
  assert.equal(facts?.diff?.added, 1);
  assert.equal(facts?.diff?.removed, 1);
  const stored = JSON.stringify(facts);
  assert.ok(!stored.includes('old-value') && !stored.includes('new-value'));
});

test('masking does not change the counts', () => {
  const before = 'a=1\npassword=one\npassword=two\nb=2\n';
  const after = 'a=1\npassword=three\nb=2\nc=3\n';
  const facts = fileFactsFrom('/home/u/app.conf', after, false, { exists: true, type: 'file', size: before.length, sha256: H(before) }, before);
  assert.equal(facts?.diff?.removed, 2);
  assert.equal(facts?.diff?.added, 2);
});

test('a token past the line limit is masked before the line is cut', () => {
  const line = `${'x'.repeat(395)} ghp_${'a'.repeat(30)}\n`;
  const facts = fileFactsFrom('/home/u/notes.txt', line, false, { exists: true, type: 'file', size: 1, sha256: H('old\n') }, 'old\n');
  assert.ok(!JSON.stringify(facts).includes('ghp_'));
});

test('a key file by name shows sizes and digests, with no diff', () => {
  for (const path of ['/home/u/.ssh/id_ed25519', '/home/u/id_rsa', '/etc/x/site.pem', '/a/b.key', '/a/b.p12', '/a/b.pfx', '/a/Vault.KDBX']) {
    const facts = fileFactsFrom(path, 'new key text\n', false, { exists: true, type: 'file', size: 3, sha256: HEX }, 'old key text\n');
    assert.equal(facts?.secret, true, path);
    assert.equal(facts?.diff, undefined, path);
    assert.equal(facts?.before?.sha256, HEX, path);
    assert.equal(facts?.after.sha256, H('new key text\n'), path);
  }
});

test('a public key and ordinary names are not key files', () => {
  for (const path of ['/home/u/.ssh/id_ed25519.pub', '/home/u/identity.txt', '/home/u/keys.txt', '/home/u/pem.txt']) {
    const facts = fileFactsFrom(path, 'b\n', false, { exists: true, type: 'file', size: 2, sha256: H('a\n') }, 'a\n');
    assert.equal(facts?.secret, undefined, path);
    assert.equal(facts?.diff?.added, 1, path);
  }
});

test('text with a private key block gets secret and no diff', () => {
  for (const header of ['-----BEGIN OPENSSH PRIVATE KEY-----', '-----BEGIN RSA PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----', '-----BEGIN ENCRYPTED PRIVATE KEY-----']) {
    const block = `note\n${header}\nAAAA\n`;
    const inNew = fileFactsFrom('/home/u/notes.txt', block, false, { exists: true, type: 'file', size: 5, sha256: H('note\n') }, 'note\n');
    assert.equal(inNew?.secret, true, header);
    assert.equal(inNew?.diff, undefined, header);
    const inOld = fileFactsFrom('/home/u/notes.txt', 'note\n', false, { exists: true, type: 'file', size: block.length, sha256: H(block) }, block);
    assert.equal(inOld?.secret, true, header);
    assert.equal(inOld?.diff, undefined, header);
  }
  assert.equal(fileFactsFrom('/home/u/notes.txt', '-----BEGIN CERTIFICATE-----\n', false, { exists: false, type: 'file' }, undefined)?.secret, undefined);
});

test('a new key file and an append to one are marked too', () => {
  const made = fileFactsFrom('/home/u/id_ed25519', 'k\n', false, { exists: false, type: 'file' }, undefined);
  assert.equal(made?.secret, true);
  assert.equal(made?.after.sha256, H('k\n'));
  const added = fileFactsFrom('/home/u/x.pem', 'k\n', true, { exists: true, type: 'file', size: 10, sha256: HEX }, undefined);
  assert.equal(added?.secret, true);
  assert.equal(added?.diff, undefined);
});

test('a secret on the line after a bare key is masked in the diff, with the counts unchanged', () => {
  const before = 'db:\n  password:\n    old-hunter\n  host: a\n';
  const after = 'db:\n  password:\n    new-hunter\n  host: a\n';
  const facts = fileFactsFrom('/home/u/c.yml', after, false, { exists: true, type: 'file', size: before.length, sha256: H(before) }, before);
  assert.ok(!JSON.stringify(facts).includes('hunter'));
  assert.equal(facts?.diff?.added, 1);
  assert.equal(facts?.diff?.removed, 1);
});

test('fileInfoFrom takes only a well-formed answer', () => {
  assert.deepEqual(fileInfoFrom({ exists: true, type: 'file', size: 3, sha256: HEX, binary: false }), { exists: true, type: 'file', size: 3, sha256: HEX, binary: false });
  assert.deepEqual(fileInfoFrom({ exists: false }), { exists: false, type: 'file' });
  for (const bad of [undefined, null, 'x', 4, [], {}, { exists: 'yes' }, { exists: true, type: 'file', size: -1 }, { exists: true, type: 'file', size: 1.5 }, { exists: true, type: 'file', size: 1, sha256: 'xyz' }, { exists: true, type: 'file', size: 1, sha256: HEX.toUpperCase() }, { exists: true, type: 'socket', size: 1 }, { exists: true, type: 'file' }, { exists: true, type: 'file', size: 1, binary: 'no' }]) {
    assert.equal(fileInfoFrom(bad), undefined, JSON.stringify(bad));
  }
});

test('diff lines are dropped when the call ends', () => {
  const record = { facts: { gatheredAt: 'now', file: { kind: 'overwrite', after: { size: 1 }, diff: { lines: [{ kind: '+', text: 'secret' }], more: 0, added: 1, removed: 0 } } } } as unknown as CallRecord;
  dropDiff(record);
  assert.deepEqual(record.facts?.file?.diff, { lines: [], more: 0, added: 1, removed: 0 });
  dropDiff({} as CallRecord);
});

test('jobFactsFrom maps the agreed shape and drops nulls', () => {
  assert.deepEqual(
    jobFactsFrom('42', { state: 'running', native_state: 'RUNNING', elapsed_seconds: 90, nodes: 2, cpus: 8, gpus: 0, array: false }),
    { jobId: '42', state: 'running', nativeState: 'RUNNING', elapsedSeconds: 90, nodes: 2, cpus: 8, gpus: 0, array: false },
  );
  assert.deepEqual(
    jobFactsFrom('7', { state: 'queued', native_state: null, elapsed_seconds: null, nodes: null, cpus: 4, gpus: null, array: true }),
    { jobId: '7', state: 'queued', cpus: 4, array: true },
  );
  assert.deepEqual(jobFactsFrom('7', { state: 'queued' }), { jobId: '7', state: 'queued' });
  assert.deepEqual(jobFactsFrom('7', { name: 'train', state: 'queued' }), { jobId: '7', name: 'train', state: 'queued' });
  assert.deepEqual(jobFactsFrom('7', { name: '', state: 'queued' }), { jobId: '7', state: 'queued' });
  assert.deepEqual(jobFactsFrom('7', { name: null, state: 'queued' }), { jobId: '7', state: 'queued' });
});

test('jobFactsFrom rejects what is not the agreed shape', () => {
  for (const bad of [undefined, null, 'x', 4, [], {}, { state: 3 }, { state: '' }, { state: 'running', nodes: -1 }, { state: 'running', cpus: 1.5 }, { state: 'running', gpus: '2' }, { state: 'running', elapsed_seconds: 'long' }, { state: 'running', array: 'yes' }, { state: 'running', native_state: 5 }]) {
    assert.equal(jobFactsFrom('1', bad), undefined, JSON.stringify(bad));
  }
});

test('samePath expands ~ and relative paths and collapses separators', () => {
  assert.equal(samePath('~/x', '/home/u/x', '/home/u'), true);
  assert.equal(samePath('x', '/home/u/x', '/home/u'), true);
  assert.equal(samePath('/home/u//x/', '/home/u/x', '/home/u'), true);
  assert.equal(samePath('/home/u/./x', '/home/u/x', '/home/u/'), true);
  assert.equal(samePath('~', '/home/u', '/home/u'), true);
  assert.equal(samePath('/home/u/x', '/home/u/y', '/home/u'), false);
  assert.equal(samePath('~other/x', '/home/u/x', '/home/u'), false);
});

const call = (id: string, name: string, state: string, path: unknown, finishedAt = '2026-12-14T10:00:00Z'): CallRecord =>
  ({ id, merged: [], name, arguments: path === undefined ? {} : { path }, destructive: true, state, interruptId: id, runId: 'r', createdAt: finishedAt, expiresAt: finishedAt, finishedAt, reported: true }) as unknown as CallRecord;
const convo = (calls: CallRecord[]): Conversation => ({ calls }) as unknown as Conversation;

test('earlierWrites finds done and unknown writes to the same file, newest first', () => {
  const current = call('now', 'write_file', 'pending', '/home/u/a.txt');
  const c = convo([
    call('1', 'write_file', 'done', '~/a.txt', '2026-12-14T09:00:00Z'),
    call('2', 'delete_file', 'unknown', 'a.txt', '2026-12-14T09:30:00Z'),
    call('3', 'create_directory', 'done', '/home/u/a.txt', '2026-12-14T08:00:00Z'),
    current,
  ]);
  assert.deepEqual(earlierWrites(c, current, '/home/u'), [
    { at: '2026-12-14T09:30:00Z', tool: 'delete_file', mayHaveRun: true },
    { at: '2026-12-14T09:00:00Z', tool: 'write_file', mayHaveRun: false },
    { at: '2026-12-14T08:00:00Z', tool: 'create_directory', mayHaveRun: false },
  ]);
});

test('earlierWrites ignores other states, paths, tools and servers', () => {
  const current = call('now', 'write_file', 'pending', '/home/u/a.txt');
  const c = convo([
    call('1', 'write_file', 'declined', '/home/u/a.txt'),
    call('2', 'write_file', 'pending', '/home/u/a.txt'),
    call('3', 'write_file', 'failed', '/home/u/a.txt'),
    call('4', 'write_file', 'done', '/home/u/b.txt'),
    call('5', 'xdmod__write_file', 'done', '/home/u/a.txt'),
    call('6', 'cancel_job', 'done', '/home/u/a.txt'),
    current,
  ]);
  assert.deepEqual(earlierWrites(c, current, '/home/u'), []);
  assert.deepEqual(earlierWrites(c, call('x', 'xdmod__write_file', 'pending', '/home/u/a.txt'), '/home/u'), []);
  assert.deepEqual(earlierWrites(c, call('y', 'cancel_job', 'pending', undefined), '/home/u'), []);
});

test('earlierWrites keeps the five newest', () => {
  const current = call('now', 'write_file', 'pending', '/home/u/a.txt');
  const many = Array.from({ length: 7 }, (_, i) => call(String(i), 'write_file', 'done', '/home/u/a.txt', `2026-12-14T0${i}:00:00Z`));
  const found = earlierWrites(convo([...many, current]), current, '/home/u');
  assert.equal(found.length, 5);
  assert.equal(found[0]!.at, '2026-12-14T06:00:00Z');
});

test('jobFactsFrom cuts the name and states to 200 characters', () => {
  const long = 'x'.repeat(500);
  const facts = jobFactsFrom('42', { state: long, native_state: long, name: long });
  assert.equal(facts?.name?.length, 200);
  assert.equal(facts?.state.length, 200);
  assert.equal(facts?.nativeState?.length, 200);
});
