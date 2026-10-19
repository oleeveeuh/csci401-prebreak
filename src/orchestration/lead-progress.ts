/**
 * PB-018: reconstruct where a research task stands from its workspace
 * records alone, and say which fields are completed, incomplete, or failed.
 *
 * It applies the same reconciliation `runLeadStep` would apply after an
 * interrupted call, but only to its own view; it writes no Lead state.
 */
import type { CoverageState } from '../schemas/field-coverage.js';
import type { FindingStatus } from '../schemas/field-catalog.js';
import { type LeadStep, stepMaxAttempts } from '../schemas/workspace-lead.js';
import { BudgetController, type BudgetRemaining } from './budget-controller.js';
import type { BudgetLimitation } from '../schemas/run-record.js';
import { type LeadState, type LeadStateIssue, loadLeadState } from './lead-state.js';
import { reconcileWithCoverage } from './lead-step.js';

/** Completed fields whose status may change if retried (a document may turn up later). */
export const RETRYABLE_COMPLETED_STATUSES: ReadonlySet<string> = new Set([
  'not-found',
  'unavailable',
]);

export type FieldProgressCategory = 'completed' | 'incomplete' | 'failed';

export interface FieldProgress {
  fieldId: string;
  category: FieldProgressCategory;
  coverageState: CoverageState;
  findingStatus?: FindingStatus;
  stepStatus?: LeadStep['status'];
  attempts: number;
  maxAttempts: number;
  /** Why the field is in its category. */
  reason: string;
  /** `retryField` accepts this field. */
  retryable: boolean;
  /** Accepted packet files for this field, oldest first. */
  packets: string[];
  delegationRejections: number;
  retries: number;
}

export interface LeadProgress {
  taskId: string;
  runStatus: 'not-started' | 'in-progress' | 'stopped';
  revision: number;
  round: number;
  budgetRemaining?: BudgetRemaining;
  budgetExhaustion?: BudgetLimitation;
  counts: Record<FieldProgressCategory, number>;
  fields: FieldProgress[];
  /** What reconciling an interrupted call would change; empty when the records agree. */
  pendingRecovery: string[];
}

export type LeadProgressResult =
  { ok: true; progress: LeadProgress } | { ok: false; errors: LeadStateIssue[] };

/** Classify each requested field from loaded (and reconciled) state. */
export function describeProgress(state: LeadState): LeadProgress {
  const plan = state.plan;
  const reconciled = plan === undefined ? undefined : reconcileWithCoverage(plan, state.coverage);
  const coverage = reconciled?.coverage ?? state.coverage;
  const steps = new Map((reconciled?.steps ?? []).map((step) => [step.fieldId, step]));

  const fields: FieldProgress[] = coverage.records.map((record) => {
    const step = steps.get(record.fieldId);
    const maxAttempts = step !== undefined && plan !== undefined ? stepMaxAttempts(step, plan) : 0;
    const base = {
      fieldId: record.fieldId,
      coverageState: record.state,
      ...(record.findingStatus !== undefined ? { findingStatus: record.findingStatus } : {}),
      ...(step !== undefined ? { stepStatus: step.status } : {}),
      attempts: step?.attempts ?? 0,
      maxAttempts,
      packets: state.packets
        .filter((saved) => saved.packet.catalogRowId === record.fieldId)
        .map((saved) => saved.file),
      delegationRejections: (plan?.delegationRejections ?? []).filter(
        (rejection) => rejection.fieldId === record.fieldId,
      ).length,
      retries: (plan?.retries ?? []).filter((retry) => retry.fieldId === record.fieldId).length,
    };
    if (record.state === 'completed') {
      const retryable = RETRYABLE_COMPLETED_STATUSES.has(record.findingStatus ?? '');
      return {
        ...base,
        category: retryable ? 'failed' : 'completed',
        reason: retryable
          ? `completed as ${record.findingStatus} after ${base.attempts} attempts`
          : `completed as ${record.findingStatus}`,
        retryable,
      };
    }
    if (record.state === 'remaining') {
      return {
        ...base,
        category: 'failed',
        reason: `left unfinished when the run stopped${step?.note !== undefined ? ` (${step.note})` : ''}`,
        retryable: true,
      };
    }
    if (step?.status === 'dropped') {
      return {
        ...base,
        category: 'failed',
        reason: `dropped${step.note !== undefined ? `: ${step.note}` : ''}`,
        retryable: true,
      };
    }
    return {
      ...base,
      category: 'incomplete',
      reason: step === undefined ? 'not planned yet' : `${record.state}, step ${step.status}`,
      retryable: false,
    };
  });

  const counts: Record<FieldProgressCategory, number> = { completed: 0, incomplete: 0, failed: 0 };
  for (const field of fields) counts[field.category] += 1;

  let budgetRemaining: BudgetRemaining | undefined;
  let budgetExhaustion: BudgetLimitation | undefined;
  if (plan !== undefined) {
    const { totals, exhaustion } = plan.budget;
    const budget = new BudgetController(plan.limits, {
      resumeFrom: exhaustion === undefined ? { totals } : { totals, exhaustion },
    });
    budgetRemaining = budget.remaining();
    budgetExhaustion = budget.exhaustion;
  }
  const stopped =
    plan !== undefined &&
    fields.every(
      (field) => field.coverageState === 'completed' || field.coverageState === 'remaining',
    );

  return {
    taskId: state.taskId,
    runStatus: plan === undefined ? 'not-started' : stopped ? 'stopped' : 'in-progress',
    revision: plan?.revision ?? 0,
    round: plan?.round ?? 0,
    ...(budgetRemaining !== undefined ? { budgetRemaining } : {}),
    ...(budgetExhaustion !== undefined ? { budgetExhaustion } : {}),
    counts,
    fields,
    pendingRecovery: reconciled?.changes ?? [],
  };
}

/**
 * Load a workspace and report its progress. Changes nothing, except that, like
 * loadLeadState, it creates PB-011 coverage in a workspace that has none yet.
 */
export function inspectLeadProgress(workspacePath: string): LeadProgressResult {
  const loaded = loadLeadState(workspacePath);
  if (!loaded.ok) return loaded;
  return { ok: true, progress: describeProgress(loaded.state) };
}
