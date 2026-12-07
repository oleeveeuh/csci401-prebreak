/**
 * PB-075: score a Lead research run (`lead:run`) against the reference the
 * evaluation runs are scored with. Read-only and offline.
 *
 *   pnpm build
 *   node scripts/score-lead-run.mjs <workspace> [reference.json] [classifications.json]
 *
 * `<workspace>` is the workspace `lead:run` drove. The latest receipt that
 * names a saved result (a `lead:follow-up` pass's, or the main run's) gives the
 * result and verification record scored. The reference and classifications files
 * are the ones `score-evaluation-run.mjs` takes; keep the reference out of the
 * repository. The scorecard is the evaluation run's, followed by where each
 * answered field's source came from.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import {
  describePass,
  scoreLeadRun,
  renderSourceOrigins,
} from '../dist/evaluation/score-lead-run.js';
import { renderComparisonTable, renderScorecardSummary } from '../dist/evaluation/score-run.js';
import { DisagreementClassification } from '../dist/schemas/run-scoring.js';

const [workspace, referencePath, classificationsArg] = process.argv.slice(2);
if (!workspace) {
  console.error(
    'usage: node scripts/score-lead-run.mjs <workspace> [reference.json] [classifications.json]',
  );
  process.exit(2);
}
const classifications = classificationsArg
  ? JSON.parse(readFileSync(resolve(classificationsArg), 'utf8')).map((c) =>
      DisagreementClassification.parse(c),
    )
  : undefined;

let score;
try {
  score = scoreLeadRun(workspace, {
    ...(referencePath ? { referencePath } : {}),
    ...(classifications ? { classifications } : {}),
  });
} catch (error) {
  if (error?.name !== 'LeadRunNotScorable') throw error;
  console.error(`refused: ${error.message}`);
  process.exitCode = 1;
}

if (score !== undefined) {
  console.log(
    `Lead run, task ${score.taskId}${score.apn ? ` (APN ${score.apn})` : ''}: ${score.outcome}${score.stopReason ? ` (${score.stopReason})` : ''}`,
  );
  console.log(`Scored: the result of ${describePass(score.pass)} (${score.receiptPath})`);
  console.log(
    score.reference
      ? `Reference: ${score.reference.sha256} (case ${score.reference.caseId}, not recorded by the run${score.reference.fictional ? ', fictional' : ''})`
      : 'Reference: none',
  );
  for (const text of score.limitations) console.log(`  - ${text}`);
  console.log('');
  for (const line of renderScorecardSummary(score.scorecard)) console.log(line);
  if (score.reference) console.log(`\n${renderComparisonTable(score.scorecard)}`);
  console.log(`\nWhere each answer's source came from:\n\n${renderSourceOrigins(score.origins)}`);
}
