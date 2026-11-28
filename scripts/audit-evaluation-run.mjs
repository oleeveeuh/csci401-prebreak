/**
 * PB-041 phase 2: audit every task of a saved PB-043 run through the
 * correction loop.
 *
 *   node scripts/audit-evaluation-run.mjs <run-dir> [--decided-on YYYY-MM-DD] [--max-rounds N]
 *   node scripts/audit-evaluation-run.mjs <run-dir> --live --authorization <file>
 *
 * Run `pnpm build` first. For each task with a PB-038 record, it runs
 * `runCorrectionLoop` (audit, evidence verifier, legal judge) and prints the
 * outcome. No conclusion rewriter is given, so a synthesis correction stops
 * the loop `awaiting-synthesis`.
 *
 * Without --live the judge is the offline fixture and nothing is spent.
 *
 * --live uses the Claude judge (src/harness/claude-audit-judge.ts) and is
 * gated like the PB-043 runner: an authorization file
 * `{ caseId, ceilingUsd, maxRequests, model, authorizedBy, date }` for the
 * run's case, and ANTHROPIC_API_KEY from the environment or .env. The
 * ceiling bounds a PB-014 run budget and the PB-045 runtime's own caps.
 * Before the first call `pb041-live-attempt.json` is created exclusively in
 * the run directory, so a second live audit of the same run is refused;
 * `pb041-live-receipt.json` records the calls and the budget totals after.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import {
  LiveModeRefused,
  readEvaluationRunRecord,
  requireLiveAuthorization,
} from '../dist/evaluation/run-case.js';
import { runCorrectionLoop } from '../dist/orchestration/audit-correction-loop.js';
import { ClaudeHarnessRuntime } from '../dist/harness/claude-adapter.js';
import { ClaudeAuditJudge } from '../dist/harness/claude-audit-judge.js';
import { BudgetController, defaultBudgetLimits } from '../dist/orchestration/budget-controller.js';
import { fixtureAuditJudge } from './fixture-audit-judge.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const has = (name) => args.includes(name);
const fail = (message) => {
  console.error(message);
  process.exit(2);
};

const runDirArg = args.find((arg, i) => !arg.startsWith('--') && !args[i - 1]?.startsWith('--'));
if (runDirArg === undefined)
  fail('usage: audit-evaluation-run.mjs <run-dir> [--live --authorization <file>]');
const runDir = resolve(runDirArg);
let record;
try {
  record = readEvaluationRunRecord(runDir);
} catch (error) {
  fail(`not a PB-043 run directory: ${error instanceof Error ? error.message : String(error)}`);
}
const decidedOn = flag('--decided-on') ?? new Date().toISOString().slice(0, 10);
const maxRounds = flag('--max-rounds') !== undefined ? Number(flag('--max-rounds')) : undefined;
const live = has('--live');

// ─── Live mode guard ─────────────────────────────────────────────────────────
let judge = fixtureAuditJudge();
let runtime;
let budget;
let authorization;
let authorizationSha256;
const attemptPath = join(runDir, 'pb041-live-attempt.json');
const receiptPath = join(runDir, 'pb041-live-receipt.json');
if (live) {
  const authorizationPath = flag('--authorization');
  if (authorizationPath === undefined)
    fail('--live requires --authorization <file>; nothing was run');
  if (!existsSync(authorizationPath))
    fail(`authorization file ${authorizationPath} does not exist; nothing was run`);
  const bytes = readFileSync(authorizationPath);
  try {
    authorization = requireLiveAuthorization(record.caseId, JSON.parse(String(bytes)));
  } catch (error) {
    fail(error instanceof LiveModeRefused ? error.message : String(error));
  }
  authorizationSha256 = createHash('sha256').update(bytes).digest('hex');
  if (existsSync(attemptPath))
    fail(`${attemptPath} exists: this run was already audited live; nothing was run`);
  const envPath = join(projectRoot, '.env');
  if (existsSync(envPath)) loadEnvFile(envPath);
  const apiKey = process.env['ANTHROPIC_API_KEY'] ?? '';
  if (!apiKey.trim())
    fail('--live needs ANTHROPIC_API_KEY in the environment or .env; nothing was run');
  budget = new BudgetController({
    ...defaultBudgetLimits(),
    maxEstimatedCostUsd: authorization.ceilingUsd,
  });
  runtime = new ClaudeHarnessRuntime(projectRoot, {
    apiKey,
    budget,
    config: {
      defaultModel: authorization.model,
      maxRequests: authorization.maxRequests,
      maxTotalCostUsd: authorization.ceilingUsd,
      maxOutputTokens: 2048,
      maxInputBytes: 32_768,
    },
  });
  await runtime.start();
  judge = new ClaudeAuditJudge(runtime, { maxOutputTokens: 2048, maxElapsedMs: 60_000 });
  // Written once, before anything is sent: an attempt is never silently reused.
  const fd = openSync(attemptPath, 'wx');
  writeSync(
    fd,
    `${JSON.stringify({ runId: record.runId, caseId: record.caseId, authorizationSha256, model: authorization.model, ceilingUsd: authorization.ceilingUsd, maxRequests: authorization.maxRequests, startedAt: new Date().toISOString() }, null, 2)}\n`,
  );
  fsyncSync(fd);
  closeSync(fd);
}

// ─── Audit each task ─────────────────────────────────────────────────────────
const rows = [];
let exitCode = 0;
try {
  for (const task of record.tasks) {
    if (task.workspacePath === null || task.verificationPath === null) {
      rows.push({ task, outcome: 'no PB-038 record', detail: task.status });
      continue;
    }
    const workspace = join(runDir, task.workspacePath);
    const { record: loop, relativePath } = await runCorrectionLoop(workspace, task.taskId, {
      verificationPath: task.verificationPath,
      decidedOn,
      judge,
      ...(maxRounds !== undefined ? { maxRounds } : {}),
    });
    const last = loop.rounds.at(-1);
    rows.push({
      task,
      outcome: `${loop.outcome} (${loop.stopReason})`,
      detail: `${loop.rounds.length} round(s); evidence ${last.evidenceReview.verdict}, judge ${last.legalReview.verdict}; ${task.workspacePath}/${relativePath}`,
    });
  }
} catch (error) {
  console.error(`audit stopped: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = 1;
} finally {
  if (runtime !== undefined) {
    await runtime.close();
    writeFileSync(
      receiptPath,
      `${JSON.stringify({ runId: record.runId, authorizationSha256, judge: judge.ledger, budget: budget.snapshot(), finishedAt: new Date().toISOString() }, null, 2)}\n`,
    );
  }
}

console.log(
  `PB-041 audit of ${record.caseId} run ${record.runId} (${live ? `live, ${judge.name} ${judge.version}` : 'offline fixture judge'})`,
);
for (const { task, outcome, detail } of rows)
  console.log(`  ${task.role.padEnd(8)} ${task.taskId.slice(0, 8)}  ${outcome}  ${detail}`);
if (live) {
  console.log(
    `  judge calls: ${judge.ledger.calls} (failed ${judge.ledger.failed}, skipped ${judge.ledger.skipped})`,
  );
  const spent = budget.snapshot().estimatedCostUsd;
  console.log(
    `  estimated cost: ${spent === undefined ? 'unknown' : `$${spent.toFixed(4)}`} of $${authorization.ceilingUsd} ceiling`,
  );
  console.log(`  receipt: ${receiptPath}`);
}
// PB-061: a live judge sends requests with fetch; exiting through
// process.exit() after fetch can abort on Windows with a libuv assertion
// (see the end of run-evaluation-case.mjs). Let the process end on its own.
process.exitCode = exitCode;
