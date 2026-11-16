/**
 * PB-018: retry one failed field without touching any other.
 *
 * A failed field (left remaining, dropped, or completed as not-found or
 * unavailable) is reopened: its coverage goes back to pending, its step back
 * to planned, and it gets one more attempt. Every other field's coverage,
 * step, and packets are left as they are, and earlier packets for the
 * retried field are kept: a new attempt writes a new file. The next
 * `runLeadStep` call picks the field up.
 *
 * A PB-041 research correction (`auditCorrection`) may also reopen a field
 * that completed with a finding, since a review can find that finding's
 * evidence unsupported. A field still being worked on is never reopened.
 *
 * The retry runs on what is left of the run's budget. If that is used up,
 * the retry is refused unless the caller explicitly raises the limits, and
 * the raise is recorded with the retry.
 */
import type { BudgetLimits } from '../schemas/run-record.js';
import { type LeadPlan, type LeadRetry, stepMaxAttempts } from '../schemas/workspace-lead.js';
import { BudgetController, BudgetError, parseBudgetLimits } from './budget-controller.js';
import { reopenFields, saveFieldCoverage } from './field-coverage.js';
import { acquireLeadLock, LEAD_LOCK_FILE } from './lead-lock.js';
import { saveLeadPlan } from './lead-plan.js';
import { describeProgress, type LeadProgress } from './lead-progress.js';
import { type LeadStateIssue, loadLeadState } from './lead-state.js';
import { reconcileWithCoverage } from './lead-step.js';

export interface RetryOptions {
  /** Why the field is being retried; recorded with the retry. */
  reason: string;
  now?: () => Date;
  /**
   * Raise budget limits so a retry can run after the budget is used up.
   * Only the limits given change; the result must leave room for the retry.
   */
  raiseLimits?: Partial<BudgetLimits>;
  /**
   * PB-041: the audit review whose research corrections asked for this
   * retry. Recorded with the retry, and lets a completed field be reopened.
   */
  auditCorrection?: { auditId: string; reviewId: string; correctionIds: string[] };
}

export type RetryIssueCode =
  | LeadStateIssue['code']
  | 'locked'
  | 'write-failed'
  | 'not-started'
  | 'unknown-field'
  | 'not-retryable'
  | 'budget-exhausted'
  | 'invalid-limits';

export type RetryResult =
  | { ok: true; retry: LeadRetry; progress: LeadProgress }
  | {
      ok: false;
      errors: Array<{
        code: RetryIssueCode;
        path: ReadonlyArray<string | number>;
        message: string;
      }>;
    };

const fail = (code: RetryIssueCode, path: string, message: string): RetryResult => ({
  ok: false,
  errors: [{ code, path: [path], message }],
});

const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** Why the budget cannot fund another attempt at a field, or undefined if it can. */
function budgetBlock(
  plan: LeadPlan,
  budget: BudgetController,
  attempts: number,
): string | undefined {
  if (budget.exhaustion !== undefined) {
    return `the run's budget is exhausted by ${budget.exhaustion.limit}`;
  }
  const remaining = budget.remaining();
  // A field gets one attempt per research round; another attempt needs a new round.
  if (attempts >= plan.round && remaining.maxResearchRounds === 0) {
    return 'no research rounds remain';
  }
  const empty = (['maxTokens', 'maxToolCalls', 'maxElapsedMs'] as const).filter(
    (name) => remaining[name] === 0,
  );
  return empty.length > 0 ? `no budget remains for ${empty.join(', ')}` : undefined;
}

/** Retry one failed field of a research task. */
export function retryField(
  workspacePath: string,
  fieldId: string,
  options: RetryOptions,
): RetryResult {
  const now = options.now ?? (() => new Date());
  const reason = options.reason.trim();
  if (reason.length === 0) return fail('not-retryable', 'reason', 'a retry needs a reason');

  const lock = acquireLeadLock(workspacePath, now);
  if (!lock.ok) return fail(lock.code, LEAD_LOCK_FILE, lock.message);
  try {
    const loaded = loadLeadState(workspacePath);
    if (!loaded.ok) return loaded;
    const state = loaded.state;
    const plan = state.plan;
    if (plan === undefined) {
      return fail('not-started', fieldId, 'the run has not started; nothing has failed yet');
    }
    const field = describeProgress(state).fields.find((candidate) => candidate.fieldId === fieldId);
    if (field === undefined) {
      return fail('unknown-field', fieldId, `field ${fieldId} was not requested for this task`);
    }
    const auditReopen = options.auditCorrection !== undefined && field.category === 'completed';
    if (!field.retryable && !auditReopen) {
      return fail(
        'not-retryable',
        fieldId,
        options.auditCorrection !== undefined
          ? `field ${fieldId} is ${field.category} (${field.reason}); only failed or completed fields can be retried`
          : `field ${fieldId} is ${field.category} (${field.reason}); only failed fields can be retried`,
      );
    }

    // Apply any recovery an interrupted call left pending, so the retry starts
    // from records that agree.
    const reconciled = reconcileWithCoverage(plan, state.coverage);
    const changes = [
      // A stale lock this call reclaimed is part of the audit trail, as in runLeadStep.
      ...(lock.reclaimed === undefined
        ? []
        : [
            `reclaimed a stale lock left by process ${lock.reclaimed.pid} ` +
              `(since ${lock.reclaimed.at}), which no longer exists`,
          ]),
      ...reconciled.changes,
    ];
    const steps = reconciled.steps;
    const step = steps.find((candidate) => candidate.fieldId === fieldId)!;

    // Budget: the retry runs on what the run has left, unless limits are raised.
    const { totals, exhaustion } = plan.budget;
    let limits = plan.limits;
    let budgetState: LeadPlan['budget'] = plan.budget;
    let limitsRaised: LeadRetry['limitsRaised'];
    const current = new BudgetController(limits, {
      resumeFrom: exhaustion === undefined ? { totals } : { totals, exhaustion },
    });
    let blocked = budgetBlock(plan, current, step.attempts);
    if (blocked !== undefined) {
      if (options.raiseLimits === undefined) {
        return fail(
          'budget-exhausted',
          'budget',
          `cannot retry ${fieldId}: ${blocked}. Pass raiseLimits to raise the limits for this retry`,
        );
      }
      let raised: BudgetLimits;
      try {
        raised = parseBudgetLimits({ ...limits, ...options.raiseLimits });
      } catch (cause) {
        return fail('invalid-limits', 'raiseLimits', describeCause(cause));
      }
      let resumed: BudgetController;
      try {
        // The raise clears the exhaustion; the totals used so far still count.
        resumed = new BudgetController(raised, { resumeFrom: { totals } });
      } catch (cause) {
        return fail(
          'invalid-limits',
          'raiseLimits',
          cause instanceof BudgetError
            ? `the raised limits are already used up: ${cause.message}`
            : describeCause(cause),
        );
      }
      blocked = budgetBlock({ ...plan, limits: raised }, resumed, step.attempts);
      if (blocked !== undefined) {
        return fail('invalid-limits', 'raiseLimits', `the raised limits still leave ${blocked}`);
      }
      limitsRaised = {
        from: limits,
        to: raised,
        ...(exhaustion !== undefined ? { clearedExhaustion: exhaustion } : {}),
      };
      limits = raised;
      budgetState = { totals };
      changes.push(`raised budget limits so ${fieldId} could be retried`);
    }

    const retry: LeadRetry = {
      fieldId,
      reason,
      fromState: field.coverageState,
      ...(field.findingStatus !== undefined ? { fromFindingStatus: field.findingStatus } : {}),
      previousAttempts: step.attempts,
      newMaxAttempts: Math.max(stepMaxAttempts(step, plan), step.attempts + 1),
      ...(limitsRaised !== undefined ? { limitsRaised } : {}),
      ...(options.auditCorrection !== undefined
        ? {
            requestedBy: {
              kind: 'audit-correction' as const,
              auditId: options.auditCorrection.auditId,
              reviewId: options.auditCorrection.reviewId,
              correctionIds: [...options.auditCorrection.correctionIds],
            },
          }
        : {}),
      at: now().toISOString(),
    };
    step.status = 'planned';
    step.maxAttempts = retry.newMaxAttempts;
    step.note = `retry requested: ${reason}`;
    changes.push(
      `${fieldId}: retry requested (${field.coverageState}${
        field.findingStatus !== undefined ? ` as ${field.findingStatus}` : ''
      }, ${step.attempts} attempts so far)`,
    );

    const next: LeadPlan = {
      ...plan,
      limits,
      budget: budgetState,
      steps,
      retries: [...plan.retries, retry],
      revision: plan.revision + 1,
      history: [
        ...plan.history,
        {
          revision: plan.revision + 1,
          at: now().toISOString(),
          reason: `retry ${fieldId}`,
          changes,
        },
      ],
    };
    try {
      // Coverage first and the plan last, like runLeadStep. If this stops in
      // between, the field is still failed and the retry can simply be repeated.
      if (reconciled.coverage !== state.coverage) {
        saveFieldCoverage(workspacePath, reconciled.coverage);
      }
      if (field.coverageState === 'completed' || field.coverageState === 'remaining') {
        reopenFields(workspacePath, [fieldId]);
      }
      saveLeadPlan(workspacePath, next);
    } catch (cause) {
      return fail(
        'write-failed',
        '(workspace)',
        `could not save the retry: ${describeCause(cause)}`,
      );
    }

    const after = loadLeadState(workspacePath);
    if (!after.ok) return after;
    return { ok: true, retry, progress: describeProgress(after.state) };
  } finally {
    lock.release();
  }
}
