import assert from 'node:assert/strict';
import { test } from 'node:test';
import { systemPrompt } from '../server/agent/prompt.js';
import { interpret } from '../server/settings.js';

const loaded = interpret({ enabled: true, model: { base_url: 'http://127.0.0.1:9/v1', name: 'm' } });
if (!loaded.ok) throw new Error(loaded.reason);

test('the prompt names the user, their home directory and the time', () => {
  const prompt = systemPrompt(loaded.settings, true, { user: 'jesse', home: '/home/jesse', now: new Date('2026-11-25T17:53:00Z') });
  assert.match(prompt, /The user is jesse, and their home directory is \/home\/jesse\. The time now is 2026-11-25T17:53:00\.000Z \(UTC\)\./);
});

test('the prompt asks for changes through the approval, and plain answers when no tool fits', () => {
  const prompt = systemPrompt(loaded.settings, true);
  assert.match(prompt, /Call the tool directly rather than asking in text first/);
  assert.match(prompt, /If none of your tools can answer a question/);
});
