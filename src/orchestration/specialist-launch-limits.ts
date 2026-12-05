/**
 * PB-065: complete loop bounds for the specialist researchers' tool launches.
 *
 * The specialist runners (PB-031 site-parcel, PB-035 document, PB-036
 * planning-history, PB-037 case scouts) launch one depth-1 agent through
 * `launchSpecialist` with a nonempty tool allowlist. On the Claude runtime
 * (PB-062) such a launch is a spending loop, and the adapter refuses it
 * before anything is sent unless EVERY loop bound is set — a launch that
 * only bounds its wall clock cannot run there. This module is what makes
 * each researcher launchable on the real runtime: it completes the launch's
 * bounds from the runner's own PB-014 budget, so a bound is never invented
 * the budget does not have.
 *
 * The per-launch shape is the repository's decided one (`LEAD_LAUNCH`,
 * PB-069): five turns — search, fetch, windows of the saved page, the
 * structured reply — and eight tool calls a turn may ask for. The runner's
 * budget lowers the token, tool-call, cost, and wall-clock bounds to what it
 * still has; the budget's totals keep bounding the whole run, exactly as
 * they did when the launches carried no loop bounds. When the budget cannot
 * pay for even one launch, the helper throws `BudgetError` before anything
 * is sent — the same fail-loud rule the Lead dispatcher applies (PB-069).
 */
import type { SubagentLimits } from '../harness/types.js';
import { LEAD_LAUNCH } from './lead-launch-limits.js';
import { BudgetError, type BudgetController } from './budget-controller.js';

export interface SpecialistLaunchBoundsOptions {
  /** Optional output-token bound handed to the delegation, as before. */
  maxOutputTokens?: number;
}

/** The complete bounds one specialist launch runs under. */
export type SpecialistLaunchBounds = Required<Omit<SubagentLimits, 'maxOutputTokens'>> &
  Pick<SubagentLimits, 'maxOutputTokens'>;

/**
 * The limits for one specialist launch: every loop bound the Claude tool
 * loop requires, capped at the repository's per-launch shape and lowered to
 * what the runner's own budget still has. Throws `BudgetError`
 * (`budget-exceeded`) when the budget's remaining cost cannot pay for one
 * launch, before anything is sent.
 */
export function specialistLaunchLimits(
  budget: BudgetController,
  options: SpecialistLaunchBoundsOptions = {},
): SpecialistLaunchBounds {
  const remaining = budget.remaining();
  const maxTotalCostUsd = Math.min(LEAD_LAUNCH.maxTotalCostUsd, remaining.maxEstimatedCostUsd);
  if (maxTotalCostUsd <= 0) {
    throw new BudgetError(
      'the research budget cannot pay for one bounded tool launch; nothing was launched',
      'budget-exceeded',
    );
  }
  return {
    maxRequests: LEAD_LAUNCH.maxRequests,
    maxToolCalls: Math.min(LEAD_LAUNCH.maxToolCalls, Math.max(0, remaining.maxToolCalls)),
    maxTotalTokens: Math.max(1, Math.min(LEAD_LAUNCH.maxTotalTokens, remaining.maxTokens)),
    maxTotalCostUsd,
    maxElapsedMs: Math.max(1, remaining.maxElapsedMs),
    ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
  };
}
