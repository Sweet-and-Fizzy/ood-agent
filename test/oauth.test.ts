import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Connections, connectedFor } from '../server/connect.js';
import { ATTEMPT_MS, SignIns, chosen, ensureFresh, exchange, revoke, usable } from '../server/oauth.js';
import type { OAuth } from '../server/settings.js';
import { fakeProvider } from './helpers/fake-oauth.js';

function settingsFor(url: string, extra: Partial<OAuth> = {}): OAuth {
  return {
    authorize_url: `${url}/authorize`,
    token_url: `${url}/token`,
    revoke_url: `${url}/revoke`,
    client_id: 'client-1',
    scopes: ['openid', 'transfer'],
    callback: 'portal',
    redirect_uri: 'https://ondemand.example.edu/pun/sys/ood-agent/api/connect/globus/callback',
    refresh: true,
    shared_session: false,
    ...extra,
  };
}

test('a sign-in sends PKCE S256 and a long random state, and the code is traded with the same verifier and redirect_uri', async () => {
  const provider = await fakeProvider({ idToken: true });
  try {
    const oauth = settingsFor(provider.url);
    const signIns = new SignIns();
    const url = new URL(signIns.start('globus', undefined, oauth));
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok((url.searchParams.get('state') ?? '').length >= 43);
    assert.equal(url.searchParams.get('scope'), 'openid transfer');
    const { code, state } = provider.approve(url.toString());
    const attempt = signIns.take(state, 'globus');
    assert.ok(attempt);
    assert.equal(signIns.take(state, 'globus'), undefined, 'a state is used once');
    const credential = await exchange(oauth, attempt!, code, undefined);
    assert.equal(credential.account, 'alice@example.edu');
    assert.equal(credential.verified, false, 'a sign-in is not a check that the account is the Unix user');
    assert.ok(credential.tokens[chosen(oauth, credential)]?.secret.startsWith('access-'));
    await assert.rejects(exchange(oauth, attempt!, code, undefined), /invalid_grant/, 'a code is used once');
  } finally {
    await provider.close();
  }
});

test('a state for another server, an expired one, or a replaced one, is refused', () => {
  const oauth = settingsFor('https://p.example');
  const signIns = new SignIns();
  const first = new URL(signIns.start('globus', 'classroom', oauth, 0)).searchParams.get('state')!;
  assert.equal(signIns.take(first, 'other', 1), undefined);
  assert.equal(signIns.take(first, 'globus', 1)?.profile, 'classroom', 'a mismatch does not use the state up, and the profile comes from the attempt');
  const old = new URL(signIns.start('globus', undefined, oauth, 0)).searchParams.get('state')!;
  const newer = new URL(signIns.start('globus', undefined, oauth, 1)).searchParams.get('state')!;
  assert.equal(signIns.take(old, 'globus', 2), undefined, 'starting again replaces the sign-in under way');
  assert.equal(signIns.take(newer, 'globus', ATTEMPT_MS + 2), undefined, 'a sign-in expires');
  const dropped = new URL(signIns.start('globus', undefined, oauth, 0)).searchParams.get('state')!;
  signIns.drop('globus');
  assert.equal(signIns.take(dropped, 'globus', 1), undefined, 'a disconnect drops sign-ins under way');
  assert.equal(JSON.stringify({ signIns }), '{"signIns":{}}');
});

test('the verifier must match, and a provider that comes back with another issuer is refused', async () => {
  const provider = await fakeProvider();
  try {
    const oauth = settingsFor(provider.url, { issuer: provider.url });
    const signIns = new SignIns();
    const { code, state } = provider.approve(signIns.start('globus', undefined, oauth));
    const attempt = signIns.take(state, 'globus')!;
    await assert.rejects(exchange(oauth, { ...attempt, verifier: 'wrong' }, code, provider.url), /PKCE/);
    const second = provider.approve(signIns.start('globus', undefined, oauth));
    await assert.rejects(exchange(oauth, signIns.take(second.state, 'globus')!, second.code, 'https://evil.example'), /another provider/);
    const third = provider.approve(signIns.start('globus', undefined, oauth));
    await assert.rejects(exchange(oauth, signIns.take(third.state, 'globus')!, third.code, undefined), /another provider/, 'coming back to the portal without saying who sent it, when the site named the issuer');
    const pasted = settingsFor(provider.url, { issuer: provider.url, callback: 'paste' });
    const fourth = provider.approve(signIns.start('globus', undefined, pasted));
    assert.ok(await exchange(pasted, signIns.take(fourth.state, 'globus')!, fourth.code, undefined), 'a pasted code has no way to say');
  } finally {
    await provider.close();
  }
});

test('of Globus-style other_tokens only the one the server uses is kept, the rest go back, and a token setting that names none is refused', async () => {
  const provider = await fakeProvider({ otherTokens: true });
  try {
    const oauth = settingsFor(provider.url, { token: 'transfer.example.org' });
    const signIns = new SignIns();
    const { code, state } = provider.approve(signIns.start('globus', undefined, oauth));
    const credential = await exchange(oauth, signIns.take(state, 'globus')!, code, undefined);
    assert.deepEqual(Object.keys(credential.tokens), ['transfer.example.org']);
    assert.equal(chosen(oauth, credential), 'transfer.example.org');
    for (let i = 0; i < 50 && provider.revoked.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(provider.revoked.some((t) => t.includes('auth.example.org')), 'the unused service token went back');
    const wrong = settingsFor(provider.url, { token: 'search.example.org' });
    const again = provider.approve(signIns.start('globus', undefined, wrong));
    await assert.rejects(exchange(wrong, signIns.take(again.state, 'globus')!, again.code, undefined), /no token for search\.example\.org/);
  } finally {
    await provider.close();
  }
});

test('a token near its end is renewed once, quietly, keeping the connection; a refused refresh leaves the token to run out, without stopping answers', async () => {
  const provider = await fakeProvider();
  try {
    provider.lifetime = 60;
    const oauth = settingsFor(provider.url);
    const signIns = new SignIns();
    const { code, state } = provider.approve(signIns.start('globus', undefined, oauth));
    const credential = await exchange(oauth, signIns.take(state, 'globus')!, code, undefined);
    const connections = new Connections();
    connections.setCredentialIf('globus', credential, connections.generation('globus'));
    const generation = connections.generation('globus');
    const before = connections.get('globus', chosen(oauth, credential));
    // Three children start at once; one refresh is made.
    await Promise.all([1, 2, 3].map(() => ensureFresh('globus', oauth, connections, 600_000)));
    assert.equal(provider.requests.filter((r) => r.grant_type === 'refresh_token').length, 1);
    const after = connections.get('globus', chosen(oauth, connections.credential('globus')!));
    assert.ok(after && after !== before, 'renewed');
    assert.equal(connections.generation('globus'), generation, 'a renewal is not a change that stops running answers');
    provider.refuseRefresh = true;
    await ensureFresh('globus', oauth, connections, 600_000);
    const held = connections.credential('globus')!;
    assert.equal(held.tokens[chosen(oauth, held)]!.refresh, undefined, 'the refused refresh token is dropped');
    assert.equal(connections.generation('globus'), generation, 'quietly, so answers under way carry on');
    assert.equal(usable(oauth, held), true, 'the access token still works until it ends');
    assert.equal(usable(oauth, held, Date.now() + 61_000), false, 'and then the page offers Sign in again');
  } finally {
    await provider.close();
  }
});

test('disconnecting revokes the refresh token before the access token', async () => {
  const provider = await fakeProvider();
  try {
    const oauth = settingsFor(provider.url);
    const signIns = new SignIns();
    const { code, state } = provider.approve(signIns.start('globus', undefined, oauth));
    const credential = await exchange(oauth, signIns.take(state, 'globus')!, code, undefined);
    revoke(oauth, credential);
    for (let i = 0; i < 50 && provider.revoked.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(provider.revoked.length, 2);
    assert.ok(provider.revoked[0]!.startsWith('refresh-') && provider.revoked[1]!.startsWith('access-'), 'refresh token first');
  } finally {
    await provider.close();
  }
});

test('unless the site asks for refresh, a refresh token the provider sends anyway is dropped, and not revoked, since that ends the access token at Keycloak', async () => {
  const provider = await fakeProvider();
  try {
    const oauth = settingsFor(provider.url, { refresh: false });
    const signIns = new SignIns();
    const { code, state } = provider.approve(signIns.start('globus', undefined, oauth));
    const credential = await exchange(oauth, signIns.take(state, 'globus')!, code, undefined);
    assert.equal(Object.values(credential.tokens)[0]!.refresh, undefined);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(provider.revoked, []);
  } finally {
    await provider.close();
  }
});

test('refresh asks with access_type=offline, as Globus wants, and adds no scope of its own', () => {
  const signIns = new SignIns();
  const withRefresh = new URL(signIns.start('globus', undefined, settingsFor('https://p.example')));
  assert.equal(withRefresh.searchParams.get('access_type'), 'offline');
  assert.equal(withRefresh.searchParams.get('scope'), 'openid transfer');
  const without = new URL(signIns.start('globus', undefined, settingsFor('https://p.example', { refresh: false })));
  assert.equal(without.searchParams.get('access_type'), null);
});

test('a renewal that fails while the provider is down waits a minute before trying again, and a token that has ended then reads as not connected', async () => {
  const provider = await fakeProvider();
  try {
    provider.lifetime = 60;
    const oauth = settingsFor(provider.url);
    const server = { command: '/x', args: [], env: [], display: 'Globus', connect: { sign_in: 'oauth' as const, oauth, pass_as: { fd: true as const }, check_stdin: false, expect_user: false, required: true } };
    const signIns = new SignIns();
    const { code, state } = provider.approve(signIns.start('globus', undefined, oauth));
    const connections = new Connections();
    connections.setCredentialIf('globus', await exchange(oauth, signIns.take(state, 'globus')!, code, undefined), 0);
    const generation = connections.generation('globus');
    provider.downForRefresh = true;
    const now = Date.now();
    await ensureFresh('globus', oauth, connections, 600_000, now);
    await ensureFresh('globus', oauth, connections, 600_000, now + 30_000);
    assert.equal(provider.requests.filter((r) => r.grant_type === 'refresh_token').length, 1, 'no second try within a minute');
    assert.equal(connections.generation('globus'), generation, 'quietly');
    assert.equal(connectedFor(server, connections, 'globus'), true, 'still connected while the token lasts');
    const ended = connections.credential('globus')!;
    assert.equal(usable(oauth, ended, now + 61_000), false, 'once it ends, with the last renewal failed, the page offers Sign in again');
    provider.downForRefresh = false;
    await ensureFresh('globus', oauth, connections, 600_000, now + 61_000);
    const back = connections.credential('globus')!;
    assert.equal(back.tokens[chosen(oauth, back)]!.renewFailedAt, undefined, 'a later renewal that works clears the failure');
    assert.equal(usable(oauth, back), true);
  } finally {
    await provider.close();
  }
});

test('a renewal whose answer gives no lifetime is not taken to last forever', async () => {
  const provider = await fakeProvider();
  try {
    provider.lifetime = 60;
    const oauth = settingsFor(provider.url);
    const signIns = new SignIns();
    const { code, state } = provider.approve(signIns.start('globus', undefined, oauth));
    const connections = new Connections();
    connections.setCredentialIf('globus', await exchange(oauth, signIns.take(state, 'globus')!, code, undefined), 0);
    provider.refreshWithoutLifetime = true;
    await ensureFresh('globus', oauth, connections, 600_000);
    const renewed = connections.credential('globus')!.tokens[chosen(oauth, connections.credential('globus')!)]!;
    assert.ok(renewed.secret.startsWith('access-') && renewed.expiresAt !== undefined && renewed.expiresAt <= Date.now() + 5 * 60 * 1000 + 1000);
    assert.ok(renewed.refresh, 'the refresh token is kept');
  } finally {
    await provider.close();
  }
});

test('a renewal nobody holds goes back: all of it, or with a shared session only its access token, since the refresh token would end the other sign-in too', async () => {
  for (const shared of [true, false]) {
    const provider = await fakeProvider();
    try {
      provider.lifetime = 60;
      const oauth = settingsFor(provider.url, { shared_session: shared });
      const signIns = new SignIns();
      const connections = new Connections();
      const first = provider.approve(signIns.start('globus', undefined, oauth));
      connections.setCredentialIf('globus', await exchange(oauth, signIns.take(first.state, 'globus')!, first.code, undefined), 0);
      let release = (): void => {};
      provider.hold = new Promise((resolve) => { release = resolve; });
      const renewing = ensureFresh('globus', oauth, connections, 600_000);
      await new Promise((r) => setTimeout(r, 100));
      connections.setCredentialIf('globus', { tokens: { main: { secret: 'another-sign-in' } }, verified: false }, connections.generation('globus'));
      release();
      await renewing;
      for (let i = 0; i < 50 && provider.revoked.length < (shared ? 1 : 2); i++) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(connections.get('globus', 'main'), 'another-sign-in');
      assert.deepEqual(provider.revoked.map((token) => token.split('-')[0]), shared ? ['access'] : ['refresh', 'access'], `shared_session: ${shared}`);
    } finally {
      await provider.close();
    }
  }
});

test('a renewal that comes back for another service is not used, and its token goes back', async () => {
  const provider = await fakeProvider({ otherTokens: true });
  try {
    provider.lifetime = 60;
    const oauth = settingsFor(provider.url, { token: 'transfer.example.org' });
    const signIns = new SignIns();
    const { code, state } = provider.approve(signIns.start('globus', undefined, oauth));
    const connections = new Connections();
    connections.setCredentialIf('globus', await exchange(oauth, signIns.take(state, 'globus')!, code, undefined), 0);
    const before = connections.get('globus', 'transfer.example.org');
    for (let i = 0; i < 50 && provider.revoked.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    const revokedBefore = provider.revoked.length;
    provider.refreshFor = 'search.example.org';
    await ensureFresh('globus', oauth, connections, 600_000);
    assert.equal(connections.get('globus', 'transfer.example.org'), before, 'the transfer token is not replaced by a search one');
    for (let i = 0; i < 50 && provider.revoked.length < revokedBefore + 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(provider.revoked.slice(revokedBefore).some((t) => t.includes('search.example.org')), 'the stray token went back');
  } finally {
    await provider.close();
  }
});

test('a sign-in keeps each token\'s scope and the ID token\'s subject, and a renewal keeps the scope, for a server given a Globus token file', async () => {
  const provider = await fakeProvider({ otherTokens: true, idToken: true });
  try {
    const oauth = settingsFor(provider.url, { token: 'transfer.example.org', refresh: true });
    const signIns = new SignIns();
    const { code, state } = provider.approve(signIns.start('globus', undefined, oauth));
    const credential = await exchange(oauth, signIns.take(state, 'globus')!, code, undefined);
    assert.equal(credential.tokens['transfer.example.org']!.scope, 'urn:transfer.example.org:all');
    assert.equal(credential.identity, 'b0d5a0c6-0000-4000-8000-000000000001');
    const connections = new Connections();
    connections.setCredentialIf('globus', credential, connections.generation('globus'));
    await ensureFresh('globus', oauth, connections, 2 * 3600 * 1000);
    const renewed = connections.credential('globus')!;
    assert.notEqual(renewed.tokens['transfer.example.org']!.secret, credential.tokens['transfer.example.org']!.secret, 'it was renewed');
    assert.ok(renewed.tokens['transfer.example.org']!.scope?.endsWith(':all'));
    assert.equal(renewed.identity, credential.identity);
  } finally {
    await provider.close();
  }
});

/** Signs in at the fake provider and holds the credential in a new set of connections. */
async function signedInAt(provider: Awaited<ReturnType<typeof fakeProvider>>, oauth: OAuth): Promise<Connections> {
  const signIns = new SignIns();
  const { code, state } = provider.approve(signIns.start('svc', undefined, oauth));
  const connections = new Connections();
  connections.setCredentialIf('svc', await exchange(oauth, signIns.take(state, 'svc')!, code, undefined), 0);
  return connections;
}

test('start sends resource', () => {
  const signIns = new SignIns();
  const withResource = new URL(signIns.start('svc', undefined, settingsFor('https://p.example', { resource: 'https://mcp.example.org/v2/mcp' })));
  assert.equal(withResource.searchParams.get('resource'), 'https://mcp.example.org/v2/mcp');
  const without = new URL(signIns.start('svc', undefined, settingsFor('https://p.example')));
  assert.equal(without.searchParams.has('resource'), false);
});

test('exchange and renew send resource', async () => {
  for (const resource of ['https://mcp.example.org/v2/mcp', undefined]) {
    const provider = await fakeProvider();
    try {
      provider.lifetime = 60;
      const oauth = settingsFor(provider.url, resource === undefined ? {} : { resource });
      const connections = await signedInAt(provider, oauth);
      provider.lifetime = 3600;
      await ensureFresh('svc', oauth, connections, 600_000);
      const [code, refresh] = provider.requests;
      assert.equal(code?.grant_type, 'authorization_code');
      assert.equal(refresh?.grant_type, 'refresh_token');
      assert.equal(code?.resource, resource, 'on the code exchange');
      assert.equal(refresh?.resource, resource, 'on a refresh');
    } finally {
      await provider.close();
    }
  }
});

test('a rejected token is not usable until renewed', () => {
  const oauth = settingsFor('https://p.example');
  const later = Date.now() + 3600_000;
  assert.equal(usable(oauth, { tokens: { main: { secret: 's', expiresAt: later, rejectedAt: Date.now() } }, verified: false, main: 'main' }), false, 'without a refresh token');
  assert.equal(usable(oauth, { tokens: { main: { secret: 's', expiresAt: later, refresh: 'r', rejectedAt: Date.now() } }, verified: false, main: 'main' }), false, 'with a refresh token');
  assert.equal(usable(oauth, { tokens: { main: { secret: 's', rejectedAt: Date.now() } }, verified: false, main: 'main' }), false, 'with no expiry');
});

test('ensureFresh renews a rejected token regardless of expiry', async () => {
  const provider = await fakeProvider();
  try {
    provider.lifetime = 2 * 3600;
    const oauth = settingsFor(provider.url);
    const connections = await signedInAt(provider, oauth);
    const held = connections.credential('svc')!;
    const which = chosen(oauth, held);
    assert.equal(held.tokens[which]!.afterRejection, undefined, 'a new sign-in is not after a rejection');
    await ensureFresh('svc', oauth, connections, 600_000);
    assert.equal(provider.requests.filter((r) => r.grant_type === 'refresh_token').length, 0, 'a fresh token is not renewed');
    const ordinary = connections.credential('svc')!;
    assert.equal(connections.reject('svc', ordinary.tokens[which]!.secret, Date.now()), true);
    await ensureFresh('svc', oauth, connections, 600_000);
    assert.equal(provider.requests.filter((r) => r.grant_type === 'refresh_token').length, 1, 'the rejected token is renewed');
    const renewed = connections.credential('svc')!.tokens[which]!;
    assert.notEqual(renewed.secret, ordinary.tokens[which]!.secret);
    assert.equal(renewed.rejectedAt, undefined);
    assert.equal(renewed.afterRejection, true);
    assert.equal(usable(oauth, connections.credential('svc')), true);

    // Without a refresh token nothing is asked.
    connections.setCredentialIf('svc', { tokens: { main: { secret: 'no-refresh', expiresAt: Date.now() + 2 * 3600_000, rejectedAt: Date.now() } }, verified: false, main: 'main' }, connections.generation('svc'));
    await ensureFresh('svc', oauth, connections, 600_000);
    assert.equal(provider.requests.filter((r) => r.grant_type === 'refresh_token').length, 1);
  } finally {
    await provider.close();
  }
});

test('an ordinary renewal is not marked as after a rejection, and a failed forced renewal waits a minute too', async () => {
  const provider = await fakeProvider();
  try {
    provider.lifetime = 60;
    const oauth = settingsFor(provider.url);
    const connections = await signedInAt(provider, oauth);
    provider.lifetime = 3600;
    await ensureFresh('svc', oauth, connections, 600_000);
    const which = chosen(oauth, connections.credential('svc')!);
    assert.equal(connections.credential('svc')!.tokens[which]!.afterRejection, undefined);
    assert.equal(connections.reject('svc', connections.get('svc', which)!, Date.now()), true);
    provider.downForRefresh = true;
    const now = Date.now();
    await ensureFresh('svc', oauth, connections, 600_000, now);
    await ensureFresh('svc', oauth, connections, 600_000, now + 30_000);
    assert.equal(provider.requests.filter((r) => r.grant_type === 'refresh_token').length, 2, 'one ordinary renewal and one forced try, no retry within a minute');
    assert.ok(connections.credential('svc')!.tokens[which]!.rejectedAt !== undefined, 'still rejected');
  } finally {
    await provider.close();
  }
});

test('a Rovo-shaped credential', async () => {
  const provider = await fakeProvider({ resourceServer: false });
  try {
    provider.lifetime = 60;
    const oauth = settingsFor(provider.url, { resource: 'https://mcp.example.org/v2/mcp' });
    const connections = await signedInAt(provider, oauth);
    const credential = connections.credential('svc')!;
    assert.equal(chosen(oauth, credential), 'main');
    assert.deepEqual(Object.keys(credential.tokens), ['main']);
    assert.equal(credential.account, undefined);
    assert.equal(credential.identity, undefined);
    const before = credential.tokens.main!.secret;
    provider.lifetime = 3600;
    await ensureFresh('svc', oauth, connections, 600_000);
    const renewed = connections.credential('svc')!;
    assert.deepEqual(Object.keys(renewed.tokens), ['main']);
    assert.notEqual(renewed.tokens.main!.secret, before, 'renewed under main');
    assert.ok(renewed.tokens.main!.refresh);
    assert.equal(usable(oauth, renewed), true);
  } finally {
    await provider.close();
  }
});

test('invalid_client counts as invalid_grant', async () => {
  const provider = await fakeProvider();
  try {
    provider.lifetime = 60;
    const oauth = settingsFor(provider.url);
    const connections = await signedInAt(provider, oauth);
    provider.refuseRefresh = true;
    provider.refreshError = 'invalid_client';
    const now = Date.now();
    await ensureFresh('svc', oauth, connections, 600_000, now);
    const held = connections.credential('svc')!;
    assert.equal(held.tokens[chosen(oauth, held)]!.refresh, undefined, 'the refresh token is dropped');
    await ensureFresh('svc', oauth, connections, 600_000, now + 61_000);
    assert.equal(provider.requests.filter((r) => r.grant_type === 'refresh_token').length, 1, 'and not tried again');
  } finally {
    await provider.close();
  }
});
