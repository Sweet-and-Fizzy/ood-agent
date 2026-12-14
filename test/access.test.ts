import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addressFor, NO_MODEL, projectsFor, resolveAccess } from '../server/models/access.js';
import type { ModelCatalog } from '../server/models/catalog.js';
import { interpret } from '../server/settings.js';

const models = () => ({
  general: { base_url: 'https://llm.example.edu/v1', name: 'qwen-122b', class: 'general', window_tokens: 131072 },
  'general-small': { base_url: 'https://llm2.example.edu/v1', name: 'qwen-8b', class: 'general', window_tokens: 32768 },
  'general-check': { base_url: 'https://llm2.example.edu/v1', name: 'qwen-8b', class: 'general', window_tokens: 32768 },
  secure: { base_url: 'https://secure-llm.example.edu/v1', name: 'qwen-122b', class: 'restricted', window_tokens: 131072, check: 'secure' },
  secure2: { base_url: 'https://secure-llm2.example.edu/v1', name: 'qwen-122b', class: 'restricted', window_tokens: 131072, check: 'secure2' },
  'osc-project': { base_url: 'https://{project}.ai-beta.osc.edu/api', name: 'qwen35-122b-fp8', class: 'general', window_tokens: 40960, project_groups: 'PZS[0-9]+', check: 'osc-project' },
});

const access = (): Record<string, unknown> => ({
  restricted: [{ groups: ['hipaa-*', 'cui-*'], use: ['secure'] }],
  rules: [{ groups: ['staff'], use: ['osc-project', 'general'] }, { groups: ['chem101'], use: ['general-small'] }, { use: ['general', 'general-small'] }],
  none: 'No model is set up for your account. Contact research-computing@example.edu.',
});

function catalog(change: (m: Record<string, Record<string, unknown>>, a: Record<string, unknown>) => void = () => {}): ModelCatalog {
  const m = models() as Record<string, Record<string, unknown>>;
  const a = access();
  change(m, a);
  const loaded = interpret({ enabled: true, models: m, model_access: a }, false);
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.reason);
  assert.ok(loaded.settings.source.kind === 'catalog');
  return loaded.settings.source.catalog;
}

test('access: restricted rules replace ordinary ones', () => {
  assert.deepEqual(resolveAccess(catalog(), ['staff', 'hipaa-x']), { ok: true, entries: ['secure'], restricted: true, checkable: ['secure'] });
});

test('access: several restricted rules intersect in the first rule\'s order', () => {
  const two = (first: string[], second: string[]) => catalog((_m, a) => {
    a.restricted = [{ groups: ['hipaa-*'], use: first }, { groups: ['cui-*'], use: second }];
  });
  assert.deepEqual(resolveAccess(two(['secure', 'secure2'], ['secure2', 'secure']), ['hipaa-a', 'cui-b']), { ok: true, entries: ['secure', 'secure2'], restricted: true, checkable: ['secure', 'secure2'] });
  assert.deepEqual(resolveAccess(two(['secure2', 'secure'], ['secure', 'secure2']), ['hipaa-a', 'cui-b']), { ok: true, entries: ['secure2', 'secure'], restricted: true, checkable: ['secure2', 'secure'] });
  const none = resolveAccess(two(['secure'], ['secure2']), ['hipaa-a', 'cui-b']);
  assert.ok(!none.ok);
  assert.match(none.message, /^No model is set up for your account\. Contact/);
  const quiet = catalog((_m, a) => {
    a.restricted = [{ groups: ['hipaa-*'], use: ['secure'] }, { groups: ['cui-*'], use: ['secure2'] }];
    delete a.none;
  });
  assert.deepEqual(resolveAccess(quiet, ['hipaa-a', 'cui-b']), { ok: false, message: NO_MODEL });
});

test('access: first ordinary rule wins', () => {
  const c = catalog();
  assert.deepEqual(resolveAccess(c, ['staff', 'chem101']), { ok: true, entries: ['osc-project', 'general'], restricted: false, checkable: ['osc-project', 'general'] });
  assert.deepEqual(resolveAccess(c, ['chem101']), { ok: true, entries: ['general-small'], restricted: false, checkable: ['general-small'] });
  assert.deepEqual(resolveAccess(c, []), { ok: true, entries: ['general', 'general-small'], restricted: false, checkable: ['general', 'general-small'] });
});

test('access: patterns are anchored', () => {
  const c = catalog();
  assert.deepEqual(resolveAccess(c, ['xhipaa-1']), { ok: true, entries: ['general', 'general-small'], restricted: false, checkable: ['general', 'general-small'] });
  assert.deepEqual(resolveAccess(c, ['staff2']), { ok: true, entries: ['general', 'general-small'], restricted: false, checkable: ['general', 'general-small'] });
  assert.deepEqual(resolveAccess(c, ['hipaa-x@corp']), { ok: true, entries: ['secure'], restricted: true, checkable: ['secure'] });
  assert.deepEqual(resolveAccess(c, ['hipaa.x']), { ok: true, entries: ['general', 'general-small'], restricted: false, checkable: ['general', 'general-small'] }, 'a dot is not a wildcard');
});

test('access: no rule matches', () => {
  const open = catalog((_m, a) => {
    a.rules = [{ groups: ['staff'], use: ['general'] }];
  });
  const refused = resolveAccess(open, ['other']);
  assert.ok(!refused.ok);
  assert.match(refused.message, /^No model is set up for your account\. Contact research-computing/);
  const noMessage = catalog((_m, a) => {
    a.rules = [{ groups: ['staff'], use: ['general'] }];
    delete a.none;
  });
  assert.deepEqual(resolveAccess(noMessage, ['other']), { ok: false, message: NO_MODEL });
});

test('projects: only safe full matches', () => {
  const entry = catalog().entries['osc-project']!;
  assert.deepEqual(projectsFor(entry, ['PZS0694', 'PZS0001', 'pzs0694', 'PZS1.evil.com#', 'xPZS1', 'PZS1x']), ['pzs0001', 'pzs0694']);
  const long = catalog((m) => {
    m['osc-project']!.project_groups = '[A-Za-z0-9]+';
  }).entries['osc-project']!;
  assert.deepEqual(projectsFor(long, ['a'.repeat(64), 'b'.repeat(63)]), ['b'.repeat(63)]);
  assert.deepEqual(projectsFor(catalog().entries.general!, ['PZS0694']), [], 'a plain entry has no projects');
});

test('address: fills one label', () => {
  const c = catalog();
  const entry = c.entries['osc-project']!;
  assert.equal(addressFor(entry, 'pzs0694'), 'https://pzs0694.ai-beta.osc.edu/api');
  assert.throws(() => addressFor(entry, 'a.b'));
  assert.throws(() => addressFor(entry, undefined));
  assert.throws(() => addressFor(entry, 'evil.com#'));
  assert.equal(addressFor(c.entries.general!, undefined), c.entries.general!.base_url);
});

test('access: restricted rules also read the process groups, ordinary rules do not', () => {
  assert.deepEqual(resolveAccess(catalog(), ['staff'], ['hipaa-x']), { ok: true, entries: ['secure'], restricted: true, checkable: ['secure'] }, 'the live list lacks the group, the process has it');
  const ordinary = resolveAccess(catalog(), ['chem101'], ['staff']);
  assert.deepEqual(ordinary, { ok: true, entries: ['general-small'], restricted: false, checkable: ['general-small'] }, 'a process-only group does not grant an ordinary rule');
});

test('access: restricted patterns ignore case, ordinary ones do not', () => {
  assert.deepEqual(resolveAccess(catalog(), ['HIPAA-Users']), { ok: true, entries: ['secure'], restricted: true, checkable: ['secure'] });
  assert.deepEqual(resolveAccess(catalog(), ['STAFF']), { ok: true, entries: ['general', 'general-small'], restricted: false, checkable: ['general', 'general-small'] }, 'STAFF does not match staff');
});

test('access: checks are allowed for the check, never offered for chat', () => {
  const c = catalog((_m, a) => {
    a.rules = [{ use: ['general'], checks: ['general-check'] }];
  });
  assert.deepEqual(resolveAccess(c, []), { ok: true, entries: ['general'], restricted: false, checkable: ['general', 'general-check'] });
});
