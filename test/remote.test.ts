import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { Connections, ScopeMissing, TokenRefused, startServerFor } from '../server/connect.js';
import { interpret } from '../server/settings.js';
import { ToolChild } from '../server/tools/child.js';
import { fakeRemote } from './helpers/fake-remote.js';

test('a server at a url is reached over Streamable HTTP: its tools are listed and read, and closing ends its session', async () => {
  const remote = await fakeRemote();
  try {
    const child = await ToolChild.connect(remote.url, 10_000);
    const tools = await child.listTools(10_000);
    assert.deepEqual(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint]), [['search_docs', true]]);
    const result = await child.read('search_docs', { query: 'globus transfers' }, 10_000);
    assert.deepEqual([result.isError, result.text], [false, 'docs about globus transfers']);
    assert.deepEqual(remote.queries, ['globus transfers']);
    child.close();
    for (let i = 0; i < 50 && remote.ended === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(remote.ended, 1, 'the session is ended at the server');
  } finally {
    await remote.close();
  }
});

test('a server at a url that redirects is not followed, and one that answers without end is cut off', async () => {
  const remote = await fakeRemote();
  try {
    await assert.rejects(ToolChild.connect(`${remote.origin}/redirect`, 5_000), /redirect to \/mcp, which is not followed/);
    for (const path of ['/endless', '/endless-events']) {
      const started = Date.now();
      await assert.rejects(ToolChild.connect(`${remote.origin}${path}`, 20_000), path);
      assert.ok(Date.now() - started < 10_000, `${path}: cut off by the size cap, not left to the timeout`);
    }
  } finally {
    await remote.close();
  }
});

test('startServerFor reaches a server at a url', async () => {
  const remote = await fakeRemote();
  try {
    const loaded = interpret({
      enabled: true,
      model: { base_url: 'https://m', name: 'm' },
      servers: { docs: { url: remote.url, local_http: true, display: 'Docs' } },
    });
    if (!loaded.ok) throw new Error(loaded.reason);
    const child = await startServerFor(loaded.settings, new Connections(), 10_000, () => Promise.reject(new Error('no')))('docs');
    try {
      assert.equal((await child.read('search_docs', { query: 'quota' }, 10_000)).text, 'docs about quota');
    } finally {
      child.close();
    }
  } finally {
    await remote.close();
  }
});

test('a server at a url that ends its event stream at once is not called back again and again', async () => {
  const remote = await fakeRemote({ endGets: true });
  try {
    const child = await ToolChild.connect(remote.url, 10_000);
    await new Promise((r) => setTimeout(r, 1000));
    assert.ok(remote.gets <= 2, `${remote.gets} GET streams`);
    child.close();
    const after = remote.gets;
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(remote.gets, after, 'none after closing');
  } finally {
    await remote.close();
  }
});

test('a server at a url that never answers the end of its session is let go after a few seconds', async () => {
  const remote = await fakeRemote({ holdDeletes: true });
  try {
    const child = await ToolChild.connect(remote.url, 10_000);
    child.close();
    for (let i = 0; i < 80 && remote.abandoned === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([remote.ended, remote.abandoned], [1, 1], 'the DELETE was sent, then given up on');
  } finally {
    await remote.close();
  }
});

test('killing a server at a url during a read ends the read at once and leaves no session open on our side', async () => {
  const remote = await fakeRemote();
  try {
    const child = await ToolChild.connect(remote.url, 10_000);
    const reading = child.read('search_docs', { query: 'slow' }, 10_000);
    child.kill();
    await assert.rejects(reading);
    await assert.rejects(child.read('search_docs', { query: 'after' }, 1_000), 'a killed child takes no more calls');
  } finally {
    await remote.close();
  }
});

test('a server at a url that fails with a long answer has its error cut short and kept to one line', async () => {
  const remote = await fakeRemote();
  try {
    const error = await ToolChild.connect(`${remote.origin}/failing`, 5_000).then(() => undefined, (e: unknown) => e as Error);
    assert.ok(error, 'refused');
    assert.ok(error.message.length <= 501, `${error.message.length} characters`);
    assert.doesNotMatch(error.message, /\n/);
  } finally {
    await remote.close();
  }
});

/** Runs `work` with standard error captured, and gives back what was written to it. */
async function capturingStderr<T>(work: () => Promise<T>): Promise<{ result: T | undefined; error: unknown; written: string }> {
  const original = process.stderr.write.bind(process.stderr);
  let written = '';
  process.stderr.write = ((chunk: string | Uint8Array) => {
    written += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await work(), error: undefined, written };
  } catch (error) {
    return { result: undefined, error, written };
  } finally {
    process.stderr.write = original;
  }
}

test('bearer header on every request', async () => {
  const remote = await fakeRemote({ token: 't0k3n' });
  try {
    const child = await ToolChild.connect(remote.url, 5_000, 't0k3n', 'Jira');
    assert.deepEqual((await child.listTools(5_000)).map((tool) => tool.name), ['search_docs']);
    child.close();
    for (let i = 0; i < 50 && remote.ended === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(remote.ended, 1, 'the closing DELETE was sent');
    const methods = new Set(remote.requests.map((request) => request.method));
    assert.ok(methods.has('POST') && methods.has('GET') && methods.has('DELETE'), [...methods].join(' '));
    for (const request of remote.requests) assert.equal(request.headers.authorization, 'Bearer t0k3n', `${request.method} ${request.path}`);
  } finally {
    await remote.close();
  }
  const open = await fakeRemote();
  try {
    const child = await ToolChild.connect(open.url, 5_000);
    await child.listTools(5_000);
    child.close();
    for (let i = 0; i < 50 && open.ended === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(open.requests.length > 0);
    for (const request of open.requests) assert.equal(request.headers.authorization, undefined, `${request.method} without a token`);
  } finally {
    await open.close();
  }
});

test('no token after a redirect', async () => {
  const elsewhere = await fakeRemote();
  const remote = await fakeRemote({ redirectTo: elsewhere.url });
  try {
    await assert.rejects(ToolChild.connect(`${remote.origin}/redirect`, 5_000, 't0k3n', 'Jira'), /answered with a redirect to .*, which is not followed/);
    assert.deepEqual(elsewhere.requests, [], 'the other server was never reached');
  } finally {
    await remote.close();
    await elsewhere.close();
  }
});

test('401 is TokenRefused, through the version probe', async () => {
  const remote = await fakeRemote({ token: 'the-right-one' });
  try {
    const error = await ToolChild.connect(remote.url, 5_000, 't0k3n-wrong', 'Jira').then(() => undefined, (e: unknown) => e);
    assert.ok(error instanceof TokenRefused, String(error));
    assert.equal(error.secret, 't0k3n-wrong');
    assert.equal(error.message, 'Jira refused your sign-in. Use Connect Jira to sign in again.');
    assert.doesNotMatch(String(error), /t0k3n-wrong/);
    assert.doesNotMatch(JSON.stringify(error), /t0k3n-wrong/);
  } finally {
    await remote.close();
  }
  const onCall = await fakeRemote({ showToken: true, refuse: { status: 401, tool: 'show_token' } });
  try {
    const child = await ToolChild.connect(onCall.url, 5_000, 't0k3n', 'Jira');
    try {
      const error = await child.read('show_token', {}, 5_000).then(() => undefined, (e: unknown) => e);
      assert.ok(error instanceof TokenRefused, String(error));
      assert.equal(error.secret, 't0k3n');
      assert.doesNotMatch(`${error.message} ${String(error)}`, /t0k3n/);
    } finally {
      child.close();
    }
  } finally {
    await onCall.close();
  }
});

test('insufficient scope is ScopeMissing for that call only', async () => {
  const remote = await fakeRemote({ showToken: true, refuse: { status: 403, tool: 'show_token', scope: 'read:account' } });
  try {
    const child = await ToolChild.connect(remote.url, 5_000, 't0k3n', 'Jira');
    try {
      const error = await child.read('show_token', {}, 5_000).then(() => undefined, (e: unknown) => e);
      assert.ok(error instanceof ScopeMissing, String(error));
      assert.equal(error.scope, 'read:account');
      assert.equal(error.message, "Jira needs a permission the site hasn't set up (read:account). Ask your site's support to add it.");
      assert.equal((await child.read('search_docs', { query: 'quota' }, 5_000)).text, 'docs about quota', 'the other tool still answers');
    } finally {
      child.close();
    }
  } finally {
    await remote.close();
  }
  // At connect, the SDK's version-finding request wraps what fails it; the refusal is still passed on as itself.
  // A scope that echoes the token is scrubbed too.
  const atConnect = await fakeRemote({ refuse: { status: 403, scope: 'read:me t0k3n' } });
  try {
    const error = await ToolChild.connect(atConnect.url, 5_000, 't0k3n', 'Jira').then(() => undefined, (e: unknown) => e);
    assert.ok(error instanceof ScopeMissing, String(error));
    assert.equal(error.scope, 'read:me [token]');
    assert.doesNotMatch(error.message, /t0k3n/);
  } finally {
    await atConnect.close();
  }
});

test('a tokenless server\'s insufficient-scope 403 is not ScopeMissing', async () => {
  const remote = await fakeRemote({ refuse: { status: 403, scope: 'read:me' } });
  try {
    const error = await ToolChild.connect(remote.url, 5_000).then(() => undefined, (e: unknown) => e);
    assert.ok(error instanceof Error, 'refused');
    assert.ok(!(error instanceof ScopeMissing), String(error));
  } finally {
    await remote.close();
  }
});

test('401 carries the provider\'s error, scrubbed and capped', async () => {
  const remote = await fakeRemote({ refuse: { status: 401, description: `bad t0k3n ${'x'.repeat(400)}` } });
  try {
    const error = await ToolChild.connect(remote.url, 5_000, 't0k3n', 'Jira').then(() => undefined, (e: unknown) => e);
    assert.ok(error instanceof TokenRefused, String(error));
    assert.ok(error.detail?.startsWith('invalid_token: bad [token] xxx'), error.detail);
    assert.equal(error.detail!.length, 200);
    assert.doesNotMatch(error.message, /invalid_token|bad/);
  } finally {
    await remote.close();
  }
  const bare = await fakeRemote({ token: 'right' });
  try {
    const error = await ToolChild.connect(bare.url, 5_000, 'wrong', 'Jira').then(() => undefined, (e: unknown) => e);
    assert.ok(error instanceof TokenRefused);
    assert.equal(error.detail, 'invalid_token');
  } finally {
    await bare.close();
  }
});

test('answers and errors are scrubbed', async () => {
  const remote = await fakeRemote({ showToken: true, refuse: { status: 500, tool: 'search_docs' } });
  try {
    const child = await ToolChild.connect(remote.url, 5_000, 't0k3n-secret', 'Jira');
    try {
      const result = await child.read('show_token', {}, 5_000);
      assert.equal(result.text, 'you sent Bearer [token]');
      assert.deepEqual(result.structured, { sent: 'Bearer [token]' });
      const { error, written } = await capturingStderr(() => child.read('search_docs', { query: 'quota' }, 5_000));
      assert.ok(error instanceof Error, 'refused');
      assert.match(error.message, /refused: .*Bearer \[token\]/, 'the server\'s answer is still reported, scrubbed');
      assert.doesNotMatch(`${error.message} ${String(error)}`, /t0k3n-secret/);
      assert.doesNotMatch(inspect(error, { depth: null, showHidden: true }), /t0k3n-secret/, 'nothing of the answer is kept in the error');
      assert.match(written, /ood-agent: tool server at 127\.0\.0\.1:\d+: .*Bearer \[token\]/, 'onerror logged it, scrubbed');
      assert.doesNotMatch(written, /t0k3n-secret/);
    } finally {
      child.close();
    }
  } finally {
    await remote.close();
  }
  for (const refuse of [{ status: 500 as const }, { status: 403 as const, plain: true }]) {
    const failing = await fakeRemote({ refuse });
    try {
      const { error, written } = await capturingStderr(() => ToolChild.connect(failing.url, 5_000, 't0k3n-secret', 'Jira'));
      assert.ok(error instanceof Error, `${refuse.status}: refused at connect`);
      // The line the run logs for a server that could not start.
      assert.doesNotMatch(`ood-agent: tool server jira could not start (${error.message}) ${String(error)}`, /t0k3n-secret/);
      assert.doesNotMatch(inspect(error, { depth: null, showHidden: true }), /t0k3n-secret/, `${refuse.status}: nothing of the answer is kept in the error`);
      assert.doesNotMatch(written, /t0k3n-secret/);
    } finally {
      await failing.close();
    }
  }
});

test('instructions are read and scrubbed', async () => {
  const remote = await fakeRemote({ token: 't0k3n-secret', instructions: 'Fetch the cloudId once. Your key is t0k3n-secret.' });
  try {
    const child = await ToolChild.connect(remote.url, 5_000, 't0k3n-secret', 'Jira');
    try {
      assert.equal(child.instructions(), 'Fetch the cloudId once. Your key is [token].');
    } finally {
      child.close();
    }
  } finally {
    await remote.close();
  }
  const silent = await fakeRemote();
  try {
    const child = await ToolChild.connect(silent.url, 5_000);
    try {
      assert.equal(child.instructions(), undefined);
    } finally {
      child.close();
    }
  } finally {
    await silent.close();
  }
});
