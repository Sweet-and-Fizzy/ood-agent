import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { interpret, loadSettings, readModelKey } from '../server/settings.js';
import { defaultRoot } from '../server/store/conversations.js';

const minimal = { enabled: true, model: { base_url: 'http://127.0.0.1:9/v1', name: 'm' } };

test('minimal settings fill in defaults', () => {
  const loaded = interpret(minimal);
  assert.ok(loaded.ok);
  assert.equal(loaded.settings.limits.steps_per_turn, 12);
  assert.equal(loaded.settings.ood_api.command, '/var/www/ood/apps/sys/ood-api/bin/mcp-stdio');
  assert.equal(loaded.settings.approvals.expire_minutes, 30);
});

test('the injection check has modes, cards by default, and an endpoint of its own needs its model named', () => {
  const mode = (value: unknown) => {
    const loaded = interpret({ ...minimal, approvals: value === undefined ? {} : { injection_check: value } });
    return loaded.ok ? loaded.settings.approvals.injection_check : loaded.reason;
  };
  assert.deepEqual([mode(undefined), mode('cards'), mode('all'), mode('off')], ['cards', 'cards', 'all', 'off']);
  for (const wrong of ['yes', true, false]) assert.match(String(mode(wrong)), /injection_check must be cards, all or off/);
  const own = interpret({ ...minimal, approvals: { injection_base_url: 'http://127.0.0.1:8/v1', injection_model: 'small', injection_api_key_file: '~/.check-key' } });
  assert.ok(own.ok);
  assert.equal(own.settings.approvals.injection_base_url, 'http://127.0.0.1:8/v1');
  const unnamed = interpret({ ...minimal, approvals: { injection_base_url: 'http://127.0.0.1:8/v1' } });
  assert.ok(!unnamed.ok && /injection_model must name the check model/.test(unnamed.reason));
  const bad = interpret({ ...minimal, approvals: { injection_base_url: 'ftp://x', injection_model: 'small' } });
  assert.ok(!bad.ok && /^approvals.injection_base_url must be an https address/.test(bad.reason), 'the error names the setting');
  const stray = interpret({ ...minimal, approvals: { injection_api_key_file: '~/.check-key' } });
  assert.ok(!stray.ok && /only for approvals.injection_base_url/.test(stray.reason), 'a check key with nowhere to go is refused');
});

test('the app is off unless enabled is true', () => {
  assert.deepEqual(interpret({ model: minimal.model }), { ok: false, reason: 'enabled is not set' });
  assert.deepEqual(interpret({ ...minimal, enabled: 'yes' }), { ok: false, reason: 'enabled is not true' });
});

test('anything not understood turns the app off', () => {
  const cases: unknown[] = [
    { ...minimal, extra: 1 },
    { ...minimal, model: { ...minimal.model, temperature: 0 } },
    { ...minimal, limits: { read_seconds: -1 } },
    { ...minimal, limits: { read_seconds: 1.5 } },
    { ...minimal, ui: { theme: { accent: 'url(x)' } } },
    { ...minimal, ui: { theme: { border: '#fff' } } },
    { ...minimal, tools: { writes: 'submit_job' } },
    { ...minimal, model: { base_url: 'file:///etc/passwd', name: 'm' } },
    { ...minimal, ood_api: { command: 'relative/path' } },
    { ...minimal, limits: { write_seconds: 600, turn_seconds: 600 } },
    { ...minimal, storage: { host_name: '../elsewhere' } },
    { ...minimal, storage: { path: '/tmp' } },
    'just a string',
  ];
  for (const raw of cases) {
    const loaded = interpret(raw);
    assert.equal(loaded.ok, false, JSON.stringify(raw));
  }
});

test('the context settings have defaults, and inconsistent ones turn the app off', () => {
  const loaded = interpret(minimal);
  assert.ok(loaded.ok);
  assert.deepEqual(loaded.settings.context, {
    window_tokens: 131072,
    reply_tokens: 8192,
    clear_after_tokens: 45000,
    keep_results: 4,
    step_tokens: 70000,
    bytes_per_token: 3,
  });
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ reply_tokens: 131072 }, /reply_tokens must be less than context.window_tokens/],
    [{ clear_after_tokens: 122880 }, /clear_after_tokens must be less than/],
    [{ step_tokens: 122880 }, /step_tokens must be less than/],
    [{ window_tokens: 16000, reply_tokens: 8000, clear_after_tokens: 2000 }, /step_tokens must be less than/],
    [{ keep_results: 0 }, /context.keep_results must be a positive whole number/],
    [{ bytes_per_token: 0.5 }, /context.bytes_per_token must be a number of at least 1/],
    [{ bytes_per_token: '3' }, /context.bytes_per_token must be a number of at least 1/],
    [{ reply_tokens: 1.5 }, /context.reply_tokens must be a positive whole number/],
    [{ chars_per_token: 3 }, /unknown setting context.chars_per_token/],
    [{ summarise: true }, /unknown setting context.summarise/],
  ];
  for (const [context, reason] of refused) {
    const loaded = interpret({ ...minimal, context });
    assert.equal(loaded.ok, false, JSON.stringify(context));
    assert.match((loaded as { reason: string }).reason, reason);
  }
  assert.ok(interpret({ ...minimal, context: { window_tokens: 32768, reply_tokens: 4096, clear_after_tokens: 12000, step_tokens: 16000 } }).ok);
});

test('unset thresholds scale with the window, a decimal bytes_per_token is accepted, and max_tokens is sent only when set', () => {
  const small = interpret({ ...minimal, context: { window_tokens: 32768, bytes_per_token: 2.5 } });
  assert.ok(small.ok);
  assert.deepEqual(small.settings.context, {
    window_tokens: 32768,
    reply_tokens: 8192,
    clear_after_tokens: 11250,
    keep_results: 4,
    step_tokens: 17500,
    bytes_per_token: 2.5,
  });
  assert.equal(small.settings.context.max_tokens, undefined, 'the default reply room is not sent');
  for (const window of [8192, 12000, 16384, 17000]) {
    const only = interpret({ ...minimal, context: { window_tokens: window } });
    assert.ok(only.ok, `window_tokens ${window} alone works`);
    assert.equal(only.settings.context.reply_tokens, Math.floor(window / 4), `a quarter of ${window} for the reply`);
    assert.equal(only.settings.context.max_tokens, undefined);
  }
  const set = interpret({ ...minimal, context: { reply_tokens: 4096 } });
  assert.ok(set.ok);
  assert.equal(set.settings.context.max_tokens, 4096);
  assert.equal(set.settings.context.reply_tokens, 4096);
});

test('theme colours are accepted', () => {
  const loaded = interpret({ ...minimal, ui: { theme: { accent: '#1f6feb', background: 'white', text: 'rgb(0, 0, 0)' } } });
  assert.ok(loaded.ok);
  assert.equal(loaded.settings.ui.theme.accent, '#1f6feb');
});

test('model endpoints need https unless they are on this host', () => {
  const chat = (base_url: string) => interpret({ enabled: true, model: { base_url, name: 'm' } });
  for (const ok of ['https://llm.example.edu/v1', 'http://localhost:8000/v1', 'http://127.0.0.1:9/v1', 'http://127.1.2.3/v1', 'http://[::1]:8000/v1']) {
    assert.ok(chat(ok).ok, ok);
  }
  for (const bad of ['http://llm.example.edu/v1', 'http://10.0.0.5:8000/v1', 'http://localhost.example.com/v1', 'http://127.0.0.1.example.com/v1']) {
    const r = chat(bad);
    assert.ok(!r.ok && /^model.base_url must be an https address, or http to this host/.test(r.reason), bad);
  }
  const check = interpret({ ...minimal, approvals: { injection_base_url: 'http://checks.example.edu/v1', injection_model: 'small' } });
  assert.ok(!check.ok && /^approvals.injection_base_url must be an https address/.test(check.reason));
});

test('a settings file not owned by root is refused outside development', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ood-agent-settings-'));
  const path = join(dir, 'config.yml');
  writeFileSync(path, 'enabled: true\nmodel: {base_url: "https://x/v1", name: m}\n');
  const strict = loadSettings(path, true);
  assert.equal(strict.ok, false);
  assert.ok(loadSettings(path, false).ok);
  assert.deepEqual(loadSettings(join(dir, 'missing.yml'), false), { ok: false, reason: `${join(dir, 'missing.yml')} does not exist` });
});

test('a model key must be private and inside the home directory', () => {
  const home = mkdtempSync(join(tmpdir(), 'ood-agent-home-'));
  const key = join(home, 'key');
  writeFileSync(key, 'secret\n');
  const loaded = interpret({ ...minimal, model: { ...minimal.model, api_key_file: '~/key' } });
  assert.ok(loaded.ok);
  chmodSync(key, 0o644);
  assert.throws(() => readModelKey(loaded.settings, home), /readable only by you/);
  chmodSync(key, 0o600);
  assert.equal(readModelKey(loaded.settings, home), 'secret');
  const outside = interpret({ ...minimal, model: { ...minimal.model, api_key_file: '/etc/hostname' } });
  assert.ok(outside.ok);
  assert.throws(() => readModelKey(outside.settings, home), /home directory/);
});

test('storage.host_name names the store directory', () => {
  const loaded = interpret({ ...minimal, storage: { host_name: 'ondemand-1' } });
  assert.ok(loaded.ok);
  assert.equal(loaded.settings.storage.host_name, 'ondemand-1');
  assert.equal(
    defaultRoot(loaded.settings.storage.host_name, { OOD_PORTAL: 'campus' }, '/home/u'),
    '/home/u/.config/ondemand/ood-agent/campus/ondemand-1',
  );
  assert.match(defaultRoot(undefined, {}, '/home/u'), /^\/home\/u\/.config\/ondemand\/ood-agent\/ondemand\/[^./]+$/);
});

test('the disclaimer defaults to the ACCESS wording, can be turned off, and links must be addresses', () => {
  const ui = (extra: Record<string, unknown>) => interpret({ ...minimal, ui: extra });
  const plain = ui({});
  assert.ok(plain.ok && plain.settings.ui.disclaimer === "AI can make mistakes. Don't share passwords or secrets.");
  const off = ui({ disclaimer: '' });
  assert.ok(off.ok && off.settings.ui.disclaimer === '');
  const linked = ui({ support_url: 'https://help.example.edu/ondemand', privacy_url: '/public/privacy.html' });
  assert.ok(linked.ok && linked.settings.ui.support_url === 'https://help.example.edu/ondemand' && linked.settings.ui.privacy_url === '/public/privacy.html');
  for (const bad of ['javascript:alert(1)', '//evil.example/x', '/\\evil.example/x', 'https://a\\@evil.example', 'help.example.edu', 'https://a b']) {
    assert.equal(ui({ support_url: bad }).ok, false, bad);
  }
});

test('a site file without servers still loads, and servers default to none', () => {
  const r = interpret({ enabled: true, model: { base_url: 'https://m', name: 'm' } });
  assert.ok(r.ok); assert.deepEqual(r.settings.servers, {});
});

test('an XDMoD server with connect loads', () => {
  const r = interpret({ enabled: true, model: { base_url: 'https://m', name: 'm' }, servers: { xdmod: {
    command: '/opt/xdmod-mcp/bin/xdmod-mcp', args: ['serve', '--config', '/etc/xdmod-mcp/site.toml'],
    display: 'XDMoD', connect: { kind: 'xdmod', check_args: ['check-token', '--config', '/etc/xdmod-mcp/site.toml'], url: 'https://xdmod.example.edu/' } } } });
  assert.ok(r.ok); assert.equal(r.settings.servers.xdmod?.display, 'XDMoD');
});

for (const [label, server, reason] of [
  ['an unknown key', { command: '/x', display: 'X', comand: '/y' }, /servers\.xdmod\.comand/],
  ['a relative command', { command: 'x', display: 'X' }, /absolute/],
  ['an OOD_API_ variable', { command: '/x', display: 'X', env: ['OOD_API_LOCAL'] }, /OOD_API_/],
  ['an http connect url', { command: '/x', display: 'X', connect: { kind: 'xdmod', check_args: ['c'], url: 'http://x/' } }, /https/],
] as const) {
  test(`a server with ${label} turns the app off`, () => {
    const r = interpret({ enabled: true, model: { base_url: 'https://m', name: 'm' }, servers: { xdmod: server } });
    assert.ok(!r.ok); assert.match(r.reason, reason);
  });
}

test('a bad server name or an unknown prefix in tools.writes turns the app off', () => {
  const base = { enabled: true, model: { base_url: 'https://m', name: 'm' } };
  assert.ok(!interpret({ ...base, servers: { x_dmod: { command: '/x', display: 'X' } } }).ok);
  assert.ok(!interpret({ ...base, servers: { ood: { command: '/x', display: 'X' } } }).ok);
  const r = interpret({ ...base, tools: { writes: ['other__thing'] } });
  assert.ok(!r.ok); assert.match(r.reason, /other__thing/);
});

test('charts.origin must be an https URL', () => {
  const base = { enabled: true, model: { base_url: 'https://m', name: 'm' } };
  const withCharts = (charts: unknown) => interpret({ ...base, servers: { xdmod: { command: '/x', display: 'X', charts } } });
  const good = withCharts({ origin: 'https://xdmod.example.edu/' });
  assert.ok(good.ok);
  assert.deepEqual(good.settings.servers.xdmod?.charts, { origin: 'https://xdmod.example.edu' }, 'kept as the origin alone');
  for (const bad of [{ origin: 'http://xdmod.example.edu' }, { origin: 'xdmod.example.edu' }, { origin: 'javascript:alert(1)' }, {}, 'https://xdmod.example.edu', { origin: 'https://x', extra: 1 }]) {
    const r = withCharts(bad);
    assert.ok(!r.ok, JSON.stringify(bad));
    assert.match(r.reason, /servers\.xdmod\.charts/);
  }
});

test('charts is optional', () => {
  const r = interpret({ enabled: true, model: { base_url: 'https://m', name: 'm' }, servers: { xdmod: { command: '/x', display: 'X' } } });
  assert.ok(r.ok);
  assert.equal(r.settings.servers.xdmod?.charts, undefined);
});
