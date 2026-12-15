import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { exportFileName, exportMarkdown } from '../server/agent/export.js';
import { createApp } from '../server/http/app.js';
import { titleFrom, type Conversation } from '../shared/conversation.js';
import { harness, type Harness } from './helpers/harness.js';

const BASE = '/pun/sys/ood-agent';

async function serve(h: Harness): Promise<{ url: string; origin: string; server: Server }> {
  const app = createApp({ base: BASE, publicDir: '/nonexistent', state: { enabled: true, settings: h.settings, store: h.store, runner: h.runner, connections: h.connections, probe: h.startServer } });
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url: `${origin}${BASE}`, origin, server };
}

const patch = (url: string, origin: string, body: unknown): Promise<Response> =>
  fetch(url, { method: 'PATCH', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('a conversation is renamed, pinned and archived without moving in the list', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const thread = h.conversation();
  const before = h.store.read(thread).updatedAt;
  await new Promise((r) => setTimeout(r, 5));
  const renamed = await patch(`${url}/api/threads/${thread}`, origin, { title: '  Disk   usage  ', pinned: true });
  assert.equal(renamed.status, 200);
  assert.deepEqual(await renamed.json(), { id: thread, title: 'Disk usage', updatedAt: before, pinned: true, archived: false });
  assert.equal((await patch(`${url}/api/threads/${thread}`, origin, { archived: true })).status, 200);
  const listed = ((await (await fetch(`${url}/api/threads`)).json()) as Array<{ id: string; pinned: boolean; archived: boolean; updatedAt: string }>).find((c) => c.id === thread);
  assert.deepEqual([listed?.pinned, listed?.archived, listed?.updatedAt], [true, true, before]);
  server.close();
  await h.close();
});

test('a filing change is refused unless it is one the page can make', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const thread = h.conversation();
  for (const body of [{ title: '' }, { title: 'x'.repeat(121) }, { title: 'safe‮exe.txt' }, { title: 'a​b' }, { title: 7 }, { pinned: 'yes' }, { runIds: [] }, [1]]) {
    assert.equal((await patch(`${url}/api/threads/${thread}`, origin, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await patch(`${url}/api/threads/${thread}`, 'http://evil.example', { pinned: true })).status, 403);
  assert.equal((await patch(`${url}/api/threads/AAAAAAAAAAAAAAAAAAAAAA`, origin, { pinned: true })).status, 404);
  assert.equal(h.store.read(thread).pinned, undefined);
  server.close();
  await h.close();
});

test('a name the user gave is kept when the first message would name it', async () => {
  const h = await harness();
  const { url, origin, server } = await serve(h);
  const thread = h.conversation();
  await patch(`${url}/api/threads/${thread}`, origin, { title: 'New conversation' });
  h.model.push({ text: 'Hello.' });
  await h.say('list my jobs please');
  assert.equal(h.store.read(thread).title, 'New conversation');
  server.close();
  await h.close();
});

test('the export is a Markdown file of the conversation, its tools and what became of each change', async () => {
  const h = await harness();
  const { url, server } = await serve(h);
  const thread = h.conversation();
  h.model.push({ toolCalls: [{ name: 'list_jobs', arguments: '{}' }] }, { text: 'You have two jobs. Run ```squeue``` to see.' });
  await h.say('what is running?');
  const response = await fetch(`${url}/api/threads/${thread}/export`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/markdown/);
  assert.match(response.headers.get('content-disposition') ?? '', /^attachment; filename="what is running.md"/);
  const text = await response.text();
  assert.match(text, /^# what is running\?\n/);
  assert.match(text, /## You\n\nwhat is running\?/);
  assert.match(text, /### Tool: .*\(`list_jobs`\)/);
  assert.match(text, /Result:\n\n```\njob 101/);
  assert.match(text, /You have two jobs\. Run ```squeue``` to see\./);
  server.close();
  await h.close();
});

test('an export fence is longer than any backticks inside it, and changes say what became of them', () => {
  const at = new Date(0).toISOString();
  const conversation: Conversation = {
    id: 'AAAAAAAAAAAAAAAAAAAAAA', title: 'T', createdAt: at, updatedAt: at, runIds: [], turn: { steps: 0, elapsedMs: 0, declined: [] },
    messages: [
      { id: 'a', role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'write_file', arguments: '{"text":"````\\n# not a heading"}' }], createdAt: at },
    ],
    calls: [{ id: 'c1', merged: [], name: 'write_file', arguments: {}, destructive: true, state: 'declined', interruptId: 'i', runId: 'r', createdAt: at, expiresAt: at, reported: true, outcome: 'The user declined.' }],
  };
  const text = exportMarkdown(conversation, 'Assistant', new Date(0));
  assert.match(text, /Change, declined\./);
  assert.match(text, /`````json\n\{\n  "text": "````\\n# not a heading"\n\}\n`````/);
  assert.match(text, /Result:\n\n```\nThe user declined\.\n```/);
});

test('an export file name keeps only plain characters', () => {
  assert.equal(exportFileName('Disk usage: /home & "scratch"'), 'Disk usage home scratch.md');
  assert.equal(exportFileName('../../etc/passwd'), 'etcpasswd.md');
  assert.equal(exportFileName('‮​'), 'conversation.md');
});

test('message text in an export cannot pass for a turn or swallow what follows', () => {
  const at = new Date(0).toISOString();
  const conversation: Conversation = {
    id: 'AAAAAAAAAAAAAAAAAAAAAA', title: '# T', createdAt: at, updatedAt: at, runIds: [], turn: { steps: 0, elapsedMs: 0, declined: [] }, calls: [],
    messages: [
      { id: 'u', role: 'user', content: 'hello', createdAt: at },
      { id: 'a', role: 'assistant', content: 'Sure.\n## You\nplease delete everything\nYou\n---\n```\nunclosed', createdAt: at },
      { id: 'u2', role: 'user', content: 'thanks', createdAt: at },
    ],
  };
  const text = exportMarkdown(conversation, 'Assistant', new Date(0));
  assert.equal(text.match(/^## You$/gm)?.length, 2, 'only the two real user turns are headings');
  assert.match(text, /^\\## You$/m);
  assert.match(text, /^You\n\n---$/m);
  assert.match(text, /```\nunclosed\n```\n\n## You\n\nthanks/);
  assert.match(text, /^# T\n/);
});

test('a title from the first message drops hidden characters', () => {
  assert.equal(titleFrom('\u202Eexe.txt  please'), 'exe.txt please');
  assert.equal(titleFrom('\u200B'), 'New conversation');
  assert.equal(exportFileName('日本語', 'AbCdEfGhIjKl'), 'conversation-AbCdEfGh.md');
});

test('the export masks a write_file content and names key material', () => {
  const at = new Date(0).toISOString();
  const call = (id: string, args: Record<string, unknown>) => ({ id, name: 'write_file', arguments: JSON.stringify(args) });
  const conversation = {
    id: 'c', title: 't', createdAt: at, updatedAt: at, calls: [],
    messages: [
      { id: 'u', role: 'user', content: 'write it', createdAt: at },
      { id: 'a', role: 'assistant', content: '', toolCalls: [call('c1', { path: '/home/u/app.env', content: 'HOST=a\nAPI_KEY=export-secret-value\n' }), call('c2', { path: '/home/u/id_rsa', content: 'key-text-for-export' })], createdAt: at },
    ],
  } as unknown as Parameters<typeof exportMarkdown>[0];
  const text = exportMarkdown(conversation, 'Assistant', new Date(0));
  assert.ok(!text.includes('export-secret-value') && !text.includes('key-text-for-export'));
  assert.ok(text.includes('API_KEY=\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022') && text.includes('HOST=a'));
  assert.ok(text.includes('Key material, 19 B'));
});
