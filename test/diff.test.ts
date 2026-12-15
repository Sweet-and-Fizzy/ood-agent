import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maskLines } from '../shared/secrets.js';
import { DIFF_BYTES, DIFF_LINE_CHARS, DIFF_LINES, lineDiff } from '../server/agent/diff.js';

function numbered(n: number, prefix = 'l'): string {
  return Array.from({ length: n }, (_, i) => `${prefix}${i + 1}\n`).join('');
}

function shown(d: ReturnType<typeof lineDiff>): string[] {
  return d.lines.map((l) => `${l.kind}${l.text}`);
}

test('identical texts give no lines', () => {
  assert.deepEqual(lineDiff('a\nb\n', 'a\nb\n'), { lines: [], more: 0, added: 0, removed: 0 });
  assert.deepEqual(lineDiff('', ''), { lines: [], more: 0, added: 0, removed: 0 });
});

test('one changed line with context', () => {
  const before = numbered(10);
  const after = before.replace('l5\n', 'L5\n');
  const d = lineDiff(before, after);
  assert.deepEqual(shown(d), [' l2', ' l3', ' l4', '-l5', '+L5', ' l6', ' l7', ' l8', '@2']);
  assert.equal(d.added, 1);
  assert.equal(d.removed, 1);
  assert.equal(d.more, 0);
});

test('two distant changes make two hunks with a gap line', () => {
  const before = numbered(50);
  const after = before.replace('l2\n', 'L2\n').replace('l40\n', 'L40\n');
  const d = lineDiff(before, after);
  const gaps = d.lines.filter((l) => l.kind === '@');
  assert.deepEqual(gaps, [{ kind: '@', text: '31' }, { kind: '@', text: '7' }]);
  assert.equal(d.added, 2);
  assert.equal(d.removed, 2);
});

test('cap keeps both sides', () => {
  const d = lineDiff(numbered(500, 'a'), numbered(500, 'b'));
  assert.equal(d.lines.length, DIFF_LINES);
  assert.ok(d.lines.filter((l) => l.kind === '+').length >= 100);
  assert.ok(d.lines.filter((l) => l.kind === '-').length >= 1);
  assert.equal(d.more, 800);
  assert.equal(d.added, 500);
  assert.equal(d.removed, 500);
});

test('too different', () => {
  const d = lineDiff(numbered(3000, 'a'), numbered(10, 'b'));
  assert.equal(d.tooDifferent, true);
  assert.deepEqual(d.lines, []);
  assert.equal(d.removed, 3000);
  assert.equal(d.added, 10);
});

test('endings only', () => {
  const d = lineDiff('a\r\nb\r\n', 'a\nb\n');
  assert.deepEqual(d, { lines: [], more: 0, added: 0, removed: 0, endingsOnly: true });
});

test('final newline', () => {
  const d = lineDiff('a\nb', 'a\nb\n');
  assert.equal(d.removed, 1);
  assert.equal(d.added, 1);
  assert.deepEqual(d.noFinalNewline, { before: true, after: false });
  assert.deepEqual(shown(d), [' a', '-b', '+b']);
});

test('long lines are cut', () => {
  const d = lineDiff('a\n', `${'x'.repeat(1000)}\n`);
  const added = d.lines.find((l) => l.kind === '+');
  assert.equal(added?.text.length, DIFF_LINE_CHARS + 1);
  assert.ok(added?.text.endsWith('…'));
});

test('a changed line past the caps still counts', () => {
  const big = Array.from({ length: 200 }, (_, i) => `${'q'.repeat(300)}${i}\n`).join('');
  const d = lineDiff(big, big.replaceAll('q', 'z'));
  const bytes = d.lines.reduce((n, l) => n + l.text.length, 0);
  assert.ok(bytes < DIFF_BYTES + DIFF_LINE_CHARS + 1);
  assert.equal(d.added, 200);
  assert.equal(d.removed, 200);
  assert.equal(d.lines.length + d.more, 400);
  assert.ok(d.more > 0);
});

test('large input is fast', () => {
  const before = 'abcdefghijklmnopqrs\n'.repeat(Math.floor((1024 * 1024) / 20)).replace(/abc/g, 'xyz');
  const after = Array.from({ length: 400 }, (_, i) => `replacement line ${i}\n`).join('');
  const start = performance.now();
  const d = lineDiff(before, after);
  assert.ok(performance.now() - start < 200);
  assert.equal(d.tooDifferent, true);
});

test('equal-sized unrelated texts past the edit bound are too different', () => {
  const d = lineDiff(numbered(1500, 'a'), numbered(1500, 'b'));
  assert.equal(d.tooDifferent, true);
  assert.equal(d.removed, 1500);
  assert.equal(d.added, 1500);
});

test('a cut block with more removes than adds uses the whole budget and shows nothing after it', () => {
  const before = `${numbered(500, 'r')}${numbered(20, 'k')}`;
  const after = `x1\n${numbered(20, 'k')}`;
  const d = lineDiff(before, after);
  assert.equal(d.lines.length, DIFF_LINES);
  assert.equal(d.lines.filter((l) => l.kind === '+').length, 1);
  assert.equal(d.lines.filter((l) => l.kind === '-').length, 199);
  assert.ok(!d.lines.some((l) => l.kind === ' ' || l.kind === '@'));
  assert.equal(d.removed, 500);
  assert.equal(d.added, 1);
});

test('a cut block with more adds than removes uses the whole budget and shows nothing after it', () => {
  const tail = numbered(20, 'k');
  const d = lineDiff(`x1\n${tail}`, `${numbered(500, 'r')}${tail}`);
  assert.equal(d.lines.length, DIFF_LINES);
  assert.equal(d.lines.filter((l) => l.kind === '-').length, 1);
  assert.equal(d.lines.filter((l) => l.kind === '+').length, 199);
  assert.ok(!d.lines.some((l) => l.kind === ' ' || l.kind === '@'));
});

test('a truncated block ends the diff even when later hunks exist', () => {
  const mid = numbered(100, 'm');
  const d = lineDiff(`${numbered(500, 'a')}${mid}z\n`, `${numbered(500, 'b')}${mid}Z\n`);
  assert.equal(d.lines.length, DIFF_LINES);
  assert.ok(!d.lines.some((l) => l.kind === ' ' || l.kind === '@'));
  assert.ok(!d.lines.some((l) => l.text === 'Z'));
  assert.ok(d.more > 800);
});

test('unchanged lines after the last change end in a gap line, so the end of the file is not shown', () => {
  const before = numbered(200);
  const d = lineDiff(before, before.replace('l2\n', 'L2\n'));
  assert.deepEqual(d.lines.at(-1), { kind: '@', text: '195' });
  assert.equal(d.more, 0);
});

test('a change at the end of the file has no trailing gap', () => {
  const before = numbered(50);
  const d = lineDiff(before, before.replace('l50\n', 'L50'));
  assert.notEqual(d.lines.at(-1)?.kind, '@');
  assert.deepEqual(d.noFinalNewline, { before: false, after: true });
});

test('lines left out are counted, but the trailing gap is not one of them', () => {
  const d = lineDiff(`${numbered(100, 'a')}${numbered(50, 'k')}`, `${numbered(100, 'b')}${numbered(50, 'k')}`);
  assert.equal(d.lines.length, DIFF_LINES);
  assert.equal(d.more, 3, 'the three context lines that did not fit, not the gap after them');
});

test('a mask rewrites the text shown and leaves the counts alone', () => {
  const d = lineDiff('a\nsecret one\nz\n', 'a\nsecret two\nz\n', (lines) => lines.map((text) => text.replace(/one|two/, '#')));
  assert.deepEqual(shown(d), [' a', '-secret #', '+secret #', ' z']);
  assert.equal(d.added, 1);
  assert.equal(d.removed, 1);
});

test('a large file replaced by a short one is not masked line by line first', () => {
  const old = Array.from({ length: 30000 }, (_, i) => `password_${i}=value-number-${i}-padding\n`).join('');
  const fresh = Array.from({ length: 600 }, (_, i) => `token_${i}=abc${i}\n`).join('');
  const start = performance.now();
  const d = lineDiff(old, fresh, maskLines);
  const took = performance.now() - start;
  assert.ok(took < 50, `took ${took.toFixed(0)} ms`);
  assert.equal(d.tooDifferent, true);
});

test('a value after its key is masked at a hunk boundary, from lines outside the hunk', () => {
  const pad = Array.from({ length: 20 }, (_, i) => `k${i}: v\n`).join('');
  const before = `${pad}secret:\n  hunter2\n${pad}`;
  const after = `${pad}secret:\n  hunter3\n${pad}`;
  const d = lineDiff(before, after, maskLines);
  assert.ok(!JSON.stringify(d).includes('hunter'));
  assert.equal(d.added, 1);
  const deep = lineDiff('a:\n  secret:\n    old\n    more\n'.repeat(1) + 'z: 1\n', 'a:\n  secret:\n    old\n    mores\nz: 1\n', maskLines);
  assert.ok(!JSON.stringify(deep).includes('mores') && !JSON.stringify(deep).includes('more\\"'));
  const block = lineDiff('t: 1\ntoken: |\n  one\n  two\n  three\n  four\n  five\n', 't: 1\ntoken: |\n  one\n  two\n  three\n  four\n  fives\n', maskLines);
  assert.ok(!JSON.stringify(block).includes('fives'));
});

test('a value far below its secret key is still masked, past the look-back', () => {
  const lines = (n: number, text: (i: number) => string): string => Array.from({ length: n }, (_, i) => text(i)).join('');
  for (const n of [600, 2000]) {
    const literal = (last: string): string => `password: |\n${lines(n, (i) => (i === n - 1 ? `  ${last}\n` : `  line${i}secret\n`))}`;
    const a = lineDiff(literal('line-last-secret'), literal('CHANGEDSECRET'), maskLines);
    assert.equal(a.added, 1, `literal ${n}`);
    assert.ok(!JSON.stringify(a).includes('secret') && !JSON.stringify(a).includes('CHANGED'), `literal ${n}: ${JSON.stringify(a)}`);
    assert.ok(a.lines.some((l) => l.kind === '+' && l.text.startsWith('  •')), `literal ${n}`);
    const plain = (last: string): string => `password:\n${lines(n, (i) => (i === n - 1 ? `  ${last}\n` : `  continued${i}\n`))}`;
    const b = lineDiff(plain('hunter-last'), plain('hunter-changed'), maskLines);
    assert.ok(!JSON.stringify(b).includes('hunter'), `plain ${n}`);
  }
});

test('a top-level line past the look-back is unaffected', () => {
  const body = (last: string): string => `${Array.from({ length: 700 }, (_, i) => `  item${i}\n`).join('')}top: ${last}\n`;
  const d = lineDiff(`list:\n${body('one')}`, `list:\n${body('two')}`, maskLines);
  assert.deepEqual(d.lines.filter((l) => l.kind !== ' '), [{ kind: '-', text: 'top: one' }, { kind: '+', text: 'top: two' }]);
});
