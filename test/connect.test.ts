import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Connections, checkToken, serverEnv, startServerFor } from '../server/connect.js';
import { interpret } from '../server/settings.js';
import type { ToolChild } from '../server/tools/child.js';
import { fakeCheckCommand } from './helpers/fake-check-command.js';
import { fakeToolsCommand } from './helpers/fake-tools-command.js';

test('serverEnv passes the base names, TZ and the listed names, and nothing else', () => {
  const server = { command: '/x', args: [], env: ['XDMOD_SITE'], display: 'XDMoD', connect: { sign_in: 'token' as const, url: 'https://x/', pass_as: { fd: true as const }, check: ['c'], check_stdin: true, expect_user: true, required: false } };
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
    model: { base_url: 'https://m', name: 'm' },
    servers: { xdmod: { command, args: ['serve'], env: ['FAKE_TOOLS_ENV_LOG', 'FAKE_TOOLS_TOKEN_LOG'], display: 'XDMoD', connect: { kind: 'token', check_args: ['check'], url: 'https://x/' } } },
  });
  if (!loaded.ok) throw new Error(loaded.reason);
  const connections = new Connections();
  connections.set('xdmod', 't0k', true);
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

test('a server whose pass_as is env gets its token in that variable alone, not on descriptor 3', async () => {
  const { command, log } = fakeToolsCommand('svc');
  const tokenLog = join(log, '..', 'svc-token.log');
  const loaded = interpret({
    enabled: true,
    model: { base_url: 'https://m', name: 'm' },
    servers: { svc: { command, args: ['serve'], env: ['FAKE_TOOLS_TOKEN_LOG'], display: 'Service', connect: { sign_in: 'token', url: 'https://x/', pass_as: { env: 'SVC_TOKEN' } } } },
  });
  if (!loaded.ok) throw new Error(loaded.reason);
  const connections = new Connections();
  connections.set('svc', 't0k-env', false);
  const start = startServerFor(loaded.settings, connections, 10_000, () => Promise.reject(new Error('no')), { HOME: '/tmp', PATH: process.env.PATH, FAKE_TOOLS_TOKEN_LOG: tokenLog });
  const child = await start('svc');
  try {
    assert.equal(readFileSync(tokenLog, 'utf8'), 'env-token=t0k-env\nfd-given=no\n');
  } finally {
    child.close();
  }
});

test('a server that prints its token has it taken out of its answers and its standard error, even split across writes', async () => {
  const { command } = fakeToolsCommand('xdmod', { FAKE_TOOLS_ECHO_TOKEN: '1' });
  for (const passAs of [{ env: 'SVC_TOKEN' }, 'fd'] as const) {
    const loaded = interpret({
      enabled: true,
      model: { base_url: 'https://m', name: 'm' },
      servers: { svc: { command, args: ['serve'], display: 'Service', connect: { sign_in: 'token', url: 'https://x/', pass_as: passAs } } },
    });
    if (!loaded.ok) throw new Error(loaded.reason);
    const connections = new Connections();
    connections.set('svc', 'abc.s3cretkey99', false);
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => (written.push(String(chunk)), true)) as typeof process.stderr.write;
    try {
      const child = await startServerFor(loaded.settings, connections, 10_000, () => Promise.reject(new Error('no')), { HOME: '/tmp', PATH: process.env.PATH })('svc');
      try {
        const result = await child.read('describe_xdmod', {}, 10_000);
        assert.ok(!result.text.includes('s3cretkey99') && result.text.includes('[token]'), `${String(passAs)}: ${result.text}`);
      } finally {
        child.close();
        await new Promise((r) => setTimeout(r, 300));
      }
    } finally {
      process.stderr.write = write;
    }
    const log = written.join('');
    assert.ok(log.includes('refused key [token] for this user'), log);
    assert.ok(!log.includes('s3cretkey99') && !log.includes('abc.s3cr'), log);
  }
});

test('the check gets the token as its server will, and --expect-user only when asked', async () => {
  const { command, argsLog } = fakeCheckCommand();
  const base = { command, args: [], env: [], display: 'Service' };
  const fd = { ...base, connect: { sign_in: 'token' as const, url: 'https://x/', pass_as: { fd: true as const }, check: ['check'], check_stdin: false, expect_user: true, required: false } };
  assert.deepEqual(await checkToken(fd, 't0k-ok', 'alice', 5000), { status: 'ok' });
  const env = { ...base, connect: { ...fd.connect, pass_as: { env: 'SVC_TOKEN' }, expect_user: false, required: false } };
  assert.deepEqual(await checkToken(env, 't0k-ok', 'alice', 5000), { status: 'ok' });
  assert.equal(readFileSync(argsLog, 'utf8'), 'check --expect-user alice --token-fd 3\nvia=fd\ncheck\nvia=env\n');
});

test('Connections hold a token in memory and never serialize it', () => {
  const c = new Connections(); c.set('xdmod', 't0k', true);
  assert.equal(c.get('xdmod'), 't0k'); assert.ok(c.connected('xdmod'));
  assert.equal(JSON.stringify({ c }), '{"c":{}}');
  c.clear('xdmod'); assert.equal(c.get('xdmod'), undefined);
});

test('Connections set a checked token only if nothing changed while it was checked', () => {
  const c = new Connections();
  const before = c.generation('xdmod');
  c.clear('xdmod');
  assert.equal(c.setIf('xdmod', 't0k-a', before, true), false, 'a disconnect in between wins');
  assert.equal(c.connected('xdmod'), false);
  const now = c.generation('xdmod');
  assert.equal(c.setIf('xdmod', 't0k-b', now, true), true);
  assert.equal(c.setIf('xdmod', 't0k-a', now, true), false, 'a token set in between wins');
  assert.equal(c.get('xdmod'), 't0k-b');
  assert.equal(JSON.stringify({ c }), '{"c":{}}', 'the generation is not serialized either');
});

function checkServer(command: string) {
  return { command, args: ['serve'], env: [], display: 'XDMoD', connect: { sign_in: 'token' as const, url: 'https://x/', pass_as: { fd: true as const }, check: ['check-token', '--config', '/site.toml'], check_stdin: true, expect_user: true, required: false } };
}

test('checkToken maps the check\'s exit to ok, warning or error, and passes the token only on stdin', async () => {
  const { command, argsLog } = fakeCheckCommand();
  const server = checkServer(command);
  const saved = process.env.XDMOD_TOKEN;
  // A token in the agent's own environment still does not reach the check.
  process.env.XDMOD_TOKEN = 't0k-ok';
  try {
    assert.deepEqual(await checkToken(server, 't0k-ok', 'alice', 10_000), { status: 'ok' });
  } finally {
    if (saved === undefined) delete process.env.XDMOD_TOKEN;
    else process.env.XDMOD_TOKEN = saved;
  }
  assert.deepEqual(await checkToken(server, 't0k-warn', 'alice', 10_000), { status: 'warning', message: 'this token belongs to otheruser, not the expected user' });
  assert.deepEqual(await checkToken(server, 't0k-bad', 'alice', 10_000), { status: 'error', message: 'XDMoD refused the token' });
  assert.equal(readFileSync(argsLog, 'utf8').split('\n')[0], 'check-token --config /site.toml --expect-user alice');
});

test('checkToken gives an error when the check hangs or cannot start', async () => {
  const { command } = fakeCheckCommand();
  const started = Date.now();
  const hung = await checkToken(checkServer(command), 't0k-hang', 'alice', 300);
  assert.equal(hung.status, 'error');
  assert.ok(Date.now() - started < 5_000, 'the hung check is killed at the timeout');
  const missing = await checkToken(checkServer('/nonexistent/xdmod-mcp'), 't0k-ok', 'alice', 10_000);
  assert.deepEqual(missing, { status: 'error', message: 'the XDMoD check could not run' });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !alive(pid);
}

test('a check that takes too long is killed with everything it started, as when it is a wrapper script', async () => {
  const { command, pidFile } = fakeCheckCommand();
  const result = await checkToken(checkServer(command), 't0k-wrap', 'alice', 500);
  assert.equal(result.status, 'error');
  assert.ok(existsSync(pidFile), 'the wrapper started its sleep');
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  const gone = await goneWithin(pid, 3_000);
  if (!gone) process.kill(pid, 'SIGKILL');
  assert.ok(gone, 'the wrapper\'s child, which read nothing but could hold the token, outlived the timeout');
});

/** Every piece of the token four characters or longer that appears in `text`. */
function fragments(token: string, text: string): string[] {
  const found: string[] = [];
  for (let i = 0; i + 4 <= token.length; i++) {
    const piece = token.slice(i, i + 4);
    if (text.includes(piece)) found.push(piece);
  }
  return found;
}

test('no piece of the token is in a check\'s message, even cut at the output cap, split across chunks, or only its secret part', async () => {
  const { command } = fakeCheckCommand();
  for (const token of ['t0k-cap.S3cr3tPartQwXyzLongEnough', 't0k-split.S3cr3tPartQwXyzLongEnough', 't0k-secret.S3cr3tPartQwXyzLongEnough']) {
    const result = await checkToken(checkServer(command), token, 'alice', 10_000);
    assert.equal(result.status, 'error');
    const message = result.status === 'error' ? result.message : '';
    assert.match(message, /\[token\]/, `the check's line is still reported for ${token.slice(0, 9)}`);
    assert.deepEqual(fragments(token, message), [], `pieces of ${token.slice(0, 9)} are in its message`);
  }
});

test('a signed-in token past its end is not given, and nothing is cleared, so a running answer hears Connect rather than that its connection changed', async () => {
  const { command } = fakeToolsCommand('xdmod');
  const oauth = { authorize_url: 'https://p.example/a', token_url: 'https://127.0.0.1:1/t', client_id: 'c', scopes: ['openid'], callback: 'paste', redirect_uri: 'https://p.example/code' };
  const loaded = interpret({
    enabled: true,
    model: { base_url: 'https://m', name: 'm' },
    servers: { svc: { command, args: ['serve'], display: 'Service', connect: { sign_in: 'oauth', oauth, pass_as: { env: 'SVC_TOKEN' }, required: true } } },
  });
  if (!loaded.ok) throw new Error(loaded.reason);
  const connections = new Connections();
  const start = startServerFor(loaded.settings, connections, 10_000, () => Promise.reject(new Error('no')), { HOME: '/tmp', PATH: process.env.PATH });
  const expired = Date.now() - 1000;
  connections.setCredentialIf('svc', { tokens: { main: { secret: 'old', expiresAt: expired } }, verified: false, main: 'main' }, connections.generation('svc'));
  const generation = connections.generation('svc');
  await assert.rejects(start('svc'), /not connected/);
  assert.equal(connections.generation('svc'), generation, 'not a change to the connection');
  // A refresh token that cannot be used now, as when the provider cannot be reached, is kept.
  connections.setCredentialIf('svc', { tokens: { main: { secret: 'old', expiresAt: expired, refresh: 'r' } }, verified: false, main: 'main' }, connections.generation('svc'));
  await assert.rejects(start('svc'), /not connected/);
  assert.equal(connections.credential('svc')!.tokens.main!.refresh, 'r', 'a refresh token that could not be used now is kept');
});
