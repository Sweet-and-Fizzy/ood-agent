// Builds the per-user server's state from the settings. Settings that cannot
// be read or understood leave the app off: the page loads and says the
// assistant is not available, and the reason goes to the log.
import { join } from 'node:path';
import { Runner, newRunnerShared, type RunnerModels } from './agent/run.js';
import { Connections, startServerFor } from './connect.js';
import { TokenFiles } from './tools/token-file.js';
import type { AppState } from './http/app.js';
import { ModelClient } from './model/client.js';
import { cachedProcessGroups, currentGroups } from './models/groups.js';
import { ModelPool } from './models/pool.js';
import { forProfile, loadSettings, readCheckKey, readModelKey, type Settings } from './settings.js';
import { Store, defaultRoot } from './store/conversations.js';
import { ToolChild } from './tools/child.js';
import { setServerDisplays } from './tools/names.js';

export function buildState(env: NodeJS.ProcessEnv = process.env): AppState {
  // OOD_AGENT_ENV, like OOD_AGENT_STORE below, is for the release smoke test and development.
  const development = env.OOD_AGENT_ENV === 'development' || env.OOD_AGENT_ENV === 'test';
  const loaded = loadSettings(env.OOD_AGENT_CONFIG, !development);
  if (!loaded.ok) return { enabled: false, reason: loaded.reason };
  for (const warning of loaded.warnings) process.stderr.write(`ood-agent: settings: ${warning}\n`);
  const settings = loaded.settings;
  const source = settings.source;
  // With a catalog each entry has its own key and check, read by the pool when the entry is first used, so a
  // key that cannot be read leaves that entry unusable rather than the app off.
  const single = source.kind === 'single' ? source.model : undefined;
  let apiKey: string | undefined;
  if (single) {
    try {
      apiKey = readModelKey(settings);
    } catch (error) {
      return { enabled: false, reason: `model key: ${(error as Error).message}` };
    }
  }
  const checkUrl = single ? settings.approvals.injection_base_url : undefined;
  // The check's own endpoint is used only where the top level or a profile
  // turns the check on, so a key for it is needed only then.
  const checking = single !== undefined && (settings.approvals.injection_check !== 'off'
    || Object.values(settings.profiles).some((p) => p.injection_check !== undefined && p.injection_check !== 'off'));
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
  const store = new Store((development ? env.OOD_AGENT_STORE : undefined) ?? defaultRoot(settings.storage.host_name));
  store.cleanUp();
  const connections = new Connections();
  const timeoutMs = settings.limits.read_seconds * 1000;
  // ood-api keeps the agent's whole environment.
  // Token files go in the store, which ood-api's file tools refuse, never in /tmp.
  const tokenFiles = new TokenFiles(join(store.root, 'tokens'));
  tokenFiles.cleanUp();
  const startOodApi = (toolEnv: Record<string, string>): Promise<ToolChild> => ToolChild.start(settings.ood_api.command, [], { ...process.env, ...toolEnv }, timeoutMs);
  const startServer = startServerFor(settings, connections, timeoutMs, startOodApi, env, tokenFiles);
  const shared = newRunnerShared();
  // One pool per process, so a model marked down by one profile's runner is down for every profile.
  const models: RunnerModels | undefined = source.kind === 'catalog'
    ? { pool: new ModelPool(source.catalog), catalog: source.catalog, groups: () => currentGroups(), processGroups: cachedProcessGroups() }
    : undefined;
  // Every profile has the same model and endpoints; a client per runner
  // carries the profile's own limits.model_seconds.
  const runnerFor = (effective: Settings): Runner => new Runner({
    settings: effective,
    store,
    ...(models
      ? { models }
      : {
          model: new ModelClient({ baseURL: single!.base_url, model: single!.name, apiKey, timeoutMs: effective.limits.model_seconds * 1000, maxTokens: effective.context.max_tokens }),
          ...(checkUrl !== undefined && checking
            ? { checkModel: new ModelClient({ baseURL: checkUrl, model: effective.approvals.injection_model!, apiKey: checkKey, timeoutMs: effective.limits.model_seconds * 1000 }) }
            : {}),
        }),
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
  return { enabled: true, settings, store, runner, connections, probe: startServer, ...(models ? { models } : {}), profiled };
}
