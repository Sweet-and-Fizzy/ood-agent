import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_SITE_PROMPT_BYTES, forProfile, interpret, loadSettings, readCheckKey, readModelKey, readSitePrompt } from '../server/settings.js';
import { defaultRoot } from '../server/store/conversations.js';

const minimal = { enabled: true, model: { base_url: 'http://127.0.0.1:9/v1', name: 'm' } };

test('minimal settings fill in defaults', () => {
  const loaded = interpret(minimal);
  assert.ok(loaded.ok);
  assert.equal(loaded.settings.limits.steps_per_turn, 12);
  assert.equal(loaded.settings.ood_api.command, '/var/www/ood/apps/sys/ood-api/bin/mcp-stdio');
  assert.equal(loaded.settings.approvals.expire_minutes, 30);
});

test('approvals.injection_wait_seconds is a number from 0 to 60, 10 by default', () => {
  const wait = (value: unknown) => {
    const loaded = interpret({ ...minimal, approvals: value === undefined ? {} : { injection_wait_seconds: value } });
    return loaded.ok ? loaded.settings.approvals.injection_wait_seconds : loaded.reason;
  };
  assert.deepEqual([wait(undefined), wait(0), wait(2.5), wait(60)], [10, 0, 2.5, 60]);
  for (const wrong of [-1, 61, '10', true, null, Number.NaN]) assert.match(String(wait(wrong)), /injection_wait_seconds must be a number from 0 to 60/);
});

test('the injection check has modes, cards by default, and an endpoint of its own needs its model named', () => {
  const mode = (value: unknown) => {
    const loaded = interpret({ ...minimal, approvals: value === undefined ? {} : { injection_check: value } });
    return loaded.ok ? loaded.settings.approvals.injection_check : loaded.reason;
  };
  assert.deepEqual([mode(undefined), mode('cards'), mode('all'), mode('off')], ['cards', 'cards', 'all', 'off']);
  for (const wrong of ['yes', true, false]) assert.match(String(mode(wrong)), /injection_check must be cards, all or off/);
  const own = interpret({ ...minimal, approvals: { injection_base_url: 'http://127.0.0.1:8/v1', injection_model: 'small', injection_api_key_file: '~/.config/ondemand/ood-agent/check-key' } });
  assert.ok(own.ok);
  assert.equal(own.settings.approvals.injection_base_url, 'http://127.0.0.1:8/v1');
  const unnamed = interpret({ ...minimal, approvals: { injection_base_url: 'http://127.0.0.1:8/v1' } });
  assert.ok(!unnamed.ok && /injection_model must name the check model/.test(unnamed.reason));
  const bad = interpret({ ...minimal, approvals: { injection_base_url: 'ftp://x', injection_model: 'small' } });
  assert.ok(!bad.ok && /^approvals.injection_base_url must be an https address/.test(bad.reason), 'the error names the setting');
  const stray = interpret({ ...minimal, approvals: { injection_api_key_file: '~/.config/ondemand/ood-agent/check-key' } });
  assert.ok(!stray.ok && /only for approvals.injection_base_url/.test(stray.reason), 'a check key with nowhere to go is refused');
});

test('the app is off unless enabled is true', () => {
  assert.deepEqual(interpret({ model: minimal.model }), { ok: false, reason: 'enabled is not set' });
  assert.deepEqual(interpret({ ...minimal, enabled: 'yes' }), { ok: false, reason: 'enabled is not true' });
});

test('anything it can\'t use turns the app off', () => {
  const cases: unknown[] = [
    { ...minimal, extra: 1 },
    { ...minimal, limits: { read_seconds: -1 } },
    { ...minimal, limits: { read_seconds: 1.5 } },
    { ...minimal, ui: { theme: { accent: 'url(x)' } } },
    { ...minimal, tools: { writes: 'submit_job' } },
    { ...minimal, model: { base_url: 'file:///etc/passwd', name: 'm' } },
    { ...minimal, ood_api: { command: 'relative/path' } },
    { ...minimal, limits: { write_seconds: 600, turn_seconds: 600 } },
    { ...minimal, storage: { host_name: '../elsewhere' } },
    'just a string',
  ];
  for (const raw of cases) {
    const loaded = interpret(raw);
    assert.equal(loaded.ok, false, JSON.stringify(raw));
  }
});

test('an unknown key is ignored with a warning, except where it could drop a restriction', () => {
  const lenient = interpret({
    ...minimal,
    ui: { name: 'A', colour: 'red', theme: { border: '#fff', accent: '#123456' } },
    context: { chars_per_token: 3 },
    ood_api: { comand: '/x' },
  });
  assert.ok(lenient.ok);
  assert.deepEqual(lenient.warnings.sort(), [
    'ignored unknown setting context.chars_per_token',
    'ignored unknown setting ood_api.comand',
    'ignored unknown setting ui.colour',
    'ignored unknown setting ui.theme.border',
  ]);
  assert.deepEqual(lenient.settings.ui.theme, { accent: '#123456' });
  assert.deepEqual(interpret(minimal), { ...interpret(minimal), warnings: [] });

  // A misspelled section, or a key outside ui, context and ood_api, could be
  // a restriction or a setting that matters, so it turns the app off.
  const fatal: [unknown, RegExp][] = [
    [{ ...minimal, tool: { writes: ['submit_job'] } }, /unknown setting tool$/],
    [{ ...minimal, tools: { write: ['submit_job'] } }, /unknown setting tools.write$/],
    [{ ...minimal, approvals: { injection_chek: 'all' } }, /unknown setting approvals.injection_chek$/],
    [{ ...minimal, servers: { xdmod: { command: '/x', display: 'X', egres: true } } }, /servers.xdmod.egres/],
    [{ ...minimal, model: { ...minimal.model, api_key_fil: '~/.config/ondemand/k' } }, /unknown setting model.api_key_fil$/],
    [{ ...minimal, limits: { turns_runing: 1 } }, /unknown setting limits.turns_runing$/],
    [{ ...minimal, prompt: { fil: '/x' } }, /unknown setting prompt.fil$/],
    [{ ...minimal, storage: { host: 'a' } }, /unknown setting storage.host$/],
  ];
  for (const [raw, reason] of fatal) {
    const loaded = interpret(raw);
    assert.equal(loaded.ok, false, JSON.stringify(raw));
    assert.match((loaded as { reason: string }).reason, reason);
  }
});

test('strict: true turns any unknown key into a reason the app is off', () => {
  const loaded = interpret({ ...minimal, strict: true, model: { ...minimal.model, temperature: 0 } });
  assert.deepEqual(loaded, { ok: false, reason: 'unknown setting model.temperature' });
  assert.equal(interpret({ ...minimal, strict: 'yes' }).ok, false);
  assert.ok(interpret({ ...minimal, strict: false }).ok);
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

test('model endpoints need https unless they are on this host, on a port below 1024', () => {
  const chat = (base_url: string, development = false) => interpret({ enabled: true, model: { base_url, name: 'm' } }, development);
  for (const ok of ['https://llm.example.edu/v1', 'https://llm.example.edu:8443/v1', 'http://localhost/v1', 'http://localhost:80/v1', 'http://127.0.0.1:9/v1', 'http://127.1.2.3/v1', 'http://[::1]:1023/v1']) {
    assert.ok(chat(ok).ok, ok);
  }
  for (const bad of ['http://llm.example.edu/v1', 'http://10.0.0.5:8000/v1', 'http://localhost.example.com/v1', 'http://127.0.0.1.example.com/v1', 'http://localhost:8000/v1', 'http://127.0.0.1:1024/v1', 'http://[::1]:8000/v1']) {
    const r = chat(bad);
    assert.ok(!r.ok && /^model.base_url must be an https address, or http to this host \(localhost, 127.x.x.x or \[::1\]\) on a port below 1024, or to 127.x.x.x or \[::1\] on any port with model.local_http: true$/.test(r.reason), bad);
  }
  const check = interpret({ ...minimal, approvals: { injection_base_url: 'http://checks.example.edu/v1', injection_model: 'small' } });
  assert.ok(!check.ok && /^approvals.injection_base_url must be an https address/.test(check.reason));
  const highCheck = interpret({ ...minimal, approvals: { injection_base_url: 'http://127.0.0.1:8001/v1', injection_model: 'small' } }, false);
  assert.ok(!highCheck.ok && /^approvals.injection_base_url .* on a port below 1024/.test(highCheck.reason), 'the check endpoint has the same rule');
});

test('model.local_http allows plain http to this host on any port, for both endpoints, and nowhere else', () => {
  const chat = (base_url: string, extra: Record<string, unknown> = {}) => interpret({ enabled: true, model: { base_url, name: 'm', local_http: true }, ...extra }, false);
  const named = chat('http://localhost:11434/v1');
  assert.ok(!named.ok && /not localhost/.test(named.reason), 'localhost on a high port, which may be ::1 as well as 127.0.0.1, is refused');
  for (const ok of ['http://127.0.0.1:8000/v1', 'http://127.0.0.1:11434/v1', 'http://[::1]:8000/v1']) {
    const r = chat(ok);
    assert.ok(r.ok && r.settings.source.kind === 'single' && r.settings.source.model.local_http === true, ok);
  }
  const check = chat('https://llm.example.edu/v1', { approvals: { injection_base_url: 'http://127.0.0.1:8001/v1', injection_model: 'small' } });
  assert.ok(check.ok, 'it covers the check endpoint');
  const far = chat('http://llm.example.edu:8000/v1');
  assert.ok(!far.ok && /^model.base_url must be an https address/.test(far.reason), 'not to another host');
  const farCheck = chat('http://127.0.0.1:8000/v1', { approvals: { injection_base_url: 'http://10.0.0.5:8001/v1', injection_model: 'small' } });
  assert.ok(!farCheck.ok && /^approvals.injection_base_url must be an https address/.test(farCheck.reason));
  const unused = chat('https://llm.example.edu/v1');
  assert.ok(!unused.ok && /^model.local_http is only for an http address on this host/.test(unused.reason), 'refused with no http address on this host');
  const notFlag = interpret({ enabled: true, model: { base_url: 'http://127.0.0.1:8000/v1', name: 'm', local_http: 'yes' } }, false);
  assert.ok(!notFlag.ok && notFlag.reason === 'model.local_http must be true or false');
  const off = interpret({ enabled: true, model: { base_url: 'http://127.0.0.1:8000/v1', name: 'm', local_http: false } }, false);
  assert.ok(!off.ok, 'false keeps the rule');
  const plain = interpret({ enabled: true, model: { base_url: 'https://llm.example.edu/v1', name: 'm' } }, false);
  assert.ok(plain.ok && plain.settings.source.kind === 'single' && plain.settings.source.model.local_http === undefined);
});

test('in development, plain http to this host may use any port, and only to this host', () => {
  for (const ok of ['http://localhost:8000/v1', 'http://127.0.0.1:41234/v1', 'http://[::1]:8000/v1']) {
    assert.ok(interpret({ enabled: true, model: { base_url: ok, name: 'm' } }, true).ok, ok);
  }
  assert.equal(interpret({ enabled: true, model: { base_url: 'http://llm.example.edu:8000/v1', name: 'm' } }, true).ok, false);
  const check = interpret({ ...minimal, approvals: { injection_base_url: 'http://127.0.0.1:8001/v1', injection_model: 'small' } }, true);
  assert.ok(check.ok);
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

/** A home directory with ~/.config/ondemand/ood-agent made, as the installation guide makes it. */
function keyHome(): { home: string; dir: string } {
  const home = mkdtempSync(join(tmpdir(), 'ood-agent-home-'));
  const dir = join(home, '.config', 'ondemand', 'ood-agent');
  mkdirSync(dir, { recursive: true });
  return { home, dir };
}

const KEY_PATH = '~/.config/ondemand/ood-agent/key';
const keySettings = (api_key_file: string) => interpret({ ...minimal, model: { ...minimal.model, api_key_file } });

test('a model key must be private and under ~/.config/ondemand', () => {
  const { home, dir } = keyHome();
  const key = join(dir, 'key');
  writeFileSync(key, 'secret\n');
  const loaded = keySettings(KEY_PATH);
  assert.ok(loaded.ok);
  chmodSync(key, 0o644);
  assert.throws(() => readModelKey(loaded.settings, home), /readable only by you/);
  chmodSync(key, 0o600);
  assert.equal(readModelKey(loaded.settings, home), 'secret');
  assert.throws(() => readModelKey(loaded.settings, mkdtempSync(join(tmpdir(), 'ood-agent-home-'))), /ENOENT/, 'a missing key is refused');
});

test('a key file setting outside ~/.config/ondemand turns the app off', () => {
  for (const path of ['/etc/hostname', '~/key', '~/.llm_key', '~/.config/ondemand/../key', '~/.config/ondemandx/key', 'key']) {
    const model = keySettings(path);
    assert.ok(!model.ok && model.reason === 'model.api_key_file must be a path under ~/.config/ondemand/', path);
    const check = interpret({ ...minimal, approvals: { injection_base_url: 'https://c/v1', injection_model: 'small', injection_api_key_file: path } });
    assert.ok(!check.ok && check.reason === 'approvals.injection_api_key_file must be a path under ~/.config/ondemand/', path);
  }
});

test('a model key reached through a symbolic link is refused, for the chat key and the check key', () => {
  const { home, dir } = keyHome();
  const elsewhere = join(home, 'keys');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'key'), 'secret\n', { mode: 0o600 });
  symlinkSync(join(elsewhere, 'key'), join(dir, 'key'));
  const loaded = keySettings(KEY_PATH);
  assert.ok(loaded.ok);
  assert.throws(() => readModelKey(loaded.settings, home), /must not be symbolic links/, 'the key itself a link');

  const second = keyHome();
  writeFileSync(join(elsewhere, 'check-key'), 'secret\n', { mode: 0o600 });
  symlinkSync(elsewhere, join(second.dir, 'linked'));
  const check = interpret({ ...minimal, approvals: { injection_base_url: 'https://c/v1', injection_model: 'small', injection_api_key_file: '~/.config/ondemand/ood-agent/linked/check-key' } });
  assert.ok(check.ok);
  assert.throws(() => readCheckKey(check.settings, second.home), /must not be symbolic links/, 'a directory above the key a link');

  const third = mkdtempSync(join(tmpdir(), 'ood-agent-home-'));
  mkdirSync(join(third, '.config'));
  const real = mkdtempSync(join(tmpdir(), 'ood-agent-real-'));
  mkdirSync(join(real, 'ood-agent'));
  writeFileSync(join(real, 'ood-agent', 'key'), 'secret\n', { mode: 0o600 });
  symlinkSync(real, join(third, '.config', 'ondemand'));
  assert.throws(() => readModelKey(loaded.settings, third), /must not be symbolic links/, '~/.config/ondemand itself a link');
});

test('a home directory reached through a link still reads a key below it', () => {
  const { home, dir } = keyHome();
  writeFileSync(join(dir, 'key'), 'secret\n', { mode: 0o600 });
  const alias = join(mkdtempSync(join(tmpdir(), 'ood-agent-alias-')), 'home');
  symlinkSync(home, alias);
  const loaded = keySettings(KEY_PATH);
  assert.ok(loaded.ok);
  assert.equal(readModelKey(loaded.settings, alias), 'secret');
});

test('a model key that is not a file is refused', () => {
  const { home, dir } = keyHome();
  mkdirSync(join(dir, 'key'), { mode: 0o700 });
  const loaded = keySettings(KEY_PATH);
  assert.ok(loaded.ok);
  assert.throws(() => readModelKey(loaded.settings, home), /must be a file/);
});

test('storage.host_name names the store directory', () => {
  const loaded = interpret({ ...minimal, storage: { host_name: 'ondemand-1' } });
  assert.ok(loaded.ok);
  assert.equal(loaded.settings.storage.host_name, 'ondemand-1');
  assert.equal(
    defaultRoot(loaded.settings.storage.host_name, { OOD_PORTAL: 'campus' }, '/home/u'),
    '/home/u/campus/data/sys/ood-agent/ondemand-1',
  );
  assert.match(defaultRoot(undefined, {}, '/home/u'), /^\/home\/u\/ondemand\/data\/sys\/ood-agent\/[^./]+$/);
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
    display: 'XDMoD', connect: { kind: 'token', check_args: ['check-token', '--config', '/etc/xdmod-mcp/site.toml'], url: 'https://xdmod.example.edu/' } } } });
  assert.ok(r.ok); assert.equal(r.settings.servers.xdmod?.display, 'XDMoD');
});

test('several servers may have connect, and the first release\'s xdmod kind still loads with its note', () => {
  const connect = (kind: string) => ({ kind, check_args: ['check'], url: 'https://x.example.edu/' });
  const r = interpret({ enabled: true, model: { base_url: 'https://m', name: 'm' }, servers: {
    xdmod: { command: '/x', display: 'XDMoD', connect: connect('xdmod') },
    data: { command: '/d', display: 'Dataverse', connect: { ...connect('token'), note: 'One token per account.' } },
  } });
  assert.ok(r.ok);
  assert.equal(r.settings.servers.xdmod?.connect?.sign_in, 'token');
  assert.match(r.settings.servers.xdmod?.connect?.note ?? '', /one API token per account/);
  assert.equal(r.settings.servers.data?.connect?.note, 'One token per account.');
  const quiet = interpret({ enabled: true, model: { base_url: 'https://m', name: 'm' }, servers: { xdmod: { command: '/x', display: 'XDMoD', connect: { ...connect('xdmod'), note: '' } } } });
  assert.ok(quiet.ok); assert.equal(quiet.settings.servers.xdmod?.connect?.note, undefined, 'an empty note shows none');
});

test('connect.suggest defaults to true and may be false, and connect.description is optional text of at most 200 characters', () => {
  const base = { enabled: true, model: { base_url: 'https://m', name: 'm' } };
  const token = { sign_in: 'token', check: ['check'], url: 'https://x.example.edu/' };
  const oauth = { sign_in: 'oauth', oauth: { authorize_url: 'https://p.example/authorize', token_url: 'https://p.example/token', client_id: 'c', scopes: ['openid'], redirect_uri: 'https://ondemand.example.edu/pun/sys/ood-agent/api/connect/jira/callback' } };
  const plain = interpret({ ...base, servers: { xdmod: { command: '/x', display: 'XDMoD', connect: token }, jira: { command: '/j', display: 'Jira', connect: oauth } } });
  assert.ok(plain.ok, plain.ok ? '' : plain.reason);
  for (const name of ['xdmod', 'jira']) {
    assert.equal(plain.settings.servers[name]?.connect?.suggest, true, name);
    assert.equal(plain.settings.servers[name]?.connect?.description, undefined, name);
  }
  const set = interpret({ ...base, servers: {
    xdmod: { command: '/x', display: 'XDMoD', connect: { ...token, suggest: false, description: '  Usage and job accounting.  ' } },
    jira: { command: '/j', display: 'Jira', connect: { ...oauth, suggest: false, description: 'x'.repeat(200) } },
  } });
  assert.ok(set.ok, set.ok ? '' : set.reason);
  assert.equal(set.settings.servers.xdmod?.connect?.suggest, false);
  assert.equal(set.settings.servers.xdmod?.connect?.description, 'Usage and job accounting.');
  assert.equal(set.settings.servers.jira?.connect?.suggest, false);
  assert.equal(set.settings.servers.jira?.connect?.description?.length, 200);
  for (const [connect, reason] of [
    [{ ...token, description: 'x'.repeat(201) }, /servers\.xdmod\.connect\.description .*200/],
    [{ ...oauth, description: 'x'.repeat(201) }, /servers\.xdmod\.connect\.description .*200/],
    [{ ...token, description: 3 }, /servers\.xdmod\.connect\.description must be text/],
    [{ ...token, suggest: 'no' }, /servers\.xdmod\.connect\.suggest/],
  ] as const) {
    const fixed = 'oauth' in connect ? { ...connect, oauth: { ...connect.oauth, redirect_uri: 'https://ondemand.example.edu/pun/sys/ood-agent/api/connect/xdmod/callback' } } : connect;
    const loaded = interpret({ ...base, servers: { xdmod: { command: '/x', display: 'XDMoD', connect: fixed } } });
    assert.ok(!loaded.ok, JSON.stringify(connect).slice(0, 80));
    assert.match(loaded.reason, reason);
  }
});

test('a server prompt loads, and one too long, or all of them together too long, turns the app off', () => {
  const base = { enabled: true, model: { base_url: 'https://m', name: 'm' } };
  const ok = interpret({ ...base, servers: { docs: { command: '/x', display: 'Docs', prompt: '  Search before answering.  ' } } });
  assert.ok(ok.ok); assert.equal(ok.settings.servers.docs?.prompt, 'Search before answering.');
  const long = interpret({ ...base, servers: { docs: { command: '/x', display: 'Docs', prompt: 'x'.repeat(8 * 1024 + 1) } } });
  assert.ok(!long.ok); assert.match(long.reason, /servers\.docs\.prompt is over/);
  const each = 'x'.repeat(6 * 1024);
  const many = interpret({ ...base, servers: { a: { command: '/x', display: 'A', prompt: each }, b: { command: '/x', display: 'B', prompt: each }, c: { command: '/x', display: 'C', prompt: each } } });
  assert.ok(!many.ok); assert.match(many.reason, /prompts come to over/);
});


/** Good oauth settings for a server named xdmod, for the cases below to spoil one at a time. */
const OAUTH = {
  authorize_url: 'https://p.example/authorize',
  token_url: 'https://p.example/token',
  client_id: 'client-1',
  scopes: ['openid'],
  redirect_uri: 'https://ondemand.example.edu/pun/sys/ood-agent/api/connect/xdmod/callback',
};

for (const [label, server, reason] of [
  ['an unknown key', { command: '/x', display: 'X', comand: '/y' }, /servers\.xdmod\.comand/],
  ['a relative command', { command: 'x', display: 'X' }, /absolute/],
  ['an OOD_API_ variable', { command: '/x', display: 'X', env: ['OOD_API_LOCAL'] }, /OOD_API_/],
  ['an http connect url', { command: '/x', display: 'X', connect: { kind: 'token', check_args: ['c'], url: 'http://x/' } }, /https/],
  ['a connect without a check', { command: '/x', display: 'X', connect: { kind: 'token', url: 'https://x/' } }, /check_args/],
  ['a credential in a variable the server always gets', { command: '/x', display: 'X', connect: { sign_in: 'token', url: 'https://x/', pass_as: { env: 'HOME' } } }, /pass_as\.env/],
  ['a credential in a variable that tells a program what to load', { command: '/x', display: 'X', connect: { sign_in: 'token', url: 'https://x/', pass_as: { env: 'LD_PRELOAD' } } }, /what to load/],
  ['a credential in a variable the server passes through', { command: '/x', display: 'X', env: ['SVC_TOKEN'], connect: { sign_in: 'token', url: 'https://x/', pass_as: { env: 'SVC_TOKEN' } } }, /sets to the user's credential/],
  ['check_args with pass_as env', { command: '/x', display: 'X', connect: { kind: 'token', check_args: ['c'], url: 'https://x/', pass_as: { env: 'SVC_TOKEN' } } }, /use check with pass_as env/],
  ['both kind and sign_in', { command: '/x', display: 'X', connect: { kind: 'token', sign_in: 'token', check_args: ['c'], url: 'https://x/' } }, /use sign_in, not kind/],
  ['an oauth sign-in with a pasted token url', { command: '/x', display: 'X', connect: { sign_in: 'oauth', url: 'https://x/', oauth: {} } }, /url is for a pasted token/],
  ['an unknown connect kind', { command: '/x', display: 'X', connect: { kind: 'oauth', check_args: ['c'], url: 'https://x/' } }, /kind must be token/],
  ['an oauth sign-in with a check', { command: '/x', display: 'X', connect: { sign_in: 'oauth', check: ['c'], oauth: {} } }, /check is for a pasted token/],
  ['oauth settings on a pasted token', { command: '/x', display: 'X', connect: { sign_in: 'token', url: 'https://x/', oauth: {} } }, /oauth is for sign_in: oauth/],
  ['an oauth sign-in over http', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, token_url: 'http://p.example/token' } } }, /token_url must be an https address/],
  ['an oauth callback that is not this server\'s', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, redirect_uri: 'https://ondemand.example.edu/pun/sys/ood-agent/api/connect/other/callback' } } }, /must end with \/api\/connect\/xdmod\/callback/],
  ['an unknown oauth callback', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, callback: 'popup' } } }, /callback must be portal or paste/],
  ['offline_access among the scopes', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, scopes: ['openid', 'offline_access'] } } }, /refresh: true/],
  ['no scopes', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, scopes: [] } } }, /at least one scope/],
  ['a scope with a space', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, scopes: ['openid email'] } } }, /list each scope/],
  ['an unknown oauth setting', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, client_secret: 's' } } }, /unknown setting .*client_secret/],
  ['a token file for a pasted token', { command: '/x', display: 'X', connect: { sign_in: 'token', url: 'https://x/', pass_as: { file: 'GLOBUS_TOKEN_FILE', format: 'globus' } } }, /file is for sign_in: oauth/],
  ['a token file without the openid scope', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, scopes: ['email'] }, pass_as: { file: 'GLOBUS_TOKEN_FILE', format: 'globus' } } }, /needs the openid scope/],
  ['a token file of an unknown format', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: OAUTH, pass_as: { file: 'GLOBUS_TOKEN_FILE', format: 'json' } } }, /format must be globus/],
  ['a token file without a format', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: OAUTH, pass_as: { file: 'GLOBUS_TOKEN_FILE' } } }, /file: NAME and format: globus/],
  ['a token file named by a variable that tells a program what to load', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: OAUTH, pass_as: { file: 'PYTHONPATH', format: 'globus' } } }, /pass_as\.file/],
  ['a token file without oauth.token', { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: OAUTH, pass_as: { file: 'GLOBUS_TOKEN_FILE', format: 'globus' } } }, /needs oauth\.token/],
  ['a token file variable the server passes through', { command: '/x', display: 'X', env: ['GLOBUS_TOKEN_FILE'], connect: { sign_in: 'oauth', oauth: { ...OAUTH, token: 'transfer.api.globus.org' }, pass_as: { file: 'GLOBUS_TOKEN_FILE', format: 'globus' } } }, /sets to the user's credential/],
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

test('egress on a server is true or false, and unset by default', () => {
  const base = { enabled: true, model: { base_url: 'https://m', name: 'm' } };
  const withEgress = (egress: unknown) => interpret({ ...base, servers: { web: { command: '/x', display: 'Web', ...(egress === undefined ? {} : { egress }) } } });
  const on = withEgress(true);
  assert.ok(on.ok && on.settings.servers.web?.egress === true);
  const off = withEgress(false);
  assert.ok(off.ok && off.settings.servers.web?.egress === false);
  const unset = withEgress(undefined);
  assert.ok(unset.ok && unset.settings.servers.web?.egress === undefined);
  for (const bad of ['yes', 1, null]) {
    const r = withEgress(bad);
    assert.ok(!r.ok && r.reason === 'servers.web.egress must be true or false', String(bad));
  }
});

test('instructions on a server is true or false, for a command or a url server, and passed by default', () => {
  const base = { enabled: true, model: { base_url: 'https://m', name: 'm' } };
  const withInstructions = (instructions: unknown, at: Record<string, unknown> = { command: '/x' }) =>
    interpret({ ...base, servers: { jira: { ...at, display: 'Jira', ...(instructions === undefined ? {} : { instructions }) } } });
  const off = withInstructions(false);
  assert.ok(off.ok && off.settings.servers.jira?.instructions === false);
  const remoteOff = withInstructions(false, { url: 'https://mcp.example.com/v1/mcp' });
  assert.ok(remoteOff.ok && remoteOff.settings.servers.jira?.instructions === false);
  const on = withInstructions(true);
  assert.ok(on.ok && on.settings.servers.jira?.instructions !== false);
  const unset = withInstructions(undefined);
  assert.ok(unset.ok && unset.settings.servers.jira?.instructions !== false);
  for (const bad of ['no', 0, null]) {
    const r = withInstructions(bad);
    assert.ok(!r.ok && r.reason === 'servers.jira.instructions must be true or false', String(bad));
  }
});

test('prompt.file must be an absolute path', () => {
  for (const path of ['prompt.md', './prompt.md', '~/prompt.md']) {
    const r = interpret({ ...minimal, prompt: { file: path } });
    assert.ok(!r.ok && r.reason === 'prompt.file must be an absolute path', path);
  }
  const ok = interpret({ ...minimal, prompt: { file: '/etc/ood/config/apps/ood-agent/prompt.md' } });
  assert.ok(ok.ok && ok.settings.prompt.file === '/etc/ood/config/apps/ood-agent/prompt.md');
});

test('the site prompt is refused outside development unless root owns it and only root can write it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ood-agent-prompt-'));
  const path = join(dir, 'prompt.md');
  writeFileSync(path, '  Mention the help desk.\n', { mode: 0o644 });
  if (process.getuid?.() !== 0) assert.throws(() => readSitePrompt(path, true), /owned by root and writable only by root/);
  assert.equal(readSitePrompt(path, false), 'Mention the help desk.');
  assert.throws(() => readSitePrompt(dir, false), /not a file/);
  assert.throws(() => readSitePrompt(join(dir, 'missing.md'), false), /ENOENT/);
});

test('at most the first 32 KiB of the site prompt is read, without a cut character', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ood-agent-prompt-'));
  const path = join(dir, 'prompt.md');
  // A two-byte character straddles the limit.
  writeFileSync(path, 'a'.repeat(MAX_SITE_PROMPT_BYTES - 1) + 'é' + 'b'.repeat(100));
  const read = readSitePrompt(path, false);
  assert.equal(read, 'a'.repeat(MAX_SITE_PROMPT_BYTES - 1));
  writeFileSync(path, 'c'.repeat(MAX_SITE_PROMPT_BYTES));
  assert.equal(readSitePrompt(path, false).length, MAX_SITE_PROMPT_BYTES);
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

test('a profile may change presentation and narrow, never loosen, and forProfile applies it', () => {
  const base = {
    ...minimal,
    tools: { writes: ['list_files'], off: ['delete_file'] },
    servers: { xdmod: { command: '/x', display: 'XDMoD' } },
    approvals: { injection_check: 'cards' },
    limits: { steps_per_turn: 10 },
    ui: { name: 'Research Assistant', starters: ['a'] },
    profiles: {
      classroom: {
        ui: { name: 'Class Assistant', starters: ['b', 'c'] },
        tools: { off: ['submit_job'], writes: ['read_file'] },
        servers_off: ['xdmod'],
        approvals: { injection_check: 'all' },
        limits: { steps_per_turn: 4 },
      },
      empty: null,
    },
  };
  const loaded = interpret(base);
  assert.ok(loaded.ok, JSON.stringify(loaded));
  const top = loaded.settings;
  const cls = forProfile(top, 'classroom');
  assert.equal(cls.ui.name, 'Class Assistant');
  assert.deepEqual(cls.ui.starters, ['b', 'c']);
  assert.deepEqual(cls.tools.off.sort(), ['delete_file', 'submit_job']);
  assert.deepEqual(cls.tools.writes.sort(), ['list_files', 'read_file']);
  assert.deepEqual(Object.keys(cls.servers), []);
  assert.equal(cls.approvals.injection_check, 'all');
  assert.equal(cls.limits.steps_per_turn, 4);
  assert.equal(cls.source, top.source, 'a profile never changes the model');
  assert.equal(forProfile(top, 'empty').ui.name, 'Research Assistant');
  assert.equal(forProfile(top, 'nonesuch'), top, 'a name the settings do not define gives the top level');
  assert.equal(forProfile(top, undefined), top);

  const refused: [Record<string, unknown>, RegExp][] = [
    [{ classroom: { model: { name: 'other' } } }, /unknown setting profiles.classroom.model/],
    [{ classroom: { ui: { colour: 'x' } } }, /unknown setting profiles.classroom.ui.colour/],
    [{ classroom: { ui: { theme: { border: '#fff' } } } }, /unknown setting profiles.classroom.ui.theme.border/],
    [{ classroom: { ui: { support_url: 'ftp://x' } } }, /profiles.classroom.ui.support_url must be/],
    [{ classroom: { approvals: { injection_check: 'off' } } }, /at least as strict/],
    [{ classroom: { limits: { steps_per_turn: 20 } } }, /at most the top level/],
    [{ classroom: { servers_off: ['nonesuch'] } }, /not a configured server/],
    [{ classroom: { tools: { off: ['other__x'] } } }, /does not start with a configured server/],
    [{ 'bad name': {} }, /a profile name is/],
    [{ classroom: { limits: { turn_seconds: 200 } } }, /write_seconds must be less than/],
  ];
  for (const [profiles, reason] of refused) {
    const result = interpret({ ...base, profiles });
    assert.equal(result.ok, false, JSON.stringify(profiles));
    assert.match((result as { reason: string }).reason, reason);
  }
});

test('tools.off is read like tools.writes', () => {
  const loaded = interpret({ ...minimal, tools: { off: ['submit_job'] } });
  assert.ok(loaded.ok);
  assert.deepEqual(loaded.settings.tools.off, ['submit_job']);
  assert.equal(interpret({ ...minimal, tools: { off: ['other__x'] } }).ok, false);
});

test('oauth settings are read with portal as the callback, and offline_access only with refresh', () => {
  const base = { enabled: true, model: { base_url: 'https://m', name: 'm' } };
  const loaded = interpret({ ...base, servers: { xdmod: { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, refresh: true, token: 'transfer.example.org' } } } } });
  if (!loaded.ok) throw new Error(loaded.reason);
  const connect = loaded.settings.servers.xdmod!.connect!;
  assert.equal(connect.sign_in, 'oauth');
  assert.equal(connect.oauth?.callback, 'portal');
  assert.deepEqual(connect.oauth?.scopes, ['openid'], 'refresh adds no scope; access_type=offline asks for it');
  assert.ok(interpret({ ...base, servers: { xdmod: { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, scopes: ['openid', 'offline_access'], refresh: true } } } } }).ok, 'a provider that wants the offline_access scope gets it with refresh');
  assert.equal(connect.oauth?.token, 'transfer.example.org');
  assert.equal(connect.url, undefined);
  const paste = interpret({ ...base, servers: { xdmod: { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, callback: 'paste', redirect_uri: 'https://auth.example.org/code' } } } } });
  assert.ok(paste.ok, 'a pasted code comes back to the provider\'s own page');
  assert.ok(!interpret({ ...base, servers: { xdmod: { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, token_url: 'http://127.0.0.1:8080/token' } } } } }).ok, 'http to this host outside development is refused');
  assert.ok(interpret({ ...base, servers: { xdmod: { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, token_url: 'http://127.0.0.1:8080/token' } } } } }, true).ok, 'and allowed in development, for a test provider');
  const local = (redirect_uri: string) => interpret({ ...base, servers: { xdmod: { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, redirect_uri } } } } }).ok;
  assert.ok(local('http://localhost:8080/pun/sys/ood-agent/api/connect/xdmod/callback'), 'a portal at http://localhost, such as the try-it image, may be the callback');
  assert.ok(!local('http://ondemand.example.edu/pun/sys/ood-agent/api/connect/xdmod/callback'), 'but no other plain http one');
});

test('a Globus scope may list its dependent scopes, which a space separates, inside [...]', () => {
  const base = { enabled: true, model: { base_url: 'https://m', name: 'm' } };
  const oauth = {
    authorize_url: 'https://p.example/authorize', token_url: 'https://p.example/token', client_id: 'client-1',
    redirect_uri: 'https://ondemand.example.edu/pun/sys/ood-agent/api/connect/xdmod/callback',
  };
  const globus = 'urn:globus:auth:scope:transfer.api.globus.org:all[*https://auth.globus.org/scopes/a/data_access *https://auth.globus.org/scopes/b/data_access]';
  assert.ok(interpret({ ...base, servers: { xdmod: { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...oauth, scopes: ['openid', globus] } } } } }).ok);
  const loose = interpret({ ...base, servers: { xdmod: { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...oauth, scopes: ['openid email'] } } } } });
  assert.ok(!loose.ok && /outside \[\.\.\.\]/.test(loose.reason), 'a space outside [...] is still two scopes in one');
  const nested = 'https://auth.globus.org/scopes/flow/flow_user[*urn:globus:auth:scope:transfer.api.globus.org:all[*https://auth.globus.org/scopes/a/data_access] *https://auth.globus.org/scopes/b/data_access]';
  assert.ok(interpret({ ...base, servers: { xdmod: { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...oauth, scopes: [nested] } } } } }).ok, 'dependent scopes nest');
  assert.ok(!interpret({ ...base, servers: { xdmod: { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...oauth, scopes: ['a[b\nc]'] } } } } }).ok, 'no other whitespace, even inside');
});

test('tools.reads names tools by their full offered name, never one in tools.writes, and only at the top level', () => {
  const base = { enabled: true, model: { base_url: 'https://m', name: 'm' }, servers: { globus: { command: '/x', display: 'Globus' } } };
  const ok = interpret({ ...base, tools: { reads: ['globus__globus_transfer_list_directory'] } });
  if (!ok.ok) throw new Error(ok.reason);
  assert.deepEqual(ok.settings.tools.reads, ['globus__globus_transfer_list_directory']);
  assert.deepEqual(interpret({ ...base }).ok && (interpret({ ...base }) as { settings: { tools: { reads: string[] } } }).settings.tools.reads, [], 'empty by default');
  const other = interpret({ ...base, tools: { reads: ['nosuch__list_things'] } });
  assert.ok(!other.ok, 'a server that is not configured');
  const both = interpret({ ...base, tools: { reads: ['globus__globus_transfer_list_directory'], writes: ['globus__globus_transfer_list_directory'] } });
  assert.ok(!both.ok && /both name/.test(both.reason));
  const profiled = interpret({ ...base, profiles: { classroom: { tools: { reads: ['globus__globus_transfer_list_directory'] } } } });
  assert.ok(!profiled.ok, 'a profile may only narrow, so it cannot vouch for reads');
  const narrowed = interpret({ ...base, tools: { reads: ['globus__globus_transfer_list_directory'] }, profiles: { classroom: { tools: { writes: ['globus__globus_transfer_list_directory'] } } } });
  if (!narrowed.ok) throw new Error(narrowed.reason);
  assert.deepEqual(forProfile(narrowed.settings, 'classroom').tools.reads, [], "a profile's tools.writes takes a read back");
});

test('a server is a command or a url: a url is https, or http to this host with local_http, and takes no command, args or env', () => {
  const base = { enabled: true, model: { base_url: 'https://m', name: 'm' } };
  const read = (docs: Record<string, unknown>) => interpret({ ...base, servers: { docs: { display: 'Docs', ...docs } } });
  const good = read({ url: 'https://mcp.example.edu/documentation/mcp' });
  if (!good.ok) throw new Error(good.reason);
  assert.deepEqual([good.settings.servers.docs!.url, good.settings.servers.docs!.command], ['https://mcp.example.edu/documentation/mcp', undefined]);
  const refused = (docs: Record<string, unknown>, reason: RegExp) => {
    const r = read(docs);
    assert.ok(!r.ok, JSON.stringify(docs));
    assert.match(r.reason, reason);
  };
  refused({ url: 'http://docs.example.edu/mcp' }, /https address/);
  refused({ url: 'http://127.0.0.1:3014/mcp' }, /local_http: true/);
  assert.ok(read({ url: 'http://127.0.0.1:3014/mcp', local_http: true }).ok, 'a service on this host, with local_http');
  refused({ url: 'http://localhost:3014/mcp', local_http: true }, /not localhost/);
  const slash = read({ url: 'https://mcp.example.edu/mcp/' });
  assert.ok(slash.ok && slash.settings.servers.docs!.url === 'https://mcp.example.edu/mcp/', 'kept as written, slash and all');
  assert.ok(read({ url: 'http://localhost:443/mcp' }).ok, 'a port only root can listen on');
  refused({ url: 'https://mcp.example.edu/mcp', command: '/bin/docs' }, /a command or a url/);
  refused({ url: 'https://mcp.example.edu/mcp', args: ['x'] }, /args is for a server run by command/);
  refused({ url: 'https://mcp.example.edu/mcp', env: ['X'] }, /env is for a server run by command/);
  refused({ url: 'https://mcp.example.edu/mcp', connect: { sign_in: 'token', url: 'https://x/' } }, /sign_in: oauth/);
  refused({ command: '/bin/docs', local_http: true }, /local_http is for a server at a url/);
  refused({ url: 'https://user:secret@mcp.example.edu/mcp' }, /user name or password/);
  refused({}, /command/);
});

test('an oauth sign-in can hand its token over in a Globus token file', () => {
  const r = interpret({ enabled: true, model: { base_url: 'https://m', name: 'm' }, servers: { xdmod: { command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...OAUTH, token: 'transfer.api.globus.org' }, pass_as: { file: 'GLOBUS_TOKEN_FILE', format: 'globus' } } } } });
  if (!r.ok) throw new Error(r.reason);
  assert.deepEqual(r.settings.servers.xdmod!.connect!.pass_as, { file: 'GLOBUS_TOKEN_FILE', format: 'globus' });
});

const urlOauth = {
  authorize_url: 'https://auth.atlassian.com/authorize',
  token_url: 'https://auth.atlassian.com/oauth/token',
  client_id: 'https://a.example/client.json',
  scopes: ['read:me', 'offline_access'],
  refresh: true,
  redirect_uri: 'https://ood.example.edu/pun/sys/ood-agent/api/connect/jira/callback',
};
const urlServers = (server: Record<string, unknown>) => ({ enabled: true, model: { base_url: 'https://m', name: 'm' }, servers: { jira: server } });
const jira = (connectExtra: Record<string, unknown> = {}, oauthExtra: Record<string, unknown> = {}, serverExtra: Record<string, unknown> = {}) => urlServers({
  url: 'https://mcp.atlassian.com/v2/mcp', display: 'Jira', ...serverExtra,
  connect: { sign_in: 'oauth', oauth: { ...urlOauth, ...oauthExtra }, ...connectExtra },
});

test('url server: connect with oauth loads', () => {
  const loaded = interpret(jira());
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.reason);
  const connecting = loaded.settings.servers.jira?.connect;
  assert.equal(connecting?.sign_in, 'oauth');
  assert.equal(connecting?.oauth?.resource, 'https://mcp.atlassian.com/v2/mcp');
  assert.equal(connecting?.check, undefined);
});

test('url server: resource', () => {
  const resource = (value: unknown) => interpret(jira({}, { resource: value }));
  const same = resource('https://mcp.atlassian.com/v2/mcp/');
  assert.ok(same.ok);
  assert.equal(same.settings.servers.jira?.connect?.oauth?.resource, 'https://mcp.atlassian.com/v2/mcp/');
  const off = resource(false);
  assert.ok(off.ok);
  assert.equal(off.settings.servers.jira?.connect?.oauth?.resource, undefined);
  const other = resource('https://other.example/mcp');
  assert.ok(!other.ok && /same origin/.test(other.reason), String(!other.ok && other.reason));
  assert.ok(!resource('http://mcp.atlassian.com/v2/mcp').ok);
});

test('url server: connect refusals', () => {
  const refused = (label: string, raw: unknown, pattern: RegExp) => {
    const loaded = interpret(raw);
    assert.ok(!loaded.ok && pattern.test(loaded.reason), `${label}: ${loaded.ok ? 'loaded' : loaded.reason}`);
  };
  refused('sign_in token', jira({ sign_in: 'token', oauth: undefined, url: 'https://x/', check: ['c'] }), /sign_in: oauth/);
  refused('pass_as', jira({ pass_as: 'fd' }), /pass_as/);
  refused('check', jira({ check: ['c'] }), /check/);
  refused('oauth.token', jira({}, { token: 'transfer.api.globus.org' }), /oauth\.token/);
  refused('local_http', urlServers({ url: 'http://127.0.0.1:8001/mcp', local_http: true, display: 'Jira', connect: { sign_in: 'oauth', oauth: urlOauth } }), /https/);
});

test('command server: resource', () => {
  const command = (oauth: Record<string, unknown>) => interpret(urlServers({ command: '/x', display: 'X', connect: { sign_in: 'oauth', oauth: { ...urlOauth, ...oauth } } }));
  const set = command({ resource: 'https://x.example' });
  assert.ok(set.ok);
  assert.equal(set.settings.servers.jira?.connect?.oauth?.resource, 'https://x.example');
  const unset = command({});
  assert.ok(unset.ok);
  assert.equal(unset.settings.servers.jira?.connect?.oauth?.resource, undefined);
});

test('allowHttpConnect is for tests only', () => {
  const http = urlServers({ url: 'http://127.0.0.1:8001/mcp', local_http: true, display: 'Jira', connect: { sign_in: 'oauth', oauth: urlOauth } });
  for (const development of [false, true]) {
    const refused = interpret(http, development);
    assert.ok(!refused.ok && /https/.test(refused.reason), `development ${development}`);
  }
  const allowed = interpret(http, false, { allowHttpConnect: true });
  assert.ok(allowed.ok, allowed.ok ? '' : allowed.reason);
  assert.equal(allowed.settings.servers.jira?.connect?.oauth?.resource, 'http://127.0.0.1:8001/mcp');
});
