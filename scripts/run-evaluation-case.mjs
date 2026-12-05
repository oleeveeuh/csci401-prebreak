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
 *
 * Live mode records every authorization that paid for a run in a ledger that does
 * not depend on --out: ~/.csci401-prebreak/live-authorizations (or the directory in
 * PREBREAK_LIVE_LEDGER). An authorization in it is never spent twice, and the
 * authorization's date must be today's Pacific date whatever --run-date says.
 *   --git-head <hash>       record this instead of running `git rev-parse HEAD`
 *
 * Ctrl+C during a run stops it before its next model request: the run record
 * ends `interrupted` and, in live mode, live-receipt.json records what was
 * sent. A request already in flight finishes (and may be billed) first. A
 * second Ctrl+C exits at once without writing either.
 *
 * Langfuse tracing (opt-in): when LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY
 * (and optionally LANGFUSE_BASE_URL) are set — in the environment or the
 * gitignored `.env`, which this CLI loads in every mode — the run's events
 * are exported to that Langfuse project as one trace per run over the OTLP
 * v4 endpoint. No keys, no export; nothing else about the run changes.
 * Content capture is its own opt-in: with LANGFUSE_CAPTURE_CONTENT=true,
 * each live model call's prompt and reply are exported with its generation
 * (path-redacted and bounded); off, generations carry only safe metadata.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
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
import { safeRecord } from '../dist/orchestration/diagnostics.js';
import { langfuseConfigurationFromEnv } from '../dist/orchestration/diagnostics-langfuse.js';
import {
  observeEvaluationRuntime,
  observeSupportReviewer,
} from '../dist/orchestration/model-call-observer.js';
import { runEventToDiagnostic } from '../dist/orchestration/run-event-bridge.js';
import { BudgetController, defaultBudgetLimits } from '../dist/orchestration/budget-controller.js';
import { formatMetric } from './evaluation-console.mjs';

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

// Usage and configuration errors exit at once. Every caller runs before the
// first network request, so this process.exit() is safe (see PB-061 below).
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

// Local configuration for every mode (Langfuse keys, ANTHROPIC_API_KEY): the
// gitignored .env, documented by the committed .env.example. loadEnvFile does
// not override variables already set in the environment.
const envPath = join(projectRoot, '.env');
if (existsSync(envPath)) loadEnvFile(envPath);

// ─── Langfuse export (opt-in by env keys) ────────────────────────────────────
// One trace per run: run events bridge onto PB-048 diagnostics, PB-038
// verification emits through the runner's diagnostics hook, and each live
// model launch is recorded as a generation (model name + usage) by wrapping
// the runtime here — the composition root, where the model id is known.
// Absolute paths never enter the export (redactRoots); trace metadata stays
// non-sensitive by construction (caseId, runDate, gitHead — no paths).
// LANGFUSE_CAPTURE_CONTENT=true additionally exports each generation's
// prompt and reply (the content channel; see docs/diagnostics.md).
const gitRevision = gitHead();
const captureContent = ['1', 'true'].includes(
  (process.env['LANGFUSE_CAPTURE_CONTENT'] ?? '').trim().toLowerCase(),
);
const langfuseConfiguration = langfuseConfigurationFromEnv({
  redactRoots: [projectRoot],
  // Evaluation runs flush once on exit so a complete run is assembled into
  // one coherent OTLP payload. Memory remains bounded at 1,000 safe events.
  batchSize: 1000,
  maxBuffered: 1000,
  captureContent,
  trace: {
    name: 'evaluation-run',
    sessionId: loaded.caseId,
    tags: [live ? 'live' : 'dry-run', 'evaluation', `revision:${gitRevision}`],
    release: gitRevision,
    metadata: { caseId: loaded.caseId, runDate, gitHead: gitRevision },
  },
});
if (
  langfuseConfiguration.status === 'disabled' &&
  langfuseConfiguration.reason === 'incomplete-credentials'
) {
  console.error(
    `langfuse: disabled; configure both LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY (missing ${langfuseConfiguration.missing.join(', ')})`,
  );
}
const langfuseSink =
  langfuseConfiguration.status === 'enabled' ? langfuseConfiguration.sink : undefined;
if (langfuseSink !== undefined && captureContent) {
  console.log(
    'langfuse: content capture on (LANGFUSE_CAPTURE_CONTENT) — ' +
      'model prompts and replies export with the generation spans',
  );
}
// The runner announces its runId with the first event; launch events use it
// so generations land on the same trace as the bridged run events.
let currentRunId;
let currentTaskId;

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
  const observedRuntime =
    langfuseSink === undefined
      ? runtime
      : observeEvaluationRuntime(runtime, {
          recorder: langfuseSink,
          model: authorization.model,
          getRunId: () => currentRunId,
          getTaskId: () => currentTaskId,
          redactRoots: [projectRoot],
          captureContent,
        });
  // PB-049: the passage-support reviewer is an explicit opt-in (--support-reviewer).
  // It shares the run's cost budget; its request cap is its own (maxRequests,
  // beside the runtime's), so its calls stop at the ceiling or at its own cap.
  // Without the flag verification stays reviewer-less and honest about it.
  const rawSupportReviewer = has('--support-reviewer')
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
  const supportReviewer =
    rawSupportReviewer === undefined || langfuseSink === undefined
      ? rawSupportReviewer
      : observeSupportReviewer(rawSupportReviewer, {
          recorder: langfuseSink,
          model: authorization.model,
          getRunId: () => currentRunId,
          getTaskId: () => currentTaskId,
          redactRoots: [projectRoot],
          captureContent,
        });
  const ledgerDir = resolve(
    process.env['PREBREAK_LIVE_LEDGER'] ??
      join(homedir(), '.csci401-prebreak', 'live-authorizations'),
  );
  console.log(`live-run ledger: ${ledgerDir}`);
  liveOptions = {
    runtime: observedRuntime,
    authorization,
    authorizationBytes,
    ledgerDir,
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
    // Exiting at once is the point of a second Ctrl+C, so this one stays
    // process.exit(). On Windows, with a request in flight, it can end in the
    // libuv assertion described at the end of this file instead of 130.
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
    gitHead: gitRevision,
    signal: abort.signal,
    ...(has('--allow-rerun') ? { allowRerun: true } : {}),
    ...(referencePath !== undefined ? { referencePath } : {}),
    ...(liveOptions !== undefined ? { live: liveOptions } : {}),
    ...(langfuseSink !== undefined ? { diagnostics: langfuseSink } : {}),
    onEvent: (event) => {
      if (event.event === 'run-started') currentRunId = event.runId;
      if (event.event === 'task-started') currentTaskId = event.taskId ?? undefined;
      const where = event.taskId ? ` ${event.taskId.slice(0, 8)}` : '';
      const detail =
        event.event === 'stage-completed'
          ? ` ${event.detail.card} ${event.detail.outcome} (${event.detail.stored} stored)`
          : event.event === 'stage-failed' || event.event === 'synthesis-failed'
            ? ` ${event.detail.card ?? event.detail.step}: ${event.detail.error}`
            : '';
      console.log(`${event.event}${where}${detail}`);
      if (langfuseSink !== undefined) safeRecord(langfuseSink, runEventToDiagnostic(event));
      if (event.event === 'task-completed' || event.event === 'task-failed') {
        currentTaskId = undefined;
      }
    },
  });
} catch (error) {
  console.error(`run stopped: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = abort.signal.aborted ? 130 : 1;
} finally {
  process.off('SIGINT', onInterrupt);
  try {
    if (runtime !== undefined) await runtime.close();
  } finally {
    // Flush before exit. Even an unexpected exporter failure stays fail-open
    // and reports only bounded counters, never error or credential text.
    if (langfuseSink !== undefined) {
      let stats = langfuseSink.stats;
      try {
        stats = await langfuseSink.flush();
      } catch {
        // Export is diagnostics only; the evaluation result remains authoritative.
      }
      console.log(
        `langfuse: ${stats.accepted} events accepted, ` +
          `${stats.sent} sent, ${stats.rejected} rejected, ${stats.dropped} dropped`,
      );
    }
  }
}

// ─── Report ──────────────────────────────────────────────────────────────────
function printReport({ record, recordPath }) {
  console.log(`\nRun ${record.runId} over ${record.caseId}: ${record.status} (${record.mode})`);
  console.log(`Record: ${recordPath}`);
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
          `    reviewer: ${task.verification.reviewer ? `${task.verification.reviewer.name} ${task.verification.reviewer.version}` : 'none (no document passage verified)'}; ` +
            `counts ${JSON.stringify(task.verification.counts)}`,
        );
    }
  }
  console.log('\nMetrics:');
  for (const [name, value] of Object.entries(record.metrics))
    console.log(`  ${name}: ${formatMetric(value)}`);
  console.log(
    `Comparison: ${record.comparison.status}; reference ${typeof record.comparison.reference === 'string' ? record.comparison.reference : `${record.comparison.reference.path} (sha256 ${record.comparison.reference.sha256})`}`,
  );
}

// ─── Exit ────────────────────────────────────────────────────────────────────
// PB-061: set process.exitCode and let the process end on its own; do not
// call process.exit() here. Once fetch has run (the Langfuse flush, or a live
// model request), V8 may still be optimizing undici's WebAssembly HTTP parser
// on a background thread. process.exit() tears down Node's task handle while
// that thread can still post to it, and on Windows libuv then aborts with
// "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c"
// (exit code 127 in a shell). A natural exit waits for those background tasks.
// Nothing the run leaves behind keeps the event loop alive: the runtime is
// closed above and undici's idle keep-alive socket does not hold the loop.
if (result === undefined) {
  process.exitCode = exitCode;
} else {
  printReport(result);
  process.exitCode = result.record.status === 'completed' ? 0 : 1;
}
