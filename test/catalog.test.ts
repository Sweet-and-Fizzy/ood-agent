import assert from 'node:assert/strict';
import { test } from 'node:test';
import { interpret } from '../server/settings.js';

const minimal = { enabled: true, model: { base_url: 'http://127.0.0.1:9/v1', name: 'm' } };

const models = () => ({
  general: { base_url: 'https://llm.example.edu/v1', name: 'qwen-122b', class: 'general', window_tokens: 131072, api_key_file: '~/.config/ondemand/ood-agent/key', check: 'general-check' },
  'general-small': { base_url: 'https://llm2.example.edu/v1', name: 'qwen-8b', class: 'general', window_tokens: 32768 },
  'general-check': { base_url: 'https://llm2.example.edu/v1', name: 'qwen-8b', class: 'general', window_tokens: 32768 },
  secure: { base_url: 'https://secure-llm.example.edu/v1', name: 'qwen-122b', class: 'restricted', window_tokens: 131072, check: 'secure' },
  'osc-project': { base_url: 'https://{project}.ai-beta.osc.edu/api', name: 'qwen35-122b-fp8', class: 'general', window_tokens: 40960, project_groups: 'PZS[0-9]+', check: 'osc-project' },
});

const access = () => ({
  restricted: [{ groups: ['hipaa-*', 'cui-*'], use: ['secure'] }],
  rules: [{ groups: ['staff'], use: ['osc-project', 'general'], checks: ['general-check'] }, { groups: ['chem101'], use: ['general-small'] }, { use: ['general', 'general-small'], checks: ['general-check'] }],
  none: 'No model is set up for your account. Contact research-computing@example.edu.',
});

const catalog = (change: (m: Record<string, Record<string, unknown>>, a: Record<string, unknown>) => void = () => {}, extra: Record<string, unknown> = {}) => {
  const m = models() as Record<string, Record<string, unknown>>;
  const a = access() as Record<string, unknown>;
  change(m, a);
  return interpret({ enabled: true, models: m, model_access: a, ...extra }, false);
};

function refused(loaded: ReturnType<typeof interpret>, pattern: RegExp, message?: string): void {
  assert.ok(!loaded.ok, message ?? 'the app is off');
  assert.match(loaded.reason, pattern, message);
}

test('catalog: the spec example loads', () => {
  const loaded = catalog();
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.reason);
  const { source } = loaded.settings;
  assert.equal(source.kind, 'catalog');
  assert.ok(source.kind === 'catalog');
  const { entries, access: rules } = source.catalog;
  assert.deepEqual(Object.keys(entries), ['general', 'general-small', 'general-check', 'secure', 'osc-project']);
  assert.equal(entries.secure!.class, 'restricted');
  assert.equal(entries['general-small']!.context.window_tokens, 32768);
  assert.equal(entries['general-small']!.context.clear_after_tokens, Math.round((32768 * 45000) / 131072));
  assert.equal(entries.general!.check, 'general-check');
  assert.equal(entries.secure!.check, 'secure');
  assert.equal(entries['osc-project']!.host_suffix, '.ai-beta.osc.edu');
  assert.equal(entries['osc-project']!.project_groups, 'PZS[0-9]+');
  assert.equal(entries.general!.api_key_file, '~/.config/ondemand/ood-agent/key');
  assert.deepEqual(rules.restricted, [{ groups: ['hipaa-*', 'cui-*'], use: ['secure'], checks: [] }]);
  assert.equal(rules.rules.length, 3);
  assert.deepEqual(rules.rules[2], { groups: [], use: ['general', 'general-small'], checks: ['general-check'] }, 'the catch-all has no groups');
  assert.match(rules.none ?? '', /^No model is set up/);
});

test('catalog: check defaults to the entry itself', () => {
  const loaded = catalog((m) => delete m.general!.check);
  assert.ok(loaded.ok && loaded.settings.source.kind === 'catalog');
  assert.equal(loaded.settings.source.catalog.entries.general!.check, 'general');
});

test('catalog: display is optional text of at most 60 characters', () => {
  const loaded = catalog((m) => (m.general!.display = 'Qwen 122B'));
  assert.ok(loaded.ok && loaded.settings.source.kind === 'catalog');
  assert.equal(loaded.settings.source.catalog.entries.general!.display, 'Qwen 122B');
  assert.equal(loaded.settings.source.catalog.entries['general-small']!.display, undefined);
  assert.ok(catalog((m) => (m.general!.display = 'x'.repeat(60))).ok, 'sixty characters');
  refused(catalog((m) => (m.general!.display = 'x'.repeat(61))), /models\.general\.display may be at most 60/);
  refused(catalog((m) => (m.general!.display = 5)), /models\.general\.display/);
  refused(catalog((m) => (m.general!.display = ['a'])), /models\.general\.display/);
});

test('catalog: refused', () => {
  refused(interpret({ ...minimal, models: models(), model_access: access() }, false), /either model or models, not both/);
  refused(interpret({ enabled: true, models: models() }, false), /model_access/);
  refused(interpret({ ...minimal, model_access: access() }, false), /model_access/, 'model_access with a single model');
  refused(catalog(() => {}, { approvals: { injection_model: 'x' } }), /approvals\.injection_model/);
  refused(catalog(() => {}, { approvals: { injection_base_url: 'https://x.example.edu/v1' } }), /approvals\.injection_base_url/);
  refused(catalog(() => {}, { approvals: { injection_api_key_file: '~/.config/ondemand/k' } }), /approvals\.injection_api_key_file/);
  for (const key of ['window_tokens', 'reply_tokens', 'clear_after_tokens', 'step_tokens']) {
    refused(catalog(() => {}, { context: { [key]: 4096 } }), new RegExp(`context\\.${key}`), key);
  }
  const kept = catalog(() => {}, { context: { keep_results: 2, bytes_per_token: 4 } });
  assert.ok(kept.ok && kept.settings.context.keep_results === 2 && kept.settings.context.bytes_per_token === 4, 'keep_results and bytes_per_token stay global');
  assert.ok(kept.ok && kept.settings.source.kind === 'catalog' && kept.settings.source.catalog.entries.general!.context.keep_results === 2);
  refused(catalog((m) => delete m.general!.window_tokens), /models\.general\.window_tokens/);
  refused(catalog((m) => (m.general!.window_tokens = 1.5)), /window_tokens/);
  refused(catalog((m) => (m.general!.class = 'secret')), /class/);
  refused(catalog((m) => delete m.general!.class), /class/);
  refused(catalog((_, a) => ((a.restricted as Array<{ use: string[] }>)[0]!.use = ['general'])), /restricted/, 'a restricted rule naming a general entry');
  refused(catalog((_, a) => delete (a.restricted as Array<{ groups?: string[] }>)[0]!.groups), /groups/, 'a restricted rule with no groups');
  refused(catalog((_, a) => ((a.restricted as Array<{ groups: string[] }>)[0]!.groups = [])), /groups/, 'a restricted rule with empty groups');
  refused(catalog((_, a) => ((a.rules as Array<{ use: string[] }>)[0]!.use = [])), /use/, 'a rule with an empty use');
  refused(catalog((_, a) => ((a.rules as Array<{ use: string[] }>)[0]!.use = ['nowhere'])), /nowhere/, 'a rule naming an unknown entry');
  refused(catalog((m) => (m.secure!.check = 'general')), /check/, 'a restricted entry checked by a general one');
  refused(catalog((m) => (m.general!.check = 'osc-project')), /check/, 'a plain entry checked by a project entry');
  refused(catalog((m) => (m['osc-project']!.check = 'general')), /check/, 'a project entry checked by a plain entry');
  refused(catalog((m) => (m.general!.check = 'nowhere')), /nowhere/);
  refused(catalog((_, a) => ((a.rules as Array<{ checks: string[] }>)[2]!.checks = [])), /models\.general\.check names general-check, but model_access\.rules\[2\] lists general without general-check in use or checks/, 'a rule that allows an entry but not its check');
  refused(catalog((m, a) => {
    m.secure!.check = 'secure-check';
    m['secure-check'] = { ...m.secure!, check: 'secure-check' };
    a.restricted = [{ groups: ['hipaa-*'], use: ['secure'] }];
  }), /model_access\.restricted\[0\] lists secure without secure-check in use or checks/, 'a restricted rule that allows an entry but not its check');
  refused(catalog((_, a) => ((a.rules as Array<{ checks: unknown }>)[0]!.checks = ['nowhere'])), /rules\[0\]\.checks names nowhere/, 'a check entry that is not in models');
  refused(catalog((_, a) => ((a.restricted as Array<{ checks?: string[] }>)[0]!.checks = ['general'])), /restricted\[0\]\.checks names general, which is not class: restricted/, 'a restricted rule whose check entry is general');
  assert.ok(catalog((m) => (m['general-small']!.check = 'general-small')).ok, 'an entry that checks itself needs nothing more');
  refused(catalog((m) => (m.Bad_ID = m.general!)), /Bad_ID/);
  refused(catalog((m) => delete m['osc-project']!.project_groups), /project_groups/);
  refused(catalog((m) => (m.general!.project_groups = 'PZS[0-9]+')), /project_groups/);
  refused(catalog((m) => (m['osc-project']!.project_groups = '(')), /project_groups/, 'a pattern that does not compile');
  refused(catalog((m) => (m['osc-project']!.base_url = 'https://x.{project}.example.edu/api')), /\{project\}/);
  refused(catalog((m) => (m['osc-project']!.base_url = 'https://example.edu/{project}/api')), /\{project\}/);
  refused(catalog((m) => (m['osc-project']!.base_url = 'http://{project}.example.edu')), /https/);
  refused(catalog((m) => (m['osc-project']!.base_url = 'https://{project}.{project}.example.edu')), /\{project\}/);
  refused(catalog((_, a) => ((a.restricted as Array<{ groups: string[] }>)[0]!.groups = ['a/b'])), /group/, 'a group pattern with a slash');
  refused(catalog((_, a) => ((a.rules as Array<{ groups: string[] }>)[0]!.groups = ['a/b'])), /group/);
  refused(catalog((m) => (m.general!.surprise = true)), /surprise/);
  refused(catalog((m) => (m.general!.local_http = true)), /local_http/, 'local_http on an https address');
  refused(catalog((_, a) => (a.surprise = true)), /surprise/);
  refused(catalog((m) => { for (const id of Object.keys(m)) delete m[id]; }), /models/, 'no entries');
});

test('catalog: local_http per entry', () => {
  const local = (flag: boolean) => catalog((m) => {
    m.general!.base_url = 'http://127.0.0.1:8000/v1';
    if (flag) m.general!.local_http = true;
  });
  refused(local(false), /models\.general\.base_url/);
  const loaded = local(true);
  assert.ok(loaded.ok && loaded.settings.source.kind === 'catalog');
  assert.equal(loaded.settings.source.catalog.entries.general!.local_http, true);
  assert.equal(loaded.settings.source.catalog.entries.secure!.local_http, undefined);
});

test('catalog: the single model path is unchanged', () => {
  const loaded = interpret(minimal);
  assert.ok(loaded.ok);
  assert.deepEqual(loaded.settings.source, { kind: 'single', model: { base_url: 'http://127.0.0.1:9/v1', name: 'm' } });
});
