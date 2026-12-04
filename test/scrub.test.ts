import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scrub, scrubbingSink, scrubError, scrubValue } from '../server/tools/scrub.js';

const TOKEN = 'abc.s3cretkey99';

test('scrub takes out the token and its secret part, and leaves a short secret part alone', () => {
  assert.equal(scrub(`key ${TOKEN} and s3cretkey99`, TOKEN), 'key [token] and [token]');
  assert.equal(scrub('a b c', 'x.b'), 'a b c', 'a secret part shorter than 8 is not scrubbed on its own');
  assert.equal(scrub('ok', ''), 'ok');
});

test('scrubValue scrubs keys and values, and a hostile depth is cut, not a stack overflow', () => {
  assert.deepEqual(scrubValue({ [TOKEN]: [TOKEN, 1, null], n: 2 }, TOKEN), { '[token]': ['[token]', 1, null], n: 2 });
  let deep: unknown = TOKEN;
  for (let i = 0; i < 100_000; i++) deep = [deep];
  assert.doesNotThrow(() => scrubValue(deep, TOKEN));
  assert.ok(!JSON.stringify(scrubValue(deep, TOKEN)).includes('s3cret'));
});

test('scrubError scrubs a message and keeps an error without the token as it is', () => {
  const plain = new Error('nothing here');
  assert.equal(scrubError(plain, TOKEN), plain);
  assert.equal((scrubError(new Error(`invalid key ${TOKEN}`), TOKEN) as Error).message, 'invalid key [token]');
});

test('the standard-error sink finds a token split across chunks, across a long line, and across a split character', () => {
  const out: string[] = [];
  const { sink, flush } = scrubbingSink(TOKEN, (text) => out.push(text));
  sink(Buffer.from('refused abc.s3'));
  sink(Buffer.from('cretkey99\n'));
  // A line with no newline, longer than the hold, with the token across the cut.
  const long = 'x'.repeat(64 * 1024 - 4);
  sink(Buffer.from(long + 'abc.s3cr'));
  sink(Buffer.from('etkey99 tail'));
  // A multi-byte character split between chunks stays whole.
  const snow = Buffer.from('é\n');
  sink(snow.subarray(0, 1));
  sink(snow.subarray(1));
  flush();
  const all = out.join('');
  assert.ok(!all.includes('s3cret') && !all.includes('abc.s3cr'), all.slice(-80));
  assert.ok(all.startsWith('refused [token]\n'));
  assert.ok(all.includes('[token] tailé\n'));
  assert.ok(!all.includes('�'));
});
