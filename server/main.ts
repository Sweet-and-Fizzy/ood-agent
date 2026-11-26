// Starts the per-user server. Settings that cannot be read or understood
// leave the app off: the page loads and says the assistant is not available,
// and the reason goes to the log.
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Runner, SHUTDOWN, type StartServer } from './agent/run.js';
import { Connections, serverEnv } from './connect.js';
import { createApp, type AppState } from './http/app.js';
import { ModelClient } from './model/client.js';
import { loadSettings, readModelKey } from './settings.js';
import { Store, defaultRoot } from './store/conversations.js';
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
  const connections = new Connections();
  const timeoutMs = settings.limits.read_seconds * 1000;
  // ood-api keeps the agent's whole environment. Any other server gets only
  // the names in serverEnv, and its token, read now, on descriptor 3.
  const startServer: StartServer = async (name, env = {}) => {
    if (name === '') return ToolChild.start(settings.ood_api.command, [], { ...process.env, ...env }, timeoutMs);
    const server = settings.servers[name];
    if (!server) throw new Error(`there is no tool server ${name}`);
    const token = server.connect ? connections.get(server.connect.kind) : undefined;
    return ToolChild.start(server.command, server.args, serverEnv(server, process.env, env), timeoutMs, token);
  };
  const runner = new Runner({
    settings,
    store,
    model: new ModelClient({ baseURL: settings.model.base_url, model: settings.model.name, apiKey, timeoutMs: settings.limits.model_seconds * 1000, maxTokens: settings.context.max_tokens }),
    startServer,
    servers: ['', ...Object.keys(settings.servers)],
  });
  return { enabled: true, settings, store, runner, connections, probe: startServer };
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

// On Passenger's stop, turns still running are stopped, so each saves what
// it had written, marked interrupted; a turn that had written nothing gets a
// note saying it was cut off. Writes still running are given time to finish
// and be saved. A turn saves its text as soon as it is stopped; the wait is
// for it to end before the note is decided, and is kept under the second or
// so that Restart Web Server allows.
process.on('SIGTERM', () => {
  server.close();
  const stopping = async (): Promise<void> => {
    if (!appState.enabled) return;
    await appState.runner.cutOff(await app.stopTurns(SHUTDOWN, 800));
    await appState.runner.settled();
  };
  void stopping().finally(() => process.exit(0));
});
