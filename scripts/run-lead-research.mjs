/**
 * PB-066: drive the Workspace Lead over one request until the plan is done
 * or the authorization ceiling is spent.
 *
 *   node scripts/run-lead-research.mjs <workspace-path> --bundle <dir> \
 *     --authorization <file> [--decided-on YYYY-MM-DD] [--elapsed-minutes N]
 *
 * Live only: the run needs ANTHROPIC_API_KEY (environment or .env) and an
 * authorization file `{ ceilingUsd, maxRequests, authorizedBy, date }` —
 * the authorization's date must be today, it pays for ONE drive, and its
 * ceiling becomes the ONE run budget (there is no separate Lead budget).
 * Before the first request an attempt marker is created exclusively in the
 * workspace, so a second drive of the same workspace is refused; at the end
 * a receipt records the outcome. Ctrl+C stops between steps; the Lead's
 * saved plan and coverage are the resume point — the next drive of a
 * RESUMED workspace is a new authorization's business.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import {
  budgetLimitsFromAuthorization,
  LeadAuthorization,
  LeadRunError,
  runLeadResearch,
  writeAttemptMarker,
  writeReceipt,
} from '../dist/orchestration/lead-run.js';
import { realAgentDispatch } from '../dist/orchestration/lead-dispatch.js';
import { ClaudeSupportReviewer } from '../dist/harness/claude-support-reviewer.js';
import { createClaudeRuntimeFromEnv } from '../dist/harness/claude-adapter.js';
import { parseResearchRequest } from '../dist/schemas/research-request.js';
import { pacificDate } from '../dist/evaluation/run-case.js';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const fail = (message) => {
  console.error(message);
  process.exit(2);
};

const workspacePath = args.find(
  (arg, i) => !arg.startsWith('--') && !args[i - 1]?.startsWith('--'),
);
const bundleRoot = flag('--bundle');
const authorizationPath = flag('--authorization');
if (workspacePath === undefined || bundleRoot === undefined || authorizationPath === undefined) {
  fail(
    'usage: run-lead-research.mjs <workspace-path> --bundle <dir> --authorization <file> ' +
      '[--decided-on YYYY-MM-DD] [--elapsed-minutes N]',
  );
}
if (!existsSync(workspacePath)) fail(`workspace ${workspacePath} does not exist; nothing was run`);
if (!existsSync(authorizationPath))
  fail(`authorization file ${authorizationPath} does not exist; nothing was run`);

const workspace = resolve(workspacePath);
const requestPath = join(workspace, 'inputs/research-request.json');
if (!existsSync(requestPath))
  fail(`no inputs/research-request.json in ${workspace}; nothing was run`);
const request = parseResearchRequest(JSON.parse(readFileSync(requestPath, 'utf8')));

let authorization;
try {
  authorization = LeadAuthorization.parse(JSON.parse(readFileSync(authorizationPath, 'utf8')));
} catch (error) {
  fail(
    `the authorization does not parse: ${error instanceof Error ? error.message : String(error)}`,
  );
}
// The default run date follows the runner's convention (Pacific-local calendar),
// so a same-day authorization is valid through its own local day.
const runDate = flag('--decided-on') ?? pacificDate(new Date());
if (authorization.date !== runDate) {
  fail(
    `the authorization is dated ${authorization.date} but the run date is ${runDate}; ` +
      'an authorization approves one run on its own date. Nothing was run',
  );
}

const envPath = join(projectRoot, '.env');
if (existsSync(envPath)) loadEnvFile(envPath);
const apiKey = process.env['ANTHROPIC_API_KEY'] ?? '';
if (!apiKey.trim())
  fail('--live needs ANTHROPIC_API_KEY in the environment or .env; nothing was run');

// Ctrl+C stops between steps; the Lead's saved state is the resume point.
// A second SIGINT exits for real.
// globalThis.AbortController: the repo's scripts use the global explicitly.
const signal = new globalThis.AbortController().signal;
process.on('SIGINT', () => {
  if (signal.aborted) process.exit(130);
  console.error(
    'interrupt received: the run stops between steps; the Lead state is the resume point',
  );
  signal.abort();
});

const elapsedMs =
  flag('--elapsed-minutes') !== undefined
    ? Number(flag('--elapsed-minutes')) * 60_000
    : 30 * 60_000;
const { limits: budgetLimits, maxRequests } = budgetLimitsFromAuthorization(
  authorization,
  elapsedMs,
);
const authorizationSha256 = createHash('sha256')
  .update(readFileSync(authorizationPath))
  .digest('hex');

let supportReviewer;
try {
  const runtime = createClaudeRuntimeFromEnv(projectRoot);
  await runtime.start({ taskId: request.taskId });
  supportReviewer = new ClaudeSupportReviewer({
    apiKey,
    config: { maxOutputTokens: 512, maxElapsedMs: 60_000 },
  });
  // The attempt marker is written before the drive starts; its presence
  // refuses a second drive of the same workspace.
  writeAttemptMarker(workspace, {
    taskId: request.taskId,
    authorizationSha256,
    startedAt: new Date().toISOString(),
  });
  console.log(
    `PB-066 Lead run: task ${request.taskId}, ceiling $${authorization.ceilingUsd}, ` +
      `${maxRequests} requests, by ${authorization.authorizedBy} ` +
      `(authorization sha256 ${authorizationSha256.slice(0, 16)}…)`,
  );
  try {
    const result = await runLeadResearch(workspace, {
      runtime,
      taskId: request.taskId,
      inputBundleRoot: resolve(bundleRoot),
      budgetLimits,
      maxRequests,
      dispatch: realAgentDispatch,
      supportReviewer,
      verifiedOn: runDate,
      signal,
      runId: `lead-${runDate}`,
    });
    const receipt = writeReceipt(workspace, {
      taskId: request.taskId,
      outcome: result.outcome,
      steps: result.steps,
      rounds: result.rounds,
      coverage: result.coverage,
      ...(result.compilationLimitations !== undefined
        ? { compilationLimitations: result.compilationLimitations }
        : {}),
      ...(result.researchResultPath !== undefined
        ? { researchResultPath: result.researchResultPath }
        : {}),
      ...(result.verificationPath !== undefined
        ? { verificationPath: result.verificationPath }
        : {}),
      budgetLimits,
      finishedAt: new Date().toISOString(),
    });
    console.log(`outcome ${result.outcome} after ${result.steps} step(s); receipt: ${receipt}`);
    if (result.researchResultPath !== undefined)
      console.log(`research result: ${result.researchResultPath}`);
    process.exitCode = result.outcome === 'finished' ? 0 : 1;
  } catch (error) {
    const receipt = writeReceipt(workspace, {
      taskId: request.taskId,
      outcome: 'failed',
      error: error instanceof Error ? error.message : String(error),
      budgetLimits,
      finishedAt: new Date().toISOString(),
    });
    console.error(`the run failed; receipt: ${receipt}`);
    process.exitCode = 1;
  } finally {
    await runtime.close();
  }
} catch (cause) {
  fail(
    cause instanceof LeadRunError
      ? `${cause.code}: ${cause.message}`
      : `the run failed: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
}
