#!/usr/bin/env node
/**
 * PB-043: run one evaluation case through the engine and write a run record.
 *
 *   pnpm build
 *   pnpm evaluation:run                                   # Sanger case, dry run
 *   pnpm evaluation:run -- --case examples/evaluation/sanger-run-01 --reference path/to/reference.json
 *   pnpm evaluation:run -- --live --authorization path/to/authorization.json
 *
 * Runs under plain node on the compiled build: under tsx the PDF worker runs
 * out of heap on the 138-page Article 2 ordinance. Dry-run mode (the default)
 * launches nothing and needs no key. Live mode refuses to start without an
 * authorization file whose caseId matches, loads ANTHROPIC_API_KEY from the
 * environment or a local .env, and spends shared credits: run it only when
 * the card's live step has been approved.
 *
 * Options:
 *   --case <dir>            case directory (default examples/evaluation/sanger-run-01)
 *   --out <dir>             output root (default tmp/evaluation)
 *   --run-date <YYYY-MM-DD> the date every workspace artifact carries (default today in
 *                           Pacific time, America/Los_Angeles; timestamps stay UTC). A
 *                           live run's authorization must carry this same date.
 *   --reference <file>      the externally supplied RunReference file; hashed, never read
 *   --live                  live mode; requires --authorization
 *   --authorization <file>  { caseId, ceilingUsd, maxRequests, model, authorizedBy, date }
 *   --support-reviewer      live mode only: inject the PB-049 Claude passage-support
 *                           reviewer so PB-038 verification can return verified verdicts
 *                           (one bounded model call per claim, on the same budget)
 *   --allow-rerun           live mode only: run again although an earlier live run of
 *                           this case sent requests; still needs a new authorization
 *   --git-head <hash>       record this instead of running `git rev-parse HEAD`
 *
 * Ctrl+C during a run stops it before its next model request: the run record
 * ends `interrupted` and, in live mode, live-receipt.json records what was
 * sent. A request already in flight finishes (and may be billed) first. A
 * second Ctrl+C exits at once without writing either.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { join, resolve } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import {
  DEFAULT_SYNTHESIS_LIMITS,
  EvaluationCaseError,
  LiveModeRefused,
  knownCaseSetup,
  loadEvaluationCase,
  pacificDate,
  requireLiveAuthorization,
  runEvaluationCase,
} from '../dist/evaluation/run-case.js';
import { ClaudeHarnessRuntime } from '../dist/harness/claude-adapter.js';
import { ClaudeSupportReviewer } from '../dist/harness/claude-support-reviewer.js';
import { BudgetController, defaultBudgetLimits } from '../dist/orchestration/budget-controller.js';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const has = (name) => args.includes(name);

const caseDir = resolve(flag('--case') ?? join(projectRoot, 'examples/evaluation/sanger-run-01'));
const outputRoot = resolve(flag('--out') ?? join(projectRoot, 'tmp/evaluation'));
const runDate = flag('--run-date') ?? pacificDate(new Date());
const referencePath = flag('--reference');
const live = has('--live');

function gitHead() {
  const given = flag('--git-head');
  if (given !== undefined) return given;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

const fail = (message) => {
  console.error(message);
  process.exit(2);
};

let loaded;
try {
  loaded = loadEvaluationCase(caseDir);
} catch (error) {
  fail(error instanceof EvaluationCaseError ? error.message : String(error));
}
const setup = knownCaseSetup(loaded.caseId);
if (setup === undefined) {
  fail(`no resolver set is registered for case ${loaded.caseId}; only sanger-run-01 is known`);
}

// ─── Live mode guard ─────────────────────────────────────────────────────────
let liveOptions;
let runtime;
if (has('--allow-rerun') && !live) {
  fail('--allow-rerun is a live-mode option: dry runs are never blocked, so nothing was run');
}
if (has('--support-reviewer') && !live) {
  fail(
    '--support-reviewer is a live-mode option: a dry run never launches a model call, ' +
      'so nothing was run',
  );
}
if (live) {
  const authorizationPath = flag('--authorization');
  if (authorizationPath === undefined) {
    fail('--live requires --authorization <file>; nothing was run');
  }
  if (!existsSync(authorizationPath)) {
    fail(`authorization file ${authorizationPath} does not exist; nothing was run`);
  }
  const authorizationBytes = readFileSync(authorizationPath);
  let authorization;
  try {
    authorization = requireLiveAuthorization(
      loaded.caseId,
      JSON.parse(String(authorizationBytes)),
      runDate,
    );
  } catch (error) {
    fail(error instanceof LiveModeRefused ? error.message : String(error));
  }
  const envPath = join(projectRoot, '.env');
  if (existsSync(envPath)) loadEnvFile(envPath);
  const apiKey = process.env['ANTHROPIC_API_KEY'] ?? '';
  if (!apiKey.trim())
    fail('--live needs ANTHROPIC_API_KEY in the environment or .env; nothing was run');
  const budget = new BudgetController({
    ...defaultBudgetLimits(),
    maxEstimatedCostUsd: authorization.ceilingUsd,
  });
  // The adapter's own caps stay in force beside the run budget; a ceiling above
  // them is refused here by ClaudeConfig rather than silently lowered.
  runtime = new ClaudeHarnessRuntime(projectRoot, {
    apiKey,
    budget,
    config: {
      defaultModel: authorization.model,
      maxRequests: authorization.maxRequests,
      maxTotalCostUsd: authorization.ceilingUsd,
      maxOutputTokens: DEFAULT_SYNTHESIS_LIMITS.maxOutputTokens,
      maxElapsedMs: DEFAULT_SYNTHESIS_LIMITS.maxElapsedMs,
      // The assembly's payload cap is 32,768 bytes; match it so a planned
      // assignment is not refused again at the adapter's 16,384-byte default.
      maxInputBytes: 32_768,
    },
  });
  await runtime.start();
  // PB-049: the passage-support reviewer is an explicit opt-in (--support-reviewer).
  // It shares the run's cost budget; its request cap is its own (maxRequests,
  // beside the runtime's), so its calls stop at the ceiling or at its own cap.
  // Without the flag verification stays reviewer-less and honest about it.
  const supportReviewer = has('--support-reviewer')
    ? new ClaudeSupportReviewer({
        apiKey,
        budget,
        config: {
          model: authorization.model,
          maxRequests: authorization.maxRequests,
          maxTotalCostUsd: authorization.ceilingUsd,
          maxInputBytes: 32_768,
          // PB-051: thinking counts against this cap; 512 truncated replies.
          maxOutputTokens: 2048,
          maxElapsedMs: 60_000,
        },
      })
    : undefined;
  liveOptions = {
    runtime,
    authorization,
    authorizationBytes,
    provider: {
      adapter: {
        name: runtime.info.packageName,
        version: runtime.info.packageVersion,
        profile: runtime.info.profile,
      },
      models: [authorization.model],
    },
    budget,
    ...(supportReviewer !== undefined ? { supportReviewer } : {}),
  };
}

// ─── Run ─────────────────────────────────────────────────────────────────────
// PB-053: Ctrl+C aborts the run instead of killing the process, so the record
// ends `interrupted` and a live run writes its receipt. A second Ctrl+C exits.
const abort = new globalThis.AbortController();
const onInterrupt = () => {
  if (abort.signal.aborted) {
    console.error('second interrupt: exiting now; the run record and receipt were not finalized');
    process.exit(130);
  }
  console.error(
    'interrupt: stopping before the next model request (a request in flight finishes first); ' +
      'press Ctrl+C again to exit at once',
  );
  abort.abort();
};
process.on('SIGINT', onInterrupt);
let result;
let exitCode = 0;
try {
  result = await runEvaluationCase({
    caseDir,
    outputRoot,
    mode: live ? 'live' : 'dry-run',
    resolvers: setup.resolvers,
    config: setup.config,
    runDate,
    gitHead: gitHead(),
    signal: abort.signal,
    ...(has('--allow-rerun') ? { allowRerun: true } : {}),
    ...(referencePath !== undefined ? { referencePath } : {}),
    ...(liveOptions !== undefined ? { live: liveOptions } : {}),
    onEvent: (event) => {
      const where = event.taskId ? ` ${event.taskId.slice(0, 8)}` : '';
      const detail =
        event.event === 'stage-completed'
          ? ` ${event.detail.card} ${event.detail.outcome} (${event.detail.stored} stored)`
          : event.event === 'stage-failed' || event.event === 'synthesis-failed'
            ? ` ${event.detail.card ?? event.detail.step}: ${event.detail.error}`
            : '';
      console.log(`${event.event}${where}${detail}`);
    },
  });
} catch (error) {
  console.error(`run stopped: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = abort.signal.aborted ? 130 : 1;
} finally {
  if (runtime !== undefined) await runtime.close();
  process.off('SIGINT', onInterrupt);
}
if (result === undefined) process.exit(exitCode);

// ─── Report ──────────────────────────────────────────────────────────────────
const { record } = result;
console.log(`\nRun ${record.runId} over ${record.caseId}: ${record.status} (${record.mode})`);
console.log(`Record: ${result.recordPath}`);
if (record.priorRunIds.length) console.log(`Prior runs: ${record.priorRunIds.join(', ')}`);
for (const task of record.tasks) {
  const counts = { evidenced: 0, conflicting: 0, remaining: 0 };
  for (const field of task.fields) counts[field.outcome] += 1;
  console.log(
    `\n${task.role.padEnd(8)} ${task.requestFile} (APN ${task.apn ?? 'none'}): ${task.status}; ` +
      `${counts.evidenced} evidenced, ${counts.conflicting} conflicting, ${counts.remaining} remaining`,
  );
  if (task.error) console.log(`  error: ${task.error}`);
  for (const stage of task.stages) {
    console.log(
      `  ${stage.card} ${stage.name.padEnd(24)} ${(stage.status === 'completed' ? stage.outcome : stage.status).padEnd(32)} ${stage.stored} stored`,
    );
  }
  const remaining = task.fields.filter((field) => field.outcome === 'remaining');
  if (remaining.length) {
    console.log('  remaining:');
    for (const field of remaining) console.log(`    ${field.fieldId}: ${field.reason}`);
  }
  if (task.resultPath) console.log(`  result: ${task.workspacePath}/${task.resultPath}`);
  if (task.verificationPath) {
    console.log(`  verification: ${task.workspacePath}/${task.verificationPath}`);
    if (task.verification)
      console.log(
        `    reviewer: ${task.verification.reviewer ? `${task.verification.reviewer.name} ${task.verification.reviewer.version}` : 'none (claims not verified)'}; ` +
          `counts ${JSON.stringify(task.verification.counts)}`,
      );
  }
}
const metric = (m) =>
  m.value === 'unavailable'
    ? `unavailable (${m.reason})`
    : `${m.value}${m.floor ? ' (floor)' : ''}`;
console.log('\nMetrics:');
for (const [name, value] of Object.entries(record.metrics))
  console.log(`  ${name}: ${metric(value)}`);
console.log(
  `Comparison: ${record.comparison.status}; reference ${typeof record.comparison.reference === 'string' ? record.comparison.reference : `${record.comparison.reference.path} (sha256 ${record.comparison.reference.sha256})`}`,
);
process.exit(record.status === 'completed' ? 0 : 1);
