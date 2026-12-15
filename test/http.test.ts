import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { BaseEvent } from '@ag-ui/core';
import { verifyEvents } from '@ag-ui/client';
import { from, lastValueFrom, toArray } from 'rxjs';
import { CUT_OFF, SHUTDOWN } from '../server/agent/run.js';
import { CSP, createApp } from '../server/http/app.js';
import { GroupsUnavailable } from '../server/models/groups.js';
import { forProfile, type Settings } from '../server/settings.js';
import { randomId } from '../server/store/files.js';
import { fakeCheckCommand } from './helpers/fake-check-command.js';
import { harness, type Harness } from './helpers/harness.js';
import { fakeProvider } from './helpers/fake-oauth.js';

const BASE = '/pun/sys/ood-agent';

async function serve(h: Harness, heartbeatMs?: number, settings: Settings = h.settings): Promise<{ url: string; origin: string; server: Server }> {
  const app = createApp({
    base: BASE,
    publicDir: '/nonexistent',
    state: { enabled: true, settings, store: h.store, runner: h.runner, connections: h.connections, probe: h.startServer },
    ...(heartbeatMs ? { heartbeatMs } : {}),
    username: 'alice',
  });
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url: `${origin}${BASE}`, origin, server };
}

function post(url: string, origin: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

function events(body: string): BaseEvent[] {
  return body
    .split('\n\n')
    .filter((block) => block.startsWith('data: '))
    .map((block) => JSON.parse(block.slice('data: '.length)) as BaseEvent);
}

async function runStream(url: string, origin: string, thread: string, body: Record<string, unknown>): Promise<{ status: number; raw: string; events: BaseEvent[] }> {
  const response = await post(`${url}/api/threads/${thread}/runs`, origin, { threadId: thread, runId: randomId(), messages: [], ...body });
  const raw = await response.text();
  const list = response.status === 200 ? events(raw) : [];
  if (response.status === 200) await lastValueFrom(from(list).pipe(verifyEvents(), toArray()));
  return { status: response.status, raw, events: list };
}

function message(text: string): Record<string, unknown> {
  return { messages: [{ id: randomId(), role: 'user', content: text }] };
}

test('the page and every answer carry the CSP and nosniff, and the bare path redirects', async () => {
  const h = await harness();
  const { url, server } = await serve(h);
  const bare = await fetch(url, { redirect: 'manual' });
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get('location'), `${BASE}/`);
  const page = await fetch(`${url}/`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-security-policy'), CSP);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.doesNotMatch(await page.text(), /<script>|<style>| style=/, 'no inline script or style');
  const config = await fetch(`${url}/api/config`);
  assert.equal(config.headers.get('content-security-policy'), CSP);
  assert.equal(((await config.json()) as { toolsAvailable: boolean }).toolsAvailable, true);
  server.close();
  await h.close();
});

test('the CSP allows blob: images and nothing else new', () => {
  // PNG export draws the chart's SVG through an object URL the page made.
  assert.equal(CSP, [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "connect-src 'self'",
    "img-src 'self' blob:",
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '));
});

test('requests another site could send are refused', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const threads = `${url}/api/threads`;
  assert.equal((await post(threads, 'https://evil.example', {})).status, 403);
  assert.equal((await fetch(threads, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await post(threads, origin, {}, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await fetch(threads, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  const thread = h.conversation();
  const form = await fetch(`${url}/api/threads/${thread}/runs`, { method: 'POST', headers: { origin, 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(form.status, 415);
  const forwarded = await post(threads, 'https://ondemand.example.edu', {}, { 'x-forwarded-host': 'ondemand.example.edu' });
  assert.equal(forwarded.status, 201, 'a forwarded host behind a proxy is accepted');
  const forged = await post(threads, 'https://evil.example', {}, { 'x-forwarded-host': 'evil.example, ondemand.example.edu' });
  assert.equal(forged.status, 403, 'only the last forwarded host counts');
  const defaultPort = await post(threads, 'https://ondemand.example.edu', {}, { 'x-forwarded-host': 'ondemand.example.edu:443' });
  assert.equal(defaultPort.status, 201, 'a default port is ignored');
  assert.equal((await post(threads, origin, {}, { 'sec-fetch-site': 'same-site' })).status, 403);
  server.close();
  await h.close();
});

test('ids are not paths', async () => {
  const h = await harness();
  const { url, server } = await serve(h);
  for (const id of ['..%2F..%2Fetc', '..', 'a'.repeat(21), `${'a'.repeat(21)}.`]) {
    assert.equal((await fetch(`${url}/api/threads/${id}`)).status, 404, id);
  }
  server.close();
  await h.close();
});

test('a run streams AG-UI events; its card shows on the conversation and is answered over HTTP', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const thread = h.conversation();
  h.model.push({ toolCalls: [{ name: 'cancel_job', arguments: '{"job_id":"7"}' }] });
  const first = await runStream(url, origin, thread, message('cancel job 7'));
  assert.equal(first.status, 200);
  const finished = first.events.at(-1) as unknown as { outcome: { type: string; interrupts: { id: string }[] } };
  assert.equal(finished.outcome.type, 'interrupt');
  const view = (await (await fetch(`${url}/api/threads/${thread}`)).json()) as { approvals: { id: string }[] };
  assert.deepEqual(view.approvals.map((a) => a.id), finished.outcome.interrupts.map((i) => i.id));

  h.model.push({ text: 'Cancelled.' });
  const second = await runStream(url, origin, thread, { resume: [{ interruptId: view.approvals[0]!.id, status: 'resolved', payload: { approve: true } }] });
  assert.equal(second.status, 200);
  assert.ok(h.calls().includes('finished cancel_job'));
  const after = (await (await fetch(`${url}/api/threads/${thread}`)).json()) as { calls: { state: string }[]; approvals: unknown[] };
  assert.equal(after.calls[0]?.state, 'done');
  assert.deepEqual(after.approvals, []);
  server.close();
  await h.close();
});

test('reading a conversation ends an expired card and drops its diff lines, unless a run is active', async () => {
  let clock = Date.now();
  const h = await harness({}, () => clock);
  const { url, origin, server } = await serve(h);
  try {
    h.toolEnv.FAKE_TOOLS_FACTS = '1';
    h.toolEnv.FAKE_TOOLS_FILES = JSON.stringify({ '/home/a.txt': 'a\nb\n' });
    const thread = h.conversation();
    h.model.push({ toolCalls: [{ name: 'write_file', arguments: JSON.stringify({ path: '/home/a.txt', content: 'a\nB\n' }) }] });
    await runStream(url, origin, thread, message('edit it'));
    assert.ok((h.store.read(thread).calls[0]!.facts?.file?.diff?.lines.length ?? 0) > 0, 'the card holds diff lines');
    clock += 31 * 60_000;

    // A run holds the conversation, so a read leaves the card as it is.
    const release = await h.store.runLock(thread);
    assert.ok(release);
    await fetch(`${url}/api/threads/${thread}`);
    assert.equal(h.store.read(thread).calls[0]!.state, 'pending');
    release();

    const view = (await (await fetch(`${url}/api/threads/${thread}`)).json()) as { approvals: unknown[] };
    assert.deepEqual(view.approvals, []);
    const record = h.store.read(thread).calls[0]!;
    assert.equal(record.state, 'expired');
    assert.deepEqual([record.facts?.file?.diff?.lines, record.facts?.file?.diff?.added], [[], 1]);
    assert.ok(!JSON.stringify(record).includes('"text":"B"'));
  } finally {
    server.close();
    await h.close();
  }
});

test('while a run is active a second run and a delete get 409, and cancel stops it', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const thread = h.conversation();
  h.model.push({ text: 'slow', hang: true });
  const running = runStream(url, origin, thread, message('one'));
  while (h.model.received.length === 0) await new Promise((r) => setTimeout(r, 10));
  const second = await post(`${url}/api/threads/${thread}/runs`, origin, { threadId: thread, runId: randomId(), ...message('two') });
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { detail: 'A run is already active on this thread' }, 'the ACCESS agent\'s body');
  assert.equal((await fetch(`${url}/api/threads/${thread}`, { method: 'DELETE', headers: { origin } })).status, 409);
  const view = (await (await fetch(`${url}/api/threads/${thread}`)).json()) as { answering: boolean };
  assert.equal(view.answering, true);

  const active = createdRun(server, thread);
  const missing = await post(`${url}/api/threads/${thread}/runs/not-this-one/cancel`, origin, {});
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { detail: 'Run not found' });
  const cancelled = await post(`${url}/api/threads/${thread}/runs/${active}/cancel`, origin, {});
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { status: 'cancelled' });
  const ended = await running;
  assert.equal((ended.events.at(-1) as unknown as { outcome: { type: string } }).outcome.type, 'cancelled');
  assert.equal((await fetch(`${url}/api/threads/${thread}`, { method: 'DELETE', headers: { origin } })).status, 204);
  const gone = await fetch(`${url}/api/threads/${thread}`);
  assert.equal(gone.status, 404);
  assert.deepEqual(await gone.json(), { detail: 'Thread not found' });
  server.close();
  await h.close();
});

function createdRun(server: Server, thread: string): string {
  const app = server.listeners('request')[0] as ReturnType<typeof createApp>;
  return app.activeRuns.get(thread)!.runId;
}

test('closing the connection leaves the turn running, and its answer is saved', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const thread = h.conversation();
  h.model.push({ text: 'Finished after the page went away.', delayMs: 400 });
  const gone = new AbortController();
  const response = await post(`${url}/api/threads/${thread}/runs`, origin, { threadId: thread, runId: randomId(), ...message('go') }, {}, gone.signal);
  assert.equal(response.status, 200);
  while (h.model.received.length === 0) await new Promise((r) => setTimeout(r, 10));
  gone.abort();
  await new Promise((r) => setTimeout(r, 50));
  const during = (await (await fetch(`${url}/api/threads/${thread}`)).json()) as { answering: boolean };
  assert.equal(during.answering, true, 'still answering after the connection closed');
  assert.equal(h.model.received[0]?.aborted, false, 'the model request was not aborted');
  let after = during as { answering: boolean; messages?: Array<{ role: string; content?: string }> };
  for (let i = 0; i < 100 && after.answering; i++) {
    await new Promise((r) => setTimeout(r, 20));
    after = (await (await fetch(`${url}/api/threads/${thread}`)).json()) as typeof after;
  }
  assert.equal(after.answering, false);
  assert.equal(after.messages?.at(-1)?.content, 'Finished after the page went away.');
  server.close();
  await h.close();
});

test('Stop still ends a turn whose page has gone', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const thread = h.conversation();
  h.model.push({ text: 'slow', hang: true });
  const gone = new AbortController();
  await post(`${url}/api/threads/${thread}/runs`, origin, { threadId: thread, runId: randomId(), ...message('go') }, {}, gone.signal);
  while (h.model.received.length === 0) await new Promise((r) => setTimeout(r, 10));
  gone.abort();
  await new Promise((r) => setTimeout(r, 50));
  // The page that comes back has only the conversation to go on.
  const view = (await (await fetch(`${url}/api/threads/${thread}`)).json()) as { answering: boolean; runId?: string };
  assert.equal(view.answering, true);
  assert.equal(view.runId, createdRun(server, thread));
  assert.equal((await post(`${url}/api/threads/${thread}/runs/${view.runId}/cancel`, origin, {})).status, 200);
  for (let i = 0; i < 100 && !h.model.received[0]?.aborted; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.model.received[0]?.aborted, true);
  for (let i = 0; i < 100 && createdRunOrNull(server, thread); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(createdRunOrNull(server, thread), null);
  server.close();
  await h.close();
});

function createdRunOrNull(server: Server, thread: string): string | null {
  const app = server.listeners('request')[0] as ReturnType<typeof createApp>;
  return app.activeRuns.get(thread)?.runId ?? null;
}

test('a silent model does not leave the stream silent', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h, 50);
  h.model.push({ text: 'late', delayMs: 300 });
  const { raw } = await runStream(url, origin, h.conversation(), message('go'));
  assert.match(raw, /^: keepalive$/m);
  server.close();
  await h.close();
});

test('when the app stops, a turn keeps what it had written, marked interrupted, and one that had written nothing gets a note', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const app = server.listeners('request')[0] as ReturnType<typeof createApp>;
  const writing = h.conversation();
  const silent = h.store.create().id;
  const start = async (id: string, text: string): Promise<void> => {
    const before = h.model.received.length;
    h.model.push({ text, hang: true });
    const gone = new AbortController();
    await post(`${url}/api/threads/${id}/runs`, origin, { threadId: id, runId: randomId(), ...message('go') }, {}, gone.signal);
    while (h.model.received.length === before) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    gone.abort();
  };
  await start(writing, 'Three paragraphs so far');
  await start(silent, '');
  // A turn that said something, then went to a tool, and is stopped during it.
  const reading = h.store.create().id;
  h.model.push({ text: 'Let me check the queue.', toolCalls: [{ name: 'list_jobs', arguments: '{"delay_ms":5000}' }] });
  const before = h.model.received.length;
  const away = new AbortController();
  await post(`${url}/api/threads/${reading}/runs`, origin, { threadId: reading, runId: randomId(), ...message('go') }, {}, away.signal);
  while (h.model.received.length === before) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 200));
  away.abort();

  // What SIGTERM does in server/main.ts.
  await h.runner.cutOff(await app.stopTurns(SHUTDOWN, 800));

  const kept = h.store.read(writing).messages.at(-1)!;
  assert.equal(kept.content, 'Three paragraphs so far');
  assert.equal(kept.role === 'assistant' && kept.incomplete, 'interrupted');
  assert.ok(!h.store.read(writing).messages.some((m) => m.content === CUT_OFF), 'no second note under the kept text');
  assert.equal(h.store.read(silent).messages.at(-1)?.content, CUT_OFF);
  assert.equal(h.store.read(reading).messages.at(-1)?.content, CUT_OFF, 'a turn stopped during a tool gets the note despite its earlier text');
  assert.equal(app.activeRuns.size, 0);
  server.close();
  await h.close();
});

test('one user can have only so many turns running at once', async () => {
  const h = await harness({ limits: { turns_running: 1 } });
  const { url, origin, server } = await serve(h);
  const first = h.conversation();
  const second = h.store.create().id;
  h.model.push({ text: 'slow', hang: true });
  const gone = new AbortController();
  await post(`${url}/api/threads/${first}/runs`, origin, { threadId: first, runId: randomId(), ...message('one') }, {}, gone.signal);
  while (h.model.received.length === 0) await new Promise((r) => setTimeout(r, 10));
  gone.abort();

  const refused = await post(`${url}/api/threads/${second}/runs`, origin, { threadId: second, runId: randomId(), ...message('two') });
  assert.equal(refused.status, 429);
  assert.match(((await refused.json()) as { detail: string }).detail, /already being written/);
  assert.equal(h.store.read(second).messages.length, 0, 'the refused message was not saved');

  const app = server.listeners('request')[0] as ReturnType<typeof createApp>;
  await post(`${url}/api/threads/${first}/runs/${app.activeRuns.get(first)!.runId}/cancel`, origin, {});
  for (let i = 0; i < 100 && app.activeRuns.size > 0; i++) await new Promise((r) => setTimeout(r, 20));
  h.model.push({ text: 'Now it runs.' });
  const allowed = await runStream(url, origin, second, message('two'));
  assert.equal(allowed.status, 200);
  server.close();
  await h.close();
});

/** The harness's settings with an XDMoD server whose check is the fake check. */
function withXdmod(h: Harness): { settings: Settings; argsLog: string } {
  const { command, argsLog } = fakeCheckCommand();
  const xdmod = { command, args: ['serve'], env: [], display: 'XDMoD', connect: { sign_in: 'token' as const, url: 'https://xdmod.example.edu/', pass_as: { fd: true as const }, check: ['check-token', '--config', '/site.toml'], check_stdin: true, expect_user: true, required: false } };
  return { settings: { ...h.settings, servers: { xdmod } }, argsLog };
}

function put(url: string, origin: string | undefined, body: unknown): Promise<Response> {
  return fetch(`${url}/api/connect/xdmod`, {
    method: 'PUT',
    headers: { ...(origin ? { origin } : {}), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('each connectable server has its own route and token, and connect/xdmod reaches a sole server named otherwise', async () => {
  const h = await harness();
  const { command } = fakeCheckCommand();
  const server = (display: string) => ({ command, args: ['serve'], env: [], display, connect: { sign_in: 'token' as const, url: `https://${display.toLowerCase()}.example.edu/`, pass_as: { fd: true as const }, check: ['check-token'], check_stdin: true, expect_user: true, required: false } });
  const two = { ...h.settings, servers: { xd: server('XDMoD'), data: server('Dataverse') } };
  const { url, origin, server: app } = await serve(h, undefined, two);
  try {
    const config = (await (await fetch(`${url}/api/config`)).json()) as { connects: { name: string; display: string; connected: boolean }[] };
    assert.deepEqual(config.connects.map((c) => [c.name, c.display, c.connected]), [['xd', 'XDMoD', false], ['data', 'Dataverse', false]]);
    const put = (name: string, token: string) => fetch(`${url}/api/connect/${name}`, { method: 'PUT', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    assert.equal((await put('data', 't0k-ok')).status, 200);
    assert.equal(h.connections.get('data'), 't0k-ok');
    assert.equal(h.connections.connected('xd'), false, 'one server\'s token is not another\'s');
    assert.equal((await fetch(`${url}/api/connect/xdmod`)).status, 404, 'with two servers, connect/xdmod names no server');
    assert.equal((await fetch(`${url}/api/connect/nope`)).status, 404);
    const config2 = (await (await fetch(`${url}/api/config`)).json()) as { connect?: unknown };
    assert.equal(config2.connect, undefined, 'with two servers the old page, which can only send to connect/xdmod, offers none');
    const empty = await put('data', ' ');
    assert.match(((await empty.json()) as { error: string }).error, /Dataverse/);
  } finally {
    app.close();
    await h.close();
  }
  const h2 = await harness();
  const one = await serve(h2, undefined, { ...h2.settings, servers: { xd: server('XDMoD') } });
  try {
    const old = (await (await fetch(`${one.url}/api/connect/xdmod`)).json()) as { display: string };
    assert.equal(old.display, 'XDMoD', 'the first release\'s address reaches the one connectable server');
    const config = (await (await fetch(`${one.url}/api/config`)).json()) as { connect?: { display: string } };
    assert.equal(config.connect?.display, 'XDMoD', 'the first release\'s config field is still sent');
  } finally {
    one.server.close();
    await h2.close();
  }
});

test('the connect route checks a token, holds it, reports it, and forgets it', async () => {
  const h = await harness();
  const { settings, argsLog } = withXdmod(h);
  const { url, origin, server } = await serve(h, undefined, settings);
  const lines: string[] = [];
  const bodies: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
  const text = async (response: Response): Promise<string> => {
    const body = await response.text();
    bodies.push(body);
    return body;
  };
  try {
    const before = await fetch(`${url}/api/connect/xdmod`);
    assert.equal(before.status, 200);
    assert.deepEqual(JSON.parse(await text(before)), { available: true, connected: false, verified: false, url: 'https://xdmod.example.edu/', display: 'XDMoD', sign_in: 'token' });
    const config = JSON.parse(await text(await fetch(`${url}/api/config`))) as { connect?: unknown };
    assert.deepEqual(config.connect, { display: 'XDMoD', url: 'https://xdmod.example.edu/', connected: false });

    const empty = await put(url, origin, { token: '   ' });
    assert.equal(empty.status, 400);
    assert.ok(JSON.parse(await text(empty)).error);
    for (const token of ['t0k ok', 't0k\u0001', 'é', 'x'.repeat(4097)]) {
      const refused = await put(url, origin, { token });
      assert.equal(refused.status, 400, JSON.stringify(token).slice(0, 20));
      assert.ok(!(await text(refused)).includes(token));
    }
    assert.equal(readFileSync(argsLog, 'utf8'), '', 'malformed tokens never reach the check');

    const bad = await put(url, origin, { token: 't0k-bad' });
    assert.equal(bad.status, 400);
    assert.deepEqual(JSON.parse(await text(bad)), { error: 'XDMoD refused the token' });
    assert.equal(h.connections.connected('xdmod'), false);

    const warned = await put(url, origin, { token: 't0k-warn' });
    assert.equal(warned.status, 409);
    assert.deepEqual(JSON.parse(await text(warned)), { warning: 'this token belongs to otheruser, not the expected user' });
    assert.equal(h.connections.connected('xdmod'), false);
    const accepted = await put(url, origin, { token: 't0k-warn', accept_warning: true });
    assert.equal(accepted.status, 200);
    assert.deepEqual(JSON.parse(await text(accepted)), { connected: true, verified: false }, 'a token the check said is someone else\'s is not verified');
    assert.equal(h.connections.get('xdmod'), 't0k-warn');

    const ok = await put(url, origin, { token: '  t0k-ok\n' });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(await text(ok)), { connected: true, verified: true });
    assert.equal(h.connections.get('xdmod'), 't0k-ok', 'the token is trimmed');
    assert.match(readFileSync(argsLog, 'utf8'), /--expect-user alice\n/);
    const now = await fetch(`${url}/api/connect/xdmod`);
    assert.equal(JSON.parse(await text(now)).connected, true);
    assert.equal((JSON.parse(await text(await fetch(`${url}/api/config`))) as { connect: { connected: boolean } }).connect.connected, true);

    const gone = await fetch(`${url}/api/connect/xdmod`, { method: 'DELETE', headers: { origin } });
    assert.equal(gone.status, 204);
    assert.equal(h.connections.connected('xdmod'), false);
  } finally {
    process.stderr.write = write;
    server.close();
    await h.close();
  }
  for (const token of ['t0k-ok', 't0k-warn', 't0k-bad']) {
    assert.ok(!bodies.some((b) => b.includes(token)), `${token} is in no response`);
    assert.ok(!lines.some((l) => l.includes(token)), `${token} is in no log line`);
  }
});

test('the connect route refuses changes from other sites, and is not there without a connect server', async () => {
  const h = await harness();
  const { settings } = withXdmod(h);
  const { url, origin, server } = await serve(h, undefined, settings);
  try {
    assert.equal((await put(url, undefined, { token: 't0k-ok' })).status, 403);
    assert.equal((await put(url, 'https://evil.example', { token: 't0k-ok' })).status, 403);
    assert.equal(h.connections.connected('xdmod'), false);
    h.connections.set('xdmod', 't0k-ok', true);
    assert.equal((await fetch(`${url}/api/connect/xdmod`, { method: 'DELETE' })).status, 403);
    assert.equal(h.connections.connected('xdmod'), true);
    assert.equal((await fetch(`${url}/api/connect/xdmod`, { method: 'DELETE', headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await fetch(`${url}/api/connect/xdmod`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' })).status, 405);
  } finally {
    server.close();
  }
  const plain = await serve(h);
  try {
    assert.equal((await fetch(`${plain.url}/api/connect/xdmod`)).status, 404);
    assert.equal((await put(plain.url, plain.origin, { token: 't0k-ok' })).status, 404);
    assert.equal((await fetch(`${plain.url}/api/connect/xdmod`, { method: 'DELETE', headers: { origin: plain.origin } })).status, 404);
    assert.equal(((await (await fetch(`${plain.url}/api/config`)).json()) as { connect?: unknown }).connect, undefined);
  } finally {
    plain.server.close();
    await h.close();
  }
});

test('no piece of a token the check echoes reaches the response or the log', async () => {
  const h = await harness();
  const { settings } = withXdmod(h);
  const { url, origin, server } = await serve(h, undefined, settings);
  const lines: string[] = [];
  const bodies: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
  const tokens = ['t0k-cap.S3cr3tPartQwXyzLongEnough', 't0k-split.S3cr3tPartQwXyzLongEnough', 't0k-secret.S3cr3tPartQwXyzLongEnough'];
  try {
    for (const token of tokens) {
      const refused = await put(url, origin, { token });
      assert.equal(refused.status, 400);
      bodies.push(await refused.text());
    }
  } finally {
    process.stderr.write = write;
    server.close();
    await h.close();
  }
  assert.equal(lines.filter((l) => /xdmod token check error: .*\[token\]/.test(l)).length, 3, 'each check is logged');
  for (const token of tokens) {
    for (let i = 0; i + 4 <= token.length; i++) {
      const piece = token.slice(i, i + 4);
      assert.ok(!bodies.some((b) => b.includes(piece)), `a piece of ${token.slice(0, 9)} is in a response`);
      assert.ok(!lines.some((l) => l.includes(piece)), `a piece of ${token.slice(0, 9)} is in a log line`);
    }
  }
});

/** Waits until the fake check has been started `count` times. */
async function checksStarted(argsLog: string, count: number): Promise<void> {
  while (readFileSync(argsLog, 'utf8').split('\n').filter((line) => line && !line.startsWith('via=')).length < count) await new Promise((r) => setTimeout(r, 10));
}

test('a disconnect while a token is being checked wins, and the PUT says it was not used', async () => {
  const h = await harness();
  const { settings, argsLog } = withXdmod(h);
  const { url, origin, server } = await serve(h, undefined, settings);
  try {
    const pending = put(url, origin, { token: 't0k-slow' });
    await checksStarted(argsLog, 1);
    assert.equal((await fetch(`${url}/api/connect/xdmod`, { method: 'DELETE', headers: { origin } })).status, 204);
    const late = await pending;
    assert.equal(late.status, 409);
    const body = (await late.json()) as { error: string; connected: boolean };
    assert.equal(body.connected, false);
    assert.match(body.error, /not used/);
    assert.ok(!JSON.stringify(body).includes('t0k-slow'));
    assert.equal(h.connections.connected('xdmod'), false, 'the token checked before the disconnect is not held');
  } finally {
    server.close();
    await h.close();
  }
});

test('of two overlapping connects, the first to finish wins: one sent later that finishes first is held, and the earlier one gets 409', async () => {
  const h = await harness();
  const { settings, argsLog } = withXdmod(h);
  const { url, origin, server } = await serve(h, undefined, settings);
  try {
    const first = put(url, origin, { token: 't0k-slow-first' });
    await checksStarted(argsLog, 1);
    const second = await put(url, origin, { token: 't0k-ok' });
    assert.equal(second.status, 200);
    const late = await first;
    assert.equal(late.status, 409);
    assert.equal(((await late.json()) as { connected: boolean }).connected, true);
    assert.equal(h.connections.get('xdmod'), 't0k-ok');
  } finally {
    server.close();
    await h.close();
  }
});

test('of two overlapping connects, one sent earlier that finishes first is held, and the later one gets 409', async () => {
  const h = await harness();
  const { settings, argsLog } = withXdmod(h);
  const { url, origin, server } = await serve(h, undefined, settings);
  try {
    const first = put(url, origin, { token: 't0k-slow-first' });
    await checksStarted(argsLog, 1);
    const second = put(url, origin, { token: 't0k-slower-second' });
    await checksStarted(argsLog, 2);
    assert.equal((await first).status, 200);
    const late = await second;
    assert.equal(late.status, 409);
    const body = (await late.json()) as { error: string; connected: boolean };
    assert.equal(body.connected, true);
    assert.match(body.error, /not used/);
    assert.equal(h.connections.get('xdmod'), 't0k-slow-first');
  } finally {
    server.close();
    await h.close();
  }
});

test('the page\'s profile header picks that profile\'s settings, and anything else gives the top level', async () => {
  const h = await harness({ ui: { name: 'Research Assistant' }, profiles: { classroom: { ui: { name: 'Class Assistant' } } } });
  const app = createApp({
    base: BASE,
    publicDir: '/nonexistent',
    state: {
      enabled: true,
      settings: h.settings,
      store: h.store,
      runner: h.runner,
      connections: h.connections,
      probe: h.startServer,
      profiled: (name) => (name !== undefined && Object.hasOwn(h.settings.profiles, name)
        ? { settings: forProfile(h.settings, name), runner: h.runner, profile: name }
        : { settings: h.settings, runner: h.runner }),
    },
    username: 'alice',
  });
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${BASE}`;
  try {
    const nameWith = async (headers: Record<string, string>): Promise<string> =>
      ((await (await fetch(`${url}/api/config`, { headers })).json()) as { name: string }).name;
    assert.equal(await nameWith({ 'X-OOD-Profile': 'classroom' }), 'Class Assistant');
    assert.equal(await nameWith({}), 'Research Assistant');
    assert.equal(await nameWith({ 'X-OOD-Profile': 'nonesuch' }), 'Research Assistant');
    assert.equal(await nameWith({ 'X-OOD-Profile': '../classroom' }), 'Research Assistant');
  } finally {
    server.close();
    await h.close();
  }
});

test('a server without a check keeps a token unchecked and says so', async () => {
  const h = await harness();
  const { command } = fakeCheckCommand();
  const svc = { command, args: ['serve'], env: [], display: 'Service', connect: { sign_in: 'token' as const, url: 'https://svc.example.edu/', pass_as: { env: 'SVC_TOKEN' }, check_stdin: false, expect_user: true, required: false } };
  const { url, origin, server } = await serve(h, undefined, { ...h.settings, servers: { svc } });
  try {
    const put = await fetch(`${url}/api/connect/svc`, { method: 'PUT', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ token: 'anything' }) });
    assert.deepEqual(await put.json(), { connected: true, verified: false });
    assert.equal(h.connections.get('svc'), 'anything');
    assert.equal(h.connections.verified('svc'), false);
    const config = (await (await fetch(`${url}/api/config`)).json()) as { connects: { connected: boolean; verified: boolean }[] };
    assert.deepEqual(config.connects.map((c) => [c.connected, c.verified]), [[true, false]]);
  } finally {
    server.close();
    await h.close();
  }
});

test('connect/xdmod and the old config field are only for a site with one connectable server, and not in a profile that leaves it out', async () => {
  const h = await harness();
  const { command } = fakeCheckCommand();
  const xd = { command, args: ['serve'], env: [], display: 'XDMoD', connect: { sign_in: 'token' as const, url: 'https://xdmod.example.edu/', pass_as: { fd: true as const }, check: ['check-token'], check_stdin: true, expect_user: true, required: false } };
  const site: Settings = { ...h.settings, servers: { xd }, profiles: { classroom: { servers_off: ['xd'] } } };
  const app = createApp({
    base: BASE,
    publicDir: '/nonexistent',
    state: {
      enabled: true,
      settings: site,
      store: h.store,
      runner: h.runner,
      connections: h.connections,
      probe: h.startServer,
      profiled: (name) => (name === 'classroom' ? { settings: forProfile(site, name), runner: h.runner, profile: name } : { settings: site, runner: h.runner }),
    },
    username: 'alice',
  });
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${BASE}`;
  try {
    const classroom = { 'X-OOD-Profile': 'classroom' };
    assert.equal((await fetch(`${url}/api/connect/xdmod`)).status, 200);
    assert.equal((await fetch(`${url}/api/connect/xdmod`, { headers: classroom })).status, 404, 'a profile without the server has no old address for it');
    assert.equal((await fetch(`${url}/api/connect/xd`, { headers: classroom })).status, 404);
    const config = (await (await fetch(`${url}/api/config`, { headers: classroom })).json()) as { connect?: unknown; connects: unknown[] };
    assert.equal(config.connect, undefined);
    assert.deepEqual(config.connects, []);
  } finally {
    server.close();
    await h.close();
  }
});

/** A top-level visit as a browser makes it, with exactly these headers; Node's fetch would add its own Sec-Fetch ones. */
function visit(url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: () => Promise<string> }> {
  return new Promise((resolve, reject) => {
    get(url, { headers }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: async () => body }));
    }).on('error', reject);
  });
}

test('an oauth sign-in: start, the provider sends the browser back from another site with no profile, and the token is kept; disconnect revokes it', async () => {
  const provider = await fakeProvider({ idToken: true });
  const h = await harness();
  const { command } = fakeCheckCommand();
  const oauth = {
    authorize_url: `${provider.url}/authorize`, token_url: `${provider.url}/token`, revoke_url: `${provider.url}/revoke`, client_id: 'client-1',
    scopes: ['openid'], callback: 'portal' as const, redirect_uri: `https://ondemand.example.edu${BASE}/api/connect/globus/callback`, refresh: false, shared_session: false,
  };
  const globus = { command, args: [], env: [], display: 'Globus', connect: { sign_in: 'oauth' as const, oauth, pass_as: { env: 'SVC_TOKEN' }, check_stdin: false, expect_user: false, required: true } };
  const { url, origin, server } = await serve(h, undefined, { ...h.settings, servers: { globus } });
  try {
    const config = (await (await fetch(`${url}/api/config`)).json()) as { connects: { sign_in: string; callback: string }[]; connect?: unknown };
    assert.deepEqual([config.connects[0]!.sign_in, config.connects[0]!.callback], ['oauth', 'portal']);
    assert.equal(config.connect, undefined, 'the first release page cannot sign in, so it is not offered the old field');
    const refused = await fetch(`${url}/api/connect/globus/start`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' } });
    assert.equal(refused.status, 403, 'starting a sign-in is guarded like any change');
    const started = (await (await fetch(`${url}/api/connect/globus/start`, { method: 'POST', headers: { origin } })).json()) as { url: string };
    assert.ok(started.url.startsWith(`${provider.url}/authorize?`));
    assert.equal(((await (await fetch(`${url}/api/connect/globus`)).json()) as { pending: boolean }).pending, true);
    const spoofed = await visit(`${url}/api/connect/globus/signed-in?result=connected`, { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
    assert.doesNotMatch(await spoofed.text(), /is connected/, 'a link that claims success is not believed');
    const { code, state } = provider.approve(started.url);
    const browser = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    // The callback answers with a redirect to the page that says how it went, which a browser follows.
    const back = async (query: string, headers: Record<string, string> = browser) => {
      const first = await visit(`${url}/api/connect/globus/callback?${query}`, headers);
      if (first.status !== 303) return first;
      const location = String(first.headers.location);
      assert.ok(!/code|state=/.test(location), 'the page after carries neither code nor state');
      assert.equal(first.headers['referrer-policy'], 'no-referrer');
      return visit(new URL(location, origin).toString(), headers);
    };
    assert.equal((await back(`code=${code}&state=${state}`, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).status, 403, 'only a top-level visit');
    assert.equal((await back(`code=${code}&state=wrong`)).status, 400);
    const done = await back(`code=${code}&state=${state}`);
    assert.equal(done.status, 200);
    assert.equal(done.headers['referrer-policy'], 'no-referrer');
    assert.match(await done.text(), /Globus is connected as alice@example\.edu/);
    assert.equal((await back(`code=${code}&state=${state}`)).status, 400, 'a state is used once');
    const status = (await (await fetch(`${url}/api/connect/globus`)).json()) as { connected: boolean; verified: boolean; account: string; pending: boolean };
    assert.deepEqual([status.connected, status.verified, status.account, status.pending], [true, false, 'alice@example.edu', false]);
    assert.ok(h.connections.get('globus', 'auth.example.org')?.startsWith('access-'));
    assert.equal((await fetch(`${url}/api/connect/globus/start`, { method: 'POST', headers: { origin } })).status, 409, 'no second sign-in over a connection that works');
    assert.equal((await fetch(`${url}/api/connect/globus`, { method: 'DELETE', headers: { origin } })).status, 204);
    assert.equal(h.connections.connected('globus'), false);
    for (let i = 0; i < 50 && !provider.revoked.some((t) => t.startsWith('access-')); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(provider.revoked.some((t) => t.startsWith('access-')), 'disconnect revokes at the provider');
  } finally {
    server.close();
    await h.close();
    await provider.close();
  }
});

test('an oauth sign-in by pasted code, and a disconnect while it is under way drops it', async () => {
  const provider = await fakeProvider();
  const h = await harness();
  const { command } = fakeCheckCommand();
  const oauth = {
    authorize_url: `${provider.url}/authorize`, token_url: `${provider.url}/token`, client_id: 'client-1',
    scopes: ['openid'], callback: 'paste' as const, redirect_uri: `${provider.url}/auth-code`, refresh: false, shared_session: false,
  };
  const globus = { command, args: [], env: [], display: 'Globus', connect: { sign_in: 'oauth' as const, oauth, pass_as: { fd: true as const }, check_stdin: false, expect_user: false, required: false } };
  const { url, origin, server } = await serve(h, undefined, { ...h.settings, servers: { globus } });
  const put = (body: unknown) => fetch(`${url}/api/connect/globus`, { method: 'PUT', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const start = async () => ((await (await fetch(`${url}/api/connect/globus/start`, { method: 'POST', headers: { origin } })).json()) as { url: string }).url;
  try {
    const first = provider.approve(await start());
    await fetch(`${url}/api/connect/globus`, { method: 'DELETE', headers: { origin } });
    assert.equal((await put(first)).status, 400, 'a disconnect drops the sign-in under way');
    // A connect in another window after this sign-in began wins over it, even when the code comes back later.
    const overtaken = provider.approve(await start());
    h.connections.setCredentialIf('globus', { tokens: { main: { secret: 'other-window' } }, verified: false }, h.connections.generation('globus'));
    const late = await put(overtaken);
    assert.equal(late.status, 409);
    assert.match(((await late.json()) as { error: string }).error, /during this sign-in/);
    assert.equal(h.connections.get('globus', 'main'), 'other-window');
    await fetch(`${url}/api/connect/globus`, { method: 'DELETE', headers: { origin } });
    const second = provider.approve(await start());
    assert.equal((await put({ code: 'two words', state: second.state })).status, 422, 'a code that is not one');
    let release = (): void => {};
    provider.hold = new Promise((resolve) => { release = resolve; });
    const status = async () => (await (await fetch(`${url}/api/connect/globus`, { headers: { origin } })).json()) as { connected: boolean; pending: boolean };
    // The provider's whole address pasted by mistake: the code is taken out of it.
    const answering = put({ code: `${provider.url}/auth-code?state=${second.state}&code=${second.code}`, state: second.state });
    for (let i = 0; i < 100 && provider.requests.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    const during = await status();
    assert.deepEqual([during.connected, during.pending], [false, true], 'a sign-in whose code is being traded is still pending');
    release();
    const answer = await answering;
    assert.equal(answer.status, 200);
    assert.deepEqual([(await status()).connected, (await status()).pending], [true, false]);
    assert.equal(h.connections.connected('globus'), true);
    const stray = await visit(`${url}/api/connect/globus/callback?code=x&state=y`);
    assert.deepEqual([stray.status, String(stray.headers.location).endsWith('/signed-in?result=expired')], [303, true], 'a paste sign-in has no callback to come back to, and the code is not kept in the address');
  } finally {
    server.close();
    await h.close();
    await provider.close();
  }
});

const JIRA_URL = 'http://127.0.0.1:9/mcp';

test('a sign-in whose code is a long signed token, as Atlassian sends, comes back connected by callback and by paste', async () => {
  const provider = await fakeProvider({ codeLength: 2199 });
  const h = await harness();
  const { command } = fakeCheckCommand();
  const base = { authorize_url: `${provider.url}/authorize`, token_url: `${provider.url}/token`, client_id: 'client-1', scopes: ['openid'], refresh: false, shared_session: false };
  const server = (oauth: typeof base & { callback: 'portal' | 'paste'; redirect_uri: string }) => ({ command, args: [], env: [], display: 'Globus', connect: { sign_in: 'oauth' as const, oauth, pass_as: { fd: true as const }, check_stdin: false, expect_user: false, required: false } });
  const portal = server({ ...base, callback: 'portal', redirect_uri: `https://ondemand.example.edu${BASE}/api/connect/globus/callback` });
  const pasted = server({ ...base, callback: 'paste', redirect_uri: `${provider.url}/auth-code` });
  const { url, origin, server: http } = await serve(h, undefined, { ...h.settings, servers: { globus: portal, other: pasted } });
  const start = async (name: string) => ((await (await fetch(`${url}/api/connect/${name}/start`, { method: 'POST', headers: { origin } })).json()) as { url: string }).url;
  try {
    const { code, state } = provider.approve(await start('globus'));
    assert.equal(code.length, 2199);
    const browser = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    const first = await visit(`${url}/api/connect/globus/callback?code=${code}&state=${state}`, browser);
    assert.ok(String(first.headers.location).endsWith('/signed-in?result=connected'));
    assert.equal(h.connections.connected('globus'), true);
    const second = provider.approve(await start('other'));
    const put = await fetch(`${url}/api/connect/other`, { method: 'PUT', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(second) });
    assert.equal(put.status, 200);
    assert.equal(h.connections.connected('other'), true);
  } finally {
    http.close();
    await h.close();
    await provider.close();
  }
});

test('a code over 4,096 characters, or none, that comes back to the portal fails the sign-in and is logged by its length only', async () => {
  const provider = await fakeProvider({ codeLength: 4097 });
  const h = await harness();
  const { command } = fakeCheckCommand();
  const oauth = {
    authorize_url: `${provider.url}/authorize`, token_url: `${provider.url}/token`, client_id: 'client-1', scopes: ['openid'],
    callback: 'portal' as const, redirect_uri: `https://ondemand.example.edu${BASE}/api/connect/globus/callback`, refresh: false, shared_session: false,
  };
  const globus = { command, args: [], env: [], display: 'Globus', connect: { sign_in: 'oauth' as const, oauth, pass_as: { fd: true as const }, check_stdin: false, expect_user: false, required: false } };
  const { url, origin, server } = await serve(h, undefined, { ...h.settings, servers: { globus } });
  const start = async () => ((await (await fetch(`${url}/api/connect/globus/start`, { method: 'POST', headers: { origin } })).json()) as { url: string }).url;
  const browser = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  const lines: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    const long = provider.approve(await start());
    assert.equal(long.code.length, 4097);
    const first = await visit(`${url}/api/connect/globus/callback?code=${long.code}&state=${long.state}`, browser);
    assert.ok(String(first.headers.location).endsWith('/signed-in?result=failed'));
    const empty = provider.approve(await start());
    const second = await visit(`${url}/api/connect/globus/callback?code=&state=${empty.state}`, browser);
    assert.ok(String(second.headers.location).endsWith('/signed-in?result=failed'));
    assert.equal(h.connections.connected('globus'), false);
    assert.deepEqual(lines.filter((line) => line.includes('sign-in failed')), [
      'ood-agent: globus sign-in failed: the provider sent a code of 4097 characters, more than 4096\n',
      'ood-agent: globus sign-in failed: the provider sent no code\n',
    ]);
    assert.ok(!lines.join('').includes(long.code), 'the code itself is never logged');
  } finally {
    process.stderr.write = write;
    server.close();
    await h.close();
    await provider.close();
  }
});

/** Settings with `jira`, a server at a url that signs in with the fake provider, with or without a revoke endpoint. */
function jiraAt(providerUrl: string, revoke = true): Record<string, unknown> {
  return {
    servers: {
      jira: {
        url: JIRA_URL, local_http: true, display: 'Jira',
        connect: {
          sign_in: 'oauth', required: true,
          oauth: {
            authorize_url: `${providerUrl}/authorize`, token_url: `${providerUrl}/token`, ...(revoke ? { revoke_url: `${providerUrl}/revoke` } : {}), client_id: 'c',
            scopes: ['read:jira'], callback: 'portal', redirect_uri: `https://ondemand.example.edu${BASE}/api/connect/jira/callback`, refresh: true,
          },
        },
      },
    },
  };
}

const holdJira = (h: Harness, secret: string, refresh?: string): void => {
  h.connections.setCredentialIf('jira', { tokens: { main: { secret, expiresAt: Date.now() + 3600_000, ...(refresh === undefined ? {} : { refresh }) } }, verified: false, main: 'main' }, h.connections.generation('jira'));
};

test('connect works after a rejection', async () => {
  const provider = await fakeProvider({ resourceServer: false });
  const h = await harness(jiraAt(provider.url), undefined, { allowHttpConnect: true });
  const { url, origin, server } = await serve(h);
  const start = () => fetch(`${url}/api/connect/jira/start`, { method: 'POST', headers: { origin } });
  try {
    for (const refresh of ['refresh-held', undefined]) {
      holdJira(h, 'held', refresh);
      assert.equal((await start()).status, 409, 'not while the sign-in works');
      assert.ok(h.connections.reject('jira', 'held', Date.now()));
      const status = (await (await fetch(`${url}/api/connect/jira`)).json()) as { connected: boolean };
      assert.equal(status.connected, false, `the page reads a rejected token as not connected (refresh token: ${refresh ?? 'none'})`);
      const started = await start();
      assert.equal(started.status, 200, `not refused as already connected (refresh token: ${refresh ?? 'none'})`);
      const authorize = new URL(((await started.json()) as { url: string }).url);
      assert.equal(`${authorize.origin}${authorize.pathname}`, `${provider.url}/authorize`);
      assert.equal(authorize.searchParams.get('resource'), JIRA_URL, 'the resource is the server url');
    }
  } finally {
    server.close();
    await h.close();
    await provider.close();
  }
});

test('disconnect a url server', async () => {
  const provider = await fakeProvider({ resourceServer: false });
  try {
    // Without a revoke endpoint first, so once the second's revokes have arrived, any from the first would have too.
    for (const revoke of [false, true]) {
      const h = await harness(jiraAt(provider.url, revoke), undefined, { allowHttpConnect: true });
      const { url, origin, server } = await serve(h);
      try {
        holdJira(h, `access-${revoke}`, `refresh-${revoke}`);
        assert.equal((await fetch(`${url}/api/connect/jira`, { method: 'DELETE', headers: { origin } })).status, 204);
        assert.equal(h.connections.connected('jira'), false, 'the credential is cleared');
        if (revoke) {
          for (let i = 0; i < 100 && provider.revoked.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
          assert.deepEqual(provider.revoked, ['refresh-true', 'access-true'], 'revoked, refresh token first, only where the provider has a revoke endpoint');
        }
      } finally {
        server.close();
        await h.close();
      }
    }
  } finally {
    await provider.close();
  }
});

test('config lists projects only when there is a choice', async () => {
  const project = { base_url: 'https://{project}.ai.example.edu/v1', project_groups: 'PZS[0-9]+' };
  const plain = { name: 'm', class: 'general', window_tokens: 131072 };
  const configOf = async (groups: () => Promise<string[]>, entries: Record<string, Record<string, unknown>>, use: string[]) => {
    const h = await harness({}, undefined, { catalog: { entries, access: { rules: [{ use }] }, fakes: ['pzs0001', 'pzs0694'], groups } });
    if (h.settings.source.kind !== 'catalog') throw new Error('not a catalog');
    const app = createApp({
      base: BASE,
      publicDir: '/nonexistent',
      state: {
        enabled: true,
        settings: h.settings,
        store: h.store,
        runner: h.runner,
        connections: h.connections,
        probe: h.startServer,
        models: { pool: h.pool!, catalog: h.settings.source.catalog, groups },
      },
      username: 'alice',
    });
    const server = createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${BASE}/api/config`);
      return (await response.json()) as { projects?: string[]; model?: string; models?: Record<string, string> };
    } finally {
      server.close();
    }
  };
  const both = async () => ['PZS0694', 'PZS0001'];
  assert.deepEqual((await configOf(both, { p: { ...plain, ...project }, a: plain }, ['p', 'a'])).projects, ['pzs0001', 'pzs0694']);
  assert.equal((await configOf(async () => ['PZS0001'], { p: { ...plain, ...project }, a: plain }, ['p', 'a'])).projects, undefined, 'one project is no choice');
  assert.equal((await configOf(both, { p: { ...plain, ...project }, a: plain }, ['a', 'p'])).projects, undefined, 'the project entry second');
  const unreadable = async (): Promise<string[]> => {
    throw new GroupsUnavailable('no id');
  };
  assert.equal((await configOf(unreadable, { p: { ...plain, ...project }, a: plain }, ['p', 'a'])).projects, undefined, 'groups unavailable');
});

test('config names the model a new conversation would get first', async () => {
  const project = { base_url: 'https://{project}.ai.example.edu/v1', project_groups: 'PZS[0-9]+' };
  const plain = { name: 'm', class: 'general', window_tokens: 131072 };
  const configOf = async (groups: () => Promise<string[]>, entries: Record<string, Record<string, unknown>>, use: string[]) => {
    const h = await harness({}, undefined, { catalog: { entries, access: { rules: [{ use }] }, fakes: ['pzs0001'], groups } });
    if (h.settings.source.kind !== 'catalog') throw new Error('not a catalog');
    const app = createApp({
      base: BASE,
      publicDir: '/nonexistent',
      state: { enabled: true, settings: h.settings, store: h.store, runner: h.runner, connections: h.connections, probe: h.startServer, models: { pool: h.pool!, catalog: h.settings.source.catalog, groups } },
      username: 'alice',
    });
    const server = createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${BASE}/api/config`);
      return { body: (await response.json()) as { model?: string; models?: Record<string, string> } };
    } finally {
      server.close();
    }
  };
  const one = async () => ['PZS0001'];
  const first = await configOf(one, { a: { ...plain, display: 'Alpha' }, b: plain }, ['a', 'b']);
  assert.equal(first.body.model, 'Alpha', 'the first entry, by its display name');
  assert.deepEqual(first.body.models, { a: 'Alpha', b: 'b' }, 'the id stands in for a missing display, for the entries the user may use');
  assert.equal((await configOf(one, { p: { ...plain, ...project }, a: plain }, ['p', 'a'])).body.model, 'p', 'a {project} entry with one project');
  assert.equal((await configOf(async () => [], { p: { ...plain, ...project }, a: plain }, ['p', 'a'])).body.model, 'a', 'no project, so the next entry');
  const unreadable = async (): Promise<string[]> => {
    throw new GroupsUnavailable('no id');
  };
  const none = await configOf(unreadable, { a: plain }, ['a']);
  assert.equal(none.body.model, undefined, 'groups unavailable');
  assert.equal(none.body.models, undefined, 'no names are given when the access is not known');
});

test('config writes an unexpected error reading projects to stderr and omits projects', async () => {
  const plain = { name: 'm', class: 'general', window_tokens: 131072 };
  const project = { base_url: 'https://{project}.ai.example.edu/v1', project_groups: 'PZS[0-9]+' };
  const failing = async (): Promise<string[]> => {
    throw new Error('boom');
  };
  const h = await harness({}, undefined, { catalog: { entries: { p: { ...plain, ...project }, a: plain }, access: { rules: [{ use: ['p', 'a'] }] }, fakes: ['pzs0001'], groups: failing } });
  if (h.settings.source.kind !== 'catalog') throw new Error('not a catalog');
  const app = createApp({
    base: BASE,
    publicDir: '/nonexistent',
    state: { enabled: true, settings: h.settings, store: h.store, runner: h.runner, connections: h.connections, probe: h.startServer, models: { pool: h.pool!, catalog: h.settings.source.catalog, groups: failing } },
    username: 'alice',
  });
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const logged: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => (logged.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${BASE}/api/config`);
    assert.equal(((await response.json()) as { projects?: string[] }).projects, undefined);
  } finally {
    process.stderr.write = write;
    server.close();
  }
  assert.ok(logged.join('').includes('ood-agent: projects: boom\n'), logged.join(''));
});

test('the rating log names the entry, host and project that wrote the answer', async () => {
  const plain = { name: 'm', class: 'general', window_tokens: 131072 };
  const logOf = async (h: Harness, change: (answer: { model?: unknown }) => void): Promise<string> => {
    const { url, origin, server } = await serve(h);
    const lines: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    try {
      const id = h.conversation();
      h.model.push({ text: 'An answer.' });
      await h.say('a question');
      let answer = '';
      await h.store.change(id, (c) => {
        const last = c.messages.filter((m) => m.role === 'assistant').at(-1)!;
        change(last as { model?: unknown });
        answer = last.id;
      });
      process.stderr.write = ((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
      const rated = await fetch(`${url}/api/threads/${id}/messages/${answer}/rating`, { method: 'PUT', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ rating: 'helpful' }) });
      assert.equal(rated.status, 200);
    } finally {
      process.stderr.write = write;
      server.close();
      await h.close();
    }
    return lines.filter((l) => l.includes('rating helpful')).join('');
  };
  const catalog = () => harness({}, undefined, { catalog: { entries: { a: plain, b: plain }, access: { rules: [{ use: ['a', 'b'] }] }, groups: async () => [] } });

  assert.match(await logOf(await catalog(), (a) => (a.model = { entry: 'a', host: 'llm.example.edu', project: 'pzs0694' })), / model=a host=llm\.example\.edu project=pzs0694( |\n)/);
  assert.match(await logOf(await catalog(), (a) => (a.model = { entry: 'a', host: 'llm.example.edu' })), / model=a host=llm\.example\.edu\n/);
  assert.match(await logOf(await catalog(), (a) => delete a.model), / model=unknown\n/, 'an answer with no recorded model');
  const forged = await logOf(await catalog(), (a) => (a.model = { entry: 'a', host: 'x\nood-agent: rating helpful conversation=forged', project: 'p z\nfake' }));
  assert.match(forged, / model=a host=unknown\n$/, 'a host with a newline is not written');
  assert.equal(forged.split('\n').length, 2, 'one line, nothing forged');
  assert.match(await logOf(await catalog(), (a) => (a.model = { entry: 'not-an-entry\nx', host: 'llm.example.edu' })), / model=unknown host=llm\.example\.edu\n$/, 'an entry the catalog does not have');
  assert.match(await logOf(await harness(), () => {}), / model=[^ ]+\n/, 'a single model is named as before');
  assert.doesNotMatch(await logOf(await harness(), () => {}), /unknown|host=/);
});

test('the page is told only of the models the user may use, and of those that answered a conversation', async () => {
  const plain = { name: 'm', class: 'general', window_tokens: 131072 };
  const entries = { a: { ...plain, display: 'Alpha' }, s: { ...plain, class: 'restricted', display: 'Secure model' } };
  const access = { restricted: [{ groups: ['hipaa-*'], use: ['s'] }], rules: [{ use: ['a'] }] };
  const run = async (groups: string[]) => {
    const h = await harness({}, undefined, { catalog: { entries, access, groups: async () => groups } });
    if (h.settings.source.kind !== 'catalog') throw new Error('not a catalog');
    const app = createApp({
      base: BASE,
      publicDir: '/nonexistent',
      state: { enabled: true, settings: h.settings, store: h.store, runner: h.runner, connections: h.connections, probe: h.startServer, models: { pool: h.pool!, catalog: h.settings.source.catalog, groups: async () => groups } },
      username: 'alice',
    });
    const server = createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}${BASE}`;
    try {
      const config = (await (await fetch(`${root}/api/config`)).json()) as { models?: Record<string, string> };
      const id = h.store.create().id;
      await h.store.change(id, (c) => {
        const at = new Date().toISOString();
        c.messages.push({ id: 'u1', role: 'user', content: 'q', createdAt: at }, { id: 'm1', role: 'assistant', content: 'a', createdAt: at, model: { entry: 's', host: 'x.example.edu', moved_from: 'gone', moved_why: 'access' } as never });
      });
      const thread = (await (await fetch(`${root}/api/threads/${id}`)).json()) as { models?: Record<string, string> };
      return { config, thread };
    } finally {
      server.close();
      await h.close();
    }
  };
  const general = await run(['staff']);
  assert.deepEqual(general.config.models, { a: 'Alpha' }, 'a general user is not told of the restricted entry');
  assert.deepEqual(general.thread.models, { s: 'Secure model', gone: 'gone' }, 'the conversation names its answerer, and the id for an entry the catalog lost');
  const restricted = await run(['hipaa-x']);
  assert.deepEqual(restricted.config.models, { s: 'Secure model' });
});

test('config and the status route carry broken: true only for a sign-in that can no longer give a token', async () => {
  const h = await harness();
  const { command } = fakeCheckCommand();
  const oauth = {
    authorize_url: 'https://p.example/authorize', token_url: 'https://p.example/token', client_id: 'c',
    scopes: ['openid'], callback: 'portal' as const, redirect_uri: `https://ondemand.example.edu${BASE}/api/connect/jira/callback`, refresh: false, shared_session: false,
  };
  const jira = { command, args: [], env: [], display: 'Jira', connect: { sign_in: 'oauth' as const, oauth, pass_as: { env: 'SVC_TOKEN' }, check_stdin: false, expect_user: false, required: true } };
  const pasted = { command, args: [], env: [], display: 'XDMoD', connect: { sign_in: 'token' as const, url: 'https://xd.example.edu/', pass_as: { fd: true as const }, check: ['check-token'], check_stdin: true, expect_user: true, required: false } };
  const { url, server } = await serve(h, undefined, { ...h.settings, servers: { jira, xd: pasted } });
  try {
    type Connect = { name: string; connected: boolean; broken?: true };
    const connects = async () => ((await (await fetch(`${url}/api/config`)).json()) as { connects: Connect[] }).connects;
    const status = async (name: string) => (await (await fetch(`${url}/api/connect/${name}`)).json()) as { connected: boolean; broken?: true };
    assert.ok((await connects()).every((c) => !('broken' in c)), 'nothing held');
    assert.ok(!('broken' in (await status('jira'))));
    h.connections.setCredentialIf('jira', { tokens: { main: { secret: 'held', expiresAt: Date.now() + 3600_000 } }, verified: false, main: 'main' }, h.connections.generation('jira'));
    assert.ok((await connects()).every((c) => !('broken' in c)), 'connected');
    h.connections.reject('jira', 'held', Date.now());
    assert.deepEqual((await connects()).map((c) => [c.name, c.connected, c.broken]), [['jira', false, true], ['xd', false, undefined]]);
    assert.deepEqual(await status('jira'), { available: true, connected: false, broken: true, verified: false, display: 'Jira', sign_in: 'oauth', pending: false });
    assert.ok(!('broken' in (await status('xd'))));
  } finally {
    server.close();
    await h.close();
  }
});

test('a thread is still read when settling its expired cards fails', async () => {
  const h = await harness();
  const { url, server } = await serve(h);
  const thread = h.conversation();
  h.runner.settleExpired = async () => {
    throw new Error('the lock could not be taken');
  };
  const response = await fetch(`${url}/api/threads/${thread}`);
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { id: string }).id, thread);
  server.close();
  await h.close();
});
