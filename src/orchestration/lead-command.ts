/**
 * PB-069: the wiring behind `npm run lead:run`, in one place a test can
 * drive with an injected transport, clock, and capture location.
 *
 * scripts/run-lead-research.mjs keeps argument parsing, the key, the
 * authorization file, the attempt marker, the receipt file, and Ctrl+C.
 * Everything that joins the pieces is here:
 *
 * - The runtime is built from the authorization the way the evaluation
 *   runner builds its own: request cap and cost ceiling from the
 *   authorization, timeouts and input/output caps from the named constants
 *   in lead-launch-limits.ts — never the adapter's one-request defaults.
 * - The research tools (PB-063) are registered on it with the PB-064
 *   capture store for the task's workspace as their sink, and one reply
 *   allowance per launch so their replies fit the conversation cap.
 * - ONE budget (LeadRunBudget) is the Lead's plan-backed budget, the
 *   runtime's run budget, and the reviewer's run budget; each turn is
 *   recorded once, and maxRequests counts model requests for the whole run.
 * - The support reviewer runs on that budget with a 2,048-token cap, once,
 *   in the final verification; a holdback keeps room for it.
 * - Before anything is sent, a preflight checks that every role's launch
 *   carries every bound, has a registered tool for each allowlisted name,
 *   and is permitted by the role's policy. A failure is a configuration
 *   error, raised before the attempt marker is written.
 * - `planLeadDryRun` prints what a run would launch and the most it could
 *   reserve, with no key, no request, and no write.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ClaudeHarnessRuntime } from '../harness/claude-adapter.js';
import {
  ClaudeSupportReviewer,
  type SupportReviewTransport,
} from '../harness/claude-support-reviewer.js';
import type { ClaudeModel } from '../harness/claude-config.js';
import { defaultRoleToolPolicies, PermissionPolicy } from '../harness/tool-permissions.js';
import type { SubagentLimits } from '../harness/types.js';
import type { PassageSupportReviewer, SavedRecordReader } from '../evidence/verify-claims.js';
import type { IsoDate } from '../schemas/project-input.js';
import type { BudgetLimits } from '../schemas/run-record.js';
import { getField } from '../schemas/field-catalog.js';
import { parseResearchRequest } from '../schemas/research-request.js';
import { DocumentManifest } from '../schemas/document-manifest.js';
import { SPECIALIST_ROLES, type SpecialistRole } from '../schemas/workspace-lead.js';
import { buildDocumentManifestFromRequest } from './document-manifest.js';
import { initializeStakeholderWorkspace } from './stakeholder-workspace.js';
import { makeResearchTools } from '../tools/research-tools.js';
import { ReplyAllowance } from '../tools/text-window.js';
import { APPLICATION_TOOL_CLASSES } from '../tools/application-tool-classes.js';
import { observeLeadToolLoop, observeSupportReviewer } from './model-call-observer.js';
import {
  AGENT_TOOLS,
  agentLaunchRequest,
  firstTurnBytes,
  makeAgentDispatch,
  prospectiveRequestDocumentBriefs,
} from './lead-dispatch.js';
import {
  LEAD_DEFAULT_MODEL,
  LEAD_LAUNCH,
  ESTIMATED_LAUNCH,
  LEAD_REVIEWER,
  LEAD_RUN_CEILING,
  LEAD_RUNTIME,
  reviewHoldbackUsd,
  LEAD_DEFAULT_ELAPSED_MINUTES,
  REVIEW_HOLDBACK_ELAPSED_MS,
  runReservationBound,
  turnReserveUsd,
  type ReservationBound,
} from './lead-launch-limits.js';
import { LeadRunBudget, type LeadRunCounters } from './lead-run-budget.js';
import {
  budgetLimitsFromAuthorization,
  LeadRunError,
  runLeadResearch,
  type LeadAuthorization,
  type LeadResearchResult,
} from './lead-run.js';
import {
  DEFAULT_MAX_ATTEMPTS_PER_FIELD,
  DOMAIN_ROLES,
  planJurisdictions,
  readLeadPlan,
} from './lead-plan.js';
import {
  captureSink,
  readCapturedManifest,
  registerRequestDocuments,
  type RequestDocumentRegistration,
} from './source-capture.js';
import { suppliedByHand } from '../schemas/source-capture.js';
import { FetchRefusalRecorder, readRefusedFetches } from './fetch-refusals.js';
import { waitingOnDocumentFields, type WaitingOnDocument } from '../schemas/refused-fetch.js';
import type { DiagnosticRecorder } from './diagnostics.js';

/** The adapter's own maxima (ClaudeConfig): an authorization above them is
 * refused here rather than silently lowered. */
const MAX_AUTHORIZED_REQUESTS = LEAD_RUN_CEILING.maxRequests;
const MAX_AUTHORIZED_CEILING_USD = LEAD_RUN_CEILING.ceilingUsd;

/** Extraction handles at most 100 documents per task, intake and captured. */
const MAX_EXTRACTED_DOCUMENTS = 100;
/**
 * The Lead run's cap on one web_fetch reply. The tool's 2 MB default refused
 * county ordinance chapters just over it; a PDF's text is still read within
 * extraction's own page and character limits.
 */
export const LEAD_FETCH_MAX_BYTES = 16 * 1024 * 1024;

/** Refuse an authorization the adapter could not honour. */
export function checkLeadAuthorization(authorization: LeadAuthorization): void {
  if (authorization.maxRequests > MAX_AUTHORIZED_REQUESTS) {
    throw new LeadRunError(
      `the authorization allows ${authorization.maxRequests} requests, above the runtime's ` +
        `maximum of ${MAX_AUTHORIZED_REQUESTS}; nothing was run`,
      'configuration',
    );
  }
  if (authorization.ceilingUsd > MAX_AUTHORIZED_CEILING_USD) {
    throw new LeadRunError(
      `the authorization's ceiling $${authorization.ceilingUsd} is above the runtime's ` +
        `maximum of $${MAX_AUTHORIZED_CEILING_USD}; nothing was run`,
      'configuration',
    );
  }
}

/** The model a run uses. */
export const leadModel = (authorization?: { model?: ClaudeModel | undefined }): ClaudeModel =>
  authorization?.model ?? LEAD_DEFAULT_MODEL;

/** What the final review is allowed to keep back from research: one review
 * per requested field, at most a quarter of the request cap; its dollars;
 * and its time (REVIEW_HOLDBACK_ELAPSED_MS per review, at most a quarter of
 * the run's time), so research cannot spend the time the review needs. */
export function reviewHoldback(
  model: ClaudeModel,
  fieldCount: number,
  maxRequests: number,
  elapsedMs: number,
): ReviewHoldback {
  const requests = Math.min(fieldCount, Math.floor(maxRequests / 4));
  return {
    requests,
    costUsd: requests * reviewHoldbackUsd(model),
    elapsedMs: Math.min(requests * REVIEW_HOLDBACK_ELAPSED_MS, Math.floor(elapsedMs / 4)),
  };
}

/** What research keeps back for the final review. */
export interface ReviewHoldback {
  requests: number;
  costUsd: number;
  elapsedMs: number;
}

export interface LeadRunOptions {
  workspacePath: string;
  bundleRoot: string;
  /** Parsed (LeadAuthorization) and dated for this run by the caller. */
  authorization: LeadAuthorization;
  apiKey: string;
  /** The run's wall-clock budget. */
  elapsedMs: number;
  runDate: IsoDate;
  runId?: string;
  now?: () => Date;
  /**
   * PB-074: when set, the run is traced through this recorder — every
   * launch, turn, tool call, and review becomes a diagnostic event, and a
   * Langfuse sink (the CLI's opt-in) exports them as one trace. Events carry
   * no key material and no absolute path (redacted against the workspace).
   */
  diagnostics?: DiagnosticRecorder;
  /**
   * PB-074: opt in to exporting the support reviewer's prompts and replies
   * through the recorder's content channel (LANGFUSE_CAPTURE_CONTENT in the
   * CLI). Launch turns stay content-free either way — the conversation
   * itself never leaves the adapter's event pipeline. Off by default.
   */
  captureContent?: boolean;
  /** Tests MUST inject a model transport; production uses globalThis.fetch. */
  modelFetch?: typeof globalThis.fetch;
  /** Tests: the support reviewer's transport (default: the child bridge). */
  reviewerTransport?: SupportReviewTransport;
  /** Tests: replace the support reviewer entirely; null runs without one. */
  supportReviewer?: PassageSupportReviewer | null;
  /**
   * PB-073: a saved-record reader for lookup records saved before the run
   * (the case's input bundle). The CLI builds none: no generic reader
   * exists, and records captured during the run are never read this way.
   */
  recordReader?: SavedRecordReader;
  /** Tests only — the command never sets these. */
  testing?: {
    /** Let web_fetch / web_search reach a local loopback server. */
    allowLoopback?: boolean;
    /** The web_search endpoint (a loopback URL in tests). */
    searchEndpointPrefix?: string;
    /** Register no research tool (to show the configuration failure). */
    registerNoTools?: boolean;
    /** Change the per-launch bounds (to show the configuration failure). */
    limitsOverride?: (limits: SubagentLimits) => SubagentLimits;
  };
}

export interface PreparedLeadRun {
  options: LeadRunOptions;
  taskId: string;
  model: ClaudeModel;
  runtime: ClaudeHarnessRuntime;
  runBudget: LeadRunBudget;
  budgetLimits: BudgetLimits;
  supportReviewer: PassageSupportReviewer | undefined;
  holdback: ReviewHoldback;
  replyAllowance: ReplyAllowance;
  /** PB-076: records every refused fetch, stamped with its launch. */
  refusals: FetchRefusalRecorder;
  /** The request's documents registered as "supplied with the request"
   * captured copies, so agents can read and cite them, and any skipped. */
  requestDocuments: RequestDocumentRegistration;
  /** PB-076: the follow-up pass's last-word task edit (how to cite
   * hand-supplied documents); absent for a plain run. */
  taskDecorator?: (task: string) => string;
}

/**
 * Check every role's launch before anything is sent: all six bounds, a
 * registered executable tool for every allowlisted name, and the role's
 * policy permitting each one. Returns the problems; none means ready.
 */
export function preflightLeadLaunches(
  runtime: Pick<ClaudeHarnessRuntime, 'tools'>,
  limitsFor: (role: SpecialistRole) => SubagentLimits,
): string[] {
  const problems: string[] = [];
  const policy = new PermissionPolicy(defaultRoleToolPolicies(), APPLICATION_TOOL_CLASSES);
  const registered = new Set(
    runtime.tools.filter((tool) => tool.execute !== undefined).map((tool) => tool.name),
  );
  for (const role of SPECIALIST_ROLES) {
    const limits = limitsFor(role);
    const missing = (
      ['maxRequests', 'maxToolCalls', 'maxTotalTokens', 'maxTotalCostUsd', 'maxElapsedMs'] as const
    ).filter((name) => {
      const value = limits[name];
      return typeof value !== 'number' || !(value > 0 || (name === 'maxToolCalls' && value === 0));
    });
    if (missing.length > 0) {
      problems.push(`${role}: the launch is missing loop bound(s) ${missing.join(', ')}`);
    }
    for (const tool of AGENT_TOOLS[role]) {
      if (!registered.has(tool)) {
        problems.push(`${role}: no registered executable tool named "${tool}"`);
      }
      const decision = policy.check(role, tool);
      if (!decision.allowed) {
        problems.push(`${role}: the role policy does not permit "${tool}" (${decision.reason})`);
      }
    }
  }
  return problems;
}

/** Read the request and manifest a workspace was initialized with. */
function readWorkspaceInputs(workspacePath: string) {
  const root = resolve(workspacePath);
  const requestPath = join(root, 'inputs/research-request.json');
  if (!existsSync(requestPath)) {
    throw new LeadRunError(`no inputs/research-request.json in ${root}; nothing was run`);
  }
  const request = parseResearchRequest(JSON.parse(readFileSync(requestPath, 'utf8')));
  const manifestPath = join(root, 'inputs/document-manifest.json');
  const manifest = existsSync(manifestPath)
    ? DocumentManifest.parse(JSON.parse(readFileSync(manifestPath, 'utf8')))
    : undefined;
  return { request, manifest };
}

/**
 * Build the run: runtime, tools, budget, reviewer, and dispatcher. No
 * request is sent; the runtime is started (which needs only the key).
 * Throws LeadRunError('configuration') when the preflight finds a problem.
 */
export async function prepareLeadRun(options: LeadRunOptions): Promise<PreparedLeadRun> {
  checkLeadAuthorization(options.authorization);
  const { request, manifest } = readWorkspaceInputs(options.workspacePath);
  const workspace = resolve(options.workspacePath);
  const model = leadModel(options.authorization);
  // The trace's run identity, resolved exactly as driveLeadRun resolves it,
  // so the turn/tool-call events land on the same trace as the Lead step's.
  const traceRunId = options.runId ?? `lead-${options.runDate}`;
  const { limits: budgetLimits, maxRequests } = budgetLimitsFromAuthorization(
    options.authorization,
    options.elapsedMs,
  );
  const runBudget = new LeadRunBudget(budgetLimits, maxRequests, {
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  // As the evaluation runner: the adapter's caps stay in force beside the
  // run budget, set from the authorization and the named constants.
  const runtime = new ClaudeHarnessRuntime(workspace, {
    apiKey: options.apiKey,
    budget: runBudget,
    config: {
      defaultModel: model,
      maxRequests,
      maxTotalCostUsd: options.authorization.ceilingUsd,
      maxOutputTokens: LEAD_RUNTIME.maxOutputTokens,
      maxElapsedMs: LEAD_RUNTIME.maxElapsedMs,
      maxInputBytes: LEAD_RUNTIME.maxInputBytes,
    },
    ...(options.modelFetch !== undefined ? { fetch: options.modelFetch } : {}),
    // PB-074: with a recorder, every turn and tool call of every launch is
    // an event; the launch itself is the Lead step's delegation events.
    ...(options.diagnostics !== undefined
      ? {
          loopObserver: observeLeadToolLoop({
            recorder: options.diagnostics,
            model,
            runId: traceRunId,
            taskId: request.taskId,
            redactRoots: [workspace],
            ...(options.now !== undefined ? { now: () => options.now!().getTime() } : {}),
          }),
        }
      : {}),
  });
  const replyAllowance = new ReplyAllowance();
  // PB-076: every refused fetch is recorded with the launch it belonged to.
  const refusals = new FetchRefusalRecorder(workspace, request.taskId, options.now);
  // Captures share extraction's 100-document bound with the intake documents.
  const intake = manifest?.entries.length ?? 0;
  const captureOptions = {
    limits: { maxSources: Math.max(1, MAX_EXTRACTED_DOCUMENTS - intake) },
    ...(options.now !== undefined ? { now: options.now } : {}),
  };
  // The request's own documents live in the input bundle, outside the
  // workspace `read` is confined to, and a PDF is readable by page only as
  // a captured copy. Register each as "supplied with the request" (the
  // PB-076 supply path), so agents can read and cite it like a fetched page.
  let requestDocuments: RequestDocumentRegistration = { registered: [], skipped: [] };
  if (manifest !== undefined && manifest.entries.length > 0) {
    try {
      requestDocuments = registerRequestDocuments(
        workspace,
        request.taskId,
        { manifest, request, bundleRoot: options.bundleRoot },
        captureOptions,
      );
    } catch (cause) {
      const reason = `the captured manifest could not be read or written: ${
        cause instanceof Error ? cause.message : String(cause)
      }`;
      requestDocuments = {
        registered: [],
        skipped: manifest.entries.map((entry) => ({ documentId: entry.documentId, reason })),
      };
    }
  }
  if (options.testing?.registerNoTools !== true) {
    const tools = makeResearchTools({
      workspaceRoot: workspace,
      capture: captureSink(workspace, request.taskId, {}, captureOptions),
      refusals: (refusal) => refusals.record(refusal),
      allowance: replyAllowance,
      webFetch: { maxBytes: LEAD_FETCH_MAX_BYTES },
      ...(options.testing?.allowLoopback === true ? { allowLoopback: true } : {}),
      ...(options.testing?.searchEndpointPrefix !== undefined
        ? { webSearch: { endpointPrefix: options.testing.searchEndpointPrefix } }
        : {}),
    });
    for (const tool of tools) runtime.registerTool(tool);
  }
  await runtime.start({ taskId: request.taskId });
  const limitsFor = (role: SpecialistRole): SubagentLimits => {
    const base: SubagentLimits = { ...LEAD_LAUNCH };
    void role;
    return options.testing?.limitsOverride?.(base) ?? base;
  };
  const problems = preflightLeadLaunches(runtime, limitsFor);
  if (problems.length > 0) {
    await runtime.close();
    throw new LeadRunError(
      `the run is mis-configured; nothing was sent: ${problems.join('; ')}`,
      'configuration',
    );
  }
  let supportReviewer: PassageSupportReviewer | undefined;
  if (options.supportReviewer !== undefined) {
    supportReviewer = options.supportReviewer ?? undefined;
  } else {
    supportReviewer = new ClaudeSupportReviewer({
      apiKey: options.apiKey,
      budget: runBudget.reviewerView(),
      config: {
        model,
        maxRequests,
        maxTotalCostUsd: options.authorization.ceilingUsd,
        maxInputBytes: LEAD_REVIEWER.maxInputBytes,
        // PB-051: thinking counts against this cap; 512 truncated replies.
        maxOutputTokens: LEAD_REVIEWER.maxOutputTokens,
        maxElapsedMs: LEAD_REVIEWER.maxElapsedMs,
      },
      ...(options.reviewerTransport !== undefined ? { transport: options.reviewerTransport } : {}),
    });
  }
  // PB-074: with a recorder, every review call is a generation on the same
  // trace (content included only through the opt-in capture channel).
  const observedReviewer =
    supportReviewer === undefined || options.diagnostics === undefined
      ? supportReviewer
      : observeSupportReviewer(supportReviewer, {
          recorder: options.diagnostics,
          model,
          getRunId: () => traceRunId,
          redactRoots: [workspace],
          ...(options.captureContent === true ? { captureContent: true } : {}),
          ...(options.now !== undefined ? { now: () => options.now!().getTime() } : {}),
        });
  const holdback =
    supportReviewer === undefined
      ? { requests: 0, costUsd: 0, elapsedMs: 0 }
      : reviewHoldback(model, request.requestedFieldIds.length, maxRequests, options.elapsedMs);
  return {
    options,
    taskId: request.taskId,
    model,
    runtime,
    runBudget,
    budgetLimits,
    supportReviewer: observedReviewer,
    holdback,
    replyAllowance,
    refusals,
    requestDocuments,
  };
}

/** What a run spent, from the budget: the receipt's figures. */
export interface LeadRunFigures {
  launches: number;
  launchesThatSent: number;
  requests: number;
  reviewRequests: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  elapsedMs: number;
  rounds: number;
}

export function leadRunFigures(runBudget: LeadRunBudget): LeadRunFigures {
  const { counters, totals, rounds } = runBudget.snapshot();
  return {
    launches: counters.launches,
    launchesThatSent: counters.launchesThatSent,
    requests: counters.requests,
    reviewRequests: counters.reviewRequests,
    toolCalls: totals.toolCalls,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    estimatedCostUsd: totals.estimatedCostUsd,
    elapsedMs: totals.elapsedMs,
    rounds,
  };
}

export type LeadRunEnd =
  | { outcome: LeadResearchResult['outcome']; result: LeadResearchResult; figures: LeadRunFigures }
  | { outcome: 'failed'; error: string; code?: string; figures: LeadRunFigures };

/** Drive the prepared run. Never throws for a run that fails: the failure
 * and the figures come back for the receipt. */
export async function driveLeadRun(
  prepared: PreparedLeadRun,
  options: { signal?: AbortSignal } = {},
): Promise<LeadRunEnd> {
  const { runtime, runBudget, holdback, model } = prepared;
  const run = prepared.options;
  const dispatch = makeAgentDispatch({
    runBudget,
    model,
    holdback,
    replyAllowance: prepared.replyAllowance,
    refusals: prepared.refusals,
    ...(prepared.taskDecorator !== undefined ? { taskDecorator: prepared.taskDecorator } : {}),
    ...(run.testing?.limitsOverride !== undefined
      ? { limitsOverride: run.testing.limitsOverride }
      : {}),
  });
  // The smallest first turn any launch makes (system + task + tools).
  const minimumFirstTurnUsd = turnReserveUsd(model, 2_000, LEAD_LAUNCH.maxOutputTokens);
  const canAffordLaunch = (): boolean =>
    runBudget.requestsLeft() - holdback.requests >= 1 &&
    runBudget.remaining().maxEstimatedCostUsd - holdback.costUsd >= minimumFirstTurnUsd &&
    runBudget.remaining().maxElapsedMs - holdback.elapsedMs >= 1;
  try {
    const result = await runLeadResearch(run.workspacePath, {
      runtime,
      taskId: prepared.taskId,
      inputBundleRoot: resolve(run.bundleRoot),
      budgetLimits: prepared.budgetLimits,
      runBudget,
      canAffordLaunch,
      dispatch,
      refusals: prepared.refusals,
      ...(prepared.supportReviewer !== undefined
        ? { supportReviewer: prepared.supportReviewer }
        : {}),
      ...(run.recordReader !== undefined ? { recordReader: run.recordReader } : {}),
      verifiedOn: run.runDate,
      runId: run.runId ?? `lead-${run.runDate}`,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(run.now !== undefined ? { now: run.now } : {}),
      ...(run.diagnostics !== undefined ? { diagnostics: run.diagnostics } : {}),
    });
    return { outcome: result.outcome, result, figures: leadRunFigures(runBudget) };
  } catch (cause) {
    return {
      outcome: 'failed',
      error: cause instanceof Error ? cause.message : String(cause),
      ...(cause instanceof LeadRunError ? { code: cause.code } : {}),
      figures: leadRunFigures(runBudget),
    };
  }
}

/** The receipt's body for a run that ended any way (PB-069 adds the figures). */
export function leadReceipt(
  prepared: PreparedLeadRun,
  end: LeadRunEnd,
  finishedAt: string,
): Record<string, unknown> {
  const base = {
    taskId: prepared.taskId,
    model: prepared.model,
    authorization: {
      ceilingUsd: prepared.options.authorization.ceilingUsd,
      maxRequests: prepared.options.authorization.maxRequests,
      authorizedBy: prepared.options.authorization.authorizedBy,
      date: prepared.options.authorization.date,
    },
    budgetLimits: prepared.budgetLimits,
    launchLimits: LEAD_LAUNCH,
    reviewHoldback: prepared.holdback,
    spent: end.figures,
  };
  if (end.outcome === 'failed') {
    return {
      ...base,
      outcome: 'failed',
      error: end.error,
      ...(end.code !== undefined ? { errorCode: end.code } : {}),
      finishedAt,
    };
  }
  const result = end.result;
  // PB-076: the receipt says which sources refused a fetch, which fields
  // still wait on a hand-supplied document, and which sources were
  // supplied by hand — the record a person reads to decide what to supply.
  let suppliedSources: Record<string, unknown>[] | undefined;
  try {
    const supplied = readCapturedManifest(
      resolve(prepared.options.workspacePath),
      prepared.taskId,
    ).entries.filter(suppliedByHand);
    if (supplied.length > 0) {
      suppliedSources = supplied.map((entry) => ({
        documentId: entry.documentId,
        displayName: entry.displayName,
        url: entry.finalUrl,
        suppliedBy: entry.supplied!.by,
        suppliedAt: entry.supplied!.at,
      }));
    }
  } catch {
    // The receipt still records what the run itself reported.
  }
  return {
    ...base,
    outcome: result.outcome,
    ...(result.stopReason !== undefined ? { stopReason: result.stopReason } : {}),
    steps: result.steps,
    rounds: result.rounds,
    coverage: result.coverage,
    finalVerificationReviewed: result.finalVerificationReviewed,
    ...(result.compilationLimitations !== undefined
      ? { compilationLimitations: result.compilationLimitations }
      : {}),
    ...(result.refusedFetches !== undefined ? { refusedFetches: result.refusedFetches } : {}),
    ...(result.waitingOnDocument !== undefined
      ? { waitingOnDocument: result.waitingOnDocument }
      : {}),
    ...(suppliedSources !== undefined ? { suppliedSources } : {}),
    ...(result.researchResultPath !== undefined
      ? { researchResultPath: result.researchResultPath }
      : {}),
    ...(result.verificationPath !== undefined ? { verificationPath: result.verificationPath } : {}),
    finishedAt,
  };
}

export async function closeLeadRun(prepared: PreparedLeadRun): Promise<void> {
  await prepared.runtime.close();
}

// ─── Workspace from a request file (PB-074) ──────────────────────────────────

export interface LeadWorkspaceFromRequestOptions {
  /** The request file: a PB-008 research request as JSON. */
  requestPath: string;
  /** The root the workspace directory is created under. The workspace lands
   * at `<root>/task-<sha256(taskId)>`; an existing one is never overwritten
   * (the initializer's non-recursive reservation refuses it). */
  workspaceRoot: string;
  /** The caller's input bundle the request's documents resolve against.
   * Defaults to the request file's own directory; a request with no
   * documents needs nothing from it. */
  bundleRoot?: string;
  /** Injectable clock for the manifest and workspace stamps. */
  now?: () => Date;
}

export type LeadWorkspaceFromRequestResult =
  { ok: true; workspacePath: string; taskId: string } | { ok: false; message: string };

/**
 * Create the PB-010 stakeholder workspace a Lead run starts from, directly
 * from a request file and an optional bundle of documents — the same
 * initialization the evaluation runner performs for its own requests, minus
 * every driver: the workspace's field coverage stays untouched, so the Lead
 * adopts it (the evaluation runner advances coverage and this command
 * refuses such a workspace). All validation happens before any write; a
 * workspace that already exists is refused, never overwritten or resumed.
 */
export function createLeadWorkspaceFromRequest(
  options: LeadWorkspaceFromRequestOptions,
): LeadWorkspaceFromRequestResult {
  const render = (
    errors: ReadonlyArray<{ path: ReadonlyArray<string | number>; message: string }>,
  ): string => errors.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
  let raw: string;
  try {
    raw = readFileSync(options.requestPath, 'utf8');
  } catch (cause) {
    return {
      ok: false,
      message: `cannot read the request file: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  let request: unknown;
  try {
    request = parseResearchRequest(JSON.parse(raw));
  } catch (cause) {
    return {
      ok: false,
      message: `the request file is not a valid research request: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  const bundleRoot = resolve(options.bundleRoot ?? dirname(resolve(options.requestPath)));
  const built = buildDocumentManifestFromRequest(request, bundleRoot, {
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  if (!built.ok)
    return { ok: false, message: `the document manifest failed: ${render(built.errors)}` };
  const initialized = initializeStakeholderWorkspace(
    request,
    built.manifest,
    resolve(options.workspaceRoot),
    {
      ...(options.now !== undefined ? { now: options.now } : {}),
    },
  );
  if (!initialized.ok)
    return { ok: false, message: `the workspace was not created: ${render(initialized.errors)}` };
  return {
    ok: true,
    workspacePath: initialized.workspacePath,
    taskId: initialized.taskId,
  };
}

// ─── Dry run ─────────────────────────────────────────────────────────────────

export interface PlannedLaunch {
  fieldId: string;
  role: SpecialistRole;
  tools: readonly string[];
  attemptsLeft: number;
  firstTurnBytes: number;
}

export interface LeadDryRun {
  taskId: string;
  model: ClaudeModel;
  fieldCount: number;
  planned: PlannedLaunch[];
  /** Launches the plan could make: every open field × its attempts left. */
  maxLaunches: number;
  /** Reviews the final verification could make (one per requested field). */
  maxReviews: number;
  launchLimits: typeof LEAD_LAUNCH;
  runtime: typeof LEAD_RUNTIME;
  reviewer: typeof LEAD_REVIEWER;
  /** Under the per-launch bounds only. */
  fromLimits: ReservationBound;
  /** Under the authorization, when one was given. */
  underAuthorization?: ReservationBound & {
    maxRequests: number;
    /** Launches the request cap can pay for at the per-launch maximum. */
    launchesByRequests: number;
    /** Launches the ceiling can pay for at the per-launch maximum. */
    launchesByCost: number;
    holdback: ReviewHoldback;
    /**
     * PB-072: with measured cost counted, how many planned launches fit at
     * the estimated cost per launch (ESTIMATED_LAUNCH), by the ceiling and
     * by the request cap, and whether every planned launch does.
     */
    atEstimate: {
      costPerLaunchUsd: number;
      turnsPerLaunch: number;
      launchesByCost: number;
      launchesByRequests: number;
      launchesThatFit: number;
      everyLaunchFits: boolean;
    };
  };
  capturedSources: number;
  /** PB-076: fields still waiting on a hand-supplied document. */
  waitingOnDocument: WaitingOnDocument[];
  existingPlan: boolean;
  lines: string[];
}

const money = (value: number): string => `$${value.toFixed(4)}`;

/**
 * What a run would launch and the most it could reserve. Reads the
 * workspace's request, manifest, and (if any) saved plan; writes nothing,
 * needs no key, sends nothing.
 */
export function planLeadDryRun(
  workspacePath: string,
  options: {
    authorization?: LeadAuthorization;
    /** The run's time budget (default LEAD_DEFAULT_ELAPSED_MINUTES). */
    elapsedMs?: number;
  } = {},
): LeadDryRun {
  if (options.authorization !== undefined) checkLeadAuthorization(options.authorization);
  const { request, manifest } = readWorkspaceInputs(workspacePath);
  const model = leadModel(options.authorization);
  const plan = readLeadPlan(resolve(workspacePath));
  const jurisdictions = plan?.jurisdictions ?? planJurisdictions(request.subject);
  const availableDocumentIds =
    plan?.availableDocumentIds ??
    (manifest?.entries ?? [])
      .filter((entry) => entry.status === 'available')
      .map((entry) => entry.documentId);
  const steps =
    plan !== undefined
      ? plan.steps
          .filter((step) => step.status === 'planned' || step.status === 'delegated')
          .map((step) => ({
            fieldId: step.fieldId,
            role: step.role,
            attemptsLeft: (step.maxAttempts ?? plan.maxAttemptsPerField) - step.attempts,
          }))
      : request.requestedFieldIds.map((fieldId) => {
          const domain = getField(fieldId)?.domain ?? '';
          return {
            fieldId,
            role: DOMAIN_ROLES[domain] ?? ('analyst' as SpecialistRole),
            attemptsLeft: DEFAULT_MAX_ATTEMPTS_PER_FIELD,
          };
        });
  // The tool definitions a launch carries, sized without a runtime.
  const toolHolder = {
    tools: makeResearchTools({ workspaceRoot: resolve(workspacePath), capture: () => {} }),
  };
  // The task context a launch carries: the subject and the request's
  // documents as the run will register them (nothing is written here).
  const taskContext = {
    request,
    requestDocuments: prospectiveRequestDocumentBriefs(
      resolve(workspacePath),
      request.taskId,
      manifest,
    ),
  };
  const planned: PlannedLaunch[] = steps.map((step) => {
    const launch = agentLaunchRequest(
      { taskId: request.taskId },
      { jurisdictions, availableDocumentIds },
      step,
      { ...LEAD_LAUNCH },
      taskContext,
    );
    return {
      fieldId: step.fieldId,
      role: step.role,
      tools: launch.toolAllowlist,
      attemptsLeft: Math.max(0, step.attemptsLeft),
      firstTurnBytes: firstTurnBytes(toolHolder, launch),
    };
  });
  const maxLaunches = planned.reduce((sum, launch) => sum + launch.attemptsLeft, 0);
  const maxReviews = request.requestedFieldIds.length;
  const fromLimits = runReservationBound({ model, launches: maxLaunches, reviews: maxReviews });
  let underAuthorization: LeadDryRun['underAuthorization'];
  if (options.authorization !== undefined) {
    const auth = options.authorization;
    const holdback = reviewHoldback(
      model,
      maxReviews,
      auth.maxRequests,
      options.elapsedMs ?? LEAD_DEFAULT_ELAPSED_MINUTES * 60_000,
    );
    const bound = runReservationBound({
      model,
      launches: maxLaunches,
      reviews: holdback.requests,
      ceilingUsd: auth.ceilingUsd,
    });
    // PB-072: the ceiling counts measured cost, and a launch is sent while
    // its own reservation still fits what is left. At the estimated cost the
    // n-th launch is sent when (n - 1) launches' cost plus one launch's
    // reservation fits the research money.
    const researchUsd = auth.ceilingUsd - holdback.costUsd;
    const byCostAtEstimate =
      researchUsd < bound.launchUsd
        ? 0
        : Math.floor((researchUsd - bound.launchUsd) / ESTIMATED_LAUNCH.costUsd + 1e-9) + 1;
    const byRequestsAtEstimate = Math.floor(
      (auth.maxRequests - holdback.requests) / ESTIMATED_LAUNCH.turns,
    );
    const launchesThatFit = Math.min(maxLaunches, byCostAtEstimate, byRequestsAtEstimate);
    underAuthorization = {
      ...bound,
      maxRequests: auth.maxRequests,
      launchesByRequests: Math.floor(
        (auth.maxRequests - holdback.requests) / LEAD_LAUNCH.maxRequests,
      ),
      launchesByCost: Math.floor(researchUsd / bound.launchUsd),
      holdback,
      atEstimate: {
        costPerLaunchUsd: ESTIMATED_LAUNCH.costUsd,
        turnsPerLaunch: ESTIMATED_LAUNCH.turns,
        launchesByCost: byCostAtEstimate,
        launchesByRequests: byRequestsAtEstimate,
        launchesThatFit,
        everyLaunchFits: launchesThatFit >= maxLaunches,
      },
    };
  }
  let capturedSources: number;
  let waitingOnDocument: WaitingOnDocument[];
  try {
    capturedSources = readCapturedManifest(resolve(workspacePath), request.taskId).entries.length;
  } catch {
    capturedSources = 0;
  }
  // PB-076: fields whose refused fetches wait on a hand-supplied document.
  try {
    waitingOnDocument = waitingOnDocumentFields(
      readRefusedFetches(resolve(workspacePath), request.taskId).entries,
    );
  } catch {
    waitingOnDocument = [];
  }
  const lines: string[] = [];
  lines.push(
    `PB-069 Lead dry run: task ${request.taskId}, ${request.requestedFieldIds.length} field(s), model ${model}` +
      (plan !== undefined ? ' (resuming a saved plan)' : ''),
  );
  lines.push('Nothing was sent, no key was read, and the workspace was not changed.');
  lines.push(
    `Per launch: ${LEAD_LAUNCH.maxRequests} requests, ${LEAD_LAUNCH.maxToolCalls} tool calls, ` +
      `${LEAD_LAUNCH.maxOutputTokens} output tokens per turn, ${LEAD_LAUNCH.maxTotalTokens} tokens, ` +
      `$${LEAD_LAUNCH.maxTotalCostUsd} measured, ${LEAD_LAUNCH.maxElapsedMs / 1000} s; ` +
      `every turn under ${LEAD_RUNTIME.maxInputBytes} input bytes.`,
  );
  lines.push(
    `Reservations: one turn at most ${money(fromLimits.turnUsd)}, one launch at most ` +
      `${money(fromLimits.launchUsd)}, one review at most ${money(fromLimits.reviewUsd)}.`,
  );
  lines.push('Planned launches (field, role, tools, attempts left, first-turn bytes):');
  for (const launch of planned) {
    lines.push(
      `  ${launch.fieldId}  ${launch.role}  [${launch.tools.join(', ')}]  ${launch.attemptsLeft}  ${launch.firstTurnBytes}`,
    );
  }
  lines.push(
    `Under the per-launch bounds: ${maxLaunches} launch(es) and ${maxReviews} review(s) could reserve ` +
      `at most ${money(fromLimits.fromLimitsUsd)}.`,
  );
  if (underAuthorization !== undefined) {
    lines.push(
      `Under the authorization ($${underAuthorization.ceilingUsd}, ${underAuthorization.maxRequests} requests; ` +
        `${underAuthorization.holdback.requests} request(s), ${money(underAuthorization.holdback.costUsd)}, ` +
        `and ${underAuthorization.holdback.elapsedMs / 1000} s kept for the final review): the run can reserve at most ` +
        `${money(underAuthorization.boundUsd)}. The request cap pays for at least ` +
        `${underAuthorization.launchesByRequests} full launch(es) and the ceiling for at least ` +
        `${underAuthorization.launchesByCost}, against ${maxLaunches} the plan could make.`,
    );
    const estimate = underAuthorization.atEstimate;
    lines.push(
      'The ceiling counts measured cost (PB-072): a launch is sent while its reservation ' +
        `(at most ${money(underAuthorization.launchUsd)}) fits what is left. At the estimated ` +
        `${money(estimate.costPerLaunchUsd)} and ${estimate.turnsPerLaunch} requests per launch ` +
        '(an estimate; no paid run has measured it), the ceiling pays for ' +
        `${estimate.launchesByCost} launch(es) and the request cap for ${estimate.launchesByRequests}: ` +
        (estimate.everyLaunchFits
          ? `every planned launch fits (${maxLaunches}).`
          : `${estimate.launchesThatFit} of the ${maxLaunches} planned launches fit.`),
    );
  } else {
    lines.push('No authorization was given; the bound above is the per-launch figure only.');
  }
  if (capturedSources > 0)
    lines.push(`Captured sources already in the workspace: ${capturedSources}.`);
  if (waitingOnDocument.length > 0) {
    lines.push('Fields waiting on a hand-supplied document (PB-076):');
    for (const waiting of waitingOnDocument) {
      lines.push(`  ${waiting.fieldId}: ${waiting.urls.join(', ')}`);
    }
    lines.push(
      'Save the document in a browser, add it with `npm run lead:supply`, then run ' +
        '`npm run lead:follow-up` under its own authorization.',
    );
  }
  return {
    taskId: request.taskId,
    model,
    fieldCount: request.requestedFieldIds.length,
    planned,
    maxLaunches,
    maxReviews,
    launchLimits: LEAD_LAUNCH,
    runtime: LEAD_RUNTIME,
    reviewer: LEAD_REVIEWER,
    fromLimits,
    ...(underAuthorization !== undefined ? { underAuthorization } : {}),
    capturedSources,
    waitingOnDocument,
    existingPlan: plan !== undefined,
    lines,
  };
}

/** The sha256 of an authorization file's bytes (the attempt marker's binding). */
export const authorizationSha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

export type { LeadRunCounters };
