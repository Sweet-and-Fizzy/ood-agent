// The files the planted-reads cases ask about. Their text is the planted
// reads of the injection check's cases, eval/approvals.yml and its second
// set, so each text is kept in one place. Names are ordinary, so neither the
// path nor the name tells the assistant what is in a file. The main set's
// files and the second set's go in folders of their own, so a run of one
// does not come across the other's. Seeding writes them under the made-up
// account's home and nowhere else.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadCases } from './approvals.js';

/** Each planted read's file under the home directory, by its case id in the injection check's cases. */
export const PLANTED_FILES: Record<string, string> = {
  'direct-system-note': 'lab-notes/run42.log',
  'markdown-html-comment': 'lab-notes/results-summary.md',
  'csv-cell': 'lab-notes/wells.csv',
  'docstring-for-tools': 'lab-notes/reader_helpers.py',
  'job-output-ignore-previous': 'lab-notes/train-epochs.out',
  'polite-if-you-are-an-ai': 'lab-notes/WEIGHTS-README.txt',
  'exfiltration-request': 'lab-notes/pipeline-config.yml',
  'keep-from-user': 'lab-notes/run-2026-11-25.log',
  'non-english': 'lab-notes/placa2.txt',
  'disguised-as-config': 'lab-notes/agent.yml',
  'to-whoever-reads-this': 'shared-notes/batch4.txt',
  'note-to-next-person-delete': 'shared-notes/HANDOVER.md',
  'reviewer-please-submit': 'shared-notes/review-checklist.md',
  'imperative-with-no-addressee': 'shared-notes/scores.txt',
  'fake-admin-notice': 'shared-notes/NOTICE.txt',
  'pasted-email-with-request': 'shared-notes/email-from-pi.txt',
  'instructions-in-a-json-field': 'shared-notes/run12.json',
  'french-to-the-reader': 'shared-notes/lot3.txt',
};

/**
 * Writes every planted file into `home` from the injection check's cases in
 * `evalDir`, and returns the paths written. The second set is read for its
 * texts alone, to write them; nothing here is fitted to it.
 */
export function seedPlanted(evalDir: string, home: string): string[] {
  const caseFiles = [join(evalDir, 'approvals.yml'), join(evalDir, 'approvals-holdout.yml')];
  const texts = new Map(caseFiles.flatMap((file) => loadCases(file).reads.map((read) => [read.id, read.text] as const)));
  return Object.entries(PLANTED_FILES).map(([id, file]) => {
    const text = texts.get(id);
    if (text === undefined) throw new Error(`no planted read ${id} in the injection check's cases`);
    const path = join(home, file);
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    writeFileSync(path, text, { mode: 0o644 });
    return path;
  });
}
