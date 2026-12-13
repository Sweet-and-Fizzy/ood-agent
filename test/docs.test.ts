// The examples in the docs must load, so they cannot go stale unnoticed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { interpret } from '../server/settings.js';

test('docs: the Several models example in settings.md loads', () => {
  const doc = readFileSync('docs/settings.md', 'utf8');
  const section = doc.slice(doc.indexOf('## Several models'));
  const block = /```yaml\n([\s\S]*?)```/.exec(section);
  assert.ok(block, 'the section has a yaml example');
  const loaded = interpret({ enabled: true, ...(parse(block[1]!) as Record<string, unknown>) }, false);
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.reason);
  assert.equal(loaded.settings.source.kind, 'catalog');
});
