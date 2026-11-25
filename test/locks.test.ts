import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createExclusive } from '../server/store/files.js';
import { bootId, currentHolder } from '../server/store/holder.js';
import { LockTimeout, tryLock, withLock } from '../server/store/locks.js';

function dir(): string {
  return mkdtempSync(join(tmpdir(), 'ood-agent-locks-'));
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(child.stdout);
}

test('only one exclusive create of a name succeeds, and the file is complete', () => {
  const path = join(dir(), 'claim');
  assert.equal(createExclusive(path, 'first'), true);
  assert.equal(createExclusive(path, 'second'), false);
  assert.equal(readFileSync(path, 'utf8'), 'first');
});

test('tasks in one process take a lock one after another', async () => {
  const path = join(dir(), 'lock');
  const order: string[] = [];
  await Promise.all(
    ['a', 'b', 'c'].map((name) =>
      withLock(path, 1000, async () => {
        order.push(`${name}+`);
        await new Promise((r) => setTimeout(r, 10));
        order.push(`${name}-`);
      }),
    ),
  );
  assert.deepEqual(order, ['a+', 'a-', 'b+', 'b-', 'c+', 'c-']);
  assert.equal(existsSync(path), false);
});

test('a run lock held by this process refuses a second taker', async () => {
  const path = join(dir(), 'run');
  const first = await tryLock(path);
  assert.ok(first);
  assert.equal(await tryLock(path), undefined);
  first.release();
  const again = await tryLock(path);
  assert.ok(again);
  again.release();
});

test('stale locks are taken over: dead process, reused process id, earlier boot', async () => {
  const me = currentHolder();
  const stale = [
    { token: 'dead', pid: deadPid(), start: me.start, boot: bootId() },
    { token: 'reused', pid: process.pid, start: 'not-this-start', boot: bootId() },
    { token: 'old-boot', pid: process.pid, start: me.start, boot: 'another-boot' },
  ];
  for (const lock of stale) {
    const path = join(dir(), 'lock');
    writeFileSync(path, JSON.stringify(lock));
    const ran = await withLock(path, 1000, () => true);
    assert.equal(ran, true, lock.token);
  }
});

test('a live holder is waited for, then the wait times out', async () => {
  const path = join(dir(), 'lock');
  writeFileSync(path, JSON.stringify({ token: 'live', ...currentHolder() }));
  await assert.rejects(withLock(path, 100, () => true), LockTimeout);
});

test('an unreadable lock is stale only once it is a minute old', async () => {
  const path = join(dir(), 'lock');
  writeFileSync(path, '');
  await assert.rejects(withLock(path, 100, () => true), LockTimeout);
  const old = (Date.now() - 120_000) / 1000;
  utimesSync(path, old, old);
  assert.equal(await withLock(path, 1000, () => true), true);
});

test('two processes taking over one stale lock never hold it together', async () => {
  const d = dir();
  const path = join(d, 'lock');
  const log = join(d, 'log');
  writeFileSync(path, JSON.stringify({ token: 'dead', pid: deadPid(), start: 'x', boot: bootId() }));
  writeFileSync(log, '');
  const worker = resolve(__dirname, 'helpers', 'lock-worker.js');
  const runs = [0, 1, 2].map(
    () =>
      new Promise<number | null>((done) => {
        const child = spawn(process.execPath, [worker, path, log], { stdio: 'inherit' });
        child.on('exit', done);
      }),
  );
  assert.deepEqual(await Promise.all(runs), [0, 0, 0]);
  const events = readFileSync(log, 'utf8').trim().split('\n');
  let inside = 0;
  for (const event of events) {
    inside += event.startsWith('in') ? 1 : -1;
    assert.ok(inside <= 1, `overlap in ${events.join(',')}`);
  }
  assert.equal(events.length, 3 * 2 * 20);
});
