/**
 * PB-044: inject failures into a PB-043 dry run and print how the engine
 * recovered, compared with a clean baseline of the same case. Offline: no
 * network, no model call. Specialist faults need a runtime and run in the
 * tests on a scripted one.
 *
 *   pnpm build
 *   node scripts/inject-failures.mjs [case-dir] [output-root]
 *
 * Defaults: the Sanger case, and `tmp/evaluation-faults/` (gitignored). Every
 * run, baseline included, is kept under the output root for inspection.
 */
import { basename, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import {
  DRY_RUN_FAULTS,
  renderRecoveryTable,
  runBaseline,
  runFaultScenario,
} from '../dist/evaluation/failure-injection.js';
import { knownCaseSetup } from '../dist/evaluation/run-case.js';

const caseDir = resolve(process.argv[2] ?? 'examples/evaluation/sanger-run-01');
const outputRoot = resolve(process.argv[3] ?? 'tmp/evaluation-faults');
const setup = knownCaseSetup(basename(caseDir));
if (!setup) {
  console.error(`no resolvers are registered for case ${basename(caseDir)}`);
  process.exit(2);
}
const base = { caseDir, outputRoot, mode: 'dry-run', ...setup };

const baseline = await runBaseline(base);
const t = baseline.score.totals;
console.log(
  `Baseline ${baseline.record.runId}: ${baseline.record.status}; ${t.attempted}/${t.requested} requested fields answered or attempted\n`,
);
const reports = [];
for (const fault of DRY_RUN_FAULTS) {
  const report = await runFaultScenario(base, fault, baseline);
  reports.push(report);
  process.stderr.write('.');
}
process.stderr.write('\n');
console.log(renderRecoveryTable(reports));

for (const report of reports) {
  if (report.deltas.length === 0 && !report.resume) continue;
  console.log(`\n### ${report.description}: ${report.verdict} (run ${report.runId})`);
  if (report.resume)
    console.log(
      `Interrupted run ${report.resume.interruptedRunId}: ${report.resume.interruptedStatus} after ${report.resume.stagesCompletedBeforeAbort} stage(s); the restart ${report.resume.restartListsInterruptedRun ? 'lists' : 'does NOT list'} it as a prior run`,
    );
  for (const d of report.deltas)
    console.log(
      `- ${d.taskId.slice(0, 8)} ${d.fieldId}: ${d.change} (${d.baseline.status} -> ${d.faulted.status})${d.collateral ? ', collateral' : ''}${d.change === 'lost' && !d.explained ? ', reason does not name the failure' : ''}`,
    );
}
