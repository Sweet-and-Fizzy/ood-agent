import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { EventType, type BaseEvent } from '@ag-ui/core';
import { verifyEvents } from '@ag-ui/client';
import { from, lastValueFrom, toArray } from 'rxjs';
import { CSP, createApp } from '../server/http/app.js';
import { randomId } from '../server/store/files.js';
import { harness, type Harness } from './helpers/harness.js';

const BASE = '/pun/sys/ood-agent';

async function serve(h: Harness, heartbeatMs?: number): Promise<{ url: string; origin: string; server: Server }> {
  const app = createApp({
    base: BASE,
    publicDir: '/nonexistent',
    state: { enabled: true, settings: h.settings, store: h.store, runner: h.runner, probe: h.startChild, preferences: h.preferences },
    ...(heartbeatMs ? { heartbeatMs } : {}),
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

test('the user can choose to see every change, from this site only', async () => {
  const h = await harness({ approvals: { judge: true, judge_tools: ['cancel_job'] } });
  const { url, origin, server } = await serve(h);
  const config = (await (await fetch(`${url}/api/config`)).json()) as { automaticApprovals: boolean };
  assert.equal(config.automaticApprovals, true);
  const put = (body: unknown, from = origin) => fetch(`${url}/api/preferences`, { method: 'PUT', headers: { origin: from, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.deepEqual(await (await fetch(`${url}/api/preferences`)).json(), { askEveryTime: false });
  assert.equal((await put({ askEveryTime: true }, 'https://evil.example')).status, 403);
  assert.equal((await put({ askEveryTime: 'yes' })).status, 400);
  const saved = await put({ askEveryTime: true });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { askEveryTime: true });
  assert.deepEqual(h.preferences.read(), { askEveryTime: true });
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

test('while a run is active a second run and a delete get 409, and cancel stops it', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const thread = h.conversation();
  h.model.push({ text: 'slow', hang: true });
  const running = runStream(url, origin, thread, message('one'));
  while (h.model.received.length === 0) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await runStream(url, origin, thread, message('two'))).status, 409);
  assert.equal((await fetch(`${url}/api/threads/${thread}`, { method: 'DELETE', headers: { origin } })).status, 409);
  const view = (await (await fetch(`${url}/api/threads/${thread}`)).json()) as { answering: boolean };
  assert.equal(view.answering, true);

  const active = createdRun(server, thread);
  assert.equal((await post(`${url}/api/threads/${thread}/runs/not-this-one/cancel`, origin, {})).status, 404);
  assert.equal((await post(`${url}/api/threads/${thread}/runs/${active}/cancel`, origin, {})).status, 202);
  const ended = await running;
  assert.equal((ended.events.at(-1) as unknown as { outcome: { type: string } }).outcome.type, 'cancelled');
  assert.equal((await fetch(`${url}/api/threads/${thread}`, { method: 'DELETE', headers: { origin } })).status, 204);
  assert.equal((await fetch(`${url}/api/threads/${thread}`)).status, 404);
  server.close();
  await h.close();
});

function createdRun(server: Server, thread: string): string {
  const app = server.listeners('request')[0] as ReturnType<typeof createApp>;
  return app.activeRuns.get(thread)!.runId;
}

test('closing the connection aborts the model request', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const thread = h.conversation();
  h.model.push({ text: 'slow', hang: true });
  const stop = new AbortController();
  const response = await post(`${url}/api/threads/${thread}/runs`, origin, { threadId: thread, runId: randomId(), ...message('go') }, {}, stop.signal);
  assert.equal(response.status, 200);
  while (h.model.received.length === 0) await new Promise((r) => setTimeout(r, 10));
  stop.abort();
  for (let i = 0; i < 100 && !h.model.received[0]?.aborted; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.model.received[0]?.aborted, true);
  server.close();
  await h.close();
});

test('a silent model does not leave the stream silent', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h, 50);
  h.model.push({ text: 'late', delayMs: 300 });
  const { raw } = await runStream(url, origin, h.conversation(), message('go'));
  assert.match(raw, /^: keepalive$/m);
  server.close();
  await h.close();
});
