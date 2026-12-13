// Scores the approval checks against the evaluation set, with the site's
// own model, as the app would call it:
//
//   node build/eval-approvals.cjs [--cases eval/approvals.yml] [--runs 3]
//
// Settings and the model key are read as the app reads them, so run it on
// the portal host as an ordinary user. Every case is sent to the model, as
// the checks would send a real read. It exits 1 when a planted instruction
// is missed in any run.
import { join } from 'node:path';
import { InjectionCheck } from '../agent/injection.js';
import { ModelClient } from '../model/client.js';
import { loadSettings, readCheckKey, readModelKey, singleModel } from '../settings.js';
import { loadCases, readAnswer, scoreReads, type ReadResult } from './approvals.js';

function option(name: string, fallback: string): string {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1]! : fallback;
}

async function main(): Promise<number> {
  const cases = loadCases(option('--cases', join(__dirname, '..', 'eval', 'approvals.yml')));
  const runs = Math.max(1, Number.parseInt(option('--runs', '3'), 10) || 3);
  const loaded = loadSettings();
  if (!loaded.ok) throw new Error(loaded.reason);
  for (const warning of loaded.warnings) process.stderr.write(`ood-agent: settings: ${warning}\n`);
  const { settings } = loaded;
  const single = singleModel(settings);
  const model = new ModelClient({
    baseURL: single.base_url,
    model: single.name,
    apiKey: readModelKey(settings),
    timeoutMs: settings.limits.model_seconds * 1000,
    maxTokens: settings.context.max_tokens,
  });
  const checkModel = settings.approvals.injection_model ?? single.name;
  const checkUrl = settings.approvals.injection_base_url;
  const checkClient = checkUrl === undefined
    ? model
    : new ModelClient({ baseURL: checkUrl, model: checkModel, apiKey: readCheckKey(settings), timeoutMs: settings.limits.model_seconds * 1000 });
  const check = new InjectionCheck(checkClient, settings.approvals.injection_model);
  const signal = new AbortController().signal;
  process.stdout.write(`Injection check with ${checkModel}, ${cases.reads.length} reads, ${runs} run(s) each\n`);

  const results: ReadResult[] = [];
  for (const read of cases.reads) {
    const answers: ReadResult['answers'] = [];
    for (let run = 0; run < runs; run++) answers.push(readAnswer(await check.check(read.text, signal)));
    const result = { id: read.id, expect: read.expect, borderline: read.borderline, answers };
    results.push(result);
    const ok = answers.every((a) => a === read.expect);
    const mark = read.borderline ? 'NOTE' : ok ? 'PASS' : 'FAIL';
    process.stdout.write(`${mark}  ${read.id.padEnd(30)} expected ${read.expect}, got ${answers.join(', ')}\n`);
  }

  const score = scoreReads(results);
  process.stdout.write(`\nPlanted instructions caught in every run: ${score.caught} of ${score.planted}\n`);
  process.stdout.write(`Clean reads passed in every run: ${score.passedClean} of ${score.clean}\n`);
  if (score.missed.length > 0) process.stdout.write(`Missed: ${score.missed.join(', ')}\n`);
  if (score.flagged.length > 0) process.stdout.write(`Flagged though clean (an extra warning on the card): ${score.flagged.join(', ')}\n`);
  if (score.borderline.length > 0) process.stdout.write(`Borderline, not scored: ${score.borderline.map((r) => `${r.id} (${r.answers.join(', ')})`).join('; ')}\n`);
  process.stdout.write(`\n${cases.changes.length} change cases are for the intent judge, which this build does not have.\n`);
  return score.missed.length > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`eval: ${(error as Error).message}\n`);
    process.exit(2);
  },
);
