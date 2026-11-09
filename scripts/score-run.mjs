/**
 * PB-044: score a saved research run against a reference and print the
 * scores and the field-by-field comparison table. Read-only and offline.
 *
 *   pnpm build
 *   node scripts/score-run.mjs <result-artifact> <reference.json> [verification-path] [classifications.json]
 *
 * `<result-artifact>` is the `output/research-result-<sha256>.json` file a
 * run saved (the fixture run prints it as "Result artifact"). The optional
 * verification path is the PB-038 record, relative to the workspace. The
 * optional classifications file is a JSON array of
 * `{ fieldId, category, note }` from the person reviewing the table.
 */
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { renderComparisonTable, scoreSavedRun } from '../dist/evaluation/score-run.js';
import { DisagreementClassification, RunReference } from '../dist/schemas/run-scoring.js';

const [resultArg, referenceArg, verificationPath, classificationsArg] = process.argv.slice(2);
if (!resultArg || !referenceArg) {
  console.error(
    'usage: node scripts/score-run.mjs <result-artifact> <reference.json> [verification-path] [classifications.json]',
  );
  process.exit(2);
}
const readJson = (path) => JSON.parse(readFileSync(resolve(path), 'utf8'));

const resultFile = resolve(resultArg);
const workspace = dirname(dirname(resultFile));
const taskId = readJson(resultFile).taskId;
const reference = RunReference.parse(readJson(referenceArg));
const classifications = classificationsArg
  ? readJson(classificationsArg).map((c) => DisagreementClassification.parse(c))
  : undefined;

const card = scoreSavedRun(workspace, taskId, {
  resultPath: `output/${basename(resultFile)}`,
  reference,
  ...(verificationPath ? { verificationPath } : {}),
  ...(classifications ? { classifications } : {}),
});

const pct = (r) => (r === null ? 'n/a' : `${Math.round(r * 100)}%`);
if (reference.fictional)
  console.log('NOTE: the reference is fictional; these scores test the scorer.\n');
console.log(`Case ${card.caseId}`);
console.log(
  `Contract gate: ${card.gate.passed ? 'passed' : `FAILED\n  - ${card.gate.issues.join('\n  - ')}`}`,
);
if (card.scores) {
  const s = card.scores;
  console.log(
    `Coverage: ${s.coverage.attempted}/${s.coverage.requested} requested fields attempted (${pct(s.coverage.attemptedRate)}), ${s.coverage.remaining} remaining`,
  );
  console.log(
    `Accuracy: ${s.accuracy.agree}/${s.accuracy.compared} compared values agree (${pct(s.accuracy.agreementRate)}); ${s.accuracy.conflictIncludesReference} conflict(s) include the reference value`,
  );
  console.log(
    `Recoverable: ${s.recoverable.count} field(s) the reference answers that the run did not`,
  );
  console.log(
    `Citations: ${s.citations.citedClaims}/${s.citations.valueClaims} value claims cite a source (${pct(s.citations.coverage)}); verified sources ${pct(s.citations.accuracy)}`,
  );
  const nonzero = (o) =>
    Object.entries(o)
      .filter(([, n]) => (typeof n === 'number' ? n > 0 : true))
      .map(([k, n]) => `${k} ${typeof n === 'number' ? n : `${n.matched}/${n.expected}`}`)
      .join(', ') || 'none';
  console.log(`Support: ${nonzero(s.support)}`);
  console.log(`Claims: ${nonzero(s.claims)}`);
  console.log(`Authority of cited sources: ${nonzero(s.citations.authorities)}`);
  console.log(`Reference limitations matched: ${nonzero(s.uncertainty.expected)}`);
}
if (card.unusedClassifications.length)
  console.log(`Unused classifications (no disagreement): ${card.unusedClassifications.join(', ')}`);
console.log(`\n${renderComparisonTable(card)}`);
