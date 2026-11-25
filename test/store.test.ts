import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { advance, IllegalTransition, type CallRecord } from '../shared/conversation.js';
import { NotFound, Store } from '../server/store/conversations.js';

function store(): Store {
  return new Store(join(mkdtempSync(join(tmpdir(), 'ood-agent-store-')), 'store'));
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(child.stdout);
}

test('the store and its directories are private', () => {
  const s = store();
  const c = s.create();
  assert.equal(statSync(s.root).mode & 0o777, 0o700);
  assert.equal(statSync(join(s.root, 'conversations', c.id, 'conversation.json')).mode & 0o077, 0);
  assert.equal(c.id.length, 22);
  assert.deepEqual(s.list().map((x) => x.id), [c.id]);
});

test('ids that are not the server\'s own never reach the file system', () => {
  const s = store();
  for (const id of ['../../etc', '..%2F..%2Fx', 'short', `${'a'.repeat(22)}/..`]) {
    assert.throws(() => s.read(id), NotFound);
  }
});

test('changes from two processes to one conversation are both kept', async () => {
  const s = store();
  const c = s.create();
  const worker = resolve(__dirname, 'helpers', 'store-worker.js');
  const runs = ['a', 'b'].map(
    (tag) =>
      new Promise<number | null>((done) => {
        spawn(process.execPath, [worker, s.root, c.id, tag], { stdio: 'inherit' }).on('exit', done);
      }),
  );
  assert.deepEqual(await Promise.all(runs), [0, 0]);
  const ids = s.read(c.id).runIds;
  assert.equal(ids.length, 40);
  assert.equal(ids.filter((x) => x.startsWith('a')).length, 20);
});

test('delete is refused for a reason, and a deleted conversation is gone for later changes', async () => {
  const s = store();
  const c = s.create();
  assert.equal(await s.delete(c.id, () => 'a run is active'), 'a run is active');
  assert.equal(await s.delete(c.id, () => undefined), undefined);
  assert.equal(existsSync(join(s.root, 'conversations', c.id)), false);
  await assert.rejects(s.change(c.id, () => undefined), NotFound);
  assert.deepEqual(s.list(), []);
});

test('a call is claimed once', () => {
  const s = store();
  const c = s.create();
  const callId = 'B'.repeat(22);
  assert.equal(s.claim(c.id, callId), true);
  assert.equal(s.claim(c.id, callId), false);
  const claim = s.readClaim(c.id, callId);
  assert.ok(claim && !('unreadable' in claim));
  assert.equal(s.claimHolderGone(claim), false);
});

test('start-up removes leftovers of processes that are gone, and nothing else', () => {
  const s = store();
  const c = s.create();
  const dead = deadPid();
  const dir = join(s.root, 'conversations', c.id);
  writeFileSync(join(dir, `conversation.json.${dead}.abcdef.tmp`), 'x');
  writeFileSync(join(dir, `conversation.json.${process.pid}.abcdef.tmp`), 'x');
  writeFileSync(join(s.root, 'conversations', `.tomb-${dead}-abcdef`), 'x');
  s.cleanUp();
  assert.deepEqual(readdirSync(dir).sort(), ['claims', 'conversation.json', `conversation.json.${process.pid}.abcdef.tmp`]);
  assert.equal(existsSync(join(s.root, 'conversations', `.tomb-${dead}-abcdef`)), false);
});

test('call states only move forward', () => {
  const call = { state: 'pending' } as CallRecord;
  advance(call, 'claimed');
  advance(call, 'unknown');
  advance(call, 'done');
  assert.throws(() => advance(call, 'declined'), IllegalTransition);
  const declined = { state: 'declined' } as CallRecord;
  assert.throws(() => advance(declined, 'claimed'), IllegalTransition);
});
