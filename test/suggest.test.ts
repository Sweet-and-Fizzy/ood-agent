import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SUGGEST_CONNECT, suggestResult, suggestTool } from '../server/agent/suggest.js';
import { plainName } from '../server/tools/names.js';

test('suggestTool offers nothing for no servers', () => {
  assert.equal(suggestTool([]), undefined);
});

test('suggestTool lists exactly the servers given, in its enum and its description', () => {
  const tool = suggestTool([
    { name: 'jira', display: 'Jira', description: "the site's issue tracker" },
    { name: 'globus', display: 'Globus Transfer' },
  ])!;
  assert.equal(tool.name, SUGGEST_CONNECT);
  assert.deepEqual(tool.parameters, {
    type: 'object',
    properties: { server: { type: 'string', enum: ['jira', 'globus'] } },
    required: ['server'],
    additionalProperties: false,
  });
  const lines = tool.description.split('\n');
  assert.ok(lines.includes("jira: Jira, the site's issue tracker"), tool.description);
  assert.ok(lines.includes('globus: Globus Transfer'), tool.description);
  assert.match(tool.description, /only when the user's request needs that server/);
  assert.match(tool.description, /Explain in one sentence why it is needed/);
});

test('suggestResult says neutrally what the user sees, and leaves the instruction to the tool description', () => {
  assert.equal(suggestResult('Jira'), 'A Connect Jira button is shown under the answer.');
});

test('suggest_connect has a name for logs and exports', () => {
  assert.notEqual(plainName(SUGGEST_CONNECT), SUGGEST_CONNECT);
});
