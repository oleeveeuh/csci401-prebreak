/**
 * PB-066 / PB-069: drive the Workspace Lead over one request until the plan
 * is done or the authorization ceiling is spent.
 *
 *   npm run build
 *   node scripts/run-lead-research.mjs <workspace-path> --bundle <dir> --dry-run \
 *     [--authorization <file>] [--elapsed-minutes N]
 *   node scripts/run-lead-research.mjs <workspace-path> --bundle <dir> \
 *     --authorization <file> [--decided-on YYYY-MM-DD] [--elapsed-minutes N]
 *
 * --dry-run needs no key and sends nothing: it prints the planned launches
 * with their roles, tools, and limits, and the most the run can reserve
 * (under the authorization when one is given, or under the per-launch
 * bounds alone). It writes no attempt marker and changes nothing in the
 * workspace.
 *
 * Without --dry-run the run is live: it needs ANTHROPIC_API_KEY (environment
 * or .env) and an authorization file
 * `{ ceilingUsd, maxRequests, authorizedBy, date, model? }`. The date must be
 * today; it pays for ONE drive. ceilingUsd is the one run budget (launches
 * and reviews; at most $5); maxRequests counts model requests for the whole
 * run — every turn of every launch and every support review (at most 100);
 * model defaults to claude-sonnet-5-5. The wiring itself lives in
 * src/orchestration/lead-command.ts; this script keeps argument parsing,
 * the key, the authorization file, the attempt marker, the receipt, and
 * Ctrl+C. A configuration problem found before anything is sent stops the
 * run before the attempt marker is written. Ctrl+C stops between steps; the
 * Lead's saved plan, coverage, and run ledger are the resume point. A
 * second Ctrl+C exits at once without a receipt.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import {
  LeadAuthorization,
  LeadRunError,
  writeAttemptMarker,
  writeReceipt,
} from '../dist/orchestration/lead-run.js';
import {
  authorizationSha256,
  closeLeadRun,
  driveLeadRun,
  leadReceipt,
  planLeadDryRun,
  prepareLeadRun,
} from '../dist/orchestration/lead-command.js';
import { pacificDate } from '../dist/evaluation/run-case.js';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const has = (name) => args.includes(name);
// Every caller runs before the first network request, so process.exit() is
// safe here (see the PB-061 note in scripts/run-evaluation-case.mjs).
const fail = (message) => {
  console.error(message);
  process.exit(2);
};

const VALUE_FLAGS = new Set(['--bundle', '--authorization', '--decided-on', '--elapsed-minutes']);
const workspacePath = args.find((arg, i) => !arg.startsWith('--') && !VALUE_FLAGS.has(args[i - 1]));
const bundleRoot = flag('--bundle');
const authorizationPath = flag('--authorization');
const dryRun = has('--dry-run');
const usage =
  'usage: run-lead-research.mjs <workspace-path> --bundle <dir> ' +
  '(--dry-run [--authorization <file>] | --authorization <file>) ' +
  '[--decided-on YYYY-MM-DD] [--elapsed-minutes N]';
if (workspacePath === undefined || bundleRoot === undefined) fail(usage);
if (!dryRun && authorizationPath === undefined) fail(usage);
if (!existsSync(workspacePath)) fail(`workspace ${workspacePath} does not exist; nothing was run`);
if (authorizationPath !== undefined && !existsSync(authorizationPath))
  fail(`authorization file ${authorizationPath} does not exist; nothing was run`);

const workspace = resolve(workspacePath);
if (!existsSync(join(workspace, 'inputs/research-request.json')))
  fail(`no inputs/research-request.json in ${workspace}; nothing was run`);

let authorization;
let authorizationBytes;
if (authorizationPath !== undefined) {
  authorizationBytes = readFileSync(authorizationPath);
  try {
    authorization = LeadAuthorization.parse(JSON.parse(String(authorizationBytes)));
  } catch (error) {
    fail(
      `the authorization does not parse: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const elapsedMinutes =
  flag('--elapsed-minutes') !== undefined ? Number(flag('--elapsed-minutes')) : 30;
if (!Number.isFinite(elapsedMinutes) || elapsedMinutes <= 0)
  fail('--elapsed-minutes must be a positive number; nothing was run');
const elapsedMs = Math.round(elapsedMinutes * 60_000);

// ─── Dry run: no key, no request, no write ──────────────────────────────────
if (dryRun) {
  try {
    const plan = planLeadDryRun(workspace, authorization !== undefined ? { authorization } : {});
    for (const line of plan.lines) console.log(line);
  } catch (cause) {
    fail(
      cause instanceof LeadRunError
        ? `${cause.code}: ${cause.message}`
        : `the dry run failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  process.exitCode = 0;
} else {
  await live();
}

async function live() {
  // The default run date follows the runner's convention (Pacific-local
  // calendar), so a same-day authorization is valid through its own local day.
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
    fail('a live run needs ANTHROPIC_API_KEY in the environment or .env; nothing was run');

  // Ctrl+C stops between steps; the Lead's saved state is the resume point.
  // A second SIGINT exits for real.
  const abort = new globalThis.AbortController();
  process.on('SIGINT', () => {
    if (abort.signal.aborted) process.exit(130);
    console.error(
      'interrupt received: the run stops between steps (a launch in flight finishes first); ' +
        'press Ctrl+C again to exit at once without a receipt',
    );
    abort.abort();
  });

  let prepared;
  try {
    prepared = await prepareLeadRun({
      workspacePath: workspace,
      bundleRoot: resolve(bundleRoot),
      authorization,
      apiKey,
      elapsedMs,
      runDate,
      runId: `lead-${runDate}`,
    });
  } catch (cause) {
    fail(
      cause instanceof LeadRunError
        ? `${cause.code}: ${cause.message}`
        : `the run could not be prepared: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const sha256 = authorizationSha256(authorizationBytes);
  try {
    // The attempt marker is written before the drive starts; its presence
    // refuses a second drive of the same workspace.
    writeAttemptMarker(workspace, {
      taskId: prepared.taskId,
      authorizationSha256: sha256,
      startedAt: new Date().toISOString(),
    });
  } catch (cause) {
    await closeLeadRun(prepared);
    fail(cause instanceof Error ? cause.message : String(cause));
  }
  console.log(
    `PB-069 Lead run: task ${prepared.taskId}, model ${prepared.model}, ceiling ` +
      `$${authorization.ceilingUsd}, ${authorization.maxRequests} model requests, by ` +
      `${authorization.authorizedBy} (authorization sha256 ${sha256.slice(0, 16)}…)`,
  );
  let end;
  try {
    end = await driveLeadRun(prepared, { signal: abort.signal });
  } finally {
    await closeLeadRun(prepared);
  }
  const receipt = writeReceipt(workspace, leadReceipt(prepared, end, new Date().toISOString()));
  const f = end.figures;
  console.log(
    `outcome ${end.outcome}: ${f.launches} launch(es), ${f.requests} model request(s) ` +
      `(${f.reviewRequests} review), ${f.toolCalls} tool call(s), ` +
      `${f.inputTokens + f.outputTokens} tokens, estimated $${f.estimatedCostUsd.toFixed(4)}; receipt: ${receipt}`,
  );
  if (end.outcome === 'failed') console.error(`the run failed: ${end.error}`);
  else if (end.result.researchResultPath !== undefined)
    console.log(`research result: ${end.result.researchResultPath}`);
  // PB-061: set the exit code and let the process end on its own.
  process.exitCode = end.outcome === 'finished' ? 0 : 1;
}
