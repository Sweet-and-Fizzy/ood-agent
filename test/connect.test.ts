import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Connections, NotConnected, checkToken, connectedFor, isBroken, serverEnv, startServerFor } from '../server/connect.js';
import { SignIns, ensureFresh, exchange, usable } from '../server/oauth.js';
import { TokenFiles } from '../server/tools/token-file.js';
import { interpret, type OAuth } from '../server/settings.js';
import type { ToolChild } from '../server/tools/child.js';
import { fakeCheckCommand } from './helpers/fake-check-command.js';
import { fakeRemote } from './helpers/fake-remote.js';
import { fakeProvider } from './helpers/fake-oauth.js';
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

function globusServer(command: string) {
  const oauth = { authorize_url: 'https://p.example/a', token_url: 'https://127.0.0.1:1/t', client_id: 'c', scopes: ['openid', 'urn:transfer:all'], callback: 'paste', redirect_uri: 'https://p.example/code', token: 'transfer.api.globus.org' };
  const loaded = interpret({
    enabled: true,
    model: { base_url: 'https://m', name: 'm' },
    servers: { svc: { command, args: ['serve'], env: ['FAKE_TOOLS_TOKEN_LOG', 'FAKE_BAD'], display: 'Globus', connect: { sign_in: 'oauth', oauth, pass_as: { file: 'SVC_TOKEN_FILE', format: 'globus' }, required: true } } },
  });
  if (!loaded.ok) throw new Error(loaded.reason);
  return loaded.settings;
}

const IDENTITY = 'b0d5a0c6-0000-4000-8000-000000000001';
const TRANSFER_SCOPE = 'urn:globus:auth:scope:transfer.api.globus.org:all';

function signedIn(connections: Connections, details: { scope?: string; identity?: string } = { scope: TRANSFER_SCOPE, identity: IDENTITY }): number {
  const expiresAt = Date.now() + 3600_000;
  const token = { secret: 't0k-file', expiresAt, ...(details.scope === undefined ? {} : { scope: details.scope }) };
  connections.setCredentialIf('svc', { tokens: { 'transfer.api.globus.org': token }, verified: false, main: 'transfer.api.globus.org', ...(details.identity === undefined ? {} : { identity: details.identity }) }, connections.generation('svc'));
  return expiresAt;
}

function filesIn(root: string): string[] {
  return existsSync(root) ? readdirSync(root, { recursive: true }).map(String).filter((name) => name.endsWith('.json')) : [];
}

test('a server whose pass_as is file gets a Globus token file only it can read, in the store, named in its variable, and deleted when it exits', async () => {
  const { command, log } = fakeToolsCommand('svc');
  const tokenLog = join(log, '..', 'svc-file.log');
  const root = mkdtempSync(join(tmpdir(), 'ood-agent-tokens-test-'));
  const settings = globusServer(command);
  const connections = new Connections();
  const expiresAt = signedIn(connections);
  const start = startServerFor(settings, connections, 10_000, () => Promise.reject(new Error('no')), { HOME: '/tmp', PATH: process.env.PATH, FAKE_TOOLS_TOKEN_LOG: tokenLog }, new TokenFiles(root));
  const child = await start('svc');
  const seen = JSON.parse(readFileSync(tokenLog, 'utf8')) as { path: string; mode: string; dirMode: string; content: unknown; fd: boolean };
  try {
    assert.ok(seen.path.startsWith(`${root}/p-`), 'in this process\'s directory under the store');
    assert.equal(seen.mode, '600');
    assert.equal(seen.dirMode, '700');
    assert.equal(seen.fd, false, 'not also on descriptor 3');
    assert.deepEqual(seen.content, {
      'globus-sdk.version': '4.10.0',
      format_version: '2.0',
      data: { DEFAULT: { 'transfer.api.globus.org': { resource_server: 'transfer.api.globus.org', identity_id: IDENTITY, scope: TRANSFER_SCOPE, access_token: 't0k-file', refresh_token: null, expires_at_seconds: Math.floor(expiresAt / 1000), token_type: 'Bearer' } } },
    });
    assert.ok(existsSync(seen.path));
  } finally {
    child.close();
  }
  for (let i = 0; i < 100 && existsSync(seen.path); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(!existsSync(seen.path), 'the file is deleted once the server exits');
});

test('a sign-in from before token files were supported reads as not connected for a file server, and asks for Connect, writing nothing', async () => {
  const { command } = fakeToolsCommand('svc');
  const root = mkdtempSync(join(tmpdir(), 'ood-agent-tokens-test-'));
  const settings = globusServer(command);
  const connections = new Connections();
  signedIn(connections, {});
  assert.equal(connectedFor(settings.servers.svc!, connections, 'svc'), false);
  const start = startServerFor(settings, connections, 10_000, () => Promise.reject(new Error('no')), { HOME: '/tmp', PATH: process.env.PATH }, new TokenFiles(root));
  await assert.rejects(start('svc'), NotConnected);
  assert.deepEqual(filesIn(root), []);
  signedIn(connections);
  assert.equal(connectedFor(settings.servers.svc!, connections, 'svc'), true);
});

test('a scope with dependent scopes reads as not connected rather than being written to a file the server would refuse', async () => {
  const { command } = fakeToolsCommand('svc');
  const root = mkdtempSync(join(tmpdir(), 'ood-agent-tokens-test-'));
  const connections = new Connections();
  signedIn(connections, { scope: `${TRANSFER_SCOPE}[*https://auth.globus.org/scopes/x/data_access]`, identity: IDENTITY });
  const start = startServerFor(globusServer(command), connections, 10_000, () => Promise.reject(new Error('no')), { HOME: '/tmp', PATH: process.env.PATH }, new TokenFiles(root));
  assert.equal(connectedFor(globusServer(command).servers.svc!, connections, 'svc'), false, 'the page offers Connect');
  await assert.rejects(start('svc'), NotConnected);
  assert.deepEqual(filesIn(root), []);
});

test('a token file is removed when the server cannot even be spawned', async () => {
  const { command } = fakeToolsCommand('svc');
  const root = mkdtempSync(join(tmpdir(), 'ood-agent-tokens-test-'));
  const connections = new Connections();
  signedIn(connections);
  // A NUL in the environment makes spawn throw before any child exists.
  const start = startServerFor(globusServer(command), connections, 10_000, () => Promise.reject(new Error('no')), { HOME: '/tmp', PATH: process.env.PATH, FAKE_BAD: 'a\0b' }, new TokenFiles(root));
  await assert.rejects(start('svc'), /null bytes|ERR_INVALID_ARG_VALUE/);
  assert.deepEqual(filesIn(root), []);
});

test('clean-up goes by the files alone: ended tokens, unreadable files older than any token, and directories empty for a day, whichever process made them', () => {
  const root = mkdtempSync(join(tmpdir(), 'ood-agent-tokens-test-'));
  const token = (endsInSeconds: number) => JSON.stringify({ data: { DEFAULT: { rs: { expires_at_seconds: Math.floor(Date.now() / 1000) + endsInSeconds } } } });
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
  const files: Record<string, string> = { 'p-a/ended.json': token(-60), 'p-a/live.json': token(3600), 'p-b/cut-new.json': '{"data":', 'p-b/cut-old.json': '{"data":', 'p-b/untimed-new.json': '{}', 'p-b/untimed-old.json': '{"data":{}}' };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  for (const old of ['p-b/cut-old.json', 'p-b/untimed-old.json']) utimesSync(join(root, old), daysAgo(4), daysAgo(4));
  for (const name of ['p-empty-new', 'p-empty-old']) mkdirSync(join(root, name));
  utimesSync(join(root, 'p-empty-old'), daysAgo(2), daysAgo(2));
  new TokenFiles(root).cleanUp();
  assert.deepEqual(readdirSync(root).sort(), ['p-a', 'p-b', 'p-empty-new']);
  assert.deepEqual(readdirSync(join(root, 'p-a')), ['live.json'], 'a token still in use is kept, whoever wrote it');
  assert.deepEqual(readdirSync(join(root, 'p-b')).sort(), ['cut-new.json', 'untimed-new.json'], 'a file that is unreadable or holds no token\'s end goes only once it is older than any token lasts');
});

test('clean-up leaves the process\'s own directory, however long it has been empty', () => {
  const root = mkdtempSync(join(tmpdir(), 'ood-agent-tokens-test-'));
  const files = new TokenFiles(root);
  const own = join(files.write('{"data":{"DEFAULT":{"rs":{"expires_at_seconds":0}}}}'), '..');
  files.cleanUp();
  assert.deepEqual(readdirSync(own), [], 'its ended token goes');
  const old = new Date(Date.now() - 2 * 86_400_000);
  utimesSync(own, old, old);
  files.cleanUp();
  assert.ok(existsSync(own), 'its directory stays');
});

test('clean-up never throws, even when the tokens directory is not there', () => {
  assert.doesNotThrow(() => new TokenFiles(join(tmpdir(), 'ood-agent-no-such-dir', 'tokens')).cleanUp());
});

test('a process whose directory another removed makes it again and writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'ood-agent-tokens-test-'));
  const files = new TokenFiles(root);
  const first = files.write('{}');
  rmSync(join(first, '..'), { recursive: true });
  const second = files.write('{}');
  assert.ok(existsSync(second));
});

function rejectOAuth(url = 'https://p.example'): OAuth {
  return { authorize_url: `${url}/authorize`, token_url: `${url}/token`, revoke_url: `${url}/revoke`, client_id: 'c', scopes: ['openid'], callback: 'portal', redirect_uri: 'https://ondemand.example.edu/cb', refresh: true, shared_session: false };
}

function heldBy(connections: Connections, token: { secret: string; refresh?: string; afterRejection?: true }): void {
  connections.setCredentialIf('jira', { tokens: { main: { expiresAt: Date.now() + 3600_000, ...token } }, verified: false, main: 'main' }, connections.generation('jira'));
}

test('reject marks the refused token only', () => {
  const connections = new Connections();
  const heard: string[] = [];
  connections.onChange((kind) => heard.push(kind));
  assert.equal(connections.reject('jira', 'anything', 1), false, 'an unconnected kind');
  heldBy(connections, { secret: 'held', refresh: 'r' });
  heard.length = 0;
  const generation = connections.generation('jira');
  assert.equal(connections.reject('jira', 'stale', 1), false, 'a stale secret');
  assert.equal(connections.credential('jira')!.tokens.main!.rejectedAt, undefined);
  assert.deepEqual(heard, []);
  assert.equal(connections.reject('jira', 'held', 5), true);
  assert.equal(connections.credential('jira')!.tokens.main!.rejectedAt, 5);
  assert.equal(connections.credential('jira')!.tokens.main!.refresh, 'r', 'kept for the one renewal');
  assert.deepEqual(heard, ['jira'], 'listeners hear of it');
  assert.equal(connections.generation('jira'), generation, 'not a change that loses a sign-in or renewal in flight');
  const marked = connections.credential('jira');
  assert.equal(connections.reject('jira', 'held', 9), false, 'an already rejected token');
  assert.equal(connections.credential('jira'), marked);
  assert.equal(marked!.tokens.main!.rejectedAt, 5);
  assert.deepEqual(heard, ['jira']);

  heldBy(connections, { secret: 'renewed', refresh: 'r2', afterRejection: true });
  assert.equal(connections.reject('jira', 'renewed', 7), true);
  assert.equal(connections.credential('jira')!.tokens.main!.refresh, undefined, 'refused again after the renewal a rejection forced: no more renewals');
  assert.equal(connections.credential('jira')!.tokens.main!.rejectedAt, 7);
});

type FakeOAuthProvider = Awaited<ReturnType<typeof fakeProvider>>;

/** Signs in, starts a renewal held at the provider, and rejects the held token once the refresh request has arrived. */
async function rejectDuringRenewal(provider: FakeOAuthProvider, oauth: OAuth, beforeRelease: () => void = () => {}): Promise<{ connections: Connections; held: string }> {
  const signIns = new SignIns();
  const { code, state } = provider.approve(signIns.start('jira', undefined, oauth));
  const connections = new Connections();
  connections.setCredentialIf('jira', await exchange(oauth, signIns.take(state, 'jira')!, code, undefined), 0);
  const held = connections.get('jira', 'main')!;
  let release = (): void => {};
  provider.hold = new Promise((resolve) => { release = resolve; });
  provider.lifetime = 3600;
  const renewing = ensureFresh('jira', oauth, connections, 600_000);
  const refreshes = () => provider.requests.filter((r) => r.grant_type === 'refresh_token').length;
  for (let i = 0; i < 500 && refreshes() < 1; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(refreshes(), 1, 'the renewal reached the provider');
  assert.equal(connections.reject('jira', held, Date.now()), true);
  beforeRelease();
  release();
  await renewing;
  return { connections, held };
}

test('a rejection does not lose a renewal in flight', async () => {
  const provider = await fakeProvider({ resourceServer: false });
  try {
    provider.lifetime = 60;
    const oauth = rejectOAuth(provider.url);
    const { connections, held } = await rejectDuringRenewal(provider, oauth);
    await new Promise((r) => setTimeout(r, 50));
    const stored = connections.credential('jira')!.tokens.main!;
    assert.notEqual(stored.secret, held, 'the renewal is stored');
    assert.equal(stored.rejectedAt, undefined, 'and the token it stores is not marked');
    assert.deepEqual(provider.revoked, [], 'not given back');
  } finally {
    await provider.close();
  }
});

test('a rejection stays when the renewal in flight fails', async () => {
  for (const failure of ['down', 'invalid_grant'] as const) {
    const provider = await fakeProvider({ resourceServer: false });
    try {
      provider.lifetime = 60;
      const oauth = rejectOAuth(provider.url);
      const { connections, held } = await rejectDuringRenewal(provider, oauth, () => {
        if (failure === 'down') provider.downForRefresh = true;
        else provider.refuseRefresh = true;
      });
      const stored = connections.credential('jira')!.tokens.main!;
      assert.equal(stored.secret, held, failure);
      assert.ok(stored.rejectedAt !== undefined, `${failure}: still rejected`);
      assert.equal(usable(oauth, connections.credential('jira')), false, `${failure}: not usable`);
      if (failure === 'down') assert.ok(stored.renewFailedAt !== undefined && stored.refresh, 'kept for a later try');
      else assert.equal(stored.refresh, undefined, 'the refused refresh token is dropped');
    } finally {
      await provider.close();
    }
  }
});

test('reject does nothing to a token that has simply ended', () => {
  const connections = new Connections();
  const at = Date.now();
  for (const afterRejection of [false, true]) {
    connections.setCredentialIf('jira', { tokens: { main: { secret: 'ended', expiresAt: at, refresh: 'r', ...(afterRejection ? { afterRejection: true as const } : {}) } }, verified: false, main: 'main' }, connections.generation('jira'));
    assert.equal(connections.reject('jira', 'ended', at), false, `afterRejection: ${afterRejection}`);
    const token = connections.credential('jira')!.tokens.main!;
    assert.equal(token.rejectedAt, undefined);
    assert.equal(token.refresh, 'r', 'the refresh token is kept for an ordinary renewal');
  }
});

test('connectedFor is false for a rejected token', () => {
  const oauth = rejectOAuth();
  const server = { command: '/x', args: [], env: [], display: 'Jira', connect: { sign_in: 'oauth' as const, oauth, pass_as: { fd: true as const }, check_stdin: false, expect_user: false, required: true } };
  for (const refresh of ['r', undefined]) {
    const connections = new Connections();
    heldBy(connections, { secret: 'held', ...(refresh === undefined ? {} : { refresh }) });
    assert.equal(connectedFor(server, connections, 'jira'), true);
    connections.reject('jira', 'held', Date.now());
    assert.equal(connectedFor(server, connections, 'jira'), false, `refresh token: ${refresh ?? 'none'}`);
  }
});

/** Settings with one server at a url, `jira`, that has connect; development and allowHttpConnect let it use the test's loopback fakes. */
function urlServerSettings(url: string, oauth: OAuth, required: boolean) {
  const loaded = interpret({
    enabled: true,
    model: { base_url: 'https://m', name: 'm' },
    servers: { jira: { url, local_http: true, display: 'Jira', connect: { sign_in: 'oauth', oauth: { ...oauth, redirect_uri: 'https://ondemand.example.edu/pun/sys/ood-agent/api/connect/jira/callback' }, required } } },
  }, true, { allowHttpConnect: true });
  if (!loaded.ok) throw new Error(loaded.reason);
  return loaded.settings;
}

test('url server not started without a usable token', async () => {
  const remote = await fakeRemote();
  try {
    for (const required of [true, false]) {
      const start = startServerFor(urlServerSettings(remote.url, rejectOAuth(), required), new Connections(), 5_000, () => Promise.reject(new Error('no')));
      const error = await start('jira').then(() => undefined, (e: unknown) => e);
      assert.ok(error instanceof NotConnected, String(error));
      assert.equal(error.suggest, required);
      const connections = new Connections();
      heldBy(connections, { secret: 'refused' });
      connections.reject('jira', 'refused', Date.now());
      const rejected = await startServerFor(urlServerSettings(remote.url, rejectOAuth(), required), connections, 5_000, () => Promise.reject(new Error('no')))('jira').then(() => undefined, (e: unknown) => e);
      assert.ok(rejected instanceof NotConnected, `a rejected token with nothing to renew it: ${String(rejected)}`);
    }
    assert.deepEqual(remote.requests, [], 'the server was never reached');
  } finally {
    await remote.close();
  }
});

test('a url server with connect but no oauth is refused rather than reached without a token', async () => {
  const remote = await fakeRemote();
  try {
    const settings = urlServerSettings(remote.url, rejectOAuth(), true);
    // Settings never build this; it stands for validation loosened by mistake.
    const server = settings.servers.jira!;
    const loosened = { ...settings, servers: { jira: { ...server, connect: { ...server.connect!, oauth: undefined } } } };
    await assert.rejects(startServerFor(loosened, new Connections(), 5_000, () => Promise.reject(new Error('no')))('jira'), /connect without oauth/);
    assert.deepEqual(remote.requests, []);
  } finally {
    await remote.close();
  }
});

test('url server renews before connecting', async () => {
  const provider = await fakeProvider({ resourceServer: false });
  const remote = await fakeRemote();
  try {
    const oauth = rejectOAuth(provider.url);
    const signIns = new SignIns();
    const { code, state } = provider.approve(signIns.start('jira', undefined, oauth));
    const connections = new Connections();
    const credential = await exchange(oauth, signIns.take(state, 'jira')!, code, undefined);
    const main = credential.main ?? 'main';
    const old = credential.tokens[main]!.secret;
    // Ends within the turn, so it is renewed before the server is reached.
    connections.setCredentialIf('jira', { ...credential, tokens: { ...credential.tokens, [main]: { ...credential.tokens[main]!, expiresAt: Date.now() + 30_000 } } }, 0);
    const child = await startServerFor(urlServerSettings(remote.url, oauth, true), connections, 5_000, () => Promise.reject(new Error('no')))('jira');
    try {
      assert.equal(provider.requests.filter((r) => r.grant_type === 'refresh_token').length, 1, 'renewed');
      const renewed = connections.get('jira', main)!;
      assert.notEqual(renewed, old);
      assert.ok(remote.requests.length > 0);
      assert.equal(remote.requests[0]!.headers.authorization, `Bearer ${renewed}`, 'the first request carries the renewed token');
      for (const request of remote.requests) assert.notEqual(request.headers.authorization, `Bearer ${old}`);
    } finally {
      child.close();
    }
  } finally {
    await remote.close();
    await provider.close();
  }
});

test('isBroken is true only for a held sign-in that can no longer give a token', () => {
  const oauth = rejectOAuth();
  const server = { command: '/x', args: [], env: [], display: 'Jira', connect: { sign_in: 'oauth' as const, oauth, pass_as: { fd: true as const }, check_stdin: false, expect_user: false, required: true } };
  const hold = (connections: Connections, token: { secret: string; expiresAt?: number; refresh?: string; renewFailedAt?: number }) =>
    connections.setCredentialIf('jira', { tokens: { main: token }, verified: false, main: 'main' }, connections.generation('jira'));
  const past = Date.now() - 1000;
  const fresh = Date.now() + 3600_000;

  const none = new Connections();
  assert.equal(isBroken(server, none, 'jira'), false, 'nothing held');

  const good = new Connections();
  hold(good, { secret: 's', expiresAt: fresh, refresh: 'r' });
  assert.equal(isBroken(server, good, 'jira'), false, 'connected');
  good.reject('jira', 's', Date.now());
  assert.equal(isBroken(server, good, 'jira'), true, 'refused');

  const noRefresh = new Connections();
  hold(noRefresh, { secret: 's', expiresAt: past });
  assert.equal(isBroken(server, noRefresh, 'jira'), true, 'ended with no refresh token');

  const failed = new Connections();
  hold(failed, { secret: 's', expiresAt: past, refresh: 'r', renewFailedAt: Date.now() });
  assert.equal(isBroken(server, failed, 'jira'), true, 'renewal failed');
  hold(failed, { secret: 's2', expiresAt: fresh, refresh: 'r' });
  assert.equal(isBroken(server, failed, 'jira'), false, 'a successful renewal clears it');
  failed.reject('jira', 's2', Date.now());
  failed.clear('jira');
  assert.equal(isBroken(server, failed, 'jira'), false, 'disconnected');

  const renewable = new Connections();
  hold(renewable, { secret: 's', expiresAt: past, refresh: 'r' });
  assert.equal(isBroken(server, renewable, 'jira'), false, 'ended but renewable');
});

test('isBroken is true for an old token-file sign-in without scope or identity, and false once it has them', () => {
  const server = globusServer('/x').servers.svc!;
  const connections = new Connections();
  assert.equal(isBroken(server, connections, 'svc'), false, 'nothing held');
  signedIn(connections, {});
  assert.equal(isBroken(server, connections, 'svc'), true);
  signedIn(connections);
  assert.equal(isBroken(server, connections, 'svc'), false);
});

test('isBroken is never true for a pasted token', () => {
  const server = { command: '/x', args: [], env: [], display: 'XDMoD', connect: { sign_in: 'token' as const, pass_as: { fd: true as const }, check_stdin: false, expect_user: false, required: false } };
  const connections = new Connections();
  connections.setCredentialIf('xd', { tokens: { token: { secret: 'pasted', expiresAt: Date.now() - 1000, rejectedAt: Date.now() } }, verified: false }, connections.generation('xd'));
  assert.equal(connectedFor(server, connections, 'xd'), true);
  assert.equal(isBroken(server, connections, 'xd'), false);
});
