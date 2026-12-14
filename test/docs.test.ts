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

/** The first fenced yaml block after a heading of a docs page, parsed. */
function yamlAfter(page: string, heading: string): Record<string, unknown> {
  const text = readFileSync(join(__dirname, '..', '..', 'docs', page), 'utf8');
  // Anchored to the start of a line, so "# Settings" does not match inside "## Settings".
  const found = new RegExp(`^${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').exec(text);
  assert.ok(found, `${page} has the heading ${heading}`);
  const block = /```yaml\n([\s\S]*?)\n```/.exec(text.slice(found.index));
  assert.ok(block, `${page} has a yaml block after ${heading}`);
  return parse(block[1] ?? '') as Record<string, unknown>;
}

/** Loads a page's example, with a minimal model when it has none, and fails with the reason. */
function loads(page: string, heading: string, extra: Record<string, unknown> = {}) {
  const example = yamlAfter(page, heading);
  const loaded = interpret({ ...minimal, ...example, ...extra }, false);
  assert.equal(loaded.ok, true, `${page} ${heading}: ${loaded.ok ? '' : loaded.reason}`);
  if (!loaded.ok) throw new Error('unreachable');
  return loaded.settings;
}

test('docs: the first example in settings.md loads', () => {
  const settings = loads('settings.md', '# Settings');
  assert.equal(settings.source.kind, 'single');
});

test('docs: the installation example loads once turned on', () => {
  // The guide leaves the assistant off until the model is checked.
  assert.equal(yamlAfter('installation.md', '## 3. Write the settings').enabled, false);
  const settings = loads('installation.md', '## 3. Write the settings', { enabled: true });
  assert.equal(settings.source.kind, 'single');
});

test('docs: the server-at-a-url example loads', () => {
  const settings = loads('tool-servers.md', '## Servers at a url');
  assert.equal(settings.servers.docs?.url, 'https://mcp.access-ci.org/documentation/mcp');
});

test('docs: the pasted-token Connect example loads', () => {
  const settings = loads('tool-servers.md', '## Connect');
  assert.equal(settings.servers.docs?.connect?.sign_in, 'token');
});

test('docs: the Keycloak sign-in example loads', () => {
  const settings = loads('tool-servers.md', '## Sign in with a provider');
  assert.equal(settings.servers.allocations?.connect?.sign_in, 'oauth');
  assert.equal(settings.servers.allocations?.connect?.oauth?.shared_session, true);
});

test('docs: the Globus example loads, with its token file', () => {
  const settings = loads('servers/globus.md', '# Globus');
  const connect = settings.servers.globus?.connect;
  assert.equal(connect?.sign_in, 'oauth');
  assert.equal(connect?.oauth?.token, 'transfer.api.globus.org');
  assert.ok(connect?.oauth?.scopes.includes('openid'));
  assert.deepEqual(connect?.pass_as, { file: 'GLOBUS_TOKEN_FILE', format: 'globus' });
  assert.equal(settings.tools.reads.length, 4);
});

test('docs: the Grafana example loads', () => {
  const settings = loads('servers/grafana.md', '# Grafana');
  assert.equal(settings.servers.grafana?.command, '/opt/mcp-grafana/serve');
  // Tested before servers' own instructions reached the model.
  assert.equal(settings.servers.grafana?.instructions, false);
});

test('docs: the Prometheus example loads', () => {
  const settings = loads('servers/prometheus.md', '# Prometheus');
  assert.deepEqual(settings.tools.reads, ['prometheus__execute_query', 'prometheus__execute_range_query']);
  assert.equal(settings.servers.prometheus?.instructions, false);
});

test('docs: the XDMoD example loads', () => {
  const settings = loads('servers/xdmod.md', '# XDMoD');
  assert.equal(settings.servers.xdmod?.connect?.sign_in, 'token');
  assert.equal(settings.servers.xdmod?.charts?.origin, 'https://xdmod.example.edu');
});

test('docs: the eval settings example in models.md loads', () => {
  const example = yamlAfter('models.md', '## Checking the approval checks with your model');
  const loaded = interpret(example, false);
  assert.equal(loaded.ok, true, loaded.ok ? '' : loaded.reason);
  if (!loaded.ok) return;
  assert.equal(loaded.settings.source.kind, 'single');
  assert.equal(loaded.settings.context.window_tokens, 131072);
  assert.equal(loaded.settings.approvals.injection_model, 'qwen-8b');
});

test('docs: the Jira prompt fragment loads with the Jira example', () => {
  const base = yamlAfter('servers/jira.md', '# Jira');
  const fragment = yamlAfter('servers/jira.md', '## Instructions and notes') as { servers: { jira: Record<string, unknown> } };
  const servers = base.servers as { jira: Record<string, unknown> };
  const merged = { ...base, servers: { jira: { ...servers.jira, ...fragment.servers.jira } } };
  const loaded = interpret({ ...minimal, ...merged }, false);
  assert.equal(loaded.ok, true, loaded.ok ? '' : loaded.reason);
  if (!loaded.ok) return;
  assert.match(loaded.settings.servers.jira?.prompt ?? '', /HELP service desk/);
});
