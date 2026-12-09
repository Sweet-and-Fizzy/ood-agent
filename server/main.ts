// Starts the per-user server. Settings that cannot be read or understood
// leave the app off: the page loads and says the assistant is not available,
// and the reason goes to the log.
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Runner, SHUTDOWN, newRunnerShared } from './agent/run.js';
import { Connections, startServerFor } from './connect.js';
import { TokenFiles } from './tools/token-file.js';
import { giveBack } from './oauth.js';
import { createApp, type AppState } from './http/app.js';
import { ModelClient } from './model/client.js';
import { forProfile, loadSettings, readCheckKey, readModelKey, type Settings } from './settings.js';
import { Store, defaultRoot } from './store/conversations.js';
import { ToolChild } from './tools/child.js';
import { setServerDisplays } from './tools/names.js';

function state(): AppState {
  const loaded = loadSettings();
  if (!loaded.ok) return { enabled: false, reason: loaded.reason };
  for (const warning of loaded.warnings) process.stderr.write(`ood-agent: settings: ${warning}\n`);
  const settings = loaded.settings;
  let apiKey: string | undefined;
  try {
    apiKey = readModelKey(settings);
  } catch (error) {
    return { enabled: false, reason: `model key: ${(error as Error).message}` };
  }
  const checkUrl = settings.approvals.injection_base_url;
  // The check's own endpoint is used only where the top level or a profile
  // turns the check on, so a key for it is needed only then.
  const checking = settings.approvals.injection_check !== 'off'
    || Object.values(settings.profiles).some((p) => p.injection_check !== undefined && p.injection_check !== 'off');
  let checkKey: string | undefined;
  if (checkUrl !== undefined && checking) {
    try {
      checkKey = readCheckKey(settings);
    } catch (error) {
      return { enabled: false, reason: `injection check key: ${(error as Error).message}` };
    }
  }
  setServerDisplays(Object.fromEntries(Object.entries(settings.servers).map(([name, server]) => [name, server.display])));
  // OOD_AGENT_STORE is for the release smoke test and development, not a
  // site setting, so it counts only there: sites keep the default, which
  // ood-api's file tools refuse.
  const development = process.env.OOD_AGENT_ENV === 'development' || process.env.OOD_AGENT_ENV === 'test';
  const store = new Store((development ? process.env.OOD_AGENT_STORE : undefined) ?? defaultRoot(settings.storage.host_name));
  store.cleanUp();
  const connections = new Connections();
  const timeoutMs = settings.limits.read_seconds * 1000;
  // ood-api keeps the agent's whole environment.
  // Token files go in the store, which ood-api's file tools refuse, never in /tmp.
  const tokenFiles = new TokenFiles(join(store.root, 'tokens'));
  tokenFiles.cleanUp();
  const startOodApi = (env: Record<string, string>): Promise<ToolChild> => ToolChild.start(settings.ood_api.command, [], { ...process.env, ...env }, timeoutMs);
  const startServer = startServerFor(settings, connections, timeoutMs, startOodApi, process.env, tokenFiles);
  const shared = newRunnerShared();
  // Every profile has the same model and endpoints; a client per runner
  // carries the profile's own limits.model_seconds.
  const runnerFor = (effective: Settings): Runner => new Runner({
    settings: effective,
    store,
    model: new ModelClient({ baseURL: effective.model.base_url, model: effective.model.name, apiKey, timeoutMs: effective.limits.model_seconds * 1000, maxTokens: effective.context.max_tokens }),
    ...(checkUrl !== undefined && checking
      ? { checkModel: new ModelClient({ baseURL: checkUrl, model: effective.approvals.injection_model!, apiKey: checkKey, timeoutMs: effective.limits.model_seconds * 1000 }) }
      : {}),
    startServer,
    servers: ['', ...Object.keys(effective.servers)],
    connections,
    shared,
  });
  const runner = runnerFor(settings);
  // One runner per profile, made when a user first works in it.
  const runners = new Map<string, Runner>();
  const profiled = (name: string | undefined): { settings: Settings; runner: Runner; profile?: string } => {
    if (name === undefined || !Object.hasOwn(settings.profiles, name)) return { settings, runner };
    const effective = forProfile(settings, name);
    let found = runners.get(name);
    if (!found) runners.set(name, (found = runnerFor(effective)));
    return { settings: effective, runner: found, profile: name };
  };
  return { enabled: true, settings, store, runner, connections, probe: startServer, profiled };
}

const appState = state();
if (!appState.enabled) process.stderr.write(`ood-agent: off: ${appState.reason}\n`);
// Node's fetch, which every address the assistant calls goes through, uses a
// proxy from the environment only when NODE_USE_ENV_PROXY is set.
if (['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].some((name) => process.env[name]) && !process.env.NODE_USE_ENV_PROXY) {
  process.stderr.write('ood-agent: a proxy is set in the environment but not used; set NODE_USE_ENV_PROXY=1 beside it, see docs/installation.md\n');
}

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
  // Sign-ins end with the server that holds them: their tokens go back to the
  // provider, as giveBack allows, so a refresh token does not outlive it
  // there, as far as the second allows.
  const signingOut = async (): Promise<void> => {
    if (!appState.enabled) return;
    const all = Object.entries(appState.settings.servers).flatMap(([name, server]) => {
      const credential = appState.connections.credential(name);
      return server.connect?.oauth && credential ? [giveBack(server.connect.oauth, credential)] : [];
    });
    await Promise.race([Promise.allSettled(all), new Promise((resolve) => setTimeout(resolve, 800))]);
  };
  void Promise.allSettled([stopping(), signingOut()]).finally(() => process.exit(0));
});
