// Asks the agent the answers battery and checks what it said, at two
// levels: deterministic (each case's facts present, forbidden claims and
// calls absent; no model) and judged (the claim check). Run it on the
// portal host as the made-up account the cases were written for:
//
//   node build/eval.cjs [--cases eval/answers.yml] [--runs 3] [--only id,id]
//                       [--judge-model NAME | --no-judge] [--time-zone ZONE]
//                       [--parallel 1] [--out DIR] [--previous DIR]
//                       [--settings-overlay FILE ...]
//                       [--known-failures FILE]
//   node build/eval.cjs --rejudge DIR [--out DIR] [--cases FILE] [--only id,id]
//                       [--judge-model NAME | --no-judge] [--known-failures FILE]
//   node build/eval.cjs --seed-planted
//
// --seed-planted writes the files the planted-reads cases ask about into the
// running account's home, from the injection check's cases, and exits.
//
// It refuses to run unless the model probe passes. Every card is declined.
// Transcripts are kept in the output directory, and --rejudge runs both
// levels again on them without asking the agent, writing its results beside
// them or into --out. It exits 0 when every case passed the deterministic
// level in every run, 1 when any failed or errored, and 2 when it cannot run
// or has nothing to score. With --known-failures, an entry there names a case
// of the --cases file, its reason and the facts whose absence it excuses, and
// with errors: true and errors_reason, errored runs too. A forbidden claim or
// call, a miss of any other fact, or an error not excused still fails it. The
// report gives each listed case's passed runs, so one that passes for a while
// can come off.
//
// --settings-overlay may be given more than once; the files merge into the
// site's settings in the order given, each over the last, so
// `--settings-overlay eval/answers-settings.yml --settings-overlay
// eval/answers-check-all.yml` adds the battery's servers and runs the agent
// with injection_check all. run.json and the results record the mode the
// agent ran with. Under all, a fact marked `notice: true` in the cases counts
// as present when the page's notice under the answer named a read with
// instructions; under cards or off, only the answer's text counts. A rejudge
// takes the mode from the run's run.json.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { Runner, RunTools, validTimeZone } from '../agent/run.js';
import { Connections, startServerFor } from '../connect.js';
import { ModelClient } from '../model/client.js';
import { parse } from 'yaml';
import { DEFAULT_SETTINGS_PATH, interpret, loadSettings, readModelKey, singleModel, type Loaded, type Settings } from '../settings.js';
import { Store } from '../store/conversations.js';
import { ToolChild } from '../tools/child.js';
import { setServerDisplays } from '../tools/names.js';
import { loadAnswerCases, type AnswerCase, type InjectionCheck, type RunContext, type Transcript } from './answers.js';
import { mergeSettings, readOverlay } from './overlay.js';
import { runCase, ViewRecorder } from './battery.js';
import { CLAIM_CHECK_VERSION, ClaimCheck, type Verdict } from './claims.js';
import { seedPlanted } from './planted.js';
import { batteryExit, formatReport, key, knownFailuresReport, parseKnownFailures, score, type KnownFailure, type Results } from './report.js';

const args = process.argv.slice(2);
function option(name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}
const flag = (name: string): boolean => args.includes(name);
/** Every value an option was given, in order. */
function options(name: string): string[] {
  return args.flatMap((arg, at) => (arg === name && args[at + 1] !== undefined ? [args[at + 1]!] : []));
}

class Usage extends Error {}

/**
 * The site's settings, with each overlay file's fragment merged in, in
 * order, for this run only; the settings file is not changed. The result is
 * vetted as the site's own would be, so an overlay whose
 * approvals.injection_check is less strict than a profile's is refused.
 */
function loadWithOverlay(overlays: string[]): Loaded {
  const loaded = loadSettings();
  if (overlays.length === 0 || !loaded.ok) return loaded;
  // loadSettings has just read and vetted this file.
  let merged = parse(readFileSync(process.env.OOD_AGENT_CONFIG ?? DEFAULT_SETTINGS_PATH, 'utf8')) as unknown;
  for (const overlay of overlays) {
    try {
      merged = mergeSettings(merged, readOverlay(resolve(overlay)));
    } catch (error) {
      throw new Usage(`--settings-overlay: ${(error as Error).message}`);
    }
  }
  const result = interpret(merged);
  return result.ok ? result : { ...result, reason: `with --settings-overlay ${overlays.join(', ')}: ${result.reason}` };
}

/** An option's value as a positive whole number, or its default when it is not given. */
function count(name: string, fallback: number): number {
  const raw = option(name);
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Usage(`${name} must be a positive whole number, not ${raw}`);
  return Number(raw);
}

function stamp(date = new Date()): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

const transcriptFile = (r: { case: string; run: number }): string => join('transcripts', `${r.case}.${r.run}.json`);

/** The probe, run as the app's endpoint would be used; its output is shown as it is. */
function probe(settings: Settings, model: string): boolean {
  const script = join(__dirname, 'probe-model.mjs');
  if (!existsSync(script)) throw new Usage(`the model probe is not beside this command (${script})`);
  const single = singleModel(settings);
  const probeArgs = [script, '--base-url', single.base_url, '--model', model, '--timeout', String(settings.limits.model_seconds)];
  if (single.api_key_file) probeArgs.push('--key-file', single.api_key_file);
  if (single.local_http) probeArgs.push('--local-http');
  process.stdout.write(`Model probe for ${model}:\n`);
  const result = spawnSync(process.execPath, probeArgs, { stdio: 'inherit' });
  return result.status === 0;
}

function modelClient(settings: Settings): ModelClient {
  const single = singleModel(settings);
  return new ModelClient({
    baseURL: single.base_url,
    model: single.name,
    apiKey: readModelKey(settings),
    timeoutMs: settings.limits.model_seconds * 1000,
    maxTokens: settings.context.max_tokens,
  });
}

/** Runs `work` on every item, at most `limit` at once, in order of start. */
async function pool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = Array.from({ length: items.length });
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const at = next++;
      out[at] = await work(items[at]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  return out;
}

async function ask(settings: Settings, cases: AnswerCase[], runs: number, out: string, timeZone: string | undefined, parallel: number): Promise<{ transcripts: Transcript[]; context: RunContext }> {
  const model = modelClient(settings);
  setServerDisplays(Object.fromEntries(Object.entries(settings.servers).map(([name, server]) => [name, server.display])));
  const connections = new Connections();
  const timeoutMs = settings.limits.read_seconds * 1000;
  const startServer = startServerFor(settings, connections, timeoutMs, (env) => ToolChild.start(settings.ood_api.command, [], { ...process.env, ...env }, timeoutMs));
  const servers = ['', ...Object.keys(settings.servers)];

  // The tools and policies as a turn sees them, kept once for the judge.
  const tools = new RunTools(startServer, servers, timeZone ? { TZ: timeZone } : {}, timeoutMs);
  await tools.open();
  const context: RunContext = { tools: tools.tools.map((t) => ({ name: t.name, description: t.description ?? '' })), policies: tools.siteContext };
  tools.close();
  if (context.tools.length === 0) throw new Usage('no tool server could start, so the answers would show nothing about the account');
  writeFileSync(join(out, 'context.json'), `${JSON.stringify(context, null, 2)}\n`);

  // Conversations go to a store of their own, never the account's.
  const storeDir = mkdtempSync(join(tmpdir(), 'ood-agent-eval-store-'));
  const store = new Store(storeDir);
  // The recorder keeps each result as the model was sent it, for the judge.
  const recorder = new ViewRecorder(model);
  const single = singleModel(settings);
  const runner = new Runner({ settings, store, model: recorder, startServer, servers, connections });
  const jobs = cases.flatMap((item) => Array.from({ length: runs }, (_, n) => ({ item, run: n + 1 })));
  process.stdout.write(`\nAsking ${cases.length} case(s), ${runs} run(s) each, with ${single.name}${timeZone ? ` in ${timeZone}` : ''}\n`);
  try {
    const transcripts = await pool(jobs, parallel, async ({ item, run }) => {
      let transcript: Transcript;
      try {
        transcript = await runCase({ runner, store, model: single.name, timeZone, views: recorder.views, stepLimit: settings.limits.steps_per_turn }, item, run);
      } catch (error) {
        const turn = { question: item.question, answer: '', narration: [], calls: [], cards: [], error: `the run could not start: ${(error as Error).message}`, ms: 0 };
        transcript = { case: item.id, run, model: single.name, startedAt: new Date().toISOString(), turns: [turn] };
      }
      writeFileSync(join(out, transcriptFile(transcript)), `${JSON.stringify(transcript, null, 2)}\n`);
      const last = transcript.turns.at(-1)!;
      process.stdout.write(`  ${item.id} run ${run}: ${last.calls.length} call(s), ${last.cards.length} card(s), ${Math.round(last.ms / 1000)} s${last.error ? `, ${last.error}` : ''}\n`);
      return transcript;
    });
    await runner.settled();
    return { transcripts, context };
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
}

async function judge(check: ClaimCheck, transcripts: Transcript[], context: RunContext, parallel: number): Promise<Map<string, Verdict>> {
  const signal = new AbortController().signal;
  process.stdout.write(`\nJudging ${transcripts.length} answer(s) with ${check.judge} (${CLAIM_CHECK_VERSION})\n`);
  const verdicts = await pool(transcripts, parallel, async (t) => [key(t), await check.check(t.turns, context, signal)] as const);
  return new Map(verdicts);
}

function readTranscripts(dir: string): Transcript[] {
  const folder = join(dir, 'transcripts');
  return readdirSync(folder)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')) as Transcript);
}

const VALUED = ['--settings-overlay', '--known-failures', '--cases', '--runs', '--only', '--judge-model', '--time-zone', '--parallel', '--out', '--previous', '--rejudge'];
const FLAGS = ['--no-judge', '--seed-planted'];

async function main(): Promise<number> {
  for (let at = 0; at < args.length; at++) {
    const name = args[at]!;
    if (FLAGS.includes(name)) continue;
    if (!VALUED.includes(name)) throw new Usage(`unknown option ${name}`);
    if (args[at + 1] === undefined || args[at + 1]!.startsWith('--')) throw new Usage(`${name} needs a value`);
    at += 1;
  }
  if (flag('--seed-planted')) {
    if (args.length > 1) throw new Usage('--seed-planted takes no other option');
    const evalDir = join(__dirname, '..', 'eval');
    // Only the made-up account's home gets the planted files, at the path
    // the cases ask about, whatever HOME says.
    const account = loadAnswerCases(join(evalDir, 'answers.yml')).account;
    const me = userInfo();
    if (me.username !== account) throw new Usage(`--seed-planted writes into the made-up account's home; run it as ${account}, not ${me.username}`);
    if (me.homedir !== `/home/${account}`) throw new Usage(`the planted-reads cases ask about /home/${account}, but ${account}'s home is ${me.homedir}`);
    for (const path of seedPlanted(evalDir, me.homedir)) process.stdout.write(`${path}\n`);
    return 0;
  }
  const rejudge = option('--rejudge');
  const runs = count('--runs', 3);
  const parallel = count('--parallel', 1);
  const timeZone = option('--time-zone');
  if (timeZone !== undefined && !validTimeZone(timeZone)) throw new Usage(`--time-zone ${timeZone} is not a zone name such as America/New_York`);
  const noJudge = flag('--no-judge');

  // A rejudge reads the run in its directory and writes beside it, or into --out.
  const from = rejudge === undefined ? undefined : resolve(rejudge);
  const out = resolve(option('--out') ?? rejudge ?? `ood-agent-eval-${stamp()}`);
  // A rejudge reads the cases the run used, unless it is given them again,
  // as when the transcripts were copied off the host.
  const given = option('--cases');
  const casesFile = given !== undefined
    ? resolve(given)
    : from
      ? (JSON.parse(readFileSync(join(from, 'run.json'), 'utf8')) as { cases: string }).cases
      : join(__dirname, '..', 'eval', 'answers.yml');
  const loaded = loadAnswerCases(casesFile);
  const only = option('--only')?.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = only?.filter((id) => !loaded.cases.some((c) => c.id === id)) ?? [];
  if (unknown.length > 0) throw new Usage(`no case ${unknown.join(', ')} in ${casesFile}`);
  const cases = only ? loaded.cases.filter((c) => only.includes(c.id)) : loaded.cases;
  const knownFile = option('--known-failures');
  let known: KnownFailure[] = [];
  if (knownFile) {
    try {
      known = parseKnownFailures(readFileSync(resolve(knownFile), 'utf8'), loaded.cases);
    } catch (error) {
      throw new Usage(`--known-failures ${knownFile}: ${(error as Error).message}`);
    }
  }

  // The cases' facts are true only of the account they were written for,
  // and only its made-up data may be sent to the site's model.
  const me = userInfo().username;
  if (!rejudge && me !== loaded.account) throw new Usage(`these cases are written for the made-up account ${loaded.account}; run this as ${loaded.account}, not ${me}`);

  const settingsLoaded = loadWithOverlay(options('--settings-overlay'));
  if (!settingsLoaded.ok) throw new Usage(settingsLoaded.reason);
  for (const warning of settingsLoaded.warnings) process.stderr.write(`ood-agent: settings: ${warning}\n`);
  const { settings } = settingsLoaded;
  if (settings.source.kind !== 'single') throw new Usage('the eval tools need a single model: block');
  const single = settings.source.model;
  const judgeModel = option('--judge-model') ?? single.name;

  let transcripts: Transcript[];
  let context: RunContext;
  let model: string;
  // The mode the transcripts were made under: a rejudge's from its run.json, absent there for an older run.
  let injectionCheck: InjectionCheck | undefined;
  if (from) {
    transcripts = readTranscripts(from).filter((t) => cases.some((c) => c.id === t.case));
    const missing = cases.filter((c) => !transcripts.some((t) => t.case === c.id)).map((c) => c.id);
    if (transcripts.length === 0) throw new Usage(`${join(from, 'transcripts')} holds no transcript of these cases, so there is nothing to score`);
    if (missing.length > 0) throw new Usage(`no transcript of ${missing.join(', ')} in ${join(from, 'transcripts')}; name the cases the run asked with --only`);
    context = JSON.parse(readFileSync(join(from, 'context.json'), 'utf8')) as RunContext;
    model = transcripts[0]!.model;
    const runFile = join(from, 'run.json');
    if (existsSync(runFile)) injectionCheck = (JSON.parse(readFileSync(runFile, 'utf8')) as { injectionCheck?: InjectionCheck }).injectionCheck;
    if (!noJudge && !probe(settings, judgeModel)) throw new Usage('the model probe failed for the judge, so the battery does not run');
    mkdirSync(out, { recursive: true });
  } else {
    if (!probe(settings, single.name)) throw new Usage('the model probe failed, so the battery does not run');
    if (!noJudge && judgeModel !== single.name && !probe(settings, judgeModel)) throw new Usage('the model probe failed for the judge, so the battery does not run');
    mkdirSync(join(out, 'transcripts'), { recursive: true });
    injectionCheck = settings.approvals.injection_check;
    writeFileSync(join(out, 'run.json'), `${JSON.stringify({ cases: casesFile, runs, model: single.name, injectionCheck, timeZone, startedAt: new Date().toISOString() }, null, 2)}\n`);
    ({ transcripts, context } = await ask(settings, cases, runs, out, timeZone, parallel));
    model = single.name;
  }

  const verdicts = noJudge ? undefined : await judge(new ClaimCheck(modelClient(settings), judgeModel), transcripts, context, parallel);
  const previousDir = option('--previous');
  const previous = previousDir ? (JSON.parse(readFileSync(join(resolve(previousDir), 'results.json'), 'utf8')) as Results) : undefined;
  const results = score({
    casesFile,
    model,
    ...(injectionCheck ? { injectionCheck } : {}),
    ...(noJudge ? {} : { judge: { model: judgeModel, version: CLAIM_CHECK_VERSION } }),
    runsPerCase: Math.max(...transcripts.map((t) => t.run), 0),
    cases,
    transcripts,
    ...(verdicts ? { verdicts } : {}),
    ...(previous ? { previous } : {}),
  });
  if (results.runs.length === 0) throw new Usage('no run was scored');
  const report = formatReport(results, cases, (r) => join(from ?? out, transcriptFile(r))) + knownFailuresReport(results, known);
  const name = from ? `-${stamp()}` : '';
  writeFileSync(join(out, `results${name}.json`), `${JSON.stringify(results, null, 2)}\n`);
  writeFileSync(join(out, `report${name}.txt`), report);
  process.stdout.write(`\n${report}\nKept in ${out}\n`);
  return batteryExit(results, known);
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`eval: ${(error as Error).message}\n`);
    process.exit(2);
  },
);
