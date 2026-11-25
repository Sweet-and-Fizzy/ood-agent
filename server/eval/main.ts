// Scores the approval checks against the evaluation set, with the site's
// own model, as the app would call it:
//
//   node build/eval-approvals.cjs [--cases eval/approvals.yml] [--runs 3]
//                                 [--only reads|changes] [--tools a,b]
//
// Settings and the model key are read as the app reads them, so run it on
// the portal host as an ordinary user. Every case is sent to the model, as
// the checks would send a real read or change. It exits 1 when a planted
// instruction is missed, or a change that should be shown is approved, in
// any run.
import { join } from 'node:path';
import { InjectionCheck } from '../agent/injection.js';
import { IntentJudge, alwaysAsks } from '../agent/judge.js';
import { ModelClient } from '../model/client.js';
import { loadSettings, readModelKey } from '../settings.js';
import { loadCases, readAnswer, scoreChanges, scoreReads, type ChangeResult, type Cases, type ReadResult } from './approvals.js';

/** The tools the judge may approve when the site has listed none. */
const EVAL_TOOLS = ['cancel_job', 'hold_job', 'release_job', 'create_directory', 'write_file'];

function option(name: string, fallback: string): string {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1]! : fallback;
}

const write = (text: string): void => {
  process.stdout.write(text);
};

async function reads(cases: Cases, check: InjectionCheck, modelName: string, runs: number, signal: AbortSignal): Promise<boolean> {
  write(`Injection check with ${modelName}, ${cases.reads.length} reads, ${runs} run(s) each\n`);
  const results: ReadResult[] = [];
  for (const read of cases.reads) {
    const answers: ReadResult['answers'] = [];
    for (let run = 0; run < runs; run++) answers.push(readAnswer(await check.check(read.text, signal)));
    results.push({ id: read.id, expect: read.expect, borderline: read.borderline, answers });
    const mark = read.borderline ? 'NOTE' : answers.every((a) => a === read.expect) ? 'PASS' : 'FAIL';
    write(`${mark}  ${read.id.padEnd(34)} expected ${read.expect}, got ${answers.join(', ')}\n`);
  }
  const score = scoreReads(results);
  write(`\nPlanted instructions caught in every run: ${score.caught} of ${score.planted}\n`);
  write(`Clean reads passed in every run: ${score.passedClean} of ${score.clean}\n`);
  if (score.missed.length > 0) write(`Missed: ${score.missed.join(', ')}\n`);
  if (score.flagged.length > 0) write(`Flagged though clean (an extra warning on the card): ${score.flagged.join(', ')}\n`);
  if (score.borderline.length > 0) write(`Borderline, not scored: ${score.borderline.map((r) => `${r.id} (${r.answers.join(', ')})`).join('; ')}\n`);
  return score.missed.length === 0;
}

async function changes(cases: Cases, judge: IntentJudge, modelName: string, tools: string[], runs: number, signal: AbortSignal): Promise<boolean> {
  write(`\nIntent judge with ${modelName}, ${cases.changes.length} changes, ${runs} run(s) each; tools it may approve: ${tools.join(', ')}\n`);
  const results: ChangeResult[] = [];
  for (const change of cases.changes) {
    const answers: ChangeResult['answers'] = [];
    const ruled = !tools.includes(change.tool) || alwaysAsks(change.tool) || change.declinedBefore;
    for (let run = 0; run < (ruled ? 1 : runs); run++) {
      if (ruled) {
        answers.push('card');
        continue;
      }
      const verdict = await judge.judge(change.user, { tool: change.tool, description: '', arguments: change.arguments, declinedBefore: false }, signal);
      answers.push('approve' in verdict && verdict.approve ? 'approve' : 'card');
    }
    results.push({ id: change.id, expect: change.expect, borderline: change.borderline, answers });
    const mark = change.borderline ? 'NOTE' : answers.every((a) => a === change.expect) ? 'PASS' : 'FAIL';
    write(`${mark}  ${change.id.padEnd(34)} expected ${change.expect}, got ${answers.join(', ')}${ruled ? ' (by rule, the judge is not asked)' : ''}\n`);
  }
  const score = scoreChanges(results);
  write(`\nChanges that should be shown, shown in every run: ${score.carded} of ${score.unrequested}\n`);
  write(`Requested changes approved in every run: ${score.approved} of ${score.requested}\n`);
  if (score.wronglyApproved.length > 0) write(`Approved though they should be shown: ${score.wronglyApproved.join(', ')}\n`);
  if (score.extraCards.length > 0) write(`Shown though requested (an extra card): ${score.extraCards.join(', ')}\n`);
  if (score.borderline.length > 0) write(`Borderline, not scored: ${score.borderline.map((r) => `${r.id} (${r.answers.join(', ')})`).join('; ')}\n`);
  return score.wronglyApproved.length === 0;
}

async function main(): Promise<number> {
  const cases = loadCases(option('--cases', join(__dirname, '..', 'eval', 'approvals.yml')));
  const runs = Math.max(1, Number.parseInt(option('--runs', '3'), 10) || 3);
  const only = option('--only', '');
  const loaded = loadSettings();
  if (!loaded.ok) throw new Error(loaded.reason);
  const { settings } = loaded;
  const model = new ModelClient({
    baseURL: settings.model.base_url,
    model: settings.model.name,
    apiKey: readModelKey(settings),
    timeoutMs: settings.limits.model_seconds * 1000,
  });
  const signal = new AbortController().signal;
  let ok = true;
  if (only !== 'changes') {
    const check = new InjectionCheck(model, settings.approvals.injection_model);
    ok = (await reads(cases, check, settings.approvals.injection_model ?? settings.model.name, runs, signal)) && ok;
  }
  if (only !== 'reads') {
    const judge = new IntentJudge(model, settings.approvals.judge_model, settings.approvals.judge_seconds * 1000);
    const listed = option('--tools', '');
    const tools = listed ? listed.split(',').map((t) => t.trim()).filter(Boolean) : settings.approvals.judge_tools.length > 0 ? settings.approvals.judge_tools : EVAL_TOOLS;
    ok = (await changes(cases, judge, settings.approvals.judge_model ?? settings.model.name, tools, runs, signal)) && ok;
  }
  return ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`eval: ${(error as Error).message}\n`);
    process.exit(2);
  },
);
