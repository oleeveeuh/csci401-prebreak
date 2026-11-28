/**
 * PB-066: the Workspace Lead's loop driver — the command-shaped engine that
 * runs research steps until the plan is done or the ONE run budget is
 * spent.
 *
 * One budget: the caller builds PB-014 limits from the run's authorization
 * and passes them once; the Lead's plan persists the budget's resume state
 * between steps, so every step draws on the same allowance and a resumed
 * run continues it (never re-seeds it).
 *
 * One coverage owner: the Lead. The driver adopts a fresh workspace's
 * coverage (the Lead initializes it) and refuses a workspace whose coverage
 * was already ADVANCED outside the Lead — records beyond `pending` with no
 * Lead plan mean another driver moved them, and two movers would corrupt
 * each other's state.
 *
 * Resume: the Lead saves coverage before the plan and reconciles on the
 * next call, so an interrupted run loses no finished field and never
 * relaunches one. `signal` (Ctrl+C) stops the loop between steps and
 * returns `interrupted`; the on-disk state is the resume point.
 *
 * After each round, and at the end: the Lead's saved packets are ingested
 * into the evidence store (`readSavedPacketsAndIngest` — its first driver),
 * field coverage is finalized, claims are verified against the run's
 * extraction, and a finished run compiles and saves the research result.
 *
 * PB-069: with a `runBudget` (the Lead command's wiring,
 * src/orchestration/lead-command.ts) the Lead step, the runtime, and the
 * reviewer draw on one allowance, each turn counted once, and the
 * authorization's maxRequests counts MODEL requests. A source captured in a
 * round is extracted before that round's claims are verified. Verification
 * after each round runs without the support reviewer; the final
 * verification, for every way a run ends except an interrupt, runs with it,
 * so no claim's review is paid for twice. A launch refused before sending
 * because of the run's wiring stops the run with a `configuration` error.
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  existsSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  writeSync,
  fsyncSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { IsoDate } from '../schemas/project-input.js';
import type { BudgetLimits } from '../schemas/run-record.js';
import { LeadPlan } from '../schemas/workspace-lead.js';
import type { CoverageState } from '../schemas/field-coverage.js';
import type { HarnessRuntime } from '../harness/types.js';
import { getField } from '../schemas/field-catalog.js';
import { finalizeFieldCoverage } from './field-completion.js';
import { readFieldCoverage } from './field-coverage.js';
import { readSavedPacketsAndIngest } from './packet-ingestion.js';
import { extractWorkspaceDocuments } from '../documents/extraction.js';
import { prepareEvidenceOutput } from '../evidence/prepare-output.js';
import { saveResearchResult } from '../output/research-result.js';
import { readEvidenceStore } from '../evidence/store.js';
import { verifyTaskClaims, type PassageSupportReviewer } from '../evidence/verify-claims.js';
import { CAPTURED_MANIFEST_PATH } from '../schemas/source-capture.js';
import { parseResearchPacket } from '../schemas/research-packet.js';
import { LEAD_PACKETS_DIR } from './lead-state.js';
import { loadLeadState } from './lead-state.js';
import { LEAD_PLAN_FILE, saveLeadPlan } from './lead-plan.js';
import { runLeadStep, type LeadStepSummary } from './lead-step.js';
import type { LeadDispatch } from './lead-dispatch.js';
import { readTaskContext } from './task-artifacts.js';
import type { DiagnosticRecorder } from './diagnostics.js';
import { ClaudeModel } from '../harness/claude-config.js';
import { readLeadRunLedger, saveLeadRunLedger, type LeadRunBudget } from './lead-run-budget.js';

/** Where the CLI's run guards live, relative to the workspace. */
export const LEAD_ATTEMPT_FILE = 'research/lead-attempt.json';
export const LEAD_RECEIPT_FILE = 'research/lead-receipt.json';

export class LeadRunError extends Error {
  constructor(
    message: string,
    readonly code: 'coverage-owner' | 'workspace' | 'configuration' = 'workspace',
  ) {
    super(message);
    this.name = 'LeadRunError';
  }
}

/**
 * One owner for field coverage: a workspace whose coverage records have
 * moved past `pending` without a Lead plan was advanced by another driver,
 * and this driver refuses to double-drive it. A fresh workspace (no
 * coverage, or coverage still all-pending with no plan) is adopted — the
 * Lead initializes and owns coverage from here on.
 */
export function assertLeadOwnsCoverage(workspacePath: string): void {
  const planPath = join(resolve(workspacePath), LEAD_PLAN_FILE);
  if (existsSync(planPath)) return; // a Lead run already owns this workspace
  const coveragePath = join(resolve(workspacePath), 'coverage/field-coverage.json');
  if (!existsSync(coveragePath)) return; // fresh: the Lead will initialize it
  const loaded = loadLeadState(workspacePath);
  if (!loaded.ok) return; // unreadable state surfaces its own errors later
  const advanced = loaded.state.coverage.records.filter((record) => record.state !== 'pending');
  if (advanced.length > 0) {
    throw new LeadRunError(
      `${advanced.length} coverage record(s) were advanced outside the Workspace Lead ` +
        '(no Lead plan exists); one driver owns field coverage, so this run refuses to start',
      'coverage-owner',
    );
  }
}

/** The run authorization the CLI validates: it pays for ONE Lead run. */
export const LeadAuthorization = z.strictObject({
  ceilingUsd: z.number().positive(),
  maxRequests: z.number().int().positive(),
  authorizedBy: z.string().trim().min(1).max(128),
  date: IsoDate,
  /** The model every launch and review uses (PB-069); Sonnet 5.5 when
   * omitted. The cost arithmetic is priced on it. */
  model: ClaudeModel.optional(),
});
export type LeadAuthorization = z.infer<typeof LeadAuthorization>;

/** Exclusive create + fsync: the attempt marker is never silently reused. */
export function writeAttemptMarker(
  workspacePath: string,
  marker: { taskId: string; authorizationSha256: string; startedAt: string },
): void {
  const target = join(resolve(workspacePath), LEAD_ATTEMPT_FILE);
  if (existsSync(target)) {
    throw new LeadRunError(
      `${LEAD_ATTEMPT_FILE} already exists: this workspace was already driven once; ` +
        'a second drive is refused',
    );
  }
  const bytes = `${JSON.stringify(marker, null, 2)}\n`;
  const fd = openSync(target, 'wx');
  try {
    writeSync(fd, Buffer.from(bytes, 'utf8'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The end-of-run receipt: what ran, what it cost, where it stopped. */
export function writeReceipt(workspacePath: string, receipt: Record<string, unknown>): string {
  const target = join(resolve(workspacePath), LEAD_RECEIPT_FILE);
  const bytes = `${JSON.stringify(receipt, null, 2)}\n`;
  const fd = openSync(target, 'wx');
  try {
    writeSync(fd, Buffer.from(bytes, 'utf8'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return LEAD_RECEIPT_FILE;
}

/** The budget ONE authorization pays for: its ceiling becomes the run's
 * cost bound, and its request cap is returned for the driver to enforce —
 * BudgetLimits has no request dimension, so the driver counts launches
 * against `maxRequests` itself (PB-066 review). */
export function budgetLimitsFromAuthorization(
  authorization: LeadAuthorization,
  elapsedMs: number,
): { limits: BudgetLimits; maxRequests: number } {
  return {
    limits: {
      // Rounds are bounded by requests, and the plan caps rounds at 64.
      maxResearchRounds: Math.min(64, Math.max(1, authorization.maxRequests)),
      maxDelegationDepth: 1,
      maxTokens: 4_000_000,
      maxToolCalls: 2_000,
      maxElapsedMs: elapsedMs,
      maxEstimatedCostUsd: authorization.ceilingUsd,
    },
    maxRequests: authorization.maxRequests,
  };
}

export interface LeadResearchOptions {
  runtime: HarnessRuntime;
  /** The request's task id: extraction, verification, and the result. */
  taskId: string;
  /** Caller-local root the task documents resolve against (PB-020). */
  inputBundleRoot: string;
  /** THE budget: built from the authorization by the caller, spent across
   * every step of the whole run (the plan persists its resume state). */
  budgetLimits: BudgetLimits;
  /** The real-agent dispatcher; the default step launch when omitted. */
  dispatch?: LeadDispatch;
  /** The authorization's request cap; the driver stops the loop when the
   * launches spent reach it (BudgetLimits has no request dimension). */
  maxRequests?: number;
  /** Optional support reviewer; verification runs either way. It is used
   * only by the final verification (PB-069). */
  supportReviewer?: PassageSupportReviewer;
  /** PB-069: the run's ONE budget, shared with the runtime and reviewer
   * that record every turn into it. When given, `maxRequests` is ignored:
   * the budget counts model requests itself. */
  runBudget?: LeadRunBudget;
  /** PB-069: checked before every step; false stops the run as
   * budget-exhausted instead of launching what it cannot pay for. */
  canAffordLaunch?: () => boolean;
  verifiedOn: IsoDate;
  maxRounds?: number;
  signal?: AbortSignal;
  now?: () => Date;
  runId?: string;
  diagnostics?: DiagnosticRecorder;
}

export type LeadResearchOutcome = 'finished' | 'budget-exhausted' | 'interrupted';

export interface LeadResearchResult {
  outcome: LeadResearchOutcome;
  steps: number;
  rounds: number;
  coverage: Record<CoverageState, number>;
  /** The saved research result, when the run finished. */
  researchResultPath?: string;
  /** The last verification record, when verification ran. */
  verificationPath?: string;
  ingestionBatchId?: string;
  /** Why fields were not compiled into the result (declared, never silent). */
  compilationLimitations?: string[];
  /** Why the run stopped, in words (PB-069). */
  stopReason?: string;
  /** True when the final verification ran with the support reviewer. */
  finalVerificationReviewed: boolean;
  /** The extraction snapshot the final verification used. */
  extractionPath: string;
}

/** Compile the prepared research result from what ingestion adopted.
 * Deterministic over the evidence store's own packets: an `evidenced`
 * text-kind packet becomes its field's finding, with the ingested evidence
 * and packet as the decision's references. Non-evidenced and non-text
 * fields are declared limitations of the deterministic builder, never
 * silently dropped. */
function compilePreparedInput(
  workspacePath: string,
  taskId: string,
): { patchId: string; decisions: unknown[]; limitations: string[] } | undefined {
  const { request } = readTaskContext(workspacePath, taskId);
  const state = readEvidenceStore(resolve(workspacePath), taskId);
  const decisions: unknown[] = [];
  const limitations: string[] = [];
  for (const fieldId of request.requestedFieldIds) {
    // Stored conflicts cannot be silently resolved by export: a field with
    // recorded disagreement is a declared limitation, not an evidenced
    // finding (PB-066 review).
    if (state.conflicts.some((conflict) => conflict.subjectId === fieldId)) {
      limitations.push(
        `${fieldId}: stored conflicts are not compiled by the deterministic builder`,
      );
      continue;
    }
    // The packets live as files (sha256(fieldId)-attempt.json); the latest
    // attempt per field is what ingestion adopted.
    const fieldHash = createHash('sha256').update(fieldId).digest('hex');
    const attempts = existsSync(join(resolve(workspacePath), LEAD_PACKETS_DIR))
      ? readdirSync(join(resolve(workspacePath), LEAD_PACKETS_DIR))
          .filter((name) => name.startsWith(`${fieldHash}-`) && name.endsWith('.json'))
          .map((name) => Number(name.slice(fieldHash.length + 1, -'.json'.length)))
      : [];
    if (attempts.length === 0) continue;
    const attempt = Math.max(...attempts);
    const packet = parseResearchPacket(
      JSON.parse(
        readFileSync(
          join(resolve(workspacePath), LEAD_PACKETS_DIR, `${fieldHash}-${attempt}.json`),
          'utf8',
        ),
      ),
    );
    if (packet.resolutionStatus !== 'evidenced' || packet.value === undefined) {
      limitations.push(
        `${fieldId}: the packet's ${packet.resolutionStatus} status is not compiled into the result`,
      );
      continue;
    }
    const field = getField(fieldId);
    if (field?.valueKind !== 'text') {
      limitations.push(
        `${fieldId}: non-text finding kinds are not compiled by the deterministic builder yet`,
      );
      continue;
    }
    const items = state.evidence.filter((item) => item.subjectId === fieldId);
    if (items.length === 0) {
      limitations.push(`${fieldId}: no ingested evidence carries the packet's value`);
      continue;
    }
    // The finding must match the coverage status the Lead recorded from the
    // packet, and the export refuses findings whose evidence values
    // disagree with the claimed value: when a packet claims "evidenced"
    // while its ingested evidence carries a second, different value, the
    // field is a declared limitation (the disagreement goes to a person or
    // a synthesis pass), never silently converted (PB-066 review).
    const distinctValues = new Set(items.map((item) => item.fact.value));
    if (distinctValues.size > 1) {
      limitations.push(
        `${fieldId}: the packet claims ${packet.resolutionStatus} but the ingested evidence ` +
          `carries ${distinctValues.size} different values; the disagreement is not compiled`,
      );
      continue;
    }
    decisions.push({
      finding: {
        status: 'evidenced',
        fieldId,
        value: { kind: 'text', value: items[0]!.fact.value },
        sourceIds: [...new Set(items.map((item) => item.fact.sourceId))],
        inputFactIds: [],
        candidates: [],
        documentTypes: [],
      },
      evidenceIds: items.map((item) => item.evidenceId),
      packetIds: [packet.packetId],
      valueMappings: items.map((item) => ({
        evidenceId: item.evidenceId,
        value: { kind: 'text', value: item.fact.value },
      })),
      rationale: `Compiled from the accepted packet ${packet.packetId}; evidence as ingested by the Lead.`,
    });
  }
  if (decisions.length === 0) return undefined;
  return { patchId: `patch-${taskId}`, decisions, limitations };
}

/** The sha256 of the captured-source manifest's bytes, or undefined when the
 * task has captured nothing. Extraction is re-run when it changes. */
function capturedManifestHash(workspacePath: string): string | undefined {
  const path = join(resolve(workspacePath), CAPTURED_MANIFEST_PATH);
  if (!existsSync(path)) return undefined;
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Drive Lead steps until the plan is done or the one run budget is spent. */
export async function runLeadResearch(
  workspacePath: string,
  options: LeadResearchOptions,
): Promise<LeadResearchResult> {
  assertLeadOwnsCoverage(workspacePath);
  if (
    options.runBudget !== undefined &&
    JSON.stringify(options.runBudget.limits) !== JSON.stringify(options.budgetLimits)
  ) {
    throw new LeadRunError(
      'the run budget was built from different limits than budgetLimits; nothing was run',
      'configuration',
    );
  }
  // A resumed drive continues the SAME budget. Persisted exhaustion is
  // cleared ONLY when the caller's new limits differ AND the spent totals
  // fit within them — the new authorization actually pays for the
  // continuation. Resuming with identical limits keeps the exhaustion (the
  // run stops cleanly again); limits that do not cover the totals refuse.
  const existing = loadLeadState(workspacePath);
  if (existing.ok && existing.state.plan !== undefined) {
    const plan = existing.state.plan;
    const limitsChanged = JSON.stringify(plan.limits) !== JSON.stringify(options.budgetLimits);
    if (limitsChanged) {
      const totals = plan.budget.totals;
      const fits =
        totals.researchRounds <= options.budgetLimits.maxResearchRounds &&
        totals.inputTokens <= options.budgetLimits.maxTokens &&
        totals.outputTokens <= options.budgetLimits.maxTokens &&
        totals.toolCalls <= options.budgetLimits.maxToolCalls &&
        totals.elapsedMs <= options.budgetLimits.maxElapsedMs &&
        totals.estimatedCostUsd <= options.budgetLimits.maxEstimatedCostUsd;
      if (!fits) {
        throw new LeadRunError(
          "the caller's run budget does not cover the totals already spent; " +
            'nothing was run — raise the limits above the spent totals to continue',
        );
      }
      const next = {
        ...plan,
        limits: options.budgetLimits,
        budget: { totals: plan.budget.totals },
        revision: plan.revision + 1,
        history: [
          ...plan.history,
          {
            revision: plan.revision + 1,
            at: (options.now ?? (() => new Date()))().toISOString(),
            reason: 'the caller set the run budget for this drive',
            changes: ['limits replaced; persisted exhaustion cleared by the raised run budget'],
          },
        ],
      };
      saveLeadPlan(workspacePath, LeadPlan.parse(next));
    }
  }
  // PB-069: the one run budget continues the plan's totals and the ledger's
  // request counters, so a resumed run spends from the same allowance.
  const runBudget = options.runBudget;
  if (runBudget !== undefined) {
    const reloaded = loadLeadState(workspacePath);
    const saved = reloaded.ok ? reloaded.state.plan?.budget : undefined;
    runBudget.resume(
      saved === undefined
        ? undefined
        : saved.exhaustion === undefined
          ? { totals: saved.totals }
          : { totals: saved.totals, exhaustion: saved.exhaustion },
      readLeadRunLedger(workspacePath, options.taskId),
    );
  }
  const saveLedger = (): void => {
    if (runBudget !== undefined) {
      saveLeadRunLedger(workspacePath, options.taskId, runBudget.snapshot().counters);
    }
  };

  // Extraction up front (with captured sources when the task has them), and
  // again whenever a round captured something new (PB-069), so a source an
  // agent saved is extracted before that round's claims are verified.
  let extractedFor = capturedManifestHash(workspacePath);
  let extractionPath = (
    await extractWorkspaceDocuments(
      workspacePath,
      options.taskId,
      options.inputBundleRoot,
      extractedFor !== undefined ? { capturedManifestPath: CAPTURED_MANIFEST_PATH } : {},
    )
  ).relativePath;
  const reextractIfCaptured = async (): Promise<void> => {
    const now = capturedManifestHash(workspacePath);
    if (now === undefined || now === extractedFor) return;
    extractionPath = (
      await extractWorkspaceDocuments(workspacePath, options.taskId, options.inputBundleRoot, {
        capturedManifestPath: CAPTURED_MANIFEST_PATH,
      })
    ).relativePath;
    extractedFor = now;
  };
  /** Ingest the saved packets and verify against the current extraction.
   * Rounds verify without the reviewer; only the final verification uses
   * it (PB-069), so no claim's review is paid for twice. */
  const ingestAndVerify = async (withReviewer: boolean): Promise<void> => {
    await reextractIfCaptured();
    const ingested = readSavedPacketsAndIngest(workspacePath, options.taskId);
    if (ingested.batchId !== '') ingestionBatchId = ingested.batchId;
    const reviewer = withReviewer ? options.supportReviewer : undefined;
    const verification = verifyTaskClaims(workspacePath, {
      taskId: options.taskId,
      extractionPath,
      ...(reviewer !== undefined ? { reviewer } : {}),
      verifiedOn: options.verifiedOn,
    });
    verificationPath = verification.recordRelativePath;
    if (withReviewer) finalVerificationReviewed = reviewer !== undefined;
  };

  let steps = 0;
  let lastRound = 0;
  let lastSummary: LeadStepSummary | undefined;
  let ingestionBatchId: string | undefined;
  let verificationPath: string | undefined;
  let finalVerificationReviewed = false;
  let stopReason: string | undefined;
  let outcome: LeadResearchOutcome;
  for (;;) {
    if (options.signal?.aborted) {
      outcome = 'interrupted';
      stopReason = 'interrupted between steps';
      break;
    }
    // PB-069: stop before a launch the run cannot pay for (the review
    // holdback stays for the final verification).
    if (options.canAffordLaunch !== undefined && !options.canAffordLaunch()) {
      outcome = 'budget-exhausted';
      stopReason = 'the run budget cannot pay for another launch';
      finalizeFieldCoverage(workspacePath);
      break;
    }
    const step = await runLeadStep(workspacePath, options.runtime, {
      limits: options.budgetLimits,
      ...(options.dispatch !== undefined ? { dispatch: options.dispatch } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      ...(options.diagnostics !== undefined ? { diagnostics: options.diagnostics } : {}),
      ...(runBudget !== undefined ? { sharedBudget: runBudget.budget } : {}),
    });
    saveLedger();
    if (!step.ok) {
      const configuration = step.errors.filter((issue) => issue.code === 'configuration');
      if (configuration.length > 0) {
        // A wiring error is not a spent budget (PB-069): no step is counted
        // and the run stops naming the reason.
        throw new LeadRunError(
          `the run is mis-configured; nothing was sent for this launch and the run stopped: ${configuration
            .map((issue) => issue.message)
            .join('; ')}`,
          'configuration',
        );
      }
      throw new LeadRunError(
        `the Lead step failed: ${step.errors.map((issue) => `${issue.code}: ${issue.message}`).join('; ')}`,
      );
    }
    steps += 1;
    lastSummary = step.summary;
    if (step.summary.done) {
      outcome = step.summary.outcome === 'finished' ? 'finished' : 'budget-exhausted';
      stopReason =
        step.summary.outcome === 'finished'
          ? 'every step is done or dropped'
          : 'a budget limit stopped the run';
      break;
    }
    // After each round: ingestion and verification against this run's
    // extraction, without the reviewer. Coverage FINALIZATION belongs only
    // to the end of the run — finalizing mid-run would mark
    // not-yet-delegated fields remaining and stop the research.
    if (step.summary.round !== lastRound) {
      lastRound = step.summary.round;
      await ingestAndVerify(false);
    }
    // The launch-count cap (callers without a run budget): each step is one
    // launch, and the driver refuses to spend beyond it (PB-066 review).
    if (
      runBudget === undefined &&
      options.maxRequests !== undefined &&
      steps >= options.maxRequests
    ) {
      outcome = 'budget-exhausted';
      stopReason = `the request cap of ${options.maxRequests} launches was reached`;
      finalizeFieldCoverage(workspacePath);
      break;
    }
    // The run's request cap (model requests, PB-069).
    if (runBudget !== undefined && runBudget.requestsLeft() < 1) {
      outcome = 'budget-exhausted';
      stopReason = `the authorization's ${runBudget.maxRequests} model requests are spent`;
      finalizeFieldCoverage(workspacePath);
      break;
    }
  }
  lastRound = lastSummary?.round ?? lastRound;
  // The final verification, for every way a run ends: with the reviewer,
  // except after an interrupt (Ctrl+C means stop spending).
  await ingestAndVerify(outcome !== 'interrupted');
  saveLedger();
  if (lastSummary?.done === true) {
    // End of the run: unfinished fields become remaining (the run's own
    // finality), and the findings are checked against the request.
    finalizeFieldCoverage(workspacePath);
  }
  let researchResultPath: string | undefined;
  let compilationLimitations: string[] | undefined;
  if (outcome === 'finished') {
    const preparedInput = compilePreparedInput(workspacePath, options.taskId);
    // The result saves only when EVERY completed field compiled consistently
    // (the export requires it): any declared limitation means no artifact —
    // a partial result would misrepresent the run. The limitations ride on
    // the result object and the CLI's receipt, so nothing is silent.
    if (
      preparedInput !== undefined &&
      preparedInput.decisions.length > 0 &&
      preparedInput.limitations.length === 0
    ) {
      const prepared = prepareEvidenceOutput(workspacePath, options.taskId, {
        patchId: preparedInput.patchId,
        decisions: preparedInput.decisions,
      });
      const saved = saveResearchResult(workspacePath, {
        taskId: options.taskId,
        summary:
          `Lead research run over task ${options.taskId}: ${preparedInput.decisions.length} ` +
          'field(s) compiled from the packets the Workspace Lead accepted and ingested; ' +
          'values are evidence-backed and verified claims where the reviewer confirmed support.',
        dossierPatches: prepared.dossierPatches,
        supportingPaths: [...new Set([...prepared.supportingPaths, extractionPath])],
      });
      researchResultPath = saved.relativePath;
    }
    // Why the deliverable is smaller than the request — recorded, never
    // dropped silently (PB-066 review).
    if (preparedInput !== undefined && preparedInput.limitations.length > 0) {
      compilationLimitations = preparedInput.limitations;
    } else if (preparedInput === undefined) {
      compilationLimitations = ['no packet compiled into a finding; no research result was saved'];
    }
  }
  // Coverage as it stands on disk at the end, after any finalization
  // (PB-069: the receipt reported the last step's count, before it).
  const coverage: Record<CoverageState, number> = {
    pending: 0,
    assigned: 0,
    attempted: 0,
    completed: 0,
    remaining: 0,
  };
  if (lastSummary !== undefined) {
    for (const record of readFieldCoverage(workspacePath).records) coverage[record.state] += 1;
  }
  return {
    outcome,
    steps,
    rounds: lastRound,
    coverage,
    stopReason,
    finalVerificationReviewed,
    extractionPath,
    ...(researchResultPath !== undefined ? { researchResultPath } : {}),
    ...(verificationPath !== undefined ? { verificationPath } : {}),
    ...(ingestionBatchId !== undefined ? { ingestionBatchId } : {}),
    ...(compilationLimitations !== undefined ? { compilationLimitations } : {}),
  };
}
