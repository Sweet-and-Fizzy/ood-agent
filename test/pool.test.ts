import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ModelError } from '../server/model/client.js';
import type { Access } from '../server/models/access.js';
import type { ModelCatalog } from '../server/models/catalog.js';
import { ModelPool, type PoolOptions } from '../server/models/pool.js';
import { interpret } from '../server/settings.js';

const MISCONFIGURED = "The model isn't set up correctly for your account. Contact your site's support.";

const models = (): Record<string, Record<string, unknown>> => ({
  general: { base_url: 'https://llm.example.edu/v1', name: 'qwen-122b', class: 'general', window_tokens: 131072, check: 'general-check' },
  'general-small': { base_url: 'https://llm2.example.edu/v1', name: 'qwen-8b', class: 'general', window_tokens: 32768, check: 'general-small' },
  'general-check': { base_url: 'https://llm2.example.edu/v1', name: 'qwen-8b', class: 'general', window_tokens: 32768 },
  secure: { base_url: 'https://secure-llm.example.edu/v1', name: 'qwen-122b', class: 'restricted', window_tokens: 131072, check: 'secure' },
  'osc-project': { base_url: 'https://{project}.ai-beta.osc.edu/api', name: 'qwen35-122b-fp8', class: 'general', window_tokens: 40960, project_groups: 'PZS[0-9]+', check: 'osc-project' },
});

function catalog(change: (m: Record<string, Record<string, unknown>>) => void = () => {}): ModelCatalog {
  const m = models();
  change(m);
  const loaded = interpret({ enabled: true, models: m, model_access: { rules: [{ use: ['general', 'general-small'], checks: ['general-check'] }] } }, false);
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.reason);
  assert.ok(loaded.settings.source.kind === 'catalog');
  return loaded.settings.source.catalog;
}

const ok = (entries: string[], restricted = false): Access => ({ ok: true, entries, restricted, checkable: [...entries, 'general-check', 'other-project'] });

interface Built { baseURL: string; model: string; apiKey?: string; timeoutMs: number }

function harness(cat: ModelCatalog = catalog(), options: PoolOptions = {}) {
  const built: Built[] = [];
  const clock = { ms: 1_000_000 };
  const home = mkdtempSync(join(tmpdir(), 'pool-'));
  mkdirSync(join(home, '.config', 'ondemand'), { recursive: true });
  const pool = new ModelPool(cat, {
    home,
    now: () => clock.ms,
    downSeconds: 60,
    makeClient: (o) => {
      built.push(o);
      return { reply: async () => ({ text: '', toolCalls: [], cutOff: false }) };
    },
    ...options,
  });
  const select = (input: { access: Access; groups?: string[]; pin?: unknown; project?: string; timeoutMs?: number; checking?: boolean }) =>
    pool.select({ groups: [], timeoutMs: 120000, checking: true, ...input });
  return { pool, built, clock, home, select };
}

function key(home: string, name: string, body = 'secret'): string {
  const path = join(home, '.config', 'ondemand', name);
  writeFileSync(path, body);
  chmodSync(path, 0o600);
  return `~/.config/ondemand/${name}`;
}

test('pool: first available, no pin', () => {
  const { select } = harness();
  const got = select({ access: ok(['general', 'general-small']) });
  assert.ok(got.ok);
  assert.equal(got.choice.entry.id, 'general');
  assert.equal(got.choice.host, 'llm.example.edu');
  assert.deepEqual(got.pin, { entry: 'general', class: 'general' });
  assert.equal(got.choice.moved, undefined);
  assert.equal(got.choice.check.name, 'qwen-8b');
});

test('pool: down falls back in order, and recovers', () => {
  const { pool, clock, select } = harness();
  pool.markDown('general');
  const second = select({ access: ok(['general', 'general-small']) });
  assert.ok(second.ok);
  assert.equal(second.choice.entry.id, 'general-small');
  clock.ms += 60_000;
  const again = select({ access: ok(['general', 'general-small']) });
  assert.ok(again.ok);
  assert.equal(again.choice.entry.id, 'general');
});

test('pool: pinned entry kept; moves record why', () => {
  const { pool, select } = harness();
  const pin = { entry: 'general', class: 'general' };
  const kept = select({ access: ok(['general-small', 'general']), pin });
  assert.ok(kept.ok);
  assert.equal(kept.choice.entry.id, 'general');
  assert.equal(kept.choice.moved, undefined);
  pool.markDown('general');
  const down = select({ access: ok(['general', 'general-small']), pin });
  assert.ok(down.ok);
  assert.equal(down.choice.entry.id, 'general-small');
  assert.deepEqual(down.choice.moved, { from: 'general', why: 'unavailable' });
  assert.deepEqual(down.pin, { entry: 'general-small', class: 'general' });
  const gone = select({ access: ok(['general-small']), pin });
  assert.ok(gone.ok);
  assert.equal(gone.choice.moved?.why, 'access');
  assert.equal(gone.choice.moved?.from, 'general');
});

test('pool: never to a looser class', () => {
  const { select } = harness();
  const got = select({ access: ok(['general']), pin: { entry: 'secure', class: 'restricted' } });
  assert.ok(!got.ok);
  assert.equal(got.reason, 'access_changed');
  assert.match(got.message, /Your access to models has changed/);
});

test('pool: unavailable when every entry of an allowed class is down', () => {
  const { pool, select } = harness();
  pool.markDown('general');
  pool.markDown('general-small');
  const got = select({ access: ok(['general', 'general-small']), pin: { entry: 'general', class: 'general' } });
  assert.ok(!got.ok);
  assert.equal(got.reason, 'unavailable');
  assert.equal(got.message, 'The model this conversation uses is unavailable right now. Try again later, or start a new conversation.');
});

test('pool: up to a stricter class', () => {
  const { select } = harness();
  const got = select({ access: ok(['secure'], true), pin: { entry: 'general', class: 'general' } });
  assert.ok(got.ok);
  assert.equal(got.choice.entry.id, 'secure');
  assert.equal(got.pin.class, 'restricted');
  assert.equal(got.choice.moved?.why, 'access');
});

test('pool: the stored pin is not trusted', () => {
  const { select } = harness();
  const list = ok(['general', 'secure']);
  for (const pin of ['junk', { entry: 'gone', class: 'general' }, { entry: 'secure', class: 'general' }, { entry: 'general', class: 7 }, null, 5, { class: 'general' }]) {
    assert.doesNotThrow(() => select({ access: list, pin }), JSON.stringify(pin));
  }
  const unknown = select({ access: list, pin: { entry: 'gone', class: 'general' } });
  assert.ok(unknown.ok);
  assert.equal(unknown.choice.entry.id, 'general');
  assert.equal(unknown.choice.moved?.from, 'gone');
  const stricter = select({ access: list, pin: { entry: 'secure', class: 'general' } });
  assert.ok(stricter.ok);
  assert.equal(stricter.choice.entry.id, 'secure');
  assert.equal(stricter.pin.class, 'restricted');
  const looser = select({ access: ok(['general']), pin: { entry: 'secure', class: 'general' } });
  assert.ok(!looser.ok);
  assert.equal(looser.reason, 'access_changed');
  const badClass = select({ access: list, pin: { entry: 'general', class: 7 } });
  assert.ok(badClass.ok);
  assert.equal(badClass.choice.entry.id, 'general');
  // A stored class stricter than the catalog's still holds.
  const held = select({ access: ok(['general']), pin: { entry: 'general', class: 'restricted' } });
  assert.ok(!held.ok);
  assert.equal(held.reason, 'access_changed');
});

test('pool: projects', () => {
  const { pool, built, select } = harness();
  const access = ok(['osc-project', 'general']);
  const groups = ['PZS0694', 'PZS0001', 'staff'];
  const choose = select({ access, groups });
  assert.ok(!choose.ok);
  assert.equal(choose.reason, 'choose_project');
  assert.deepEqual(choose.projects, ['pzs0001', 'pzs0694']);
  const picked = select({ access, groups, project: 'pzs0694' });
  assert.ok(picked.ok);
  assert.equal(picked.choice.project, 'pzs0694');
  assert.equal(picked.choice.host, 'pzs0694.ai-beta.osc.edu');
  assert.deepEqual(picked.pin, { entry: 'osc-project', class: 'general', project: 'pzs0694' });
  assert.equal(built.at(-1)?.baseURL, 'https://pzs0694.ai-beta.osc.edu/api');
  const wrong = select({ access, groups, project: 'pzs9999' });
  assert.ok(!wrong.ok);
  assert.equal(wrong.reason, 'choose_project');
  const one = select({ access, groups: ['PZS0001'] });
  assert.ok(one.ok);
  assert.equal(one.choice.project, 'pzs0001');
  const none = select({ access, groups: ['staff'] });
  assert.ok(none.ok);
  assert.equal(none.choice.entry.id, 'general');

  const pin = { entry: 'osc-project', class: 'general', project: 'pzs0694' };
  const kept = select({ access, groups, pin });
  assert.ok(kept.ok);
  assert.equal(kept.choice.project, 'pzs0694');
  const left = select({ access, groups: ['PZS0001'], pin });
  assert.ok(!left.ok);
  assert.equal(left.reason, 'access_changed');
  pool.markDown('osc-project', 'pzs0694');
  const down = select({ access, groups, pin });
  assert.ok(!down.ok);
  assert.equal(down.reason, 'unavailable');
  const other = select({ access, groups, project: 'pzs0001' });
  assert.ok(other.ok, 'another project of the same entry is not down');
  assert.equal(other.choice.project, 'pzs0001');
  const plain = select({ access: ok(['general-small', 'osc-project']), groups, pin: { entry: 'general', class: 'general' } });
  assert.ok(plain.ok);
  assert.equal(plain.choice.entry.id, 'general-small');
  pool.markDown('general-small');
  const stuck = select({ access: ok(['general-small', 'osc-project']), groups, pin: { entry: 'general', class: 'general' } });
  assert.ok(!stuck.ok, 'a plain pin never moves to a project entry');
  assert.equal(stuck.reason, 'unavailable');
});

test('pool: projectChoices', () => {
  const { pool } = harness();
  const groups = ['PZS0694', 'PZS0001'];
  assert.deepEqual(pool.projectChoices({ access: ok(['osc-project', 'general']), groups, checking: true }), ['pzs0001', 'pzs0694']);
  assert.equal(pool.projectChoices({ access: ok(['general', 'osc-project']), groups, checking: true }), undefined);
  assert.equal(pool.projectChoices({ access: ok(['osc-project', 'general']), groups: ['PZS0001'], checking: true }), undefined);
  assert.equal(pool.projectChoices({ access: { ok: false, message: 'no' }, groups, checking: true }), undefined);
});

test('pool: keys', () => {
  const lines: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const home = mkdtempSync(join(tmpdir(), 'pool-keys-'));
    mkdirSync(join(home, '.config', 'ondemand'), { recursive: true });
    const { clock, select, home: used } = harness(
      catalog((m) => {
        m.general!.api_key_file = '~/.config/ondemand/general.key';
      }),
      { home },
    );
    assert.equal(used === home, false);
    const access = ok(['general', 'general-small']);
    const first = select({ access });
    assert.ok(first.ok);
    assert.equal(first.choice.entry.id, 'general-small');
    select({ access });
    select({ access });
    assert.equal(lines.filter((l) => l.startsWith('ood-agent: models: general:')).length, 1, lines.join(''));
    assert.ok(lines.every((l) => !l.includes('secret')));
    // The key appears, but not until the retry time.
    key(home, 'general.key');
    assert.equal((select({ access }) as { choice: { entry: { id: string } } }).choice.entry.id, 'general-small');
    clock.ms += 60_000;
    const later = select({ access });
    assert.ok(later.ok);
    assert.equal(later.choice.entry.id, 'general');
  } finally {
    process.stderr.write = original;
  }
});

test('pool: every key missing is misconfigured', () => {
  const original = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const { select } = harness(
      catalog((m) => {
        m.general!.api_key_file = '~/.config/ondemand/a.key';
        m['general-small']!.api_key_file = '~/.config/ondemand/b.key';
      }),
    );
    const got = select({ access: ok(['general', 'general-small']) });
    assert.ok(!got.ok);
    assert.equal(got.reason, 'misconfigured');
    assert.equal(got.message, MISCONFIGURED);
  } finally {
    process.stderr.write = original;
  }
});

test('pool: check fails closed', () => {
  const original = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const { select } = harness(
      catalog((m) => {
        m['general-check']!.api_key_file = '~/.config/ondemand/missing.key';
      }),
    );
    const got = select({ access: ok(['general', 'general-small']) });
    assert.ok(got.ok);
    assert.equal(got.choice.entry.id, 'general-small');
  } finally {
    process.stderr.write = original;
  }
});

test('pool: the key is sent as the entry key and clients are reused per timeout', () => {
  const home = mkdtempSync(join(tmpdir(), 'pool-reuse-'));
  mkdirSync(join(home, '.config', 'ondemand'), { recursive: true });
  const file = key(home, 'general.key', 'abc\n');
  const { built, select } = harness(
    catalog((m) => {
      m.general!.api_key_file = file;
    }),
    { home },
  );
  const access = ok(['general']);
  const a = select({ access, timeoutMs: 120000 });
  const b = select({ access, timeoutMs: 120000 });
  assert.ok(a.ok && b.ok);
  assert.equal(a.choice.client, b.choice.client);
  const generalBuilds = () => built.filter((o) => o.baseURL === 'https://llm.example.edu/v1');
  assert.equal(generalBuilds().length, 1);
  assert.equal(generalBuilds()[0]?.apiKey, 'abc');
  const c = select({ access, timeoutMs: 60000 });
  assert.ok(c.ok);
  assert.notEqual(c.choice.client, a.choice.client);
  assert.equal(generalBuilds().length, 2);
});

test('pool: failsOver', () => {
  const failed = (status?: number, network?: boolean) => new ModelError('failed', 'x', false, undefined, status, network);
  for (const status of [408, 429, 500, 502, 503, 599]) assert.equal(ModelPool.failsOver(failed(status)), true, String(status));
  assert.equal(ModelPool.failsOver(failed(undefined, true)), true);
  for (const status of [400, 401, 403, 404, 422, 413]) assert.equal(ModelPool.failsOver(failed(status)), false, String(status));
  assert.equal(ModelPool.failsOver(new ModelError('failed', 'x', true, undefined, 500)), false);
  assert.equal(ModelPool.failsOver(new ModelError('stopped', 'x')), false);
  assert.equal(ModelPool.failsOver(new ModelError('timeout', 'x')), false);
  assert.equal(ModelPool.failsOver(failed()), false);
});

test('pool: a check entry must accept the project too', () => {
  const { select } = harness(
    catalog((m) => {
      m['osc-project']!.check = 'other-project';
      m['other-project'] = { base_url: 'https://{project}.other.example.edu/api', name: 'small', class: 'general', window_tokens: 8192, project_groups: 'ABC[0-9]+', check: 'other-project' };
    }),
  );
  const access = ok(['osc-project', 'general']);
  const refused = select({ access, groups: ['PZS0694'] });
  assert.ok(refused.ok);
  assert.equal(refused.choice.entry.id, 'general', 'the check entry does not know this project, so the entry is unavailable');
  const both = select({ access, groups: ['PZS0694', 'ABC1'], project: 'pzs0694' });
  assert.ok(both.ok);
  assert.equal(both.choice.entry.id, 'general', 'the check entry\'s pattern does not cover pzs0694');
  const fine = harness(
    catalog((m) => {
      m['osc-project']!.check = 'other-project';
      m['other-project'] = { base_url: 'https://{project}.other.example.edu/api', name: 'small', class: 'general', window_tokens: 8192, project_groups: 'PZS[0-9]+', check: 'other-project' };
    }),
  ).select({ access, groups: ['PZS0694'] });
  assert.ok(fine.ok);
  assert.equal(fine.choice.project, 'pzs0694');
});

test('pool: a rotated key replaces the cached client', () => {
  const home = mkdtempSync(join(tmpdir(), 'pool-rotate-'));
  mkdirSync(join(home, '.config', 'ondemand'), { recursive: true });
  const file = key(home, 'general.key', 'one');
  const { built, select } = harness(
    catalog((m) => {
      m.general!.api_key_file = file;
    }),
    { home },
  );
  const access = ok(['general']);
  const a = select({ access });
  key(home, 'general.key', 'two');
  const b = select({ access });
  const c = select({ access });
  assert.ok(a.ok && b.ok && c.ok);
  assert.notEqual(a.choice.client, b.choice.client);
  assert.equal(b.choice.client, c.choice.client);
  assert.deepEqual(built.filter((o) => o.baseURL === 'https://llm.example.edu/v1').map((o) => o.apiKey), ['one', 'two']);
});

test('pool: an entry that is down is replaced only within its class, never by a stricter one', () => {
  const { pool, built, select } = harness();
  pool.markDown('general');
  const got = select({ access: ok(['general', 'secure']), pin: { entry: 'general', class: 'general' } });
  assert.ok(!got.ok);
  assert.equal(got.reason, 'unavailable');
  assert.ok(!built.some((b) => b.baseURL.includes('secure-llm')), 'nothing was sent toward the stricter entry');
  const again = select({ access: ok(['general', 'secure']), pin: { entry: 'general', class: 'general' } });
  assert.ok(!again.ok);
});

test('pool: a pin with a project never moves to another entry', () => {
  const { select } = harness();
  const groups = ['PZS0001'];
  const list = ok(['general', 'osc-project']);
  for (const entry of ['gone', 'general']) {
    const got = select({ access: list, groups, pin: { entry, class: 'general', project: 'pzs0001' } });
    assert.ok(!got.ok, entry);
    assert.equal(got.reason, 'access_changed', entry);
  }
});

test('pool: a plain pin whose entry is gone, with only {project} entries left, is an access change', () => {
  const { select } = harness();
  const got = select({ access: ok(['osc-project']), groups: ['PZS0001'], pin: { entry: 'gone', class: 'general' } });
  assert.ok(!got.ok);
  assert.equal(got.reason, 'access_changed');
});

test('pool: with the injection check off, the check entry needs no key', () => {
  const withKeys = catalog((m) => {
    m['general-check'] = { ...m['general-check']!, api_key_file: '~/.config/ondemand/absent-check' };
  });
  const checked = harness(withKeys);
  const refused = checked.select({ access: ok(['general']) });
  assert.ok(!refused.ok && refused.reason === 'misconfigured', 'with the check on, its missing key refuses');
  assert.ok(checked.select({ access: ok(['general']), checking: false }).ok, 'with the check off, it is not read');
});

test('pool: the check follows the caller\'s setting, not the pool\'s', () => {
  const { select } = harness();
  const on = select({ access: ok(['general']), checking: true });
  assert.ok(on.ok);
  assert.equal(on.choice.check.name, 'qwen-8b', 'with checking, the configured check entry');
  const off = select({ access: ok(['general']), checking: false });
  assert.ok(off.ok);
  assert.equal(off.choice.check.name, 'qwen-122b', 'with checking off, nothing is sent to the check entry');
  const outside = select({ access: { ok: true, entries: ['general'], restricted: false, checkable: ['general'] }, checking: true });
  assert.ok(!outside.ok && outside.reason === 'misconfigured', 'a check entry the user\'s rules do not allow is not used');
});

test('pool: an entry listed only for checks is never chosen for chat', () => {
  const { pool, select } = harness();
  pool.markDown('general');
  pool.markDown('general-small');
  const got = select({ access: { ok: true, entries: ['general', 'general-small'], restricted: false, checkable: ['general', 'general-small', 'general-check'] }, pin: { entry: 'general', class: 'general' } });
  assert.ok(!got.ok);
  assert.equal(got.reason, 'unavailable');
});

test('pool: firstEntry skips entries that are down or have no usable project', () => {
  const { pool, select: _s } = harness();
  const access = ok(['osc-project', 'general', 'general-small']);
  const groups = ['PZS0001'];
  assert.equal(pool.firstEntry({ access, groups, checking: true }), 'osc-project');
  pool.markDown('osc-project', 'pzs0001');
  assert.equal(pool.firstEntry({ access, groups, checking: true }), 'general', 'the only project is down');
  pool.markDown('general');
  assert.equal(pool.firstEntry({ access, groups, checking: true }), 'general-small');
  pool.markDown('general-small');
  assert.equal(pool.firstEntry({ access, groups, checking: true }), undefined);
});
