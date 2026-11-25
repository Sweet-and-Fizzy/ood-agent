// Starts the per-user server. Settings that cannot be read or understood
// leave the app off: the page loads and says the assistant is not available,
// and the reason goes to the log.
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Runner } from './agent/run.js';
import { createApp, type AppState } from './http/app.js';
import { ModelClient } from './model/client.js';
import { loadSettings, readModelKey } from './settings.js';
import { Store, defaultRoot } from './store/conversations.js';
import { PreferenceStore, defaultPreferencesPath } from './store/preferences.js';
import { ToolChild } from './tools/child.js';

function state(): AppState {
  const loaded = loadSettings();
  if (!loaded.ok) return { enabled: false, reason: loaded.reason };
  const settings = loaded.settings;
  let apiKey: string | undefined;
  try {
    apiKey = readModelKey(settings);
  } catch (error) {
    return { enabled: false, reason: `model key: ${(error as Error).message}` };
  }
  const store = new Store(process.env.OOD_AGENT_STORE ?? defaultRoot(settings.storage.host_name));
  store.cleanUp();
  const startChild = (): Promise<ToolChild> => ToolChild.start(settings.ood_api.command, process.env, settings.limits.read_seconds * 1000);
  const preferences = new PreferenceStore(process.env.OOD_AGENT_PREFERENCES ?? defaultPreferencesPath());
  const runner = new Runner({
    settings,
    store,
    preferences,
    model: new ModelClient({ baseURL: settings.model.base_url, model: settings.model.name, apiKey, timeoutMs: settings.limits.model_seconds * 1000 }),
    startChild,
  });
  return { enabled: true, settings, store, runner, probe: startChild, preferences };
}

const appState = state();
if (!appState.enabled) process.stderr.write(`ood-agent: off: ${appState.reason}\n`);

const app = createApp({
  base: process.env.PASSENGER_BASE_URI ?? '/pun/sys/ood-agent',
  publicDir: join(__dirname, '..', 'public'),
  state: appState,
});
const server = createServer(app);
// A run stream can stay open for the length of a turn.
server.requestTimeout = 0;
server.listen(Number(process.env.PORT ?? 3000));

// On Passenger's stop, writes still running are given time to finish and be saved.
process.on('SIGTERM', () => {
  server.close();
  const settled = appState.enabled ? appState.runner.settled() : Promise.resolve();
  void settled.finally(() => process.exit(0));
});
