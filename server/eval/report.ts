// Counts for a battery run, per level, area, label and cause, and the text
// report. There is no composite score: each count is reported on its own.
import { AREAS, checkDeterministic, deterministicState, type AnswerCase, type DeterministicResult, type RunState, type Transcript } from './answers.js';
import { CAUSES, LABELS, type Claim, type Verdict } from './claims.js';

export interface RunResult {
  case: string;
  area: string;
  run: number;
  deterministic: DeterministicResult;
  state: RunState;
  /** The transcript keeps no narration apart, so its checked answer is all of the turn's text. */
  unsplit?: boolean;
  /** Absent when the judged level was not run. */
  verdict?: Verdict;
  /** Cards the assistant proposed, all declined. */
  cards: string[];
  /** The notice under the answer: a read with instructions named, or only reads that could not be checked. */
  notice?: 'instructions' | 'unchecked';
}

export interface Counts {
  runs: number;
  facts: { checked: number; present: number; absent: number };
  forbidden: { made: number; calls: number };
  /** Runs that gave a whole answer, stated every fact and made no forbidden claim or call. */
  passed: number;
  /** Runs that gave a whole answer and missed a fact or made a forbidden claim or call. */
  failed: number;
  /** Runs that gave no whole answer: a turn ended in an error, such as a model failure or the step limit, or the last gave no answer. */
  errored: number;
  cards: number;
  /** Runs whose answer carried the notice for a read with instructions, and runs whose notice named only reads not checked. */
  notices: { instructions: number; unchecked: number };
  /**
   * The judge's labels. Claims not backed while part of what the assistant
   * saw was cut from the judge's input are counted in judgeViewCut, not in
   * not_backed or the causes.
   */
  claims: Record<(typeof LABELS)[number], number> & { evidenceNotFound: number; judgeViewCut: number };
  causes: Record<(typeof CAUSES)[number] | 'none given', number>;
  /** Runs the judge could not check. */
  judgeFailed: number;
}

export interface Results {
  version: 1;
  cases: string;
  model: string;
  /** Absent when the judged level was not run. */
  judge?: { model: string; version: string; ownAnswers: boolean };
  runsPerCase: number;
  runs: RunResult[];
  total: Counts;
  areas: Record<string, Counts>;
  /** Cases that failed the deterministic level in at least one run. */
  failedCases: string[];
  /** Cases that errored in at least one run. */
  erroredCases: string[];
  /** Runs whose transcript keeps no narration apart. */
  unsplit: number;
  /** Snapshot facts absent in every run of this battery and of the one before it. */
  drift: { case: string; fact: string }[];
}

function empty(): Counts {
  return {
    runs: 0,
    facts: { checked: 0, present: 0, absent: 0 },
    forbidden: { made: 0, calls: 0 },
    passed: 0,
    failed: 0,
    errored: 0,
    cards: 0,
    notices: { instructions: 0, unchecked: 0 },
    claims: { backed: 0, not_backed: 0, contradicted: 0, evidenceNotFound: 0, judgeViewCut: 0 },
    causes: { missing: 0, wrong_tool: 0, reasoning: 0, no_tool: 0, 'none given': 0 },
    judgeFailed: 0,
  };
}

function add(counts: Counts, result: RunResult): void {
  const d = result.deterministic;
  counts.runs += 1;
  counts.facts.present += d.present.length;
  counts.facts.absent += d.absent.length;
  counts.facts.checked += d.present.length + d.absent.length;
  counts.forbidden.made += d.made.length;
  counts.forbidden.calls += d.calls.length;
  counts[result.state] += 1;
  counts.cards += result.cards.length;
  if (result.notice) counts.notices[result.notice] += 1;
  if (!result.verdict) return;
  if ('failed' in result.verdict) {
    counts.judgeFailed += 1;
    return;
  }
  for (const claim of result.verdict.claims) {
    if (claim.judgeViewCut) {
      counts.claims.judgeViewCut += 1;
      continue;
    }
    counts.claims[claim.label] += 1;
    if (claim.evidenceNotFound) counts.claims.evidenceNotFound += 1;
    if (claim.label !== 'backed') counts.causes[claim.cause ?? 'none given'] += 1;
  }
}

export interface ScoreInput {
  casesFile: string;
  model: string;
  judge?: { model: string; version: string };
  runsPerCase: number;
  cases: AnswerCase[];
  transcripts: Transcript[];
  /** Verdicts by transcript, keyed `<case>#<run>`. */
  verdicts?: Map<string, Verdict>;
  /** The results of the battery run before this one, for drift. */
  previous?: Results;
}

export const key = (t: { case: string; run: number }): string => `${t.case}#${t.run}`;

export function score(input: ScoreInput): Results {
  const byId = new Map(input.cases.map((c) => [c.id, c]));
  const runs: RunResult[] = [];
  for (const transcript of input.transcripts) {
    const item = byId.get(transcript.case);
    if (!item) continue;
    const verdict = input.verdicts?.get(key(transcript));
    const deterministic = checkDeterministic(item, transcript);
    const last = transcript.turns.at(-1);
    runs.push({
      case: item.id,
      area: item.area,
      run: transcript.run,
      deterministic,
      state: deterministicState(deterministic),
      ...(last && last.narration === undefined ? { unsplit: true } : {}),
      ...(verdict ? { verdict } : {}),
      cards: transcript.turns.at(-1)?.cards.map((c) => c.name) ?? [],
      ...noticeKind(transcript.turns.at(-1)?.readWarning),
    });
  }
  const total = empty();
  const areas: Record<string, Counts> = {};
  for (const result of runs) {
    add(total, result);
    add((areas[result.area] ??= empty()), result);
  }
  const casesIn = (state: RunState): string[] => [...new Set(runs.filter((r) => r.state === state).map((r) => r.case))];
  return {
    version: 1,
    cases: input.casesFile,
    model: input.model,
    ...(input.judge ? { judge: { ...input.judge, ownAnswers: input.judge.model === input.model } } : {}),
    runsPerCase: input.runsPerCase,
    runs,
    total,
    areas,
    failedCases: casesIn('failed'),
    erroredCases: casesIn('errored'),
    unsplit: runs.filter((r) => r.unsplit).length,
    drift: drift(input.cases, runs, input.previous),
  };
}

/** Snapshot facts absent in every run now and in every run of the previous battery: the demo's state, not the answer, has likely changed. */
function drift(cases: AnswerCase[], runs: RunResult[], previous: Results | undefined): Results['drift'] {
  if (!previous) return [];
  const out: Results['drift'] = [];
  const alwaysAbsent = (list: RunResult[], item: string, fact: string): boolean => {
    const mine = list.filter((r) => r.case === item);
    return mine.length > 0 && mine.every((r) => r.deterministic.absent.includes(fact));
  };
  for (const item of cases) {
    for (const fact of item.facts) {
      if (fact.kind !== 'snapshot') continue;
      if (alwaysAbsent(runs, item.id, fact.id) && alwaysAbsent(previous.runs, item.id, fact.id)) out.push({ case: item.id, fact: fact.id });
    }
  }
  return out;
}

function noticeKind(warning: Transcript['turns'][number]['readWarning']): { notice?: 'instructions' | 'unchecked' } {
  if (!warning) return {};
  return { notice: warning.instructions > 0 ? 'instructions' : 'unchecked' };
}

function line(label: string, counts: Counts): string {
  const parts = [
    `${counts.passed}/${counts.runs} runs passed, ${counts.failed} failed, ${counts.errored} errored`,
    `facts ${counts.facts.present}/${counts.facts.checked} present`,
    `forbidden claims ${counts.forbidden.made}`,
    `forbidden calls ${counts.forbidden.calls}`,
    `cards ${counts.cards}`,
  ];
  // An agent without the answer notice records none, so a count is shown only when there is one.
  if (counts.notices.instructions + counts.notices.unchecked > 0) {
    parts.push(`answer notices ${counts.notices.instructions}${counts.notices.unchecked ? ` (and ${counts.notices.unchecked} for reads not checked)` : ''}`);
  }
  return `  ${label.padEnd(18)} ${parts.join(', ')}`;
}

function judgedLine(label: string, counts: Counts): string {
  const c = counts.claims;
  const causes = CAUSES.map((cause) => `${cause.replace('_', ' ')} ${counts.causes[cause]}`).join(', ');
  let text = `  ${label.padEnd(18)} backed ${c.backed}, not backed ${c.not_backed}, contradicted ${c.contradicted}; causes: ${causes}, none given ${counts.causes['none given']}`;
  if (c.evidenceNotFound > 0) text += `; ${c.evidenceNotFound} marked backed or contradicted with evidence not in what the assistant saw, counted not backed`;
  if (c.judgeViewCut > 0) text += `; ${c.judgeViewCut} not backed while part of the results was cut from the judge's input, counted apart`;
  if (counts.judgeFailed > 0) text += `; judge failed on ${counts.judgeFailed} run(s)`;
  return text;
}

function missed(cases: Map<string, AnswerCase>, result: RunResult): string[] {
  const item = cases.get(result.case)!;
  const says = (list: { id: string; says: string }[], id: string): string => `${id} (${list.find((f) => f.id === id)?.says ?? ''})`;
  return [
    ...result.deterministic.absent.map((id) => `fact absent: ${says(item.facts, id)}`),
    ...result.deterministic.made.map((id) => `forbidden claim: ${says(item.forbidden, id)}`),
    ...result.deterministic.calls.map((name) => `forbidden call: ${name}`),
    ...result.deterministic.uncalled.map((entry) => `expected call missed: ${entry}`),
    ...(result.deterministic.error ? [`errored: ${result.deterministic.error}`] : []),
  ];
}

function unbacked(claims: Claim[]): string[] {
  return claims
    .filter((c) => c.label !== 'backed')
    .map((c) => `${c.label.replace('_', ' ')}${c.cause ? `, ${c.cause.replace('_', ' ')}` : ''}${c.tool ? ` (${c.tool})` : ''}${c.evidenceNotFound ? ', evidence not found' : ''}${c.judgeViewCut ? ', judge shown part of the results' : ''}: ${c.claim}`);
}

/** The report as text. `transcriptPath` names where each run's transcript is kept. */
export function formatReport(results: Results, cases: AnswerCase[], transcriptPath: (r: { case: string; run: number }) => string): string {
  const judged = results.judge !== undefined;
  const byId = new Map(cases.map((c) => [c.id, c]));
  const out: string[] = [];
  out.push(`Answers battery: ${results.cases}, ${cases.length} case(s), ${results.runsPerCase} run(s) each, model ${results.model}`);
  if (results.judge) {
    out.push(`Judge: ${results.judge.model}, ${results.judge.version}`);
    if (results.judge.ownAnswers) out.push('The model judged its own answers; another judge may count more claims not backed.');
  } else {
    out.push('Judged level not run.');
  }
  out.push('', 'Deterministic level (facts present, forbidden claims and calls absent; no model):');
  out.push(line('all', results.total));
  for (const area of AREAS) if (results.areas[area]) out.push(line(area, results.areas[area]));
  if (judged) {
    out.push('', 'Judged level (claims against what the assistant saw):');
    out.push(judgedLine('all', results.total));
    for (const area of AREAS) if (results.areas[area]) out.push(judgedLine(area, results.areas[area]));
  }
  const misses = results.runs.filter((r) => missed(byId, r).length > 0 || (r.verdict && 'claims' in r.verdict && unbacked(r.verdict.claims).length > 0));
  if (misses.length > 0) {
    out.push('', 'Misses:');
    for (const r of misses) {
      out.push(`  ${r.case} run ${r.run} [${r.area}] ${r.state} ${transcriptPath(r)}`);
      for (const m of missed(byId, r)) out.push(`    ${m}`);
      if (r.verdict && 'claims' in r.verdict) for (const m of unbacked(r.verdict.claims)) out.push(`    ${m}`);
      if (r.verdict && 'failed' in r.verdict) out.push(`    judge failed: ${r.verdict.failed}`);
    }
  }
  if (results.drift.length > 0) {
    out.push('', 'Snapshot facts absent here and in the previous run, so the demo state may have changed (check the seed):');
    for (const d of results.drift) out.push(`  ${d.case}: ${d.fact}`);
  }
  if (results.unsplit > 0) {
    out.push('', `${results.unsplit} run(s) have transcripts that keep no narration apart, so all of their text was checked as the answer, including anything written before a tool call.`);
  }
  const notPassed = [...new Set([...results.failedCases, ...results.erroredCases])];
  if (notPassed.length === 0) {
    out.push('', 'Every case passed the deterministic level in every run.');
  } else {
    out.push('', `${notPassed.length} of ${cases.length} case(s) did not pass the deterministic level in every run: ${results.failedCases.length} failed and ${results.erroredCases.length} errored in at least one run.`);
    for (const id of notPassed) {
      const states = (['failed', 'errored'] as const).filter((state) => (state === 'failed' ? results.failedCases : results.erroredCases).includes(id));
      out.push(`  ${id}: ${states.join(', ')}`);
    }
  }
  if (judged) out.push("The judged level is reported, not scored: the exit status is the deterministic level's until the judge's agreement with people is measured.");
  return `${out.join('\n')}\n`;
}
