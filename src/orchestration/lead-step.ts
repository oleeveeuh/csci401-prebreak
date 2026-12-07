/**
 * PB-016: one Workspace Lead step. Each call loads the workspace, plans or
 * revises, delegates at most one field to a specialist (depth 1), validates
 * the Research Packet that comes back, and saves everything before
 * returning. Calling it repeatedly is the research loop; nothing is kept in
 * memory between calls.
 *
 * The Lead's decisions are deterministic code. Only the specialist uses the
 * model. The Lead never writes the evidence ledger: accepted packets are
 * proposals in research/packets/ for the Evidence Merger.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { HarnessRuntime, SubagentResult } from '../harness/types.js';
import { RunBudgetRefusal } from '../harness/types.js';
import { LEAD_ROLE } from '../harness/tool-permissions.js';
import { getField, type FindingStatus } from '../schemas/field-catalog.js';
import type { CoverageState, FieldCoverage } from '../schemas/field-coverage.js';
import { parseResearchPacket, type ResearchPacket } from '../schemas/research-packet.js';
import type { BudgetLimits } from '../schemas/run-record.js';
import {
  type DelegationRejection,
  type LeadPlan,
  type LeadStep,
  SPECIALIST_ROLES,
  type SpecialistRole,
  stepMaxAttempts,
} from '../schemas/workspace-lead.js';
import { artifactHash } from './task-artifacts.js';
import { BudgetController, BudgetError, type BudgetRemaining } from './budget-controller.js';
import { writeCheckpoint } from './checkpoints.js';
import { DelegationRejectedError, launchSpecialist } from './delegation-guard.js';
import {
  AGENT_TOOLS,
  LeadConfigurationError,
  parsePacketReply,
  REPLY_NOT_JSON,
  stampLeadPacket,
  type PacketStampContext,
} from './lead-dispatch.js';
import { captureCitation, readCapturedManifest } from './source-capture.js';
import { refusalWaitsOnDocument } from '../schemas/refused-fetch.js';
import type { FetchRefusalRecorder } from './fetch-refusals.js';
import {
  emitEvent,
  normalizeFailure,
  type DiagnosticRecorder,
  type EmitEventInput,
} from './diagnostics.js';
import { acquireLeadLock, LEAD_LOCK_FILE } from './lead-lock.js';
import { markUnfinishedRemaining, saveFieldCoverage, transitionField } from './field-coverage.js';
import { buildInitialPlan, LEAD_PLAN_FILE, saveLeadPlan } from './lead-plan.js';
import {
  LEAD_PACKETS_DIR,
  type LeadState,
  type LeadStateIssue,
  loadLeadState,
} from './lead-state.js';
import { FIELD_COVERAGE_FILE } from './field-coverage.js';

/** The workspace lock file; see lead-lock.ts (re-exported for existing callers). */
export { LEAD_LOCK_FILE } from './lead-lock.js';

/** Statuses that finish a field on the first acceptable packet. */
const FINAL_STATUSES: ReadonlySet<string> = new Set([
  'evidenced',
  'derived',
  'conflicting',
  'not-applicable',
  'requires-document',
]);

/** Statuses retried with another role while attempts remain. */
const RETRY_STATUSES: ReadonlySet<string> = new Set(['not-found', 'unavailable']);

/** The demonstration specialist only reads; real tools come with real research. */
const SPECIALIST_TOOLS = ['read'] as const;

export type LeadStepOutcome =
  /** A packet was accepted for `fieldId`. */
  | 'accepted'
  /** The specialist's reply was not an acceptable packet for `fieldId`. */
  | 'rejected'
  /** The specialist could not be launched or failed. */
  | 'delegation-failed'
  /** A delegation rule was broken (PB-017); the attempt is recorded and nothing adopted. */
  | 'delegation-rejected'
  /** Every step is done or dropped; unfinished fields are now remaining. */
  | 'finished'
  /** A budget limit stopped the run; unfinished fields are now remaining. */
  | 'budget-exhausted';

export interface LeadStepSummary {
  outcome: LeadStepOutcome;
  revision: number;
  round: number;
  /** The field this call delegated, when it delegated one. */
  fieldId?: string;
  /** Coverage records per state after this call. */
  coverage: Record<CoverageState, number>;
  budgetRemaining: BudgetRemaining;
  /** True once the run has stopped (finished or budget-exhausted); call again until then. */
  done: boolean;
}

export type LeadStepIssue =
  | LeadStateIssue
  | { code: 'locked' | 'write-failed' | 'configuration'; path: string[]; message: string };

export type LeadStepResult =
  { ok: true; summary: LeadStepSummary } | { ok: false; errors: LeadStepIssue[] };

export interface LeadStepOptions {
  now?: () => Date;
  /** Budget limits used when the first call plans; later calls use the saved plan's limits. */
  limits?: BudgetLimits;
  /** Attempt limit used when the first call plans. */
  maxAttemptsPerField?: number;
  /**
   * Diagnostic event recorder (PB-048). When set, the step emits structured
   * events to `diagnostics/events.jsonl` and publishes checkpoints at its
   * boundaries; a recorder failure never affects the run itself. When
   * absent, the step behaves exactly as before PB-048.
   */
  diagnostics?: DiagnosticRecorder;
  /** Run identity carried on events and checkpoints for correlation. */
  runId?: string;
  /**
   * PB-066: the launch to run for the delegated field. The default is the
   * historical demonstration launch; the Lead driver passes the real
   * dispatcher so each field runs its own agent (prompt, tools) under the
   * delegation guard.
   */
  dispatch?: (input: {
    runtime: HarnessRuntime;
    state: LeadState;
    plan: LeadPlan;
    step: LeadStep;
    maxElapsedMs: number;
  }) => Promise<SubagentResult>;
  /**
   * PB-069: the run's ONE budget controller, shared with the Claude runtime
   * that records every turn into it. When given, the step plans and stops on
   * it instead of building one from the saved plan, and does NOT record a
   * launch's usage again — only the launch's wall-clock time no turn covered
   * (tool execution between turns). The saved plan still carries its state.
   */
  sharedBudget?: BudgetController;
  /**
   * PB-076: the run's refusal recorder. When a delegated field's launch
   * had a fetch the source refused (a 403, a blocked content type, an
   * oversized reply), the field does not retry as merely not-found: it
   * ends completed as `requires-document`, with the URL in the run's
   * refused-fetch record. The dispatcher stamps each refusal with the
   * launch; this option is how the step reads them back.
   */
  refusals?: FetchRefusalRecorder;
}

const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** Packet file name: a hash of the field ID (caller text is never a path) and the attempt. */
export function packetFileName(fieldId: string, attempt: number): string {
  return `${createHash('sha256').update(fieldId).digest('hex')}-${attempt}.json`;
}

/**
 * The role a retried field goes to: the next one in order. With no readable
 * documents, a role without web tools (the analyst) cannot research
 * anything, so it is skipped: in the sixth and seventh paid Sanger runs,
 * county and state were retried by the analyst and dropped as "did not
 * research the field".
 */
export function nextRole(current: SpecialistRole, hasDocuments: boolean): SpecialistRole {
  const index = SPECIALIST_ROLES.indexOf(current);
  for (let offset = 1; offset <= SPECIALIST_ROLES.length; offset += 1) {
    const role = SPECIALIST_ROLES[(index + offset) % SPECIALIST_ROLES.length]!;
    if (hasDocuments || AGENT_TOOLS[role].includes('web_fetch')) return role;
  }
  return current;
}

function countCoverage(coverage: FieldCoverage): Record<CoverageState, number> {
  const counts: Record<CoverageState, number> = {
    pending: 0,
    assigned: 0,
    attempted: 0,
    completed: 0,
    remaining: 0,
  };
  for (const record of coverage.records) counts[record.state] += 1;
  return counts;
}

function stateOf(coverage: FieldCoverage, fieldId: string): CoverageState {
  return coverage.records.find((record) => record.fieldId === fieldId)!.state;
}

/** Steps still to work on: planned ones. */
const isOpen = (step: LeadStep): boolean => step.status === 'planned';

/** The specialist's instructions for one field. */
function specialistTask(state: LeadState, plan: LeadPlan, step: LeadStep): string {
  const field = getField(step.fieldId);
  return [
    `Research one site-dossier field for task ${state.taskId}.`,
    `Field: ${step.fieldId} (${field?.label ?? 'unknown label'}), value kind ${field?.valueKind ?? 'unknown'}.`,
    `Jurisdictions: ${plan.jurisdictions.join(', ')}.`,
    `Readable documents: ${plan.availableDocumentIds.length > 0 ? plan.availableDocumentIds.join(', ') : 'none'}.`,
    `Reply with exactly one JSON ResearchPacket (packetVersion 1) whose catalogRowId is "${step.fieldId}".`,
    'Use resolutionStatus "not-researched" if you did no research. Do not invent sources or values.',
  ].join('\n');
}

/** A captured page's full source record by its sourceId, when the run captured it. */
export type CapturedSourceLookup = (sourceId: string) => Record<string, unknown> | undefined;

export function capturedSourceLookup(workspacePath: string, taskId: string): CapturedSourceLookup {
  let byId: Map<string, Record<string, unknown>> | undefined;
  return (sourceId) => {
    if (byId === undefined) {
      byId = new Map();
      try {
        for (const entry of readCapturedManifest(workspacePath, taskId).entries) {
          const source = captureCitation(entry, taskId)['source'] as Record<string, unknown>;
          byId.set(String(source['sourceId']), source);
        }
      } catch {
        // An unreadable manifest leaves bare ids for validation to refuse.
      }
    }
    return byId.get(sourceId);
  };
}

/**
 * A PDF page cited with the line read on it ("page:11 line:11",
 * "page:11;line:14"). A PDF passage is cited by its page alone, and no
 * locator of this shape resolves (locatorKeyFor), so paid runs lost
 * setbacks found on the right page. Verification still checks the passage
 * on that page.
 */
const PAGE_WITH_LINE = /(^|;)((?:ocr-)?page:[1-9][0-9]*)[\s;,]+line:[1-9][0-9]*$/;

/**
 * What the Lead fills from the reply's own facts and the run's captures,
 * after the stamp and before the strict check.
 */
function withLeadDerivedParts(
  candidate: Record<string, unknown>,
  capturedSource: CapturedSourceLookup | undefined,
): Record<string, unknown> {
  const filled: Record<string, unknown> = { ...candidate };
  if (Array.isArray(filled['proposedFacts'])) {
    filled['proposedFacts'] = (filled['proposedFacts'] as unknown[]).map((fact) => {
      if (fact === null || typeof fact !== 'object') return fact;
      const locator = (fact as Record<string, unknown>)['supportingLocator'];
      return typeof locator === 'string' && PAGE_WITH_LINE.test(locator)
        ? { ...fact, supportingLocator: locator.replace(PAGE_WITH_LINE, '$1$2') }
        : fact;
    });
  }
  // supportingPassages restates each fact's passage, and the evidence store
  // refuses a packet whose copy differs in any character, so the Lead
  // derives it: a model's slip in the copy failed a whole paid run.
  if (Array.isArray(filled['proposedFacts'])) {
    filled['supportingPassages'] = (filled['proposedFacts'] as unknown[]).flatMap((fact) => {
      if (fact === null || typeof fact !== 'object') return [];
      const f = fact as Record<string, unknown>;
      return [
        {
          factId: f['factId'],
          sourceId: f['sourceId'],
          passage: f['supportingPassage'],
          ...(f['supportingLocator'] !== undefined ? { locator: f['supportingLocator'] } : {}),
        },
      ];
    });
  }
  // A sourceId of a page this run captured stands for that page's record,
  // written bare or as an object with no citation ({"sourceId": "…"}: a
  // paid run lost seven replies to that form). Anything else is left for
  // validation to refuse.
  if (capturedSource !== undefined && Array.isArray(filled['sources'])) {
    filled['sources'] = (filled['sources'] as unknown[]).map((entry) => {
      if (typeof entry === 'string') return capturedSource(entry) ?? entry;
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        const id = (entry as Record<string, unknown>)['sourceId'];
        const citation = (entry as Record<string, unknown>)['citation'];
        if (typeof id === 'string' && citation === undefined) return capturedSource(id) ?? entry;
      }
      return entry;
    });
  }
  return filled;
}

/**
 * Read the specialist's reply as a packet for the delegated field, or
 * explain why not. The reply may wrap its JSON in a ```json fence or prose
 * (`parsePacketReply`); the Lead then stamps its own bookkeeping
 * (LEAD_STAMPED_FIELDS: packet identity, task, usage placeholder, date),
 * builds supportingPassages from the facts, and expands bare captured
 * sourceIds before the strict schema check, so the model fills only the
 * research.
 */
export function acceptPacket(
  reply: { finalText: string; structured: unknown },
  stamp: PacketStampContext,
  capturedSource?: CapturedSourceLookup,
): { ok: true; packet: ResearchPacket } | { ok: false; reason: string } {
  const fieldId = stamp.fieldId;
  let candidate = reply.structured;
  if (candidate === undefined) {
    // Models often wrap the object in a code fence or a sentence.
    try {
      candidate = parsePacketReply(reply.finalText);
    } catch {
      return {
        ok: false,
        reason: `${REPLY_NOT_JSON}: no JSON object found in the reply (expected one Research Packet, optionally in a \`\`\`json fence)`,
      };
    }
  }
  const stamped = stampLeadPacket(candidate, stamp);
  if (!stamped.ok) return stamped;
  let packet: ResearchPacket;
  try {
    packet = parseResearchPacket(withLeadDerivedParts(stamped.candidate, capturedSource));
  } catch (cause) {
    return {
      ok: false,
      reason: `not a valid Research Packet: ${describeCause(cause).slice(0, 500)}`,
    };
  }
  if (packet.catalogRowId !== fieldId) {
    return {
      ok: false,
      reason: `packet is for ${packet.catalogRowId ?? 'no field'}, not the delegated ${fieldId}`,
    };
  }
  return { ok: true, packet };
}

/** Where a rejected reply's text is kept, relative to the workspace. */
export const LEAD_REJECTED_REPLIES_DIR = 'research/rejected-replies';
const REJECTED_REPLY_MAX_CHARS = 65_536;

/**
 * Keep a rejected reply's text for diagnosis. Returns its workspace-relative
 * path, or undefined when there was no text or it could not be written: a
 * failure here never fails the step.
 */
function keepRejectedReply(
  workspacePath: string,
  fieldId: string,
  attempt: number,
  text: string,
): string | undefined {
  if (text.length === 0) return undefined;
  const relative = `${LEAD_REJECTED_REPLIES_DIR}/${fieldId}-attempt-${attempt}.txt`;
  try {
    mkdirSync(join(workspacePath, LEAD_REJECTED_REPLIES_DIR), { recursive: true });
    writeFileSync(join(workspacePath, relative), text.slice(0, REJECTED_REPLY_MAX_CHARS), 'utf8');
    return relative;
  } catch {
    return undefined;
  }
}

class WriteError extends Error {}

/**
 * Reconcile a saved plan with coverage after an interrupted call. A call
 * saves coverage first and the plan last, so if it stopped in between,
 * coverage is the newer record: a field it shows completed or remaining is
 * final, whatever the plan says. A step still 'delegated' means a call
 * stopped during or after delegation; its attempt still counts. Returns new
 * steps and coverage, and what changed; changes nothing on disk.
 */
export function reconcileWithCoverage(
  plan: LeadPlan,
  coverage: FieldCoverage,
): { steps: LeadStep[]; coverage: FieldCoverage; changes: string[] } {
  const steps = plan.steps.map((step) => ({ ...step }));
  const changes: string[] = [];
  let next = coverage;
  for (const step of steps) {
    const covered = stateOf(next, step.fieldId);
    if (covered === 'completed' && step.status !== 'done') {
      step.status = 'done';
      step.note = 'an earlier call finished this field but stopped before saving the plan';
      changes.push(`${step.fieldId}: recovered a completed field from coverage`);
      continue;
    }
    if (covered === 'remaining' && step.status !== 'dropped') {
      step.status = 'dropped';
      step.note = 'an earlier call stopped the run but stopped before saving the plan';
      changes.push(`${step.fieldId}: recovered a remaining field from coverage`);
      continue;
    }
    if (step.status !== 'delegated') continue;
    step.status = step.attempts < stepMaxAttempts(step, plan) ? 'planned' : 'dropped';
    step.note = 'an earlier call stopped during delegation';
    if (covered === 'assigned') {
      next = transitionField(next, step.fieldId, 'pending');
    }
    changes.push(`${step.fieldId}: recovered an interrupted delegation (${step.status})`);
  }
  return { steps, coverage: next, changes };
}

/** Run one Lead step against an initialized PB-010 workspace. The runtime must already be started. */
export async function runLeadStep(
  workspacePath: string,
  runtime: HarnessRuntime,
  options: LeadStepOptions = {},
): Promise<LeadStepResult> {
  const now = options.now ?? (() => new Date());
  const lock = acquireLeadLock(workspacePath, options.now);
  if (!lock.ok) {
    return {
      ok: false,
      errors: [{ code: lock.code, path: [LEAD_LOCK_FILE], message: lock.message }],
    };
  }
  try {
    const reclaimed =
      lock.reclaimed === undefined
        ? []
        : [
            `reclaimed a stale lock left by process ${lock.reclaimed.pid} ` +
              `(since ${lock.reclaimed.at}), which no longer exists`,
          ];
    return await runLocked(workspacePath, runtime, options, reclaimed);
  } catch (cause) {
    if (cause instanceof WriteError) {
      // Diagnostics fail open: a recorder failure never changes the result.
      emitEvent(
        options.diagnostics,
        {
          severity: 'error',
          category: 'artifact',
          code: 'lead.step.write-failed',
          status: 'failed',
          stage: 'lead-step',
          operation: 'save',
          ...(options.runId !== undefined ? { runId: options.runId } : {}),
          error: normalizeFailure({
            code: 'publication-failed',
            cause,
            stage: 'lead-step',
            operation: 'save',
            // Coverage is saved before the plan, so earlier work survives.
            partialWorkPreserved: true,
            references: [{ path: FIELD_COVERAGE_FILE }, { path: LEAD_PLAN_FILE }],
            suggestedAction:
              'resume with the next runLeadStep call; it reconciles coverage (saved first) with the plan',
            redactRoots: [resolve(workspacePath)],
          }),
        },
        now,
      );
      return {
        ok: false,
        errors: [{ code: 'write-failed', path: ['(workspace)'], message: cause.message }],
      };
    }
    throw cause;
  } finally {
    lock.release();
  }
}

async function runLocked(
  workspacePath: string,
  runtime: HarnessRuntime,
  options: LeadStepOptions,
  /** Changes made before the plan was loaded, such as reclaiming a stale lock. */
  earlier: readonly string[],
): Promise<LeadStepResult> {
  const now = options.now ?? (() => new Date());
  const loaded = loadLeadState(workspacePath);
  if (!loaded.ok) return loaded;
  const state = loaded.state;
  let coverage = state.coverage;
  let openQuestions = state.openQuestions;
  const changes: string[] = [...earlier];
  /** Refused delegations from this call, appended to the plan when it is saved. */
  const rejections: DelegationRejection[] = [];

  // ── Diagnostics (PB-048) ────────────────────────────────────────────────
  // Events fail open; the run's structured result stays authoritative.
  const redactRoots = [resolve(workspacePath)];
  const emit = (input: Omit<EmitEventInput, 'redactRoots'>): void => {
    emitEvent(options.diagnostics, { ...input, redactRoots }, now);
  };
  /** Content hash of a workspace JSON file's bytes, from its in-memory object. */
  const fileHash = (value: unknown): string => artifactHash(`${JSON.stringify(value, null, 2)}\n`);
  const delegationExecutionId = (fieldId: string, attempt: number): string =>
    `lead:${fieldId}:attempt-${attempt}`;
  /** Publish a checkpoint; a checkpoint failure is an event, never a step failure. */
  const publishCheckpoint = (input: {
    stage: Parameters<typeof writeCheckpoint>[1]['stage'];
    status: Parameters<typeof writeCheckpoint>[1]['status'];
    completedStages: Parameters<typeof writeCheckpoint>[1]['completedStages'];
    pendingStages: Parameters<typeof writeCheckpoint>[1]['pendingStages'];
    failedStages?: Parameters<typeof writeCheckpoint>[1]['failedStages'];
    error?: Parameters<typeof writeCheckpoint>[1]['error'];
    note?: string;
    artifactRefs?: Parameters<typeof writeCheckpoint>[1]['artifactRefs'];
    /**
     * False when the in-memory coverage has moved past the last SAVED
     * coverage file (the child-result-validated checkpoint is taken before
     * the step's final save): the checkpoint then binds only the saved plan,
     * never unsaved state.
     */
    coverageSaved?: boolean;
    /** Fields for the accompanying event. */
    executionId?: string;
    attempt?: number;
  }): void => {
    if (options.diagnostics === undefined) return;
    // The plan hash binds the checkpoint to the exact saved plan bytes
    // (`plan` is reassigned by save() before every publishCheckpoint call).
    const result = writeCheckpoint(resolve(workspacePath), {
      taskId: state.taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      createdAt: now().toISOString(),
      stage: input.stage,
      status: input.status,
      completedStages: input.completedStages,
      pendingStages: input.pendingStages,
      ...(input.failedStages !== undefined ? { failedStages: input.failedStages } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      artifactRefs: [
        ...(input.artifactRefs ?? []),
        { path: LEAD_PLAN_FILE, sha256: fileHash(plan) },
        ...(input.coverageSaved === false
          ? []
          : [{ path: FIELD_COVERAGE_FILE, sha256: fileHash(coverage) }]),
      ],
      budget: {
        limits: plan.limits,
        totals: budget.resumeState().totals,
        remaining: budget.remaining(),
      },
    });
    if (result.ok) {
      emit({
        severity: 'info',
        category: 'checkpoint',
        code: 'lead.checkpoint.published',
        status: 'checkpointed',
        taskId: state.taskId,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        ...(input.executionId !== undefined ? { executionId: input.executionId } : {}),
        ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
        checkpoint: { path: result.relativePath, sha256: result.sha256 },
        detail: { checkpointStage: input.stage, checkpointStatus: input.status },
      });
    } else {
      emit({
        severity: 'warning',
        category: 'checkpoint',
        code: 'lead.checkpoint.failed',
        status: 'failed',
        taskId: state.taskId,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        stage: 'lead-step',
        operation: 'checkpoint',
        error: normalizeFailure({
          code: 'checkpoint-failed',
          cause: result.message,
          stage: 'lead-step',
          operation: 'checkpoint',
          // The plan and coverage files are the canonical state: the run's
          // own resumability is intact; only this checkpoint record is lost.
          partialWorkPreserved: true,
          suggestedAction:
            'do not rely on this checkpoint; the plan and coverage files remain authoritative and resumable',
          redactRoots,
        }),
      });
    }
  };

  let plan: LeadPlan =
    state.plan ??
    buildInitialPlan(state, {
      now,
      ...(options.limits !== undefined ? { limits: options.limits } : {}),
      ...(options.maxAttemptsPerField !== undefined
        ? { maxAttemptsPerField: options.maxAttemptsPerField }
        : {}),
    });
  const reconciled = reconcileWithCoverage(plan, coverage);
  const steps = reconciled.steps;
  coverage = reconciled.coverage;
  changes.push(...reconciled.changes);

  // Correlation events: one per call. A continuing run is a resumed
  // execution; recovery changes are named explicitly, never inferred.
  if (state.plan !== undefined) {
    emit({
      severity: 'debug',
      category: 'resume',
      code: 'lead.step.resumed',
      status: 'resumed',
      taskId: state.taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      detail: { revision: plan.revision, round: plan.round },
    });
  }
  if (reconciled.changes.length > 0) {
    emit({
      severity: 'warning',
      category: 'resume',
      code: 'lead.recovery.applied',
      status: 'resumed',
      taskId: state.taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      detail: { changes: reconciled.changes },
    });
  }
  emit({
    severity: 'debug',
    category: 'lifecycle',
    code: 'lead.step.started',
    status: 'started',
    taskId: state.taskId,
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
    detail: { round: plan.round },
  });

  const { totals, exhaustion } = plan.budget;
  const budget =
    options.sharedBudget ??
    new BudgetController(plan.limits, {
      now,
      resumeFrom: exhaustion === undefined ? { totals } : { totals, exhaustion },
    });
  let round = plan.round;

  /**
   * Save coverage, open questions, and the plan, recording this call's changes
   * as one new revision. The plan is written last: it is what the next call
   * starts from.
   */
  const save = (
    outcome: LeadStepOutcome,
    revisionReason: string,
    fieldId?: string,
  ): LeadStepResult => {
    const revised = changes.length > 0;
    const next: LeadPlan = {
      ...plan,
      steps: steps.map((s) => ({ ...s })),
      round,
      budget: budget.resumeState(),
      delegationRejections: [...plan.delegationRejections, ...rejections],
      ...(revised
        ? {
            revision: plan.revision + 1,
            history: [
              ...plan.history,
              {
                revision: plan.revision + 1,
                at: now().toISOString(),
                reason: revisionReason,
                changes: [...changes],
              },
            ],
          }
        : {}),
    };
    try {
      saveFieldCoverage(workspacePath, coverage);
      writeFileSync(
        join(workspacePath, 'plan/open-questions.json'),
        `${JSON.stringify(openQuestions, null, 2)}\n`,
      );
      saveLeadPlan(workspacePath, next);
    } catch (cause) {
      throw new WriteError(`could not save the Lead's state: ${describeCause(cause)}`);
    }
    plan = next;
    changes.length = 0;
    rejections.length = 0;
    return {
      ok: true,
      summary: {
        outcome,
        revision: next.revision,
        round,
        ...(fieldId !== undefined ? { fieldId } : {}),
        coverage: countCoverage(coverage),
        budgetRemaining: budget.remaining(),
        // Only a stopping call finishes the run: it is what marks unfinished fields remaining.
        done: outcome === 'finished' || outcome === 'budget-exhausted',
      },
    };
  };

  /** Stop the run: unfinished fields become remaining (final within a run). */
  const stop = (
    outcome: 'finished' | 'budget-exhausted',
    why: string,
    fieldId?: string,
  ): LeadStepResult => {
    const before = countCoverage(coverage);
    coverage = markUnfinishedRemaining(coverage);
    for (const step of steps) {
      if (isOpen(step)) {
        step.status = 'dropped';
        step.note = why;
      }
    }
    const moved = countCoverage(coverage).remaining - before.remaining;
    if (moved > 0) changes.push(`${moved} unfinished fields marked remaining: ${why}`);
    const result = save(outcome, why, fieldId);
    if (options.diagnostics !== undefined) {
      if (outcome === 'finished') {
        emit({
          severity: 'info',
          category: 'lifecycle',
          code: 'lead.step.finished',
          status: 'completed',
          taskId: state.taskId,
          ...(options.runId !== undefined ? { runId: options.runId } : {}),
          detail: { coverage: countCoverage(coverage) },
        });
        publishCheckpoint({
          stage: 'run-stopped',
          status: 'complete',
          completedStages: ['plan-published', 'run-stopped'],
          pendingStages: [],
          note: 'every step is done or dropped',
        });
      } else {
        const exhaustionError = normalizeFailure({
          code: 'budget-exhausted',
          cause: why,
          stage: 'lead-step',
          operation: 'runLeadStep',
          retryable: false,
          // Accepted packets, coverage, and the plan are all on disk.
          partialWorkPreserved: true,
          references: [{ path: FIELD_COVERAGE_FILE }, { path: LEAD_PLAN_FILE }],
          suggestedAction:
            'resume with retryField (optionally raising limits); the raise is recorded with the retry',
          redactRoots,
        });
        emit({
          severity: 'warning',
          category: 'budget',
          code: 'lead.step.budget-exhausted',
          status: 'limited',
          taskId: state.taskId,
          ...(options.runId !== undefined ? { runId: options.runId } : {}),
          budgetRemaining: budget.remaining(),
          error: exhaustionError,
          detail: { coverage: countCoverage(coverage) },
        });
        publishCheckpoint({
          stage: 'run-stopped',
          status: 'resumable',
          // The plan save committed; the run-stopped stage itself is the
          // failed one (a stage is never both completed and failed).
          completedStages: ['plan-published'],
          pendingStages: [],
          failedStages: [{ stage: 'run-stopped', reason: why }],
          // The normalized error rides on the budget-exhausted EVENT; a
          // resumable checkpoint records recovery in its note, and the
          // schema forbids an error outside status 'failed'.
          note: 'budget exhausted: unfinished fields are marked remaining; retryField (optionally raising limits) continues them',
        });
      }
    }
    return result;
  };

  if (budget.exhaustion !== undefined) {
    return stop('budget-exhausted', `budget exhausted by ${budget.exhaustion.limit}`);
  }

  // A round is one pass over the plan: a step is due in this round if it has
  // fewer attempts than the round number. When none is due but some are
  // still planned, the next pass starts.
  let step = steps.find((candidate) => isOpen(candidate) && candidate.attempts < round);
  if (step === undefined) {
    if (!steps.some(isOpen)) return stop('finished', 'every step is done or dropped');
    try {
      round = budget.startRound();
    } catch (cause) {
      if (cause instanceof BudgetError && cause.kind === 'budget-exceeded') {
        return stop(
          'budget-exhausted',
          `budget exhausted by ${cause.limitation?.limit ?? 'a limit'}`,
        );
      }
      throw cause;
    }
    changes.push(`started research round ${round}`);
    step = steps.find((candidate) => isOpen(candidate) && candidate.attempts < round)!;
  }

  // Delegate the field. Its attempt and 'delegated' status are saved first,
  // so a crash during delegation is recovered on the next call.
  const fieldId = step.fieldId;
  coverage = transitionField(coverage, fieldId, 'assigned');
  step.attempts += 1;
  step.status = 'delegated';
  const attempt = step.attempts;
  const executionId = delegationExecutionId(fieldId, attempt);
  changes.push(`${fieldId}: delegated to ${step.role} (attempt ${attempt})`);
  save('accepted', `delegating ${fieldId}`, fieldId);
  if (options.diagnostics !== undefined) {
    emit({
      severity: 'info',
      category: 'delegation',
      code: 'lead.step.delegation-started',
      status: 'started',
      taskId: state.taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      executionId,
      role: step.role,
      delegationDepth: 1,
      stage: 'lead-step',
      operation: 'launchSpecialist',
      attempt,
      detail: { fieldId },
    });
    // Write-ahead checkpoint: the plan already says 'delegated', so an
    // interruption here is recovered (not retried blind) on the next call.
    publishCheckpoint({
      stage: 'child-launch-accepted',
      status: 'resumable',
      completedStages: ['plan-published', 'child-launch-accepted'],
      pendingStages: ['child-result-received', 'child-result-validated'],
      artifactRefs: [{ path: LEAD_PLAN_FILE, sha256: fileHash(plan) }],
      executionId,
      attempt,
      note: `delegating ${fieldId} (attempt ${attempt}); an interruption recovers on the next call`,
    });
  }

  // With a shared budget the runtime recorded every turn already; the step
  // adds only the launch time between turns (PB-069).
  const elapsedBeforeLaunch = budget.snapshot().elapsedMs;
  /** Count a child's usage; returns true when that crossed a budget limit. */
  const recordUsage = (result: SubagentResult): boolean => {
    try {
      if (options.sharedBudget !== undefined) {
        const covered = budget.snapshot().elapsedMs - elapsedBeforeLaunch;
        budget.record({ elapsedMs: Math.max(0, result.usage.elapsedMs - covered) });
        return budget.exhaustion !== undefined;
      }
      budget.record({
        toolCalls: result.usage.toolCalls,
        elapsedMs: result.usage.elapsedMs,
        ...(result.usage.inputTokens !== undefined
          ? { inputTokens: result.usage.inputTokens }
          : {}),
        ...(result.usage.outputTokens !== undefined
          ? { outputTokens: result.usage.outputTokens }
          : {}),
        ...(result.usage.estimatedCostUsd !== undefined
          ? { estimatedCostUsd: result.usage.estimatedCostUsd }
          : {}),
      });
      return false;
    } catch (cause) {
      // The work was already done; its result is still judged. No further
      // step starts: the next call sees the exhaustion and stops.
      if (!(cause instanceof BudgetError)) throw cause;
      changes.push(
        `budget exhausted by ${cause.limitation?.limit ?? 'a limit'} after this delegation`,
      );
      return true;
    }
  };

  let reply: SubagentResult;
  try {
    // PB-017: every launch goes through the guard, as the Workspace Lead.
    // The dispatch is injectable: the default is the demonstration launch;
    // the Lead driver passes the field's real agent (PB-066).
    const dispatchLaunch = (input: {
      runtime: HarnessRuntime;
      state: LeadState;
      plan: LeadPlan;
      step: LeadStep;
      maxElapsedMs: number;
    }): Promise<SubagentResult> =>
      launchSpecialist(runtime, LEAD_ROLE, {
        role: input.step.role,
        systemPrompt:
          'You are a Prebreak specialist. This is a demonstration step of the Workspace Lead, not production research.',
        task: specialistTask(input.state, input.plan, input.step),
        delegationDepth: 1,
        toolAllowlist: SPECIALIST_TOOLS,
        limits: { maxElapsedMs: Math.max(1, input.maxElapsedMs) },
      });
    const launch = options.dispatch ?? dispatchLaunch;
    reply = await launch({
      runtime,
      state,
      plan,
      step,
      maxElapsedMs: budget.remaining().maxElapsedMs,
    });
  } catch (cause) {
    coverage = transitionField(coverage, fieldId, 'pending');
    if (cause instanceof LeadConfigurationError) {
      // Refused before anything was sent, because of how the run is wired
      // (PB-069): the attempt is undone, the state saved, and the driver
      // stops the run with the reason. Not a spent attempt or budget.
      step.attempts -= 1;
      step.status = 'planned';
      changes.push(`${fieldId}: launch refused as a configuration error; the attempt is undone`);
      save('delegation-failed', `configuration error launching ${fieldId}`, fieldId);
      emit({
        severity: 'error',
        category: 'delegation',
        code: 'lead.step.delegation-failed',
        status: 'refused',
        taskId: state.taskId,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        executionId,
        role: step.role,
        delegationDepth: 1,
        attempt,
        stage: 'lead-step',
        operation: 'launchSpecialist',
        detail: { fieldId, configuration: true, attemptUndone: true },
      });
      return {
        ok: false,
        errors: [{ code: 'configuration', path: ['dispatch', fieldId], message: cause.message }],
      };
    }
    if (cause instanceof RunBudgetRefusal) {
      // The run cannot pay for the next request (PB-071): its reservation
      // does not fit what the run has left. That is the run's budget running
      // out, not a failed field, so the run stops as budget-exhausted instead
      // of retrying and dropping the field. A launch refused before it sent
      // anything is undone. One refused partway, after earlier turns were
      // sent and paid for, keeps its attempt: the work was spent.
      if (cause.usageSoFar === undefined) {
        step.attempts -= 1;
        step.status = 'planned';
        changes.push(`${fieldId}: the run budget cannot pay for the launch; the attempt is undone`);
      } else {
        step.status = attempt < stepMaxAttempts(step, plan) ? 'planned' : 'dropped';
        step.note = `the run budget ran out partway through the launch: ${cause.message.slice(0, 400)}`;
        changes.push(
          `${fieldId}: the run budget ran out partway through the launch; the attempt counts (${step.status})`,
        );
      }
      return stop(
        'budget-exhausted',
        `budget exhausted: the run cannot pay for the next request (${cause.message})`,
        fieldId,
      );
    }
    step.status = attempt < stepMaxAttempts(step, plan) ? 'planned' : 'dropped';
    if (cause instanceof DelegationRejectedError) {
      if (cause.result !== undefined) recordUsage(cause.result);
      rejections.push({ ...cause.rejection, fieldId, at: now().toISOString() });
      step.note = `delegation rejected (${cause.rejection.kind}): ${cause.rejection.message}`;
      changes.push(
        `${fieldId}: delegation rejected (${cause.rejection.kind}); nothing adopted (${step.status})`,
      );
      emit({
        severity: 'warning',
        category: 'delegation',
        code: 'lead.step.delegation-rejected',
        status: 'refused',
        taskId: state.taskId,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        executionId,
        role: step.role,
        delegationDepth: 1,
        attempt,
        stage: 'lead-step',
        operation: 'launchSpecialist',
        detail: {
          fieldId,
          rejectionKind: cause.rejection.kind,
          sessionIds: cause.rejection.sessionIds,
        },
        error: normalizeFailure({
          code: 'delegation-violated',
          cause,
          stage: 'lead-step',
          operation: 'launchSpecialist',
          retryable: false,
          partialWorkPreserved: true,
          fieldId,
          suggestedAction:
            'fix the delegation request; the refusal is recorded in the plan (delegationRejections)',
          redactRoots,
        }),
      });
      return save('delegation-rejected', `rejected a delegation for ${fieldId}`, fieldId);
    }
    step.note = `delegation failed: ${describeCause(cause).slice(0, 500)}`;
    changes.push(`${fieldId}: delegation failed (${step.status})`);
    emit({
      severity: 'error',
      category: 'delegation',
      code: 'lead.step.delegation-failed',
      status: 'failed',
      taskId: state.taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      executionId,
      role: step.role,
      delegationDepth: 1,
      attempt,
      stage: 'lead-step',
      operation: 'launchSpecialist',
      detail: { fieldId },
      error: normalizeFailure({
        cause,
        stage: 'lead-step',
        operation: 'launchSpecialist',
        // The field is back to pending and the plan is saved: nothing lost.
        partialWorkPreserved: true,
        references: [{ path: LEAD_PLAN_FILE }],
        fieldId,
        redactRoots,
      }),
    });
    return save('delegation-failed', `delegation of ${fieldId} failed`, fieldId);
  }

  const exhaustedByUsage = recordUsage(reply);

  if (options.diagnostics !== undefined) {
    emit({
      severity: 'debug',
      category: 'provider',
      code: 'lead.step.reply-received',
      status: 'completed',
      taskId: state.taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      executionId,
      role: step.role,
      delegationDepth: 1,
      attempt,
      sessionId: reply.sessionId,
      ...(reply.childSessionIds.length > 0 ? { childSessionIds: reply.childSessionIds } : {}),
      elapsedMs: reply.usage.elapsedMs,
      usage: {
        toolCalls: reply.usage.toolCalls,
        elapsedMs: reply.usage.elapsedMs,
        ...(reply.usage.inputTokens !== undefined ? { inputTokens: reply.usage.inputTokens } : {}),
        ...(reply.usage.outputTokens !== undefined
          ? { outputTokens: reply.usage.outputTokens }
          : {}),
        ...(reply.usage.estimatedCostUsd !== undefined
          ? { estimatedCostUsd: reply.usage.estimatedCostUsd }
          : {}),
      },
      stage: 'lead-step',
      operation: 'acceptPacket',
      detail: { fieldId },
    });
  }

  const accepted = acceptPacket(
    reply,
    {
      taskId: state.taskId,
      fieldId,
      attempt,
      jurisdictions: plan.jurisdictions,
      assignedAt: state.manifest.createdAt,
      now: now(),
    },
    capturedSourceLookup(workspacePath, state.taskId),
  );
  if (!accepted.ok) {
    coverage = transitionField(coverage, fieldId, 'pending');
    step.status = attempt < stepMaxAttempts(step, plan) ? 'planned' : 'dropped';
    // The reply text is otherwise lost, and it is the only way to see why.
    const kept = keepRejectedReply(workspacePath, fieldId, attempt, reply.finalText);
    step.note = `rejected: ${accepted.reason}${kept !== undefined ? ` (reply kept in ${kept})` : ''}`;
    changes.push(`${fieldId}: reply rejected (${step.status}): ${accepted.reason}`);
    const rejectionCode =
      accepted.reason.startsWith(REPLY_NOT_JSON) ||
      accepted.reason.startsWith('reply is not a JSON object')
        ? 'malformed-response'
        : accepted.reason.includes('not the delegated')
          ? 'identity-mismatch'
          : 'schema-validation-failed';
    emit({
      severity: 'warning',
      category: 'validation',
      code: 'lead.step.reply-rejected',
      status: 'rejected',
      taskId: state.taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      executionId,
      role: step.role,
      attempt,
      sessionId: reply.sessionId,
      stage: 'lead-step',
      operation: 'acceptPacket',
      detail: { fieldId },
      error: normalizeFailure({
        code: rejectionCode,
        cause: accepted.reason,
        stage: 'lead-step',
        operation: 'acceptPacket',
        partialWorkPreserved: true,
        references: [{ path: LEAD_PLAN_FILE }],
        fieldId,
        suggestedAction:
          attempt < stepMaxAttempts(step, plan)
            ? 'the field returns to pending; the next round retries it'
            : 'attempts are exhausted; use retryField to raise the attempt limit',
        redactRoots,
      }),
    });
    return save('rejected', `rejected the reply for ${fieldId}`, fieldId);
  }
  const { packet } = accepted;

  const packetFile = `${LEAD_PACKETS_DIR}/${packetFileName(fieldId, attempt)}`;
  try {
    mkdirSync(join(workspacePath, LEAD_PACKETS_DIR), { recursive: true });
    writeFileSync(join(workspacePath, packetFile), `${JSON.stringify(packet, null, 2)}\n`, {
      flag: 'wx',
    });
  } catch (cause) {
    throw new WriteError(`could not save ${packetFile}: ${describeCause(cause)}`);
  }
  if (options.diagnostics !== undefined) {
    emit({
      severity: 'info',
      category: 'artifact',
      code: 'lead.step.packet-published',
      status: 'published',
      taskId: state.taskId,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      executionId,
      role: step.role,
      attempt,
      sessionId: reply.sessionId,
      artifact: { path: packetFile, sha256: fileHash(packet) },
      stage: 'lead-step',
      operation: 'savePacket',
      detail: { fieldId, resolutionStatus: packet.resolutionStatus },
    });
    publishCheckpoint({
      stage: 'child-result-validated',
      status: 'resumable',
      completedStages: [
        'plan-published',
        'child-launch-accepted',
        'child-result-received',
        'child-result-validated',
      ],
      pendingStages: [],
      artifactRefs: [{ path: packetFile, sha256: fileHash(packet) }],
      // The step's final save has not happened yet, so the in-memory
      // coverage is ahead of the file: bind only the saved plan.
      coverageSaved: false,
      executionId,
      attempt,
      note: `${fieldId}: accepted a ${packet.resolutionStatus} packet`,
    });
  }
  coverage = transitionField(coverage, fieldId, 'attempted');
  changes.push(`${fieldId}: accepted a ${packet.resolutionStatus} packet (${packetFile})`);

  // Keep the specialist's open questions, once each.
  const known = new Set(openQuestions.questions.map((question) => question.questionId));
  const added = packet.openQuestions.filter((question) => !known.has(question.questionId));
  if (added.length > 0) {
    openQuestions = { ...openQuestions, questions: [...openQuestions.questions, ...added] };
    changes.push(`${fieldId}: ${added.length} open questions recorded`);
  }

  // Revise the plan from what came back.
  const status = packet.resolutionStatus;
  const attemptsLeft = attempt < stepMaxAttempts(step, plan);
  // PB-076: a source the launch found but that refused the download (an
  // http 4xx access refusal, a blocked content type, an oversized reply)
  // is not "not found": the field ends waiting on a document — completed
  // as `requires-document`, with the URL in research/refused-fetches.json.
  // A completing packet wins: if the agent answered the field from another
  // source, the refusal is recorded but changes nothing.
  const refusedAndWait = (options.refusals?.forLaunch(fieldId, attempt) ?? []).filter((entry) =>
    refusalWaitsOnDocument(entry.reason, entry.status, entry.tool),
  );
  if (FINAL_STATUSES.has(status)) {
    coverage = transitionField(coverage, fieldId, 'completed', status as FindingStatus);
    step.status = 'done';
  } else if (refusedAndWait.length > 0) {
    coverage = transitionField(coverage, fieldId, 'completed', 'requires-document');
    step.status = 'done';
    step.note =
      `${refusedAndWait.length} fetch(es) were refused during this launch ` +
      `(${refusedAndWait[0]!.reason}${refusedAndWait[0]!.status !== undefined ? ` ${refusedAndWait[0]!.status}` : ''}); ` +
      'a document is needed; supply it by hand and run the follow-up pass'.slice(0, 1024);
    changes.push(
      `${fieldId}: ${refusedAndWait.length} refused fetch(es) recorded in research/refused-fetches.json; ` +
        'marked requires-document',
    );
  } else if (RETRY_STATUSES.has(status)) {
    if (attemptsLeft) {
      const role = nextRole(step.role, plan.availableDocumentIds.length > 0);
      step.note = `${status} from ${step.role}; retrying with ${role}`;
      step.role = role;
      step.status = 'planned';
    } else {
      coverage = transitionField(coverage, fieldId, 'completed', status as FindingStatus);
      step.status = 'done';
    }
  } else {
    // not-researched: nothing was found out, so the field stays unfinished.
    step.status = attemptsLeft ? 'planned' : 'dropped';
    step.note = 'specialist did not research the field';
  }
  changes.push(`${fieldId}: step ${step.status}`);
  if (exhaustedByUsage) {
    // stop() marks the open steps dropped, moves unfinished fields to
    // remaining, saves, and emits the budget-exhausted event + checkpoint.
    return stop('budget-exhausted', `budget exhausted after ${fieldId}`, fieldId);
  }
  return save('accepted', `revised after the ${status} packet for ${fieldId}`, fieldId);
}
