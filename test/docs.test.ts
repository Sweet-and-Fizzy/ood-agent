// The examples in the docs must load, so they cannot go stale unnoticed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { interpret } from '../server/settings.js';

const minimal = { enabled: true, model: { base_url: 'http://127.0.0.1:9/v1', name: 'm' } };

/** The first fenced yaml block of a docs page, parsed. */
function firstYaml(page: string): unknown {
  const text = readFileSync(join(__dirname, '..', '..', 'docs', page), 'utf8');
  const block = /```yaml\n([\s\S]*?)\n```/.exec(text);
  assert.ok(block, `${page} has a yaml block`);
  return parse(block[1] ?? '');
}

test('docs: the Jira example loads', () => {
  const loaded = interpret({ ...minimal, ...(firstYaml('servers/jira.md') as object) }, false);
  assert.equal(loaded.ok, true, `settings load: ${JSON.stringify(loaded)}`);
  if (!loaded.ok) return;
  const jira = loaded.settings.servers.jira;
  assert.equal(jira?.connect?.sign_in, 'oauth');
  assert.deepEqual(loaded.settings.tools.off, ['jira__executeDestructive']);
});

test('docs: the ServiceNow example loads', () => {
  const loaded = interpret({ ...minimal, ...(firstYaml('servers/servicenow.md') as object) }, false);
  assert.equal(loaded.ok, true, `settings load: ${JSON.stringify(loaded)}`);
  if (!loaded.ok) return;
  assert.equal(loaded.settings.servers.servicenow?.connect?.oauth?.revoke_url, 'https://example.service-now.com/oauth_revoke.do');
});

test('docs: the generic remote-server example loads', () => {
  const text = readFileSync(join(__dirname, '..', '..', 'docs', 'tool-servers.md'), 'utf8');
  const block = /```yaml\n([\s\S]*?)\n```/.exec(text.slice(text.indexOf('## Remote servers that sign users in')));
  assert.ok(block);
  const loaded = interpret({ ...minimal, ...(parse(block[1] ?? '') as object) }, false);
  assert.equal(loaded.ok, true, `settings load: ${JSON.stringify(loaded)}`);
});

test('docs: the Several models example in settings.md loads', () => {
  const doc = readFileSync('docs/settings.md', 'utf8');
  const section = doc.slice(doc.indexOf('## Several models'));
  const block = /```yaml\n([\s\S]*?)```/.exec(section);
  assert.ok(block, 'the section has a yaml example');
  const loaded = interpret({ enabled: true, ...(parse(block[1]!) as Record<string, unknown>) }, false);
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.reason);
  assert.equal(loaded.settings.source.kind, 'catalog');
});
