import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cachedProcessGroups, currentGroups, execRun, GroupsUnavailable, processGroups, type RunCommand } from '../server/models/groups.js';

test('groups: names from id', async () => {
  const calls: unknown[][] = [];
  const run = async (file: string, args: string[], timeoutMs: number) => {
    calls.push([file, args, timeoutMs]);
    return 'alice\0staff\0hipaa-x@corp\0domain users\0';
  };
  const groups = await currentGroups(run, () => 'alice');
  assert.deepEqual(groups, ['alice', 'staff', 'hipaa-x@corp', 'domain users']);
  assert.deepEqual(calls, [['/usr/bin/id', ['-Gnz', '--', 'alice'], 5000]]);
});

test('groups: failures are GroupsUnavailable', async () => {
  await assert.rejects(currentGroups(async () => { throw new Error('boom'); }, () => 'alice'), GroupsUnavailable);
  await assert.rejects(currentGroups(async () => '', () => 'alice'), GroupsUnavailable);
  await assert.rejects(currentGroups(async () => 'x\0', () => { throw new Error('NSS'); }), GroupsUnavailable);
});

const idFailure = (stdout: string, stderr: string, code: unknown = 1) => Object.assign(new Error('Command failed'), { code, stdout, stderr });

/** Runs `body` with stderr captured, returning what was written. */
async function stderrOf(body: () => Promise<void>): Promise<string> {
  const logged: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => (logged.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    await body();
  } finally {
    process.stderr.write = write;
  }
  return logged.join('');
}

test('groups: one unnamed group id still gives the names, and is logged', async () => {
  const run = async (): Promise<string> => {
    throw idFailure('alice\x00staff\x00123456\x00', 'id: cannot find name for group ID 123456\n');
  };
  let groups: string[] = [];
  const logged = await stderrOf(async () => {
    groups = await currentGroups(run, () => 'alice');
  });
  assert.deepEqual(groups, ['alice', 'staff', '123456']);
  assert.equal(logged, 'ood-agent: groups: id: cannot find name for group ID 123456\n');
});

test('groups: other failures of id still throw', async () => {
  const other = [
    idFailure('alice\0', 'id: cannot find name for group ID 5\nid: something else\n'),
    idFailure('', 'id: cannot find name for group ID 5\n'),
    idFailure('alice\0', 'id: cannot find name for group ID 5\n', 2),
    idFailure('alice\0', ''),
  ];
  for (const error of other) {
    await assert.rejects(async () => stderrOf(async () => void (await currentGroups(async () => { throw error; }, () => 'alice'))), GroupsUnavailable);
  }
});

test('groups: a timeout is GroupsUnavailable', async () => {
  const timedOut = Object.assign(new Error('Command failed: timed out'), { killed: true, signal: 'SIGTERM', code: null, stdout: '', stderr: '' });
  await assert.rejects(currentGroups(async () => { throw timedOut; }, () => 'alice'), GroupsUnavailable);
});

test('groups: the process groups come from id with no user', async () => {
  const calls: string[][] = [];
  const groups = await processGroups(async (_file, args) => (calls.push(args), 'staff\0hipaa-x\0'));
  assert.deepEqual(groups, ['staff', 'hipaa-x']);
  assert.deepEqual(calls, [['-Gnz']]);
});

/** A binary that behaves like `id` for the test: prints `out` (with NULs) and `err`, then exits with `code`. */
function fakeId(dir: string, out: string, err: string, code: number): string {
  const path = join(dir, 'id');
  writeFileSync(path, `#!/bin/sh\nprintf '${out}'\nprintf '%s\\n' '${err}' >&2\nexit ${code}\n`, { mode: 0o755 });
  return path;
}

test('groups: through the real execRun, an unnamed group id is tolerated and other failures are not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-id-'));
  const viaFake = (path: string): RunCommand => (_file, args, timeoutMs) => execRun(path, args, timeoutMs);
  const unnamed = fakeId(dir, 'alice\\000staff\\000123456\\000', 'id: cannot find name for group ID 123456', 1);
  let groups: string[] = [];
  const logged = await stderrOf(async () => {
    groups = await currentGroups(viaFake(unnamed), () => 'alice');
  });
  assert.deepEqual(groups, ['alice', 'staff', '123456']);
  assert.equal(logged, 'ood-agent: groups: id: cannot find name for group ID 123456\n');
  const other = fakeId(dir, 'alice\\000', 'id: something else', 1);
  await assert.rejects(currentGroups(viaFake(other), () => 'alice'), GroupsUnavailable);
  const fine = join(dir, 'fine');
  writeFileSync(fine, "#!/bin/sh\nprintf 'alice\\000staff\\000'\n", { mode: 0o755 });
  assert.deepEqual(await currentGroups(viaFake(fine), () => 'alice'), ['alice', 'staff']);
});

test('groups: the process groups are read once, and a failed read is tried again', async () => {
  let calls = 0;
  let failing = true;
  const read = cachedProcessGroups(async () => {
    calls += 1;
    if (failing) throw new Error('boom');
    return 'staff\0';
  });
  await assert.rejects(read(), GroupsUnavailable);
  failing = false;
  assert.deepEqual(await read(), ['staff']);
  assert.deepEqual(await read(), ['staff']);
  assert.equal(calls, 2);
});
