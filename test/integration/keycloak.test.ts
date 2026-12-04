// An oauth sign-in against a real Keycloak. Runs only when
// OOD_AGENT_TEST_KEYCLOAK names a realm, such as
// http://127.0.0.1:18180/realms/hpc, with a public client that requires PKCE
// S256 (OOD_AGENT_TEST_KEYCLOAK_CLIENT, default ood-agent) whose redirect URI is
// OOD_AGENT_TEST_KEYCLOAK_REDIRECT, and a test user
// (OOD_AGENT_TEST_KEYCLOAK_USER) whose password is in the file
// OOD_AGENT_TEST_KEYCLOAK_PASSWORD_FILE. The test plays the browser: it signs
// in on Keycloak's own login form and follows the redirect back to the app's
// callback. Tokens and the password stay in memory and are never printed or
// put in an assertion message.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { startServerFor } from '../../server/connect.js';
import { createApp } from '../../server/http/app.js';
import { chosen } from '../../server/oauth.js';
import type { OAuth, Settings } from '../../server/settings.js';
import { fakeToolsCommand } from '../helpers/fake-tools-command.js';
import { harness } from '../helpers/harness.js';

const REALM = process.env.OOD_AGENT_TEST_KEYCLOAK;
const CLIENT = process.env.OOD_AGENT_TEST_KEYCLOAK_CLIENT ?? 'ood-agent';
const REDIRECT = process.env.OOD_AGENT_TEST_KEYCLOAK_REDIRECT;
const USER = process.env.OOD_AGENT_TEST_KEYCLOAK_USER;
const PASSWORD_FILE = process.env.OOD_AGENT_TEST_KEYCLOAK_PASSWORD_FILE;
const skip = REALM && REDIRECT && USER && PASSWORD_FILE ? false : 'set OOD_AGENT_TEST_KEYCLOAK, _REDIRECT, _USER and _PASSWORD_FILE to run these';
const BASE = '/pun/sys/ood-agent';

/** A browser's cookie jar, for one host, as far as Keycloak's login needs. */
class Browser {
  readonly #cookies = new Map<string, string>();

  async go(url: string, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(url, {
      ...init,
      redirect: 'manual',
      headers: { ...(init.headers as Record<string, string> | undefined), cookie: [...this.#cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const at = pair!.indexOf('=');
      this.#cookies.set(pair!.slice(0, at).trim(), pair!.slice(at + 1));
    }
    return response;
  }
}

/** A top-level visit back from the provider, with the headers a browser sends, following the callback's redirect. */
function visit(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    get(url, { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      res.on('end', () => {
        if (res.statusCode === 303 && res.headers.location) return resolve(visit(new URL(res.headers.location, url).toString()));
        resolve({ status: res.statusCode ?? 0, body });
      });
    }).on('error', reject);
  });
}

/** Signs in on Keycloak's login form and returns where it sends the browser back to. */
async function signIn(authorizeUrl: string): Promise<URL> {
  const browser = new Browser();
  const page = await browser.go(authorizeUrl);
  assert.equal(page.status, 200, 'Keycloak shows its login form');
  const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(await page.text())?.[1]?.replace(/&amp;/g, '&');
  assert.ok(action, 'the login form has an action');
  const password = readFileSync(PASSWORD_FILE!, 'utf8').trim();
  const back = await browser.go(action, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: USER!, password, credentialId: '' }).toString(),
  });
  assert.equal(back.status, 302, 'a good password sends the browser back');
  return new URL(back.headers.get('location')!);
}

test('a sign-in at Keycloak: the code comes back to the callback, the token reaches the server, it is renewed, and disconnect revokes it', { skip }, async () => {
  const h = await harness();
  const { command, log } = fakeToolsCommand('xdmod');
  const oauth: OAuth = {
    authorize_url: `${REALM}/protocol/openid-connect/auth`,
    token_url: `${REALM}/protocol/openid-connect/token`,
    revoke_url: `${REALM}/protocol/openid-connect/revoke`,
    client_id: CLIENT,
    scopes: ['openid', 'email', 'offline_access'],
    callback: 'portal',
    redirect_uri: REDIRECT!,
    issuer: REALM!,
    refresh: true,
    shared_session: true,
  };
  const kc = { command, args: ['serve'], env: ['FAKE_TOOLS_TOKEN_LOG'], display: 'Keycloak', connect: { sign_in: 'oauth' as const, oauth, pass_as: { env: 'SVC_TOKEN' }, check_stdin: false, expect_user: false, required: true } };
  const settings: Settings = { ...h.settings, servers: { kc } };
  const app = createApp({
    base: BASE,
    publicDir: '/nonexistent',
    state: { enabled: true, settings, store: h.store, runner: h.runner, connections: h.connections, probe: h.startServer },
    username: USER!,
  });
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = `${origin}${BASE}`;
  try {
    const started = (await (await fetch(`${url}/api/connect/kc/start`, { method: 'POST', headers: { origin } })).json()) as { url: string };
    const back = await signIn(started.url);
    assert.equal(`${back.origin}${back.pathname}`, REDIRECT, 'Keycloak sends the browser to the registered callback');
    assert.equal(back.searchParams.get('iss'), REALM, 'with its issuer');
    // Played as the browser arriving at this app's callback, wherever the registered one points.
    const done = await visit(`${url}/api/connect/kc/callback${back.search}`);
    assert.equal(done.status, 200, done.body.replace(/<[^>]+>/g, ' ').slice(0, 300));
    assert.match(done.body, new RegExp(`Keycloak is connected as ${USER}`));
    const status = (await (await fetch(`${url}/api/connect/kc`)).json()) as { connected: boolean; account?: string };
    assert.deepEqual([status.connected, status.account], [true, USER]);

    const credential = h.connections.credential('kc')!;
    const first = credential.tokens[chosen(oauth, credential)]!;
    assert.ok(first.refresh, 'with refresh: true the refresh token is kept');
    assert.ok(first.expiresAt !== undefined && first.expiresAt > Date.now());

    // The realm's tokens last less than an answer may take, so starting a
    // server renews the token first, and the server gets the new one in its
    // one variable.
    const tokenLog = `${log}.token`;
    const start = startServerFor(settings, h.connections, 10_000, () => Promise.reject(new Error('no')), { HOME: '/tmp', PATH: process.env.PATH, FAKE_TOOLS_TOKEN_LOG: tokenLog });
    const child = await start('kc');
    child.close();
    const renewed = h.connections.credential('kc')!.tokens[chosen(oauth, credential)]!;
    assert.ok(renewed.secret !== first.secret, 'a token that would end during an answer was renewed');
    assert.ok(renewed.refresh, 'and a refresh token is still held');
    assert.ok(readFileSync(tokenLog, 'utf8').startsWith(`env-token=${renewed.secret}\n`), 'the server got the renewed token');
    assert.ok(h.connections.connected('kc'), 'a renewal keeps the connection');

    // Disconnect gives the tokens back: the refresh token no longer works.
    assert.equal((await fetch(`${url}/api/connect/kc`, { method: 'DELETE', headers: { origin } })).status, 204);
    let refused = false;
    for (let i = 0; i < 50 && !refused; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const answer = await fetch(oauth.token_url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: renewed.refresh!, client_id: CLIENT }).toString(),
      });
      refused = answer.status === 400 && ((await answer.json()) as { error?: string }).error === 'invalid_grant';
    }
    assert.ok(refused, 'the refresh token was revoked at Keycloak');
  } finally {
    server.close();
    await h.close();
  }
});

test('without refresh, the token kept from a Keycloak sign-in still works: the refresh token Keycloak sends anyway is dropped, not revoked', { skip }, async () => {
  const h = await harness();
  const { command } = fakeToolsCommand('xdmod');
  const oauth: OAuth = {
    authorize_url: `${REALM}/protocol/openid-connect/auth`,
    token_url: `${REALM}/protocol/openid-connect/token`,
    revoke_url: `${REALM}/protocol/openid-connect/revoke`,
    client_id: CLIENT,
    scopes: ['openid'],
    callback: 'portal',
    redirect_uri: REDIRECT!,
    refresh: false,
    shared_session: true,
  };
  const kc = { command, args: ['serve'], env: [], display: 'Keycloak', connect: { sign_in: 'oauth' as const, oauth, pass_as: { env: 'SVC_TOKEN' }, check_stdin: false, expect_user: false, required: true } };
  const app = createApp({
    base: BASE,
    publicDir: '/nonexistent',
    state: { enabled: true, settings: { ...h.settings, servers: { kc } }, store: h.store, runner: h.runner, connections: h.connections, probe: h.startServer },
    username: USER!,
  });
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const started = (await (await fetch(`${origin}${BASE}/api/connect/kc/start`, { method: 'POST', headers: { origin } })).json()) as { url: string };
    const back = await signIn(started.url);
    assert.equal((await visit(`${origin}${BASE}/api/connect/kc/callback${back.search}`)).status, 200);
    const credential = h.connections.credential('kc')!;
    const kept = credential.tokens[chosen(oauth, credential)]!;
    assert.equal(kept.refresh, undefined);
    await new Promise((r) => setTimeout(r, 1000));
    const userinfo = await fetch(`${REALM}/protocol/openid-connect/userinfo`, { headers: { authorization: `Bearer ${kept.secret}` } });
    assert.equal(userinfo.status, 200, 'Keycloak still takes the access token');
  } finally {
    server.close();
    await h.close();
  }
});
