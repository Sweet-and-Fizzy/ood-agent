import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Connections, startServerFor } from '../server/connect.js';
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
