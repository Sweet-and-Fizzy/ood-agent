import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Connections, serverEnv } from '../server/connect.js';

test('serverEnv passes the base names, TZ and the listed names, and nothing else', () => {
  const server = { command: '/x', args: [], env: ['XDMOD_SITE'], display: 'XDMoD', connect: { kind: 'xdmod' as const, check_args: ['c'], url: 'https://x/' } };
  const env = serverEnv(server, { HOME: '/h', PATH: '/p', USER: 'u', SECRET_THING: 's', XDMOD_SITE: 'a' }, { TZ: 'America/New_York' });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH', 'TZ', 'USER', 'XDMOD_SITE']);
});

test('Connections hold a token in memory and never serialize it', () => {
  const c = new Connections(); c.set('xdmod', 't0k');
  assert.equal(c.get('xdmod'), 't0k'); assert.ok(c.connected('xdmod'));
  assert.equal(JSON.stringify({ c }), '{"c":{}}');
  c.clear('xdmod'); assert.equal(c.get('xdmod'), undefined);
});
