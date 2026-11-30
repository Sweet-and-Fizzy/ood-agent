// Runs one request in a separate process and kills that process with SIGKILL
// at the checkpoint named in WORKER.crashAt, as a crash or a hard stop would.
// At "sent" it first waits until the tool helper has received the call.
import { readFileSync } from 'node:fs';
import { Emitter } from '../../server/agent/emitter.js';
import { Connections } from '../../server/connect.js';
import { Runner, readRunInput } from '../../server/agent/run.js';
import { ModelClient } from '../../server/model/client.js';
import { interpret } from '../../server/settings.js';
import { Store } from '../../server/store/conversations.js';
import { ToolChild } from '../../server/tools/child.js';

interface Job {
  root: string;
  thread: string;
  modelUrl: string;
  command: string;
  log: string;
  crashAt: string;
  body: Record<string, unknown>;
}

const job = JSON.parse(process.env.WORKER ?? '{}') as Job;

function received(): boolean {
  return readFileSync(job.log, 'utf8').includes('received ');
}

async function main(): Promise<void> {
  const loaded = interpret({ enabled: true, model: { base_url: job.modelUrl, name: 'm' }, ood_api: { command: job.command } }, true); // development: a fake model on a high loopback port
  if (!loaded.ok) throw new Error(loaded.reason);
  const runner = new Runner({
    settings: loaded.settings,
    store: new Store(job.root),
    model: new ModelClient({ baseURL: job.modelUrl, model: 'm', timeoutMs: 10_000 }),
    startServer: (_name, env = {}) => ToolChild.start(job.command, [], { ...process.env, FAKE_TOOLS_LOG: job.log, ...env }, 10_000),
    servers: [''],
    connections: new Connections(),
    checkpoint: async (point) => {
      if (point !== job.crashAt) return;
      if (point === 'sent') while (!received()) await new Promise((r) => setTimeout(r, 5));
      process.kill(process.pid, 'SIGKILL');
    },
  });
  const input = readRunInput(job.body);
  const admitted = await runner.admit(job.thread, input);
  await runner.execute(admitted, new Emitter(() => {}, job.thread, input.runId), new AbortController().signal);
  await runner.settled();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
