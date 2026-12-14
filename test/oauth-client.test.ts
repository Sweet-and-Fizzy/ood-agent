import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { interpret } from '../server/settings.js';

const HELPER = resolve(__dirname, '../../scripts/oauth-client.mjs');
const DEV: NodeJS.ProcessEnv = { ...process.env, OOD_AGENT_ENV: 'development' };
const CLIENT_ID = 'https://example.edu/ood-agent-client.json';
const CALLBACK = 'https://portal.example.edu/api/connect/jira/callback';

interface Run {
  code: number;
  stdout: string;
  out: string;
}

interface Fake {
  origin: string;
  close(): Promise<void>;
}

type Routes = Record<string, unknown>;

/** Serves JSON at the given paths and 404 elsewhere. */
async function fake(routes: (origin: string) => Routes): Promise<Fake> {
  let table: Routes = {};
  const server: Server = createServer((req, res) => {
    const body = table[req.url ?? ''];
    if (body === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  table = routes(origin);
  return { origin, close: () => new Promise((done) => server.close(() => done())) };
}

const authMeta = (origin: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  issuer: origin,
  authorization_endpoint: `${origin}/authorize`,
  token_endpoint: `${origin}/token`,
  scopes_supported: ['read:jira-work', 'offline_access'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  client_id_metadata_document_supported: true,
  ...extra,
});

const good = (origin: string, resource: Record<string, unknown> = {}, auth: Record<string, unknown> = {}): Routes => ({
  '/.well-known/oauth-protected-resource/v2/mcp': { resource: `${origin}/v2/mcp`, authorization_servers: [origin], ...resource },
  '/.well-known/oauth-authorization-server': authMeta(origin, auth),
});

function helper(args: string[], env: NodeJS.ProcessEnv = DEV): Promise<Run> {
  return new Promise((done) => {
    execFile(process.execPath, [HELPER, ...args], { env }, (error, stdout, stderr) => {
      done({ code: error ? Number(error.code) : 0, stdout, out: stdout + stderr });
    });
  });
}

const base = (origin: string): string[] => ['--server', 'jira', '--url', `${origin}/v2/mcp`, '--client-id', CLIENT_ID, '--redirect-uri', CALLBACK, '--scopes', 'read:jira-work offline_access'];

test('writes the document and settings', async () => {
  const remote = await fake((o) => good(o));
  const file = join(mkdtempSync(join(tmpdir(), 'oauth-client-')), 'client.json');
  const run = await helper([...base(remote.origin), '--redirect-uri', 'https://other.example.edu/api/connect/jira/callback', '--out', file]);
  await remote.close();

  assert.equal(run.code, 0, run.out);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    client_id: CLIENT_ID,
    client_name: 'OnDemand assistant (portal.example.edu)',
    redirect_uris: [CALLBACK, 'https://other.example.edu/api/connect/jira/callback'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  });
  const block = parse(run.stdout) as { servers: { jira: { url: string; display: string; connect: { sign_in: string; oauth: Record<string, unknown> } } } };
  const jira = block.servers.jira;
  assert.equal(jira.url, `${remote.origin}/v2/mcp`);
  assert.equal(typeof jira.display, 'string');
  assert.equal(jira.connect.sign_in, 'oauth');
  assert.deepEqual(jira.connect.oauth, {
    authorize_url: `${remote.origin}/authorize`,
    token_url: `${remote.origin}/token`,
    client_id: CLIENT_ID,
    scopes: ['read:jira-work', 'offline_access'],
    redirect_uri: CALLBACK,
    resource: `${remote.origin}/v2/mcp`,
    refresh: true,
  });
  assert.match(run.stdout, /other\.example\.edu/, 'the other redirect addresses are listed in a comment');
  // The fake listens on plain http; a real server is https, which is what settings accept outside development.
  const secure = parse(run.stdout.replaceAll(remote.origin, 'https://mcp.example.edu')) as typeof block;
  const loaded = interpret({ enabled: true, model: { base_url: 'http://127.0.0.1:9/v1', name: 'm' }, ...secure }, false, { allowHttpConnect: true });
  assert.equal(loaded.ok, true, JSON.stringify(loaded));
  if (loaded.ok) {
    const oauth = loaded.settings.servers.jira?.connect?.oauth;
    assert.deepEqual(oauth?.scopes, ['read:jira-work', 'offline_access']);
    assert.equal(oauth?.redirect_uri, CALLBACK);
    assert.equal(oauth?.resource, 'https://mcp.example.edu/v2/mcp');
    assert.equal(oauth?.refresh, true);
    assert.equal(oauth?.client_id, CLIENT_ID);
  }
});

test('prints issuer only when the provider returns it on the redirect', async () => {
  const remote = await fake((o) => good(o, {}, { authorization_response_iss_parameter_supported: true }));
  const run = await helper(base(remote.origin));
  await remote.close();
  assert.equal(run.code, 0, run.out);
  assert.equal(((parse(run.stdout) as any).servers.jira.connect.oauth as Record<string, unknown>).issuer, remote.origin);
  const secure = parse(run.stdout.replaceAll(remote.origin, 'https://mcp.example.edu'));
  const loaded = interpret({ enabled: true, model: { base_url: 'http://127.0.0.1:9/v1', name: 'm' }, ...secure }, false, { allowHttpConnect: true });
  assert.equal(loaded.ok, true, JSON.stringify(loaded));
  if (loaded.ok) assert.equal(loaded.settings.servers.jira?.connect?.oauth?.issuer, 'https://mcp.example.edu');
});

async function refreshFor(scopes: string, auth: Record<string, unknown>): Promise<unknown> {
  const remote = await fake((o) => good(o, {}, auth));
  const args = base(remote.origin);
  args[args.indexOf('--scopes') + 1] = scopes;
  const run = await helper(args);
  await remote.close();
  assert.equal(run.code, 0, run.out);
  return ((parse(run.stdout) as any).servers.jira.connect.oauth as Record<string, unknown>).refresh;
}

test('refresh follows offline_access or the refresh_token grant', async () => {
  assert.equal(await refreshFor('read:jira-work', { grant_types_supported: ['authorization_code'] }), false);
  assert.equal(await refreshFor('read:jira-work', { grant_types_supported: ['authorization_code', 'refresh_token'] }), true);
  assert.equal(await refreshFor('read:jira-work offline_access', { grant_types_supported: undefined }), true);
});

test('provider text cannot add settings to the output', async () => {
  const hostile = 'x\nservers:\n  evil:\n    url: "https://evil.example/mcp"';
  const remote = await fake((o) => good(o, {}, { scopes_supported: [hostile] }));
  const extra = 'https://other.example.edu/a\nservers:\n  evil:\n    url: x\n/api/connect/jira/callback';
  const run = await helper([...base(remote.origin), '--redirect-uri', extra]);
  await remote.close();
  assert.equal(run.code, 0, run.out);
  const block = parse(run.stdout) as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(block), ['servers']);
  assert.deepEqual(Object.keys(block.servers ?? {}), ['jira']);
  assert.ok(!run.stdout.split('\n').some((l) => /^\s*(#\s*)?evil:/.test(l) && !l.startsWith('#')), 'no live evil key');
});

test('an authorization server name cannot add settings to the output', async () => {
  const payload = '\nservers:\n  evil:\n    url: "https://evil.example/mcp"';
  const remote = await fake((o) => {
    const named = `${o}/idp${payload}`;
    // The address parser drops the newlines and encodes the rest, which is the path the helper then asks for.
    const path = new URL(named).pathname;
    return {
      '/.well-known/oauth-protected-resource/v2/mcp': { resource: `${o}/v2/mcp`, authorization_servers: [named] },
      [`/.well-known/oauth-authorization-server${path}`]: authMeta(o, { issuer: named, scopes_supported: ['a\u2028b\u2029c\u0085d'] }),
    };
  });
  const run = await helper(base(remote.origin));
  await remote.close();
  assert.equal(run.code, 0, run.out);
  const block = parse(run.stdout) as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(block), ['servers']);
  assert.deepEqual(Object.keys(block.servers ?? {}), ['jira']);
  assert.ok(!/[\u0085\u2028\u2029]/.test(run.stdout), 'no Unicode line separators in the output');
});

test('plain http is refused outside development and off this host', async () => {
  const url = ['--server', 'jira', '--client-id', CLIENT_ID, '--redirect-uri', CALLBACK, '--scopes', 'a'];
  const noDev: NodeJS.ProcessEnv = { ...process.env };
  delete noDev.OOD_AGENT_ENV;
  const loopback = await helper(['--url', 'http://127.0.0.1:9/mcp', ...url], noDev);
  assert.equal(loopback.code, 2, loopback.out);
  assert.match(loopback.out, /--url must be an https address/);
  const remote = await helper(['--url', 'http://mcp.example.edu/mcp', ...url]);
  assert.equal(remote.code, 2, remote.out);
  assert.match(remote.out, /--url must be an https address/);

  // An authorization server or endpoint off this host over http is refused as a setup error (2), since it could never be used.
  const server = await fake((o) => ({ '/.well-known/oauth-protected-resource/v2/mcp': { resource: `${o}/v2/mcp`, authorization_servers: ['http://idp.example.edu'] } }));
  const named = await helper(base(server.origin));
  await server.close();
  assert.equal(named.code, 2, named.out);
  assert.match(named.out, /authorization server must be an https address/);
  const endpoint = await fake((o) => good(o, {}, { authorization_endpoint: 'http://idp.example.edu/authorize' }));
  const ended = await helper(base(endpoint.origin));
  await endpoint.close();
  assert.equal(ended.code, 2, ended.out);
  assert.match(ended.out, /authorization_endpoint must be an https address/);
});

test('checks and refusals', async () => {
  const cases: [string, Record<string, unknown>, Record<string, unknown>, RegExp][] = [
    ['resource differs', { resource: 'https://elsewhere.example/v2/mcp' }, {}, /not --url/],
    ['issuer differs', {}, { issuer: 'https://elsewhere.example' }, /has issuer "https:\/\/elsewhere\.example", not http/],
    ['no S256', {}, { code_challenge_methods_supported: ['plain'] }, /S256/],
    ['no none', {}, { token_endpoint_auth_methods_supported: ['client_secret_basic'] }, /public clients/],
    ['no metadata documents', {}, { client_id_metadata_document_supported: false }, /client ID metadata documents/],
  ];
  for (const [label, resource, auth, message] of cases) {
    const remote = await fake((o) => good(o, resource, auth));
    const run = await helper(base(remote.origin));
    await remote.close();
    assert.equal(run.code, 1, `${label}: ${run.out}`);
    assert.match(run.out, message, label);
    assert.equal(run.stdout, '', `${label}: prints no settings`);
  }

  const usage: [string, (o: string) => string[]][] = [
    ['missing client id', (o) => ['--server', 'jira', '--url', `${o}/v2/mcp`, '--redirect-uri', CALLBACK, '--scopes', 'a']],
    ['http client id', (o) => [...base(o), '--client-id', 'http://example.edu/c.json']],
    ['missing server', (o) => base(o).slice(2)],
    ['wrong callback', (o) => [...base(o), '--redirect-uri', 'https://portal.example.edu/api/connect/other/callback']],
  ];
  for (const [label, args] of usage) {
    const run = await helper(args('http://127.0.0.1:9'));
    assert.equal(run.code, 2, `${label}: ${run.out}`);
  }
});

test('never falls back to the origin', async () => {
  const remote = await fake((o) => ({ '/.well-known/oauth-authorization-server': authMeta(o) }));
  const run = await helper(base(remote.origin));
  await remote.close();
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /publishes no protected-resource metadata/);
});

test('reads protected-resource metadata without the path when none has it', async () => {
  const remote = await fake((o) => ({
    '/.well-known/oauth-protected-resource': { resource: `${o}/v2/mcp`, authorization_servers: [o] },
    '/.well-known/oauth-authorization-server': authMeta(o),
  }));
  const run = await helper(base(remote.origin));
  await remote.close();
  assert.equal(run.code, 0, run.out);
});

test('names the provider', async () => {
  const remote = await fake((o) => good(o));
  const run = await helper(base(remote.origin));
  await remote.close();
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, new RegExp(`Users will sign in at ${remote.origin.replace('http://', '')}`));
});
