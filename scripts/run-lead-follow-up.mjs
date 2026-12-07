/**
 * PB-076: the follow-up pass — research only the fields waiting on a
 * hand-supplied document, under its own authorization.
 *
 *   corepack pnpm build
 *   node scripts/run-lead-follow-up.mjs <workspace-path> --bundle <dir> \
 *     --authorization <file> [--decided-on YYYY-MM-DD] [--elapsed-minutes N]
 *
 * Run this after `npm run lead:supply` has added the document a person
 * saved in a browser. The pass refuses a workspace where nothing is
 * waiting. It carries its own authorization file
 * `{ ceilingUsd, maxRequests, authorizedBy, date, model? }` — dated today,
 * paying for THIS pass (the main run's spend is in its own receipt). The
 * attempt marker is numbered per pass; the main drive's marker is
 * untouched. Everything else is the lead:run wiring
 * (src/orchestration/lead-command.ts): one budget, bounded launches,
 * refusal recording, the review holdback, verification, and the result —
 * whose summary names the sources supplied by hand. It refuses when dist/
 * is missing or older than src/ (scripts/dist-freshness.mjs).
 * --elapsed-minutes defaults to 90 (LEAD_DEFAULT_ELAPSED_MINUTES).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import { requireFreshDist } from './dist-freshness.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
// dist/ is imported only once it is known to be built from this src/.
requireFreshDist(projectRoot, [
  'dist/orchestration/lead-run.js',
  'dist/orchestration/lead-command.js',
  'dist/orchestration/lead-follow-up.js',
  'dist/orchestration/lead-launch-limits.js',
  'dist/evaluation/run-case.js',
]);
const { LeadAuthorization, LeadRunError } = await import('../dist/orchestration/lead-run.js');
const { authorizationSha256, closeLeadRun, driveLeadRun } =
  await import('../dist/orchestration/lead-command.js');
const {
  leadFollowUpReceipt,
  prepareLeadFollowUp,
  waitingOnDocumentFieldsIn,
  writeFollowUpReceipt,
} = await import('../dist/orchestration/lead-follow-up.js');
const { LEAD_DEFAULT_ELAPSED_MINUTES } =
  await import('../dist/orchestration/lead-launch-limits.js');
const { pacificDate } = await import('../dist/evaluation/run-case.js');
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const VALUE_FLAGS = new Set(['--bundle', '--authorization', '--decided-on', '--elapsed-minutes']);
const usage =
  'usage: run-lead-follow-up.mjs <workspace-path> --bundle <dir> --authorization <file> ' +
  '[--decided-on YYYY-MM-DD] [--elapsed-minutes N]';
const fail = (message) => {
  console.error(message);
  process.exit(2);
};

const workspacePath = args.find((arg, i) => !arg.startsWith('--') && !VALUE_FLAGS.has(args[i - 1]));
const bundleRoot = flag('--bundle');
const authorizationPath = flag('--authorization');
if (workspacePath === undefined || bundleRoot === undefined || authorizationPath === undefined)
  fail(usage);
const workspace = resolve(workspacePath);
if (!existsSync(join(workspace, 'inputs/research-request.json')))
  fail(`no inputs/research-request.json in ${workspace}; nothing was run`);
if (!existsSync(authorizationPath))
  fail(`authorization file ${authorizationPath} does not exist; nothing was run`);

// Nothing is waiting: refuse before touching the key or the clock.
const waiting = waitingOnDocumentFieldsIn(workspace);
if (waiting.length === 0) fail('no field is waiting on a hand-supplied document; nothing was run');

const authorizationBytes = readFileSync(authorizationPath);
let authorization;
try {
  authorization = LeadAuthorization.parse(JSON.parse(String(authorizationBytes)));
} catch (error) {
  fail(
    `the authorization does not parse: ${error instanceof Error ? error.message : String(error)}`,
  );
}

const runDate = flag('--decided-on') ?? pacificDate(new Date());
if (authorization.date !== runDate)
  fail(
    `the authorization is dated ${authorization.date} but the run date is ${runDate}; ` +
      'an authorization approves one pass on its own date. Nothing was run',
  );

const elapsedMinutes =
  flag('--elapsed-minutes') !== undefined
    ? Number(flag('--elapsed-minutes'))
    : LEAD_DEFAULT_ELAPSED_MINUTES;
if (!Number.isFinite(elapsedMinutes) || elapsedMinutes <= 0)
  fail('--elapsed-minutes must be a positive number; nothing was run');
const elapsedMs = Math.round(elapsedMinutes * 60_000);

const envPath = join(projectRoot, '.env');
if (existsSync(envPath)) loadEnvFile(envPath);
const apiKey = process.env['ANTHROPIC_API_KEY'] ?? '';
if (!apiKey.trim())
  fail('a live pass needs ANTHROPIC_API_KEY in the environment or .env; nothing was run');

// Ctrl+C stops between steps; the Lead's saved state is the resume point.
const abort = new globalThis.AbortController();
process.on('SIGINT', () => {
  if (abort.signal.aborted) process.exit(130);
  console.error(
    'interrupt received: the pass stops between steps (a launch in flight finishes first); ' +
      'press Ctrl+C again to exit at once without a receipt',
  );
  abort.abort();
});

let followUp;
try {
  followUp = await prepareLeadFollowUp({
    workspacePath: workspace,
    bundleRoot: resolve(bundleRoot),
    authorization,
    authorizationSha256: authorizationSha256(authorizationBytes),
    apiKey,
    elapsedMs,
    runDate,
    runId: `lead-followup-${runDate}`,
  });
} catch (cause) {
  fail(
    cause instanceof LeadRunError
      ? `${cause.code}: ${cause.message}`
      : `the pass could not be prepared: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
}

const { prepared, pass, waiting: passFields } = followUp;
console.log(
  `PB-076 follow-up pass ${pass}: task ${prepared.taskId}, model ${prepared.model}, ceiling ` +
    `$${authorization.ceilingUsd}, ${authorization.maxRequests} model requests, by ` +
    `${authorization.authorizedBy}`,
);
for (const entry of passFields) {
  console.log(`  waiting: ${entry.fieldId} ← ${entry.urls.join(', ')}`);
}
console.log(`marker: ${followUp.markerPath}`);

let end;
try {
  end = await driveLeadRun(prepared, { signal: abort.signal });
} finally {
  await closeLeadRun(prepared);
}
const receipt = writeFollowUpReceipt(
  workspace,
  leadFollowUpReceipt(prepared, end, new Date().toISOString(), { pass, waiting: passFields }),
  pass,
);
const f = end.figures;
console.log(
  `outcome ${end.outcome}: ${f.launches} launch(es), ${f.requests} model request(s) ` +
    `(${f.reviewRequests} review), ${f.toolCalls} tool call(s), ` +
    `${f.inputTokens + f.outputTokens} tokens, estimated $${f.estimatedCostUsd.toFixed(4)}; receipt: ${receipt}`,
);
if (end.outcome === 'failed') console.error(`the pass failed: ${end.error}`);
else if (end.result.researchResultPath !== undefined)
  console.log(`research result: ${end.result.researchResultPath}`);
process.exitCode = end.outcome === 'finished' ? 0 : 1;
