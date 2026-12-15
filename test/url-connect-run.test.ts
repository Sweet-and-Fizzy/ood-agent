// A run against a server at a url that signs users in: what the turn, the
// model and the page get when the server refuses the user's token or lacks a
// scope, and when the user has not connected.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportMarkdown } from '../server/agent/export.js';
import { connectedFor } from '../server/connect.js';
import { SignIns, exchange } from '../server/oauth.js';
import { fakeProvider, type FakeProvider } from './helpers/fake-oauth.js';
import { fakeRemote, type FakeRemoteOptions } from './helpers/fake-remote.js';
import { harness, interrupts, results, type Harness } from './helpers/harness.js';

const SIGN_IN = 'Jira refused your sign-in. Use Connect Jira to sign in again.';

/** Settings with `jira` at the fake remote's url, signing in with the fake provider. */
function jira(remoteUrl: string, providerUrl: string, required = true, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    servers: {
      jira: {
        url: remoteUrl,
        local_http: true,
        display: 'Jira',
        egress: false,
        connect: {
          sign_in: 'oauth',
          oauth: {
            authorize_url: `${providerUrl}/authorize`, token_url: `${providerUrl}/token`, revoke_url: `${providerUrl}/revoke`, client_id: 'c',
            scopes: ['read:jira'], callback: 'portal', redirect_uri: 'https://ondemand.example.edu/pun/sys/ood-agent/api/connect/jira/callback', refresh: true,
          },
          required,
        },
      },
    },
    ...extra,
  };
}

/** Signs `jira` in with the fake provider, as Connect does, and returns the access token held. */
async function signIn(h: Harness, provider: FakeProvider): Promise<string> {
  const oauth = h.settings.servers.jira!.connect!.oauth!;
  const signIns = new SignIns();
  const { code, state } = provider.approve(signIns.start('jira', undefined, oauth));
  const credential = await exchange(oauth, signIns.take(state, 'jira')!, code, undefined);
  assert.ok(h.connections.setCredentialIf('jira', credential, h.connections.generation('jira')));
  return held(h)!;
}

const held = (h: Harness): string | undefined => {
  const credential = h.connections.credential('jira');
  return credential?.tokens[credential.main ?? 'main']?.secret;
};
const rejected = (h: Harness): boolean => {
  const credential = h.connections.credential('jira');
  return credential?.tokens[credential.main ?? 'main']?.rejectedAt !== undefined;
};
const connected = (h: Harness): boolean => connectedFor(h.settings.servers.jira!, h.connections, 'jira');
const systemOf = (h: Harness, request: number): string => String(h.model.conversation()[request]!.messages[0]!.content);
const refreshes = (provider: FakeProvider): number => provider.requests.filter((r) => r.grant_type === 'refresh_token').length;

/** Runs `body` with stderr captured. */
async function capturing<T>(body: (lines: string[]) => Promise<T>): Promise<T> {
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    return await body(lines);
  } finally {
    process.stderr.write = write;
  }
}

async function setUp(remoteOptions: FakeRemoteOptions, required = true, extra: Record<string, unknown> = {}, options: Parameters<typeof harness>[2] = {}) {
  const provider = await fakeProvider({ resourceServer: false });
  const remote = await fakeRemote(remoteOptions);
  const h = await harness(jira(remote.url, provider.url, required, extra), undefined, { allowHttpConnect: true, ...options });
  const done = async (): Promise<void> => {
    await h.close();
    await remote.close();
    await provider.close();
  };
  return { provider, remote, h, done };
}


/** No token, refresh token or provider token name appears in what the turn kept, logged or exports. */
function assertNoTokens(h: Harness, lines: string[], tokens: string[]): void {
  const kept = JSON.stringify(h.store.read(h.conversation()));
  const exported = exportMarkdown(h.store.read(h.conversation()), 'Assistant');
  for (const [where, text] of [['conversation', kept], ['log', lines.join('')], ['export', exported]] as const) {
    for (const token of tokens) assert.ok(!text.includes(token), `${where} holds a token`);
    assert.doesNotMatch(text, /access-auth|refresh-auth/, `${where} holds a token`);
  }
}

test('refused at start', async () => {
  const options: FakeRemoteOptions = { bareChallenge: true };
  const { provider, h, done } = await setUp(options);
  try {
    const token = await signIn(h, provider);
    // The server no longer takes the token, as after the user withdrew consent.
    options.token = 'another-token';
    h.model.push({ text: 'Use Connect Jira.' });
    await capturing(async (lines) => {
      await h.say('what are my tickets?');
      // Atlassian gave no reason when consent was withdrawn; the refusal is still logged for the site.
      assert.deepEqual(lines.filter((line) => line.includes('refused')), ["ood-agent: jira refused the user's token\n"]);
    });
    const request = h.model.conversation()[0]!;
    assert.ok(!request.tools.some((name) => name.startsWith('jira__')), 'the turn has no Jira tools');
    assert.ok(request.tools.includes('list_jobs'), 'and goes on with the others');
    assert.match(systemOf(h, 0), /needs the user's Jira account[^]*connect Jira in Settings on the assistant's full page/, 'the model suggests Connect');
    assert.equal(held(h), token);
    assert.ok(rejected(h), 'the token is marked rejected');
    assert.equal(connected(h), false, 'the page reads it as not connected');
    assert.equal(refreshes(provider), 0, 'not renewed within the turn');
  } finally {
    await done();
  }
});

test('refused at start suggests Connect even when not required', async () => {
  const options: FakeRemoteOptions = {};
  const { provider, h, done } = await setUp(options, false);
  try {
    await signIn(h, provider);
    options.token = 'another-token';
    h.model.push({ text: 'Use Connect Jira.' });
    await h.say('what are my tickets?');
    assert.ok(rejected(h));
    assert.match(systemOf(h, 0), /needs the user's Jira account[^]*connect Jira in Settings on the assistant's full page/, 'the user had connected, so Connect is suggested again');
    assert.doesNotMatch(systemOf(h, 0), /Jira is unavailable/);
  } finally {
    await done();
  }
});

test('not required: after a refusal, a later turn with no usable token still suggests Connect', async () => {
  const options: FakeRemoteOptions = {};
  const { provider, remote, h, done } = await setUp(options, false);
  try {
    await signIn(h, provider);
    options.token = 'another-token';
    // The renewal the refusal forces is refused too, so no usable token is left.
    provider.refuseRefresh = true;
    h.model.push({ text: 'Use Connect Jira.' }, { text: 'Use Connect Jira.' });
    await h.say('first');
    assert.ok(rejected(h));
    const before = remote.requests.length;
    await h.say('second');
    assert.equal(refreshes(provider), 1, 'the one renewal was tried');
    assert.equal(h.connections.credential('jira')!.tokens.main!.refresh, undefined);
    assert.equal(remote.requests.length, before, 'the server is not reached');
    assert.match(systemOf(h, 1), /needs the user's Jira account[^]*connect Jira in Settings on the assistant's full page/, 'the user had connected, so Connect is suggested');
    assert.doesNotMatch(systemOf(h, 1), /Jira is unavailable/);
  } finally {
    await done();
  }
});

test('a refusal in one conversation reaches another conversation\'s live child as a sign-in message', async () => {
  const options: FakeRemoteOptions = {};
  const { provider, h, done } = await setUp(options);
  try {
    options.token = await signIn(h, provider);
    const other = h.store.create().id;
    h.model.push(
      { toolCalls: [{ id: 'call_b1', name: 'jira__search_docs', arguments: '{"query":"b1"}' }] },
      // Held, so the other conversation is refused while this one's child is up.
      { delayMs: 1500, toolCalls: [{ id: 'call_b2', name: 'jira__search_docs', arguments: '{"query":"b2"}' }] },
      { text: 'Use Connect Jira.' },
      { text: 'Sign in again.' },
    );
    const b = h.say('thread B');
    for (let i = 0; i < 200 && h.model.received.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.model.received.length, 2, 'thread B is waiting on its second model step');
    options.token = 'someone-else';
    await h.say('thread A', { threadId: other });
    assert.ok(rejected(h), 'thread A marked the token rejected');
    const answered = results(await b);
    assert.deepEqual(answered, ['docs about b1', `Error: ${SIGN_IN}`], 'thread B carries on, and its next call gets the sign-in message');
    assert.doesNotMatch(answered.join('\n'), /connection changed/);
  } finally {
    await done();
  }
});

test('refused on a call', async () => {
  const options: FakeRemoteOptions = { refuse: { status: 401, tool: 'search_docs' } };
  const { provider, remote, h, done } = await setUp(options);
  try {
    const token = await signIn(h, provider);
    const refresh = h.connections.credential('jira')!.tokens.main!.refresh!;
    options.token = token;
    h.model.push(
      { toolCalls: [{ id: 'call_a', name: 'jira__search_docs', arguments: '{"query":"vpn"}' }] },
      { toolCalls: [{ id: 'call_b', name: 'jira__search_docs', arguments: '{"query":"vpn again"}' }] },
      { text: 'Sign in again with Connect Jira.' },
    );
    await capturing(async (lines) => {
      const events = await h.say('find vpn docs');
      assert.deepEqual(results(events), [`Error: ${SIGN_IN}`, `Error: ${SIGN_IN}`], 'the model is told to sign in again, also when it tries again');
      assert.doesNotMatch(results(events).join('\n'), /connection changed/);
      assertNoTokens(h, lines, [token, refresh]);
    });
    assert.ok(rejected(h), 'the token is marked rejected');
    assert.equal(connected(h), false, 'the page reads it as not connected and offers Connect');
    assert.equal(refreshes(provider), 0, 'not renewed within the turn');
    assert.equal(remote.queries.length, 0);
  } finally {
    await done();
  }
});

test('a refusal logs the provider\'s reason once, scrubbed and capped, not to the model', async () => {
  const options: FakeRemoteOptions = { refuse: { status: 401, tool: 'search_docs', description: 'placeholder' } };
  const { provider, h, done } = await setUp(options);
  try {
    const token = await signIn(h, provider);
    options.token = token;
    options.refuse!.description = `revoked ${token} ${'y'.repeat(400)}`;
    h.model.push(
      { toolCalls: [{ id: 'call_a', name: 'jira__search_docs', arguments: '{"query":"vpn"}' }] },
      { toolCalls: [{ id: 'call_b', name: 'jira__search_docs', arguments: '{"query":"vpn again"}' }] },
      { text: 'Sign in again with Connect Jira.' },
    );
    await capturing(async (lines) => {
      const events = await h.say('find vpn docs');
      const prefix = "ood-agent: jira refused the user's token: ";
      const seen = lines.filter((line) => line.startsWith(prefix));
      assert.equal(seen.length, 1, 'once per run');
      assert.ok(!lines.some((line) => line.includes('tool server at') && /refused|Connect Jira/.test(line)), 'not logged a second time by the transport');
      assert.match(seen[0]!, /^ood-agent: jira refused the user's token: invalid_token: revoked \[token\] yyy/);
      assert.ok(seen[0]!.endsWith('\n') && seen[0]!.length <= prefix.length + 200 + 1);
      assert.doesNotMatch(results(events).join('\n'), /revoked|invalid_token/);
      assertNoTokens(h, lines, [token]);
    });
  } finally {
    await done();
  }
});

test('next turn renews once', async () => {
  const options: FakeRemoteOptions = { refuse: { status: 401, tool: 'search_docs' } };
  const { provider, remote, h, done } = await setUp(options);
  try {
    const first = await signIn(h, provider);
    options.token = first;
    h.model.push({ toolCalls: [{ name: 'jira__search_docs', arguments: '{"query":"a"}' }] }, { text: 'Sign in again.' });
    await h.say('first');
    assert.ok(rejected(h));

    // The next turn renews before connecting, and the renewed token works.
    delete options.refuse;
    delete options.token;
    const sinceSecond = remote.requests.length;
    h.model.push({ toolCalls: [{ name: 'jira__search_docs', arguments: '{"query":"b"}' }] }, { text: 'Found it.' });
    const second = await h.say('second');
    assert.equal(refreshes(provider), 1, 'renewed once');
    const renewed = held(h)!;
    assert.notEqual(renewed, first);
    assert.equal(rejected(h), false);
    assert.equal(connected(h), true);
    assert.match(results(second)[0] ?? '', /docs about b/);
    const secondRequests = remote.requests.slice(sinceSecond);
    assert.ok(secondRequests.length > 0);
    for (const request of secondRequests) assert.equal(request.headers.authorization, `Bearer ${renewed}`, 'only the renewed token is sent');

    // The renewed token is refused too: its refresh token is dropped.
    options.token = 'someone-else';
    h.model.push({ text: 'Use Connect Jira.' });
    await h.say('third');
    assert.ok(rejected(h));
    assert.equal(h.connections.credential('jira')!.tokens.main!.refresh, undefined, 'no more renewals');
    assert.match(systemOf(h, 4), /needs the user's Jira account[^]*connect Jira in Settings on the assistant's full page/);

    // The turn after starts nothing and suggests Connect, with no renewal.
    const before = remote.requests.length;
    h.model.push({ text: 'Use Connect Jira.' });
    await h.say('fourth');
    assert.equal(refreshes(provider), 1, 'no second renewal');
    assert.equal(remote.requests.length, before, 'the server is not reached');
    assert.ok(!h.model.conversation()[5]!.tools.some((name) => name.startsWith('jira__')));
    assert.match(systemOf(h, 5), /needs the user's Jira account[^]*connect Jira in Settings on the assistant's full page/);
  } finally {
    await done();
  }
});

test('a missing scope fails only that call', async () => {
  const options: FakeRemoteOptions = {
    tools: ['getAccessibleAtlassianResources', 'getJiraIssue'],
    refuse: { status: 403, tool: 'getAccessibleAtlassianResources', scope: 'read:account' },
  };
  const { provider, h, done } = await setUp(options);
  try {
    options.token = await signIn(h, provider);
    h.model.push(
      { toolCalls: [{ id: 'call_a', name: 'jira__getAccessibleAtlassianResources', arguments: '{}' }, { id: 'call_b', name: 'jira__getJiraIssue', arguments: '{}' }] },
      { toolCalls: [{ id: 'call_c', name: 'jira__getAccessibleAtlassianResources', arguments: '{}' }] },
      { text: 'One needs a permission.' },
      { toolCalls: [{ id: 'call_d', name: 'jira__getJiraIssue', arguments: '{}' }] },
      { text: 'Here it is.' },
    );
    await capturing(async (lines) => {
      const first = results(await h.say('my sites and an issue'));
      const scoped = first.filter((text) => /read:account/.test(text));
      assert.equal(scoped.length, 2, 'each call to that tool names the scope');
      for (const text of scoped) assert.match(text, /^Error: Jira needs a permission the site hasn't set up \(read:account\)\. Ask your site's support to add it\.$/);
      assert.ok(first.includes('getJiraIssue answered'), 'another Jira tool works in the same turn');
      const second = results(await h.say('the issue again'));
      assert.deepEqual(second, ['getJiraIssue answered'], 'and in the next');
      assert.equal(lines.filter((line) => line === 'ood-agent: jira needs scope read:account\n').length, 1, 'the scope is logged once');
    });
    assert.equal(rejected(h), false, 'the token is not rejected');
    assert.equal(connected(h), true);
    assert.equal(refreshes(provider), 0);
  } finally {
    await done();
  }
});

test('a refused write is not "may have gone through"', async () => {
  const writes = { tools: { writes: ['jira__search_docs'] } };
  {
    const options: FakeRemoteOptions = { refuse: { status: 401, tool: 'search_docs' } };
    const { provider, h, done } = await setUp(options, true, writes);
    try {
      options.token = await signIn(h, provider);
      h.model.push({ toolCalls: [{ name: 'jira__search_docs', arguments: '{"query":"close it"}' }] });
      const [card] = interrupts(await h.say('close my ticket'));
      assert.ok(card);
      h.model.push({ text: 'It was not done.' });
      await h.answer([{ interruptId: card.id, approve: true }]);
      const record = h.store.read(h.conversation()).calls[0]!;
      assert.equal(record.state, 'failed');
      assert.match(record.outcome ?? '', new RegExp(SIGN_IN.replace(/\./g, '\\.')));
      assert.doesNotMatch(record.outcome ?? '', /may have gone through/);
      assert.ok(rejected(h), 'the token is marked rejected');
    } finally {
      await done();
    }
  }
  {
    // The second write's own child is refused at initialize: the first write's child was handed to it.
    const options: FakeRemoteOptions = {};
    const { provider, h, done } = await setUp(options, true, writes, {
      checkpoint: (point) => {
        if (point === 'between-writes') options.token = 'someone-else';
      },
    });
    try {
      options.token = await signIn(h, provider);
      h.model.push({ toolCalls: [{ id: 'call_a', name: 'jira__search_docs', arguments: '{"query":"one"}' }, { id: 'call_b', name: 'jira__search_docs', arguments: '{"query":"two"}' }] });
      const cards = interrupts(await h.say('close two tickets'));
      assert.equal(cards.length, 2);
      h.model.push({ text: 'One was done.' });
      await h.answer(cards.map((card) => ({ interruptId: card.id, approve: true })));
      const [one, two] = h.store.read(h.conversation()).calls;
      assert.equal(one!.state, 'done');
      assert.equal(two!.state, 'failed');
      assert.match(two!.outcome ?? '', new RegExp(SIGN_IN.replace(/\./g, '\\.')));
      assert.doesNotMatch(two!.outcome ?? '', /may have gone through/);
      assert.ok(rejected(h), 'the token is marked rejected');
    } finally {
      await done();
    }
  }
});

test('not required means no Connect suggestion', async () => {
  for (const required of [false, true]) {
    const { remote, h, done } = await setUp({}, required);
    try {
      h.model.push({ text: 'Hello.' });
      await h.say('my tickets');
      if (required) assert.match(systemOf(h, 0), /call suggest_connect with server jira/);
      else assert.doesNotMatch(systemOf(h, 0), /Connect Jira/);
      assert.deepEqual(remote.requests, [], 'never reached without a token');
    } finally {
      await done();
    }
  }
});

/** The connect_needed events a run sent. */
const connectSent = (events: Awaited<ReturnType<Harness['say']>>) =>
  events.filter((e) => e.type === 'CUSTOM' && (e as unknown as { name: string }).name === 'connect_needed').map((e) => (e as unknown as { value: { questionId: string; needed: unknown } }).value);
const lastQuestion = (h: Harness) => h.store.read(h.conversation()).messages.filter((m) => m.role === 'user').at(-1)!;

test('a refused token during the turn stores and sends a broken entry', async () => {
  const options: FakeRemoteOptions = { refuse: { status: 401, tool: 'search_docs' } };
  const { provider, h, done } = await setUp(options, false);
  try {
    options.token = await signIn(h, provider);
    h.model.push({ toolCalls: [{ name: 'jira__search_docs', arguments: '{"query":"vpn"}' }] }, { text: 'Sign in to Jira again.' });
    const events = await capturing(() => h.say('find vpn docs'));
    const question = lastQuestion(h);
    assert.ok(question.role === 'user');
    assert.deepEqual(question.connectNeeded, [{ server: 'jira', reason: 'broken' }]);
    assert.deepEqual(connectSent(events), [{ questionId: question.id, needed: [{ server: 'jira', reason: 'broken' }] }]);
  } finally {
    await done();
  }
});

test('a refusal before an approval still yields a button', async () => {
  const options: FakeRemoteOptions = { refuse: { status: 401, tool: 'search_docs' } };
  const { provider, h, done } = await setUp(options, false);
  try {
    options.token = await signIn(h, provider);
    h.model.push({ toolCalls: [{ id: 'call_a', name: 'jira__search_docs', arguments: '{"query":"vpn"}' }, { id: 'call_b', name: 'cancel_job', arguments: '{"job_id":"7"}' }] });
    const first = await capturing(() => h.say('find vpn docs and cancel job 7'));
    const [card] = interrupts(first);
    assert.ok(card, 'the turn waits on a card');
    assert.equal(connectSent(first).length, 1);
    h.model.push({ text: 'Job 7 is cancelled. Sign in to Jira again for the docs.' });
    const second = await capturing(() => h.answer([{ interruptId: card.id, approve: true }]));
    const question = lastQuestion(h);
    assert.ok(question.role === 'user');
    assert.deepEqual(question.connectNeeded, [{ server: 'jira', reason: 'broken' }], 'kept across the runs of the turn');
    assert.deepEqual(connectSent(second), [{ questionId: question.id, needed: [{ server: 'jira', reason: 'broken' }] }]);
  } finally {
    await done();
  }
});

test('a server connected at the start that breaks after the turn called it gets a broken entry', async () => {
  const options: FakeRemoteOptions = {};
  let h!: Harness;
  const set = await setUp(options, false, {}, {
    // The sign-in is refused elsewhere once the call is made, as by another conversation.
    checkpoint: (point) => {
      if (point === 'calls-saved') h.connections.reject('jira', held(h)!, Date.now());
    },
  });
  h = set.h;
  try {
    options.token = await signIn(h, set.provider);
    h.model.push({ toolCalls: [{ name: 'jira__search_docs', arguments: '{"query":"vpn"}' }] }, { text: 'Here are the docs.' });
    const events = await h.say('find vpn docs');
    assert.ok(rejected(h));
    const question = lastQuestion(h);
    assert.ok(question.role === 'user');
    assert.deepEqual(question.connectNeeded, [{ server: 'jira', reason: 'broken' }]);
    assert.deepEqual(connectSent(events), [{ questionId: question.id, needed: [{ server: 'jira', reason: 'broken' }] }]);
  } finally {
    await set.done();
  }
});

test('a turn split by a card gets a broken entry when its first run called the server and the second ends with it broken', async () => {
  const options: FakeRemoteOptions = {};
  const { provider, h, done } = await setUp(options, false);
  try {
    options.token = await signIn(h, provider);
    h.model.push({ toolCalls: [{ id: 'call_a', name: 'jira__search_docs', arguments: '{"query":"vpn"}' }, { id: 'call_b', name: 'cancel_job', arguments: '{"job_id":"7"}' }] });
    const first = await h.say('find vpn docs and cancel job 7');
    const [card] = interrupts(first);
    assert.ok(card, 'the turn waits on a card');
    assert.deepEqual(connectSent(first), [], 'nothing broken yet');
    // Refused elsewhere while the card waited.
    h.connections.reject('jira', held(h)!, Date.now());
    h.model.push({ text: 'Job 7 is cancelled.' });
    const second = await capturing(() => h.answer([{ interruptId: card.id, approve: true }]));
    const question = lastQuestion(h);
    assert.ok(question.role === 'user');
    assert.deepEqual(question.connectNeeded, [{ server: 'jira', reason: 'broken' }]);
    assert.deepEqual(connectSent(second), [{ questionId: question.id, needed: [{ server: 'jira', reason: 'broken' }] }]);
  } finally {
    await done();
  }
});
