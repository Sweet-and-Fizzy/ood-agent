import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { needsCard } from '../server/agent/run.js';
import { PreferenceStore } from '../server/store/preferences.js';

test('preferences default to letting the site decide, and a broken file asks every time', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'prefs-')), 'sub', 'preferences.json');
  const store = new PreferenceStore(path);
  assert.deepEqual(store.read(), { askEveryTime: false });
  assert.deepEqual(store.write({ askEveryTime: true }), { askEveryTime: true });
  writeFileSync(path, '{not json');
  assert.deepEqual(store.read(), { askEveryTime: true });
});

test('a tool that deletes is never left to the judge, even when listed', () => {
  const c = { messages: [{ id: 'u', role: 'user', content: 'Delete it', createdAt: '' }], calls: [] } as never;
  const record = { id: 'c', merged: [], name: 'delete_file', arguments: { path: '/x' }, state: 'pending' } as never;
  assert.equal(needsCard(c, record, ['delete_file']), 'deleting always asks');
  assert.equal(needsCard(c, { ...(record as object), name: 'hold_job' } as never, ['hold_job']), undefined);
});
