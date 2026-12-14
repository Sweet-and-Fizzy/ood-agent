import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/http/app.js';
import { buildState } from '../server/state.js';

function settingsFile(body: string): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), 'ood-agent-main-'));
  const path = join(dir, 'settings.yml');
  writeFileSync(path, body);
  return { ...process.env, OOD_AGENT_ENV: 'test', OOD_AGENT_CONFIG: path, OOD_AGENT_STORE: join(dir, 'store') };
}

async function config(env: NodeJS.ProcessEnv): Promise<{ enabled: boolean }> {
  const state = buildState(env);
  const app = createApp({ base: '/pun/sys/ood-agent', publicDir: tmpdir(), state });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    return (await (await fetch(`http://127.0.0.1:${port}/pun/sys/ood-agent/api/config`)).json()) as { enabled: boolean };
  } finally {
    server.close();
  }
}

test('main: catalog settings start with one entry key missing', async () => {
  const env = settingsFile(`
enabled: true
models:
  general:
    base_url: https://llm.example.edu/v1
    name: m
    class: general
    window_tokens: 32768
    api_key_file: ~/.config/ondemand/ood-agent/no-such-key-for-test
model_access:
  rules:
    - use: [general]
`);
  const state = buildState(env);
  assert.ok(state.enabled, state.enabled ? "" : state.reason);
  assert.ok(state.models, 'the app state carries the pool for the project choice');
  assert.equal((await config(env)).enabled, true);
});

test('main: a single-model settings file still starts as before', async () => {
  const env = settingsFile(`
enabled: true
model:
  base_url: https://llm.example.edu/v1
  name: m
`);
  const state = buildState(env);
  assert.ok(state.enabled, state.enabled ? "" : state.reason);
  assert.equal(state.models, undefined);
  assert.equal((await config(env)).enabled, true);
});
