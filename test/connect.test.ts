import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Connections, serverEnv, startServerFor } from '../server/connect.js';
import { interpret } from '../server/settings.js';
import type { ToolChild } from '../server/tools/child.js';
import { fakeToolsCommand } from './helpers/fake-tools-command.js';

test('serverEnv passes the base names, TZ and the listed names, and nothing else', () => {
  const server = { command: '/x', args: [], env: ['XDMOD_SITE'], display: 'XDMoD', connect: { kind: 'xdmod' as const, check_args: ['c'], url: 'https://x/' } };
  const env = serverEnv(server, { HOME: '/h', PATH: '/p', USER: 'u', SECRET_THING: 's', XDMOD_SITE: 'a' }, { TZ: 'America/New_York' });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH', 'TZ', 'USER', 'XDMOD_SITE']);
});

test('the run\'s TZ wins over a TZ the site lists for a server', () => {
  const server = { command: '/x', args: [], env: ['TZ'], display: 'XDMoD' };
  assert.equal(serverEnv(server, { TZ: 'Europe/Paris' }, { TZ: 'America/New_York' }).TZ, 'America/New_York');
});

test('an extra server starts with only its allowed environment and its token on descriptor 3', async () => {
  const { command, log } = fakeToolsCommand('xdmod');
  const dir = join(log, '..');
  const envLog = join(dir, 'env.log');
  const tokenLog = join(dir, 'token.log');
  const loaded = interpret({
    enabled: true,
    model: { base_url: 'http://m', name: 'm' },
    servers: { xdmod: { command, args: ['serve'], env: ['FAKE_TOOLS_ENV_LOG', 'FAKE_TOOLS_TOKEN_LOG'], display: 'XDMoD', connect: { kind: 'xdmod', check_args: ['check'], url: 'https://x/' } } },
  });
  if (!loaded.ok) throw new Error(loaded.reason);
  const connections = new Connections();
  connections.set('xdmod', 't0k');
  const agentEnv = { HOME: '/tmp', PATH: process.env.PATH, SECRET_THING: 's', XDMOD_TOKEN: 't0k', FAKE_TOOLS_ENV_LOG: envLog, FAKE_TOOLS_TOKEN_LOG: tokenLog };
  const ood = (): Promise<ToolChild> => Promise.reject(new Error('ood-api is not started here'));
  const start = startServerFor(loaded.settings, connections, 10_000, ood, agentEnv);
  const child = await start('xdmod', { TZ: 'America/New_York' });
  try {
    // The fake's command is a shell script, which adds its own PWD, SHLVL and
    // _, and macOS adds __CF_USER_TEXT_ENCODING to every process it starts.
    const shell = new Set(['PWD', 'SHLVL', '_', 'OLDPWD', '__CF_USER_TEXT_ENCODING']);
    const [tz, ...names] = readFileSync(envLog, 'utf8').trim().split('\n');
    assert.equal(tz, 'TZ=America/New_York');
    assert.deepEqual(names.filter((n) => !shell.has(n)), ['HOME', 'PATH', 'TZ']);
    assert.equal(readFileSync(tokenLog, 'utf8'), 'token=t0k\ntoken-in-env=no\n');
  } finally {
    child.close();
  }
  await assert.rejects(start('nope'), /there is no tool server nope/);
});

test('Connections hold a token in memory and never serialize it', () => {
  const c = new Connections(); c.set('xdmod', 't0k');
  assert.equal(c.get('xdmod'), 't0k'); assert.ok(c.connected('xdmod'));
  assert.equal(JSON.stringify({ c }), '{"c":{}}');
  c.clear('xdmod'); assert.equal(c.get('xdmod'), undefined);
});
