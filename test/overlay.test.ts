import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mergeSettings, readOverlay } from '../server/eval/overlay.js';

test('a nested servers map is added to the existing servers, and the rest is kept', () => {
  const base = { enabled: true, model: { name: 'm' }, servers: { docs: { display: 'Docs', egress: false } } };
  const extra = { servers: { tickets: { display: 'Tickets' }, docs: { prompt: 'Cite pages.' } } };
  assert.deepEqual(mergeSettings(base, extra), {
    enabled: true,
    model: { name: 'm' },
    servers: { docs: { display: 'Docs', egress: false, prompt: 'Cite pages.' }, tickets: { display: 'Tickets' } },
  });
  assert.deepEqual(base.servers, { docs: { display: 'Docs', egress: false } }, 'the base is not changed');
});

test('a value that is not a mapping replaces what was there', () => {
  assert.deepEqual(mergeSettings({ a: { b: 1 }, list: [1, 2], n: 1 }, { a: 'text', list: [3], n: { x: 1 } }), { a: 'text', list: [3], n: { x: 1 } });
  assert.deepEqual(mergeSettings({ a: 1 }, { a: null }), { a: null });
});

test('an overlay file must be a YAML mapping', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overlay-'));
  const file = (name: string, body: string): string => {
    writeFileSync(join(dir, name), body);
    return join(dir, name);
  };
  assert.deepEqual(readOverlay(file('ok.yml', 'servers:\n  a:\n    display: A\n')), { servers: { a: { display: 'A' } } });
  assert.throws(() => readOverlay(file('list.yml', '- a\n')), /must hold a mapping/);
  assert.throws(() => readOverlay(file('bad.yml', 'a: [\n')), /cannot be read as YAML/);
  assert.throws(() => readOverlay(join(dir, 'missing.yml')), /cannot be read as YAML/);
});
