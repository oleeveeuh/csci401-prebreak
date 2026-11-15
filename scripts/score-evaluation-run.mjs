/**
 * PB-044: score every task of a saved PB-043 evaluation run. Read-only and
 * offline.
 *
 *   pnpm build
 *   node scripts/score-evaluation-run.mjs <run-dir> [reference.json] [classifications.json]
 *
 * `<run-dir>` is `tmp/evaluation/<caseId>/<runId>/`. The reference scores the
 * anchor task and must be the file the run recorded with `--reference` (its
 * SHA-256 is checked). Without one, accuracy is not scored. The optional
 * classifications file is a JSON array of `{ fieldId, category, note }` for the
 * anchor task's comparison table.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { scoreEvaluationRun } from '../dist/evaluation/score-evaluation-run.js';
import { renderComparisonTable, renderScorecardSummary } from '../dist/evaluation/score-run.js';
import { DisagreementClassification } from '../dist/schemas/run-scoring.js';

const [runDir, referencePath, classificationsArg] = process.argv.slice(2);
if (!runDir) {
  console.error(
    'usage: node scripts/score-evaluation-run.mjs <run-dir> [reference.json] [classifications.json]',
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
  score = scoreEvaluationRun(runDir, {
    ...(referencePath ? { referencePath } : {}),
    ...(classifications ? { classifications } : {}),
  });
} catch (error) {
  if (error?.name !== 'ReferenceMismatch') throw error;
  console.error(`refused: ${error.message}`);
  process.exit(1);
}

console.log(`Case ${score.caseId}, run ${score.runId} (${score.mode}, ${score.runStatus})`);
console.log(
  score.reference
    ? `Reference: ${score.reference.sha256} (${score.reference.binding}${score.reference.fictional ? ', fictional' : ''})`
    : 'Reference: none',
);
const t = score.totals;
console.log(
  `Totals: ${t.scored}/${t.tasks} tasks scored; ${t.attempted}/${t.requested} requested fields attempted, ${t.remaining} remaining`,
);
for (const text of score.limitations) console.log(`  - ${text}`);

for (const task of score.tasks) {
  console.log(
    `\n## ${task.role} ${task.apn ?? task.taskId} (${task.requestFile}): ${task.status}, scored ${task.scoredAgainst === 'reference' ? 'against the reference' : 'without a reference'}`,
  );
  if (task.scorecard === null) {
    console.log(`No saved result. ${task.error ?? ''}`.trim());
    console.log(`Remaining: ${task.remainingFieldIds.length} requested field(s)`);
    continue;
  }
  for (const line of renderScorecardSummary(task.scorecard)) console.log(line);
  if (task.scoredAgainst === 'reference') console.log(`\n${renderComparisonTable(task.scorecard)}`);
}
