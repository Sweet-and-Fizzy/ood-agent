// Starts the per-user server. Settings that cannot be read or understood
// leave the app off: the page loads and says the assistant is not available,
// and the reason goes to the log.
import { createServer } from 'node:http';
import { join } from 'node:path';
import { SHUTDOWN } from './agent/run.js';
import { giveBack } from './oauth.js';
import { createApp } from './http/app.js';
import { buildState } from './state.js';

const appState = buildState();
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
