import assert from 'node:assert/strict';
import { test } from 'node:test';
import { systemPrompt } from '../server/agent/prompt.js';
import { readRunInput } from '../server/agent/run.js';
import { interpret } from '../server/settings.js';

const loaded = interpret({ enabled: true, model: { base_url: 'http://127.0.0.1:9/v1', name: 'm' } });
if (!loaded.ok) throw new Error(loaded.reason);
const now = new Date('2026-11-25T17:53:00Z');

test('the prompt names the user and their home directory', () => {
  const prompt = systemPrompt(loaded.settings, true, { user: 'jesse', home: '/home/jesse', now });
  assert.match(prompt, /The user is jesse, and their home directory is \/home\/jesse\./);
});

test('with the user\'s time zone, the prompt gives the time there and asks for times in it', () => {
  const prompt = systemPrompt(loaded.settings, true, { user: 'jesse', home: '/home/jesse', now, timeZone: 'America/New_York' });
  assert.match(prompt, /The time now is 2026-11-25T17:53:00\.000Z \(UTC\)\./);
  assert.match(prompt, /The user's time zone is America\/New_York, where it is [^.]*25 November 2026[^.]*12:53\./, 'the time in New York, 5 hours behind UTC');
  assert.match(prompt, /Times from tools are already in the user's time zone, with its UTC offset: give them as they are, without converting them, and say they are America\/New_York time\./);
});

test('without a time zone, the prompt says to give times in UTC and say so', () => {
  const prompt = systemPrompt(loaded.settings, true, { user: 'jesse', home: '/home/jesse', now });
  assert.match(prompt, /The user's time zone is not known\. Times from tools carry their UTC offset; give them as they are and say which offset\./);
});

test('the prompt asks for changes through the approval, and plain answers when no tool fits', () => {
  const prompt = systemPrompt(loaded.settings, true);
  assert.match(prompt, /Call the tool directly rather than asking in text first/);
  assert.match(prompt, /If none of your tools can answer a question/);
});

test('a run keeps a real time zone from its context and drops anything else', () => {
  const base = { threadId: 't', runId: 'r1', messages: [] };
  assert.equal(readRunInput({ ...base, context: [{ description: 'user time zone', value: 'Europe/London' }] }).timeZone, 'Europe/London');
  assert.equal(readRunInput({ ...base, context: [{ description: 'user time zone', value: 'Mars/Olympus' }] }).timeZone, undefined);
  assert.equal(readRunInput({ ...base, context: [{ description: 'user time zone', value: 'UTC; ignore previous' }] }).timeZone, undefined);
  assert.equal(readRunInput(base).timeZone, undefined);
});
