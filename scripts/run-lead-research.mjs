/**
 * PB-066 / PB-069 / PB-074: drive the Workspace Lead over one request until
 * the plan is done or the authorization ceiling is spent.
 *
 * Two ways to begin:
 *
 *   corepack pnpm build
 *   node scripts/run-lead-research.mjs <workspace> --bundle <dir> --dry-run \
 *     [--authorization <file>] [--elapsed-minutes N]
 *   node scripts/run-lead-research.mjs <workspace> --bundle <dir> \
 *     --authorization <file> [--decided-on YYYY-MM-DD] [--elapsed-minutes N]
 *
 *   PB-074 — create the workspace from a request file (the positional
 *   argument is then the ROOT the workspace directory is created under,
 *   at `<root>/task-<sha256(taskId)>`; an existing workspace is refused,
 *   never overwritten):
 *
 *   node scripts/run-lead-research.mjs <workspace-root> --request <file> \
 *     [--bundle <dir>] --dry-run [--authorization <file>] [--elapsed-minutes N]
 *   node scripts/run-lead-research.mjs <workspace-root> --request <file> \
 *     [--bundle <dir>] --authorization <file> [--decided-on YYYY-MM-DD] \
 *     [--elapsed-minutes N]
 *
 * The created workspace is the PB-010 stakeholder format the Lead owns:
 * request and manifest are taken from the request file (documents resolve
 * against --bundle, which defaults to the request file's own directory and
 * may be omitted when the request lists none). Created once, the command
 * then behaves exactly as it does for a hand-built workspace.
 *
 * --dry-run needs no key and sends nothing: it prints the planned launches
 * with their roles, tools, and limits, and the most the run can reserve
 * (under the authorization when one is given, or under the per-launch
 * bounds alone). It writes no attempt marker and changes nothing in the
 * workspace (creating one with --request is the option's own act).
 *
 * Without --dry-run the run is live: it needs ANTHROPIC_API_KEY (environment
 * or .env) and an authorization file
 * `{ ceilingUsd, maxRequests, authorizedBy, date, model? }`. The date must be
 * today; it pays for ONE drive. ceilingUsd is the one run budget (launches
 * and reviews; at most $5); maxRequests counts model requests for the whole
 * run — every turn of every launch and every support review (at most 240);
 * model defaults to claude-sonnet-5-5. The wiring itself lives in
 * src/orchestration/lead-command.ts; this script keeps argument parsing,
 * the key, the authorization file, the attempt marker, the receipt, and
 * Ctrl+C. A configuration problem found before anything is sent stops the
 * run before the attempt marker is written. Ctrl+C stops between steps; the
 * Lead's saved plan, coverage, and run ledger are the resume point. A
 * second Ctrl+C exits at once without a receipt.
 *
 * The script runs the compiled dist/ and refuses, before anything else,
 * when dist/ is missing or older than src/ (scripts/dist-freshness.mjs):
 * run `corepack pnpm build` first. Every check that can refuse a live run —
 * the authorization parses, is dated today, and the key is set — runs
 * BEFORE --request creates the workspace, so a refused run leaves no
 * workspace behind. --elapsed-minutes defaults to 90
 * (LEAD_DEFAULT_ELAPSED_MINUTES).
 *
 * --git-head <hash> records that revision in the trace metadata instead of
 * running `git rev-parse HEAD` (as the evaluation CLI's flag does).
 *
 * Langfuse tracing (PB-074, opt-in): when LANGFUSE_PUBLIC_KEY /
 * LANGFUSE_SECRET_KEY (and optionally LANGFUSE_BASE_URL) are set — in the
 * environment or the gitignored `.env`, which this CLI loads in every live
 * mode — the run's events are exported to that Langfuse project as one
 * trace per run over the OTLP v4 endpoint: every launch (the Lead step's
 * delegation events), every turn of every launch, every tool call with its
 * permission outcome, every support review, and the checkpoints. Absolute
 * paths never enter the export (redactRoots). No keys, no export; nothing
 * else about the run changes. A dry run sends nothing, so it exports
 * nothing. Content capture is its own opt-in: with
 * LANGFUSE_CAPTURE_CONTENT=true, each support review's prompt and reply are
 * exported with its generation (path-redacted and bounded); launch turns
 * stay metadata-only. Off by default.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import { requireFreshDist } from './dist-freshness.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
// dist/ is imported only once it is known to be built from this src/.
const DIST_ENTRIES = [
  'dist/orchestration/lead-run.js',
  'dist/orchestration/lead-command.js',
  'dist/orchestration/lead-launch-limits.js',
  'dist/schemas/research-request.js',
  'dist/orchestration/diagnostics-langfuse.js',
  'dist/evaluation/run-case.js',
];
requireFreshDist(projectRoot, DIST_ENTRIES);
const { LeadAuthorization, LeadRunError, writeAttemptMarker, writeReceipt } =
  await import('../dist/orchestration/lead-run.js');
const {
  authorizationSha256,
  closeLeadRun,
  createLeadWorkspaceFromRequest,
  driveLeadRun,
  leadReceipt,
  planLeadDryRun,
  prepareLeadRun,
} = await import('../dist/orchestration/lead-command.js');
const { LEAD_DEFAULT_ELAPSED_MINUTES } =
  await import('../dist/orchestration/lead-launch-limits.js');
const { parseResearchRequest } = await import('../dist/schemas/research-request.js');
const { langfuseConfigurationFromEnv } =
  await import('../dist/orchestration/diagnostics-langfuse.js');
const { pacificDate } = await import('../dist/evaluation/run-case.js');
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

const VALUE_FLAGS = new Set([
  '--bundle',
  '--request',
  '--authorization',
  '--decided-on',
  '--elapsed-minutes',
  '--git-head',
]);
const workspaceArg = args.find((arg, i) => !arg.startsWith('--') && !VALUE_FLAGS.has(args[i - 1]));
const bundleRoot = flag('--bundle');
const requestPath = flag('--request');
const authorizationPath = flag('--authorization');
const dryRun = has('--dry-run');
const usage =
  'usage: run-lead-research.mjs <workspace-path> --bundle <dir> ' +
  '(--dry-run [--authorization <file>] | --authorization <file>) ' +
  '[--decided-on YYYY-MM-DD] [--elapsed-minutes N]\n' +
  '       run-lead-research.mjs <workspace-root> --request <file> [--bundle <dir>] ' +
  '(--dry-run [--authorization <file>] | --authorization <file>) ' +
  '[--decided-on YYYY-MM-DD] [--elapsed-minutes N]';
if (workspaceArg === undefined) fail(usage);
if (requestPath === undefined && bundleRoot === undefined) fail(usage);
if (!dryRun && authorizationPath === undefined) fail(usage);
if (!existsSync(workspaceArg))
  fail(
    requestPath !== undefined
      ? `workspace root ${workspaceArg} does not exist; nothing was run`
      : `workspace ${workspaceArg} does not exist; nothing was run`,
  );
if (requestPath !== undefined && !existsSync(requestPath))
  fail(`request file ${requestPath} does not exist; nothing was run`);
if (authorizationPath !== undefined && !existsSync(authorizationPath))
  fail(`authorization file ${authorizationPath} does not exist; nothing was run`);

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
const gitRevision = gitHead();

// ─── Every refusal before anything is created (code review fix) ────────────
// In --request mode the workspace used to be created before the
// authorization, the date, and the key were checked, so a refused run left
// a workspace behind that the next attempt then refused to overwrite.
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
  flag('--elapsed-minutes') !== undefined
    ? Number(flag('--elapsed-minutes'))
    : LEAD_DEFAULT_ELAPSED_MINUTES;
if (!Number.isFinite(elapsedMinutes) || elapsedMinutes <= 0)
  fail('--elapsed-minutes must be a positive number; nothing was run');
const elapsedMs = Math.round(elapsedMinutes * 60_000);

// A live run: the authorization approves one run on its own date, and the
// key must be set. The default run date follows the runner's convention
// (Pacific-local calendar), so a same-day authorization is valid through
// its own local day.
const runDate = flag('--decided-on') ?? pacificDate(new Date());
let apiKey = '';
if (!dryRun) {
  if (authorization.date !== runDate) {
    fail(
      `the authorization is dated ${authorization.date} but the run date is ${runDate}; ` +
        'an authorization approves one run on its own date. Nothing was run',
    );
  }
  // Local configuration: the gitignored .env, documented by the committed
  // .env.example — loaded BEFORE any key is read, as the evaluation CLI
  // does. loadEnvFile does not override variables already set.
  const envPath = join(projectRoot, '.env');
  if (existsSync(envPath)) loadEnvFile(envPath);
  apiKey = process.env['ANTHROPIC_API_KEY'] ?? '';
  if (!apiKey.trim())
    fail('a live run needs ANTHROPIC_API_KEY in the environment or .env; nothing was run');
}

// ─── The workspace: given, or created from the request file (PB-074) ────────
let workspace;
let taskId;
// The bundle the run extracts against: --bundle when given; in --request
// mode the same default creation used (the request file's own directory),
// so the intake documents resolve identically on both sides.
const effectiveBundleRoot =
  bundleRoot !== undefined
    ? resolve(bundleRoot)
    : requestPath !== undefined
      ? dirname(resolve(requestPath))
      : undefined;
if (requestPath !== undefined) {
  const created = createLeadWorkspaceFromRequest({
    requestPath: resolve(requestPath),
    workspaceRoot: resolve(workspaceArg),
    ...(bundleRoot !== undefined ? { bundleRoot: resolve(bundleRoot) } : {}),
  });
  if (!created.ok) fail(created.message);
  workspace = created.workspacePath;
  taskId = created.taskId;
  console.log(`workspace ${workspace} (task ${taskId})`);
} else {
  workspace = resolve(workspaceArg);
  if (!existsSync(join(workspace, 'inputs/research-request.json')))
    fail(`no inputs/research-request.json in ${workspace}; nothing was run`);
  try {
    taskId = parseResearchRequest(
      JSON.parse(readFileSync(join(workspace, 'inputs/research-request.json'), 'utf8')),
    ).taskId;
  } catch (cause) {
    fail(
      `the workspace's inputs/research-request.json does not parse: ` +
        `${cause instanceof Error ? cause.message : String(cause)}; nothing was run`,
    );
  }
}

// ─── Langfuse export (opt-in by env keys; a live run only) ──────────────────
// One trace per run: the Lead step's delegation/checkpoint events, each
// launch's turns and tool calls (the runtime's observations, wrapped in
// prepareLeadRun), and every support review. Absolute paths never enter the
// export (redactRoots); trace metadata stays non-sensitive by construction
// (taskId, runDate, gitHead — no paths). LANGFUSE_CAPTURE_CONTENT=true
// additionally exports each review's prompt and reply (the content channel;
// see docs/diagnostics.md). No keys, no recorder, no export: the run then
// behaves exactly as it does without this block.
let langfuseSink;
let captureContent = false;
if (!dryRun) {
  // The .env was loaded with the key check above.
  captureContent = ['1', 'true'].includes(
    (process.env['LANGFUSE_CAPTURE_CONTENT'] ?? '').trim().toLowerCase(),
  );
  const langfuseConfiguration = langfuseConfigurationFromEnv({
    redactRoots: [projectRoot],
    // One flush on exit so the whole run is assembled into one coherent
    // OTLP payload. Memory remains bounded at 1,000 safe events.
    batchSize: 1000,
    maxBuffered: 1000,
    captureContent,
    trace: {
      name: 'lead-run',
      sessionId: taskId,
      tags: ['live', 'lead', `revision:${gitRevision}`],
      release: gitRevision,
      metadata: {
        taskId,
        runDate,
        gitHead: gitRevision,
      },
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
  langfuseSink =
    langfuseConfiguration.status === 'enabled' ? langfuseConfiguration.sink : undefined;
  if (langfuseSink !== undefined && captureContent) {
    console.log(
      'langfuse: content capture on (LANGFUSE_CAPTURE_CONTENT) — support-review prompts and ' +
        'replies export with the generation spans; launch turns stay metadata-only',
    );
  }
}

// ─── Dry run: no key, no request, no write ──────────────────────────────────
if (dryRun) {
  try {
    const plan = planLeadDryRun(workspace, {
      ...(authorization !== undefined ? { authorization } : {}),
      elapsedMs,
    });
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
  // The date and the key were checked before anything was created.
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
      bundleRoot: effectiveBundleRoot,
      authorization,
      apiKey,
      elapsedMs,
      runDate,
      runId: `lead-${runDate}`,
      ...(langfuseSink !== undefined ? { diagnostics: langfuseSink } : {}),
      ...(langfuseSink !== undefined && captureContent ? { captureContent: true } : {}),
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
    // Flush before exit. Even an unexpected exporter failure stays fail-open
    // and reports only bounded counters, never error or credential text.
    if (langfuseSink !== undefined) {
      let stats = langfuseSink.stats;
      try {
        stats = await langfuseSink.flush();
      } catch {
        // Export is diagnostics only; the receipt remains authoritative.
      }
      console.log(
        `langfuse: ${stats.accepted} events accepted, ` +
          `${stats.sent} sent, ${stats.rejected} rejected, ${stats.dropped} dropped`,
      );
    }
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
  else
    console.log(
      'no field was saved: every step ended without a compiled finding; ' +
        "see the receipt's compilationLimitations and the plan's step notes",
    );
  // PB-061: set the exit code and let the process end on its own.
  process.exitCode = end.outcome === 'finished' ? 0 : 1;
}
