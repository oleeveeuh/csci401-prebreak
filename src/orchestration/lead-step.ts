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
import { join } from 'node:path';
import type { HarnessRuntime, SubagentResult } from '../harness/types.js';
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
import { BudgetController, BudgetError, type BudgetRemaining } from './budget-controller.js';
import { DelegationRejectedError, launchSpecialist } from './delegation-guard.js';
import { acquireLeadLock, LEAD_LOCK_FILE } from './lead-lock.js';
import { markUnfinishedRemaining, saveFieldCoverage, transitionField } from './field-coverage.js';
import { buildInitialPlan, saveLeadPlan } from './lead-plan.js';
import {
  LEAD_PACKETS_DIR,
  type LeadState,
  type LeadStateIssue,
  loadLeadState,
} from './lead-state.js';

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
  LeadStateIssue | { code: 'locked' | 'write-failed'; path: string[]; message: string };

export type LeadStepResult =
  { ok: true; summary: LeadStepSummary } | { ok: false; errors: LeadStepIssue[] };

export interface LeadStepOptions {
  now?: () => Date;
  /** Budget limits used when the first call plans; later calls use the saved plan's limits. */
  limits?: BudgetLimits;
  /** Attempt limit used when the first call plans. */
  maxAttemptsPerField?: number;
}

const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** Packet file name: a hash of the field ID (caller text is never a path) and the attempt. */
export function packetFileName(fieldId: string, attempt: number): string {
  return `${createHash('sha256').update(fieldId).digest('hex')}-${attempt}.json`;
}

function nextRole(current: SpecialistRole): SpecialistRole {
  const index = SPECIALIST_ROLES.indexOf(current);
  return SPECIALIST_ROLES[(index + 1) % SPECIALIST_ROLES.length]!;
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

/** Read the specialist's reply as a packet for the delegated field, or explain why not. */
function acceptPacket(
  reply: { finalText: string; structured: unknown },
  fieldId: string,
): { ok: true; packet: ResearchPacket } | { ok: false; reason: string } {
  let candidate = reply.structured;
  if (candidate === undefined) {
    try {
      candidate = JSON.parse(reply.finalText) as unknown;
    } catch {
      return { ok: false, reason: 'reply is not JSON' };
    }
  }
  let packet: ResearchPacket;
  try {
    packet = parseResearchPacket(candidate);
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

  const { totals, exhaustion } = plan.budget;
  const budget = new BudgetController(plan.limits, {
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
  const stop = (outcome: 'finished' | 'budget-exhausted', why: string): LeadStepResult => {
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
    return save(outcome, why);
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
  changes.push(`${fieldId}: delegated to ${step.role} (attempt ${attempt})`);
  save('accepted', `delegating ${fieldId}`, fieldId);

  /** Count a child's usage; returns true when that crossed a budget limit. */
  const recordUsage = (result: SubagentResult): boolean => {
    try {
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
    reply = await launchSpecialist(runtime, LEAD_ROLE, {
      role: step.role,
      systemPrompt:
        'You are a Prebreak specialist. This is a demonstration step of the Workspace Lead, not production research.',
      task: specialistTask(state, plan, step),
      delegationDepth: 1,
      toolAllowlist: SPECIALIST_TOOLS,
      limits: { maxElapsedMs: Math.max(1, budget.remaining().maxElapsedMs) },
    });
  } catch (cause) {
    coverage = transitionField(coverage, fieldId, 'pending');
    step.status = attempt < stepMaxAttempts(step, plan) ? 'planned' : 'dropped';
    if (cause instanceof DelegationRejectedError) {
      if (cause.result !== undefined) recordUsage(cause.result);
      rejections.push({ ...cause.rejection, fieldId, at: now().toISOString() });
      step.note = `delegation rejected (${cause.rejection.kind}): ${cause.rejection.message}`;
      changes.push(
        `${fieldId}: delegation rejected (${cause.rejection.kind}); nothing adopted (${step.status})`,
      );
      return save('delegation-rejected', `rejected a delegation for ${fieldId}`, fieldId);
    }
    step.note = `delegation failed: ${describeCause(cause).slice(0, 500)}`;
    changes.push(`${fieldId}: delegation failed (${step.status})`);
    return save('delegation-failed', `delegation of ${fieldId} failed`, fieldId);
  }

  const exhaustedByUsage = recordUsage(reply);

  const accepted = acceptPacket(reply, fieldId);
  if (!accepted.ok) {
    coverage = transitionField(coverage, fieldId, 'pending');
    step.status = attempt < stepMaxAttempts(step, plan) ? 'planned' : 'dropped';
    step.note = `rejected: ${accepted.reason}`;
    changes.push(`${fieldId}: reply rejected (${step.status}): ${accepted.reason}`);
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
  if (FINAL_STATUSES.has(status)) {
    coverage = transitionField(coverage, fieldId, 'completed', status as FindingStatus);
    step.status = 'done';
  } else if (RETRY_STATUSES.has(status)) {
    if (attemptsLeft) {
      const role = nextRole(step.role);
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
    for (const other of steps) {
      if (isOpen(other)) {
        other.status = 'dropped';
        other.note = 'budget exhausted';
      }
    }
    coverage = markUnfinishedRemaining(coverage);
    return save('budget-exhausted', `budget exhausted after ${fieldId}`, fieldId);
  }
  return save('accepted', `revised after the ${status} packet for ${fieldId}`, fieldId);
}
